"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const database_1 = __importDefault(require("../database"));
const logger_1 = __importDefault(require("../logger"));
const replicator_1 = require("./replicator");
const config_1 = __importDefault(require("../config"));
const common_1 = require("../api/common");
const statistics_api_1 = __importDefault(require("../api/statistics/statistics-api"));
const backend_info_1 = __importDefault(require("../api/backend-info"));
const steps = {
    '24h': 60,
    '1w': 300,
    '1m': 1800,
    '3m': 7200,
    '6m': 10800,
    '2y': 28800,
    'all': 43200,
};
const listMethods = {
    '24h': () => statistics_api_1.default.$list24H(),
    '1w': () => statistics_api_1.default.$list1W(),
    '1m': () => statistics_api_1.default.$list1M(),
    '3m': () => statistics_api_1.default.$list3M(),
    '6m': () => statistics_api_1.default.$list6M(),
    '2y': () => statistics_api_1.default.$list2Y(),
    'all': () => statistics_api_1.default.$listAll(),
};
const RETRY_COOLDOWN = 60 * 60 * 24 * 1000;
const VSIZES_LENGTH = 39;
const MAX_DEVIATION = 0.1;
const MAX_POLLUTION = 0.1;
const CHUNK_SLOTS = 60;
const SAMPLE_PEERS = 3;
const MAX_PEERS = 8;
const CONSENSUS_PEERS = 3;
const SLOT_TOLERANCE = 0.05;
const JUMP_MARGIN = 2;
const VARIATION_MARGIN = 3;
const STEP_MARGIN = 3;
/**
 * Syncs missing statistics data from trusted servers
 */
class StatisticsReplication {
    inProgress = false;
    failedAttempts = {};
    /** @asyncUnsafe */
    async $sync() {
        if (!config_1.default.REPLICATION.ENABLED || !config_1.default.REPLICATION.STATISTICS || !config_1.default.STATISTICS.ENABLED) {
            // replication not enabled, or statistics not enabled
            return;
        }
        if (this.inProgress) {
            logger_1.default.info(`StatisticsReplication sync already in progress`, logger_1.default.tags.replication);
            return;
        }
        this.inProgress = true;
        try {
            const missingStatistics = await this.$getMissingStatistics();
            const missingIntervals = Object.keys(missingStatistics).filter(key => missingStatistics[key].size > 0 && !this.isInCooldown(key));
            const totalMissing = missingIntervals.reduce((total, key) => total + missingStatistics[key].size, 0);
            if (totalMissing === 0) {
                logger_1.default.info(`No missing statistics rows to replicate`, logger_1.default.tags.replication);
                return;
            }
            for (const interval of missingIntervals) {
                logger_1.default.debug(`Missing ${missingStatistics[interval].size} statistics rows in '${interval}' timespan`, logger_1.default.tags.replication);
            }
            logger_1.default.debug(`Fetching ${missingIntervals.join(', ')} statistics endpoints from trusted servers to fill ${totalMissing} rows missing in statistics`, logger_1.default.tags.replication);
            let totalSynced = 0;
            let totalMissed = 0;
            for (const interval of missingIntervals) {
                let results;
                try {
                    results = await this.$syncStatistics(interval, missingStatistics[interval]);
                }
                catch (e) {
                    this.failedAttempts[interval] = Date.now();
                    logger_1.default.err(`Failed to sync statistics in '${interval}' timespan. Reason: ` + (e instanceof Error ? e.message : e), logger_1.default.tags.replication);
                    continue;
                }
                totalSynced += results.synced;
                totalMissed += results.missed;
                if (results.synced === 0) {
                    this.failedAttempts[interval] = Date.now();
                }
                logger_1.default.info(`Found ${totalSynced} / ${totalSynced + totalMissed} of ${totalMissing} missing statistics rows`, logger_1.default.tags.replication);
                await common_1.Common.sleep$(3000);
            }
            logger_1.default.debug(`Synced ${totalSynced} statistics rows, ${totalMissed} still missing`, logger_1.default.tags.replication);
        }
        finally {
            this.inProgress = false;
        }
    }
    isInCooldown(interval) {
        const failedAt = this.failedAttempts[interval];
        return failedAt !== undefined && Date.now() - failedAt <= RETRY_COOLDOWN;
    }
    /** @asyncUnsafe */
    async $syncStatistics(interval, missingTimes) {
        let success = false;
        let synced = 0;
        const missed = new Set(missingTimes);
        const step = steps[interval];
        const path = `/api/v1/statistics/${interval}`;
        const localSlots = this.mapBySlot(await listMethods[interval](), step);
        const servers = config_1.default.REPLICATION.SERVERS.filter(server => server !== backend_info_1.default.getBackendInfo().hostname);
        if (servers.length < CONSENSUS_PEERS) {
            logger_1.default.warn(`Only ${servers.length} of ${CONSENSUS_PEERS} servers needed for consensus, '${interval}' gaps without prior local data will be skipped`, logger_1.default.tags.replication);
        }
        common_1.Common.shuffleArray(servers);
        const peers = new Map();
        await this.$addPeers(peers, servers, path, step, SAMPLE_PEERS);
        if (peers.size === 0) {
            logger_1.default.warn(`An error occurred when trying to fetch ${path}`, logger_1.default.tags.replication);
            return { success, synced, missed: missed.size };
        }
        for (const chunk of this.chunk(Array.from(missingTimes).sort((a, b) => a - b), step)) {
            let source = this.pickSource(chunk, localSlots, peers, step);
            while (!source && peers.size < MAX_PEERS && servers.length > 0) {
                await this.$addPeers(peers, servers, path, step, peers.size + 1);
                source = this.pickSource(chunk, localSlots, peers, step);
            }
            if (!source) {
                logger_1.default.warn(`No peer is good enough for ${chunk.length} statistics rows from ${chunk[0]} in '${interval}' timespan`, logger_1.default.tags.replication);
                continue;
            }
            success = true;
            for (const time of chunk) {
                const stat = peers.get(source)?.get(time);
                if (stat && await statistics_api_1.default.$create(statistics_api_1.default.mapOptimizedStatisticToStatistic([stat])[0], true) !== undefined) {
                    localSlots.set(time, stat);
                    if (missed.delete(time)) {
                        synced++;
                    }
                }
            }
        }
        return { success, synced, missed: missed.size };
    }
    /** @asyncSafe */
    async $addPeers(peers, servers, path, step, target) {
        while (peers.size < target && servers.length > 0) {
            const server = servers.shift();
            try {
                const result = await (0, replicator_1.query)(`https://${server}${path}`);
                if (this.isValidResult(result)) {
                    peers.set(server, this.mapBySlot(result, step));
                }
                else {
                    logger_1.default.warn(`Invalid statistics from ${server} at ${path}`, logger_1.default.tags.replication);
                }
            }
            catch (e) {
                logger_1.default.debug(`Failed to fetch ${path} from ${server}. Reason: ` + (e instanceof Error ? e.message : e), logger_1.default.tags.replication);
            }
        }
    }
    chunk(times, step) {
        const chunks = [];
        for (const time of times) {
            const last = chunks[chunks.length - 1];
            if (last && last.length < CHUNK_SLOTS && time === last[last.length - 1] + step) {
                last.push(time);
            }
            else {
                chunks.push([time]);
            }
        }
        return chunks;
    }
    pickSource(chunk, localSlots, peers, step) {
        const candidates = Array.from(peers).filter(([, slots]) => chunk.some(time => slots.has(time)));
        const previous = [];
        for (let time = chunk[0] - step; time >= chunk[0] - CHUNK_SLOTS * step && localSlots.has(time); time -= step) {
            previous.unshift([time, localSlots.get(time)]);
        }
        if (previous.length >= 2) {
            const ours = previous.map(([, stat]) => stat);
            const ownVariation = this.meanStep(ours);
            const ownMaxStep = this.maxStep(ours);
            let continuous = null;
            let mostCovered = 0;
            let smallestJump = Infinity;
            for (const [server, slots] of candidates) {
                const jump = this.continuityJump(chunk, previous, ownVariation, ownMaxStep, slots);
                const covered = chunk.filter(time => slots.has(time)).length;
                if (jump !== null && (covered > mostCovered || (covered === mostCovered && jump < smallestJump))) {
                    continuous = server;
                    mostCovered = covered;
                    smallestJump = jump;
                }
            }
            if (continuous) {
                return continuous;
            }
        }
        let agreed = null;
        let mostAgreements = CONSENSUS_PEERS - 2;
        let agreedCoverage = 0;
        for (const [server, slots] of candidates) {
            const agreements = candidates.filter(([other, otherSlots]) => other !== server && this.agree(chunk, slots, otherSlots)).length;
            const covered = chunk.filter(time => slots.has(time)).length;
            if (agreements > mostAgreements || (agreed !== null && agreements === mostAgreements && covered > agreedCoverage)) {
                agreed = server;
                mostAgreements = agreements;
                agreedCoverage = covered;
            }
        }
        return agreed;
    }
    continuityJump(chunk, previous, ownVariation, ownMaxStep, slots) {
        const shared = previous.filter(([time]) => slots.has(time));
        if (shared.length < previous.length / 2) {
            return null;
        }
        const ourRows = shared.map(([, stat]) => stat);
        const peerRows = shared.map(([time]) => slots.get(time));
        if (this.meanDistance(ourRows, peerRows) > SLOT_TOLERANCE) {
            return null;
        }
        const peerChunk = chunk.filter(time => slots.has(time)).map(time => slots.get(time));
        const jump = this.distance(previous[previous.length - 1][1], peerChunk[0]);
        if (jump > ownVariation * JUMP_MARGIN) {
            return null;
        }
        if (peerChunk.length >= 2) {
            const peerVariation = this.meanStep(peerChunk);
            if (peerVariation < ownVariation / VARIATION_MARGIN || peerVariation > ownVariation * VARIATION_MARGIN || this.maxStep(peerChunk) > ownMaxStep * STEP_MARGIN) {
                return null;
            }
        }
        return jump;
    }
    steps(stats) {
        const steps = [];
        for (let index = 1; index < stats.length; index++) {
            steps.push(this.distance(stats[index - 1], stats[index]));
        }
        return steps;
    }
    meanStep(stats) {
        const steps = this.steps(stats);
        return this.sumArr(steps) / steps.length;
    }
    maxStep(stats) {
        return Math.max(...this.steps(stats));
    }
    meanDistance(stats1, stats2) {
        let total = 0;
        for (let index = 0; index < stats1.length; index++) {
            total += this.distance(stats1[index], stats2[index]);
        }
        return total / stats1.length;
    }
    agree(chunk, slots1, slots2) {
        const shared = chunk.filter(time => slots1.has(time) && slots2.has(time));
        const deviating = shared.filter(time => this.distance(slots1.get(time), slots2.get(time)) > MAX_DEVIATION).length;
        return shared.length >= chunk.length / 2 && deviating <= Math.floor(shared.length * MAX_POLLUTION);
    }
    isValidResult(result) {
        return Array.isArray(result) && result.length > 0 && result.every(stat => stat && typeof stat === 'object'
            && Number.isFinite(Number(stat.added))
            && Number.isFinite(stat.count)
            && Array.isArray(stat.vsizes)
            && stat.vsizes.length === VSIZES_LENGTH
            && stat.vsizes.every(vsize => Number.isFinite(vsize)));
    }
    mapBySlot(stats, step) {
        const slots = new Map();
        for (const stat of stats) {
            const slot = this.roundToNearestStep(Number(stat.added), step);
            if (!slots.has(slot)) {
                slots.set(slot, stat);
            }
        }
        return slots;
    }
    distance(stat1, stat2) {
        const sum1 = this.sumArr(stat1.vsizes);
        const sum2 = this.sumArr(stat2.vsizes);
        let shareDiffBand = 0;
        for (let index = 0; index < stat1.vsizes.length; index++) {
            shareDiffBand += Math.abs((stat1.vsizes[index] / (sum1 || 1)) - (stat2.vsizes[index] / (sum2 || 1)));
        }
        return Math.max(this.relativeDiff(stat1.count, stat2.count), this.relativeDiff(sum1, sum2), shareDiffBand / 2);
    }
    relativeDiff(value1, value2) {
        return Math.abs(value1 - value2) / (Math.max(value1, value2) || 1);
    }
    sumArr(arr) {
        return arr.reduce((acc, val) => acc + val, 0);
    }
    /** @asyncUnsafe */
    async $getMissingStatistics() {
        try {
            const now = Math.floor(Date.now() / 1000);
            const day = 60 * 60 * 24;
            const startTime = this.getStartTimeFromConfig();
            const missingStatistics = {
                '24h': new Set(),
                '1w': new Set(),
                '1m': new Set(),
                '3m': new Set(),
                '6m': new Set(),
                '2y': new Set(),
                'all': new Set()
            };
            const intervals = [
                [now - day + 600, now - 60, '24h'],
                startTime < now - day ? [now - day * 7, now - day, '1w'] : null,
                startTime < now - day * 7 ? [now - day * 30, now - day * 7, '1m'] : null,
                startTime < now - day * 30 ? [now - day * 90, now - day * 30, '3m'] : null,
                startTime < now - day * 90 ? [now - day * 180, now - day * 90, '6m'] : null,
                startTime < now - day * 180 ? [now - day * 365 * 2, now - day * 180, '2y'] : null,
                startTime < now - day * 365 * 2 ? [startTime, now - day * 365 * 2, 'all'] : null, // from start of statistics to 2 years ago = 12 hours granularity
            ];
            for (const interval of intervals) {
                if (!interval) {
                    continue;
                }
                missingStatistics[interval[2]] = await this.$getMissingStatisticsInterval(interval, startTime);
            }
            return missingStatistics;
        }
        catch (e) {
            logger_1.default.err(`Cannot fetch missing statistics times from db. Reason: ` + (e instanceof Error ? e.message : e), logger_1.default.tags.replication);
            throw e;
        }
    }
    /** @asyncUnsafe */
    async $getMissingStatisticsInterval(interval, startTime) {
        try {
            const start = interval[0];
            const end = interval[1];
            const step = steps[interval[2]];
            const [rows] = await database_1.default.query(`
        SELECT UNIX_TIMESTAMP(added) as added
        FROM statistics
        WHERE added >= FROM_UNIXTIME(?) AND added <= FROM_UNIXTIME(?)
        GROUP BY UNIX_TIMESTAMP(added) DIV ${step} ORDER BY statistics.added DESC
      `, [start, end]);
            const startingTime = Math.max(startTime, start) - Math.max(startTime, start) % step;
            const timeSteps = [];
            for (let time = startingTime; time < end; time += step) {
                timeSteps.push(time);
            }
            if (timeSteps.length === 0) {
                return new Set();
            }
            const roundedTimesAlreadyHere = new Set(rows.map(row => this.roundToNearestStep(row.added, step)));
            const missingTimes = timeSteps.filter(time => !roundedTimesAlreadyHere.has(time)).filter((time, i, arr) => {
                // Remove outsiders
                return arr[i + 1] === time + step || arr[i - 1] === time - step;
            });
            // Don't bother fetching if very few rows are missing
            if (missingTimes.length < timeSteps.length * 0.01) {
                return new Set();
            }
            return new Set(missingTimes);
        }
        catch (e) {
            logger_1.default.err(`Cannot fetch missing statistics times from db. Reason: ` + (e instanceof Error ? e.message : e), logger_1.default.tags.replication);
            throw e;
        }
    }
    roundToNearestStep(time, step) {
        const remainder = time % step;
        if (remainder < step / 2) {
            return time - remainder;
        }
        else {
            return time + (step - remainder);
        }
    }
    getStartTimeFromConfig() {
        const now = Math.floor(Date.now() / 1000);
        const day = 60 * 60 * 24;
        let startTime;
        if (typeof (config_1.default.REPLICATION.STATISTICS_START_TIME) === 'string' && ['24h', '1w', '1m', '3m', '6m', '2y', 'all'].includes(config_1.default.REPLICATION.STATISTICS_START_TIME)) {
            if (config_1.default.REPLICATION.STATISTICS_START_TIME === 'all') {
                startTime = 1481932800;
            }
            else if (config_1.default.REPLICATION.STATISTICS_START_TIME === '2y') {
                startTime = now - day * 365 * 2;
            }
            else if (config_1.default.REPLICATION.STATISTICS_START_TIME === '6m') {
                startTime = now - day * 180;
            }
            else if (config_1.default.REPLICATION.STATISTICS_START_TIME === '3m') {
                startTime = now - day * 90;
            }
            else if (config_1.default.REPLICATION.STATISTICS_START_TIME === '1m') {
                startTime = now - day * 30;
            }
            else if (config_1.default.REPLICATION.STATISTICS_START_TIME === '1w') {
                startTime = now - day * 7;
            }
            else {
                startTime = now - day;
            }
        }
        else {
            startTime = Math.max(config_1.default.REPLICATION.STATISTICS_START_TIME || 1481932800, 1481932800);
        }
        return startTime;
    }
}
exports.default = new StatisticsReplication();
