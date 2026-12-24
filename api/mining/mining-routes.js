"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getCachedTotalBlockCount = exports.__resetTotalBlockCountCache = exports.TOTAL_BLOCK_COUNT_TTL_MS = void 0;
const config_1 = __importDefault(require("../../config"));
const logger_1 = __importDefault(require("../../logger"));
const BlocksAuditsRepository_1 = __importDefault(require("../../repositories/BlocksAuditsRepository"));
const BlocksRepository_1 = __importDefault(require("../../repositories/BlocksRepository"));
const DifficultyAdjustmentsRepository_1 = __importDefault(require("../../repositories/DifficultyAdjustmentsRepository"));
const HashratesRepository_1 = __importDefault(require("../../repositories/HashratesRepository"));
const bitcoin_client_1 = __importDefault(require("../bitcoin/bitcoin-client"));
const mining_1 = __importDefault(require("./mining"));
const PricesRepository_1 = __importDefault(require("../../repositories/PricesRepository"));
const AccelerationRepository_1 = __importDefault(require("../../repositories/AccelerationRepository"));
const acceleration_1 = __importDefault(require("../services/acceleration"));
const api_1 = require("../../utils/api");
const single_flight_cache_1 = require("../_ordpool/single-flight-cache");
const esplora_proxy_limits_1 = require("../_ordpool/esplora-proxy-limits");
const mining_aggregates_1 = require("../_ordpool/mining-aggregates");
// HACK -- Ordpool: cache the all-time block count used for the /mining/pools
// X-total-count header. It is interval-independent and changes only ~once per
// block (~10 min), but BlocksRepository.$blockCount(null, null) runs
// `count(height) WHERE stale = 0` over ~654k rows (~11s -- a bare COUNT(*) is
// instant, the stale filter forces a full scan). Uncached it ran on EVERY
// /mining/pools request and was the residual latency left after the pools-stats
// cache (prod incident 2026-09-07). Short-TTL cache + single-flight, mirroring
// mining.$getPoolsStats. Module-scope because the route handlers are registered
// unbound (they use no `this`).
exports.TOTAL_BLOCK_COUNT_TTL_MS = 5 * 60 * 1000;
const totalBlockCountCache = new single_flight_cache_1.SingleFlightCache(exports.TOTAL_BLOCK_COUNT_TTL_MS, 'total block count');
/** Reset the cached total block count (test hook). */
function __resetTotalBlockCountCache() {
    totalBlockCountCache.clear();
}
exports.__resetTotalBlockCountCache = __resetTotalBlockCountCache;
/**
 * All-time block count (stale excluded) for the X-total-count header, served
 * from a short-TTL cache with single-flight so concurrent /mining/pools requests
 * share ONE underlying count instead of each running the ~11s scan.
 */
function getCachedTotalBlockCount() {
    return totalBlockCountCache.get('all', () => BlocksRepository_1.default.$blockCount(null, null));
}
exports.getCachedTotalBlockCount = getCachedTotalBlockCount;
const HEIGHT_REGEX = /^\d{1,10}$/;
const TXID_REGEX = /^[a-f0-9]{64}$/i;
const POOL_SLUG_REGEX = /^[a-z0-9-]+$/;
class MiningRoutes {
    initRoutes(app) {
        // HACK -- Ordpool: an interval outside the ones the charts send is 400
        // before any route below runs (api/_ordpool/mining-aggregates.ts).
        // `mining/hashrate/pools` without an interval matches
        // `mining/hashrate/:interval` with interval "pools" and is refused too.
        app.get([
            'mining/pools/:interval', 'mining/hashrate/pools/:interval', 'mining/hashrate/:interval',
            'mining/blocks/fees/:interval', 'mining/blocks/rewards/:interval', 'mining/blocks/fee-rates/:interval',
            'mining/blocks/fee-rates/:interval/precise',
            'mining/blocks/sizes-weights/:interval', 'mining/blocks/predictions/:interval', 'mining/difficulty-adjustments/:interval',
        ].map((p) => config_1.default.MEMPOOL.API_URL_PREFIX + p), mining_aggregates_1.miningIntervalGuard);
        app
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pools', this.$listPools)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pools/:interval', this.$getPools)
            // HACK -- Ordpool: the per-pool detail endpoints are switched off and
            // answer 410 Gone ($poolDetailDisabled); the frontend pool page
            // redirects to the block list (graphs.routing.module). The pools-LIST
            // routes (`mining/pools`, `mining/pools/:interval`) stay on.
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/hashrate', this.$poolDetailDisabled)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/blocks', this.$poolDetailDisabled)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/blocks/:height', this.$poolDetailDisabled)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug', this.$poolDetailDisabled)
            /* HACK -- Ordpool: original mempool registrations, preserved for merge clarity.
            .get(config.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/hashrate', this.$getPoolHistoricalHashrate)
            .get(config.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/blocks', this.$getPoolBlocks)
            .get(config.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug/blocks/:height', this.$getPoolBlocks)
            .get(config.MEMPOOL.API_URL_PREFIX + 'mining/pool/:slug', this.$getPool)
            */
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/hashrate/pools/:interval', this.$getPoolsHistoricalHashrate)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/hashrate/:interval', this.$getHistoricalHashrate)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/difficulty-adjustments', this.$getDifficultyAdjustments)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/reward-stats/:blockCount', this.$getRewardStats)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/fees/:interval', this.$getHistoricalBlockFees)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/fees', this.$getBlockFeesTimespan)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/rewards/:interval', this.$getHistoricalBlockRewards)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/fee-rates/:interval', this.$getHistoricalBlockFeeRates)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/fee-rates/:interval/precise', this.$getHistoricalBlockFeeRatesPrecise)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/sizes-weights/:interval', this.$getHistoricalBlockSizeAndWeight)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/difficulty-adjustments/:interval', this.$getDifficultyAdjustments)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/predictions/:interval', this.$getHistoricalBlocksHealth)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/audit/scores', this.$getBlockAuditScores)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/audit/scores/:height', this.$getBlockAuditScores)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/audit/score/:hash', this.$getBlockAuditScore)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/audit/:hash', this.$getBlockAudit)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'mining/blocks/timestamp/:timestamp', this.$getHeightFromTimestamp)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'historical-price', this.$getHistoricalPrice)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'accelerations/pool/:slug', this.$getAccelerationsByPool)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'accelerations/block/:height', this.$getAccelerationsByHeight)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'accelerations/recent/:interval', this.$getRecentAccelerations)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'accelerations/total', this.$getAccelerationTotals)
            .get(config_1.default.MEMPOOL.API_URL_PREFIX + 'accelerations', this.$getActiveAccelerations)
            .post(config_1.default.MEMPOOL.API_URL_PREFIX + 'acceleration/request/:txid', this.$requestAcceleration);
    }
    // HACK -- Ordpool: answers the switched-off pool detail endpoints with
    // 410 Gone and a one-day cache, so a client reads "not offered" rather
    // than an empty pool. No frontend page of ours calls them.
    $poolDetailDisabled(req, res) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.status(410).type('text/plain').send('Pool details are not available on this server.');
    }
    async $getHistoricalPrice(req, res) {
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            if (['testnet', 'signet', 'liquidtestnet', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Prices are not available on testnets.');
                return;
            }
            const timestamp = parseInt(req.query.timestamp, 10) || 0;
            const currency = req.query.currency;
            let response;
            if (timestamp && currency) {
                response = await PricesRepository_1.default.$getNearestHistoricalPrice(timestamp, currency);
            }
            else if (timestamp) {
                response = await PricesRepository_1.default.$getNearestHistoricalPrice(timestamp);
            }
            else if (currency) {
                response = await PricesRepository_1.default.$getHistoricalPrices(currency);
            }
            else {
                response = await PricesRepository_1.default.$getHistoricalPrices();
            }
            res.status(200).send(response);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical prices');
        }
    }
    async $getPool(req, res) {
        try {
            const stats = await mining_1.default.$getPoolStat(req.params.slug);
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(stats);
        }
        catch (e) {
            if (e instanceof Error && e.message.indexOf('This mining pool does not exist') > -1) {
                (0, api_1.handleError)(req, res, 404, e.message);
            }
            else {
                (0, api_1.handleError)(req, res, 500, 'Failed to get pool');
            }
        }
    }
    async $getPoolBlocks(req, res) {
        if (req.params.height !== undefined && !HEIGHT_REGEX.test(req.params.height)) {
            (0, api_1.handleError)(req, res, 400, 'Invalid block height');
            return;
        }
        try {
            const poolBlocks = await BlocksRepository_1.default.$getBlocksByPool(req.params.slug, req.params.height === undefined ? undefined : parseInt(req.params.height, 10));
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(poolBlocks);
        }
        catch (e) {
            if (e instanceof Error && e.message.indexOf('This mining pool does not exist') > -1) {
                (0, api_1.handleError)(req, res, 404, e.message);
            }
            else {
                (0, api_1.handleError)(req, res, 500, 'Failed to get blocks for pool');
            }
        }
    }
    async $listPools(req, res) {
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            const pools = await mining_1.default.$listPools();
            if (!pools) {
                res.status(500).end();
                return;
            }
            res.header('X-total-count', pools.length.toString());
            if (pools.length === 0) {
                res.status(204).send();
            }
            else {
                res.json(pools);
            }
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get pools');
        }
    }
    async $getPools(req, res) {
        try {
            const stats = await mining_1.default.$getPoolsStats(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(stats);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get pools');
        }
    }
    async $getPoolsHistoricalHashrate(req, res) {
        try {
            const hashrates = await mining_1.default.$getPoolsHistoricalHashrate(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            res.json(hashrates);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get pools historical hashrate');
        }
    }
    async $getPoolHistoricalHashrate(req, res) {
        try {
            const hashrates = await HashratesRepository_1.default.$getPoolWeeklyHashrate(req.params.slug);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            res.json(hashrates);
        }
        catch (e) {
            if (e instanceof Error && e.message.indexOf('This mining pool does not exist') > -1) {
                (0, api_1.handleError)(req, res, 404, e.message);
            }
            else {
                (0, api_1.handleError)(req, res, 500, 'Failed to get pool historical hashrate');
            }
        }
    }
    async $getHistoricalHashrate(req, res) {
        let currentHashrate = 0, currentDifficulty = 0;
        try {
            currentHashrate = await bitcoin_client_1.default.getNetworkHashPs(1008);
            currentDifficulty = await bitcoin_client_1.default.getDifficulty();
        }
        catch (e) {
            logger_1.default.debug('Bitcoin Core is not available, using zeroed value for current hashrate and difficulty');
        }
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const hashrates = await (0, mining_aggregates_1.cachedMiningAggregate)(`network-hashrate|${req.params.interval}`, () => HashratesRepository_1.default.$getNetworkDailyHashrate(req.params.interval));
            // const hashrates = await HashratesRepository.$getNetworkDailyHashrate(req.params.interval);
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const difficulty = await (0, mining_aggregates_1.cachedMiningAggregate)(`hashrate-difficulty|${req.params.interval}`, () => DifficultyAdjustmentsRepository_1.default.$getAdjustments(req.params.interval, false));
            // const difficulty = await DifficultyAdjustmentsRepository.$getAdjustments(req.params.interval, false);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            res.json({
                hashrates: hashrates,
                difficulty: difficulty,
                currentHashrate: currentHashrate,
                currentDifficulty: currentDifficulty,
            });
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical hashrate');
        }
    }
    async $getHistoricalBlockFees(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockFees = await (0, mining_aggregates_1.cachedMiningAggregate)(`fees|${req.params.interval}`, () => mining_1.default.$getHistoricalBlockFees(req.params.interval));
            // const blockFees = await mining.$getHistoricalBlockFees(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockFees);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical block fees');
        }
    }
    async $getBlockFeesTimespan(req, res) {
        // HACK -- Ordpool: the window is checked, widened to whole steps and served
        // through a bounded cache of its own (api/_ordpool/mining-aggregates.ts);
        // a malformed window is 400. Upstream lines kept below.
        const span = (0, mining_aggregates_1.parseFeesTimespan)(req.query.from, req.query.to, Math.floor(Date.now() / 1000));
        if (!span) {
            res.status(400).type('text/plain').send('from and to must be unix seconds with from <= to, between the first block and now.');
            return;
        }
        try {
            /*
            const from = parseInt(req.query.from as string, 10);
            const to = parseInt(req.query.to as string, 10);
            if (isNaN(from) || isNaN(to)) {
              handleError(req, res, 400, `Parameters 'from' and 'to' must be integers`);
              return;
            }
            if (from > to) {
              handleError(req, res, 400, `Parameter 'from' must be lesser than parameter 'to'`);
              return;
            }
            const blockFees = await mining.$getBlockFeesTimespan(parseInt(req.query.from as string, 10), parseInt(req.query.to as string, 10));
            */
            const blockFees = await (0, mining_aggregates_1.cachedFeesSpan)(span, (0, esplora_proxy_limits_1.clientKey)(req.headers['cf-connecting-ip'], req.socket.remoteAddress), () => mining_1.default.$getBlockFeesTimespan(span.from, span.to));
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockFees);
        }
        catch (e) {
            if (e instanceof mining_aggregates_1.MiningAggregateBusyError) {
                res.header('Cache-control', 'no-store');
                res.setHeader('Retry-After', String(mining_aggregates_1.FEES_SPAN_RETRY_AFTER_S));
                res.status(503).type('text/plain').send('busy, retry shortly');
                return;
            }
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical block fees');
        }
    }
    async $getHistoricalBlockRewards(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockRewards = await (0, mining_aggregates_1.cachedMiningAggregate)(`rewards|${req.params.interval}`, () => mining_1.default.$getHistoricalBlockRewards(req.params.interval));
            // const blockRewards = await mining.$getHistoricalBlockRewards(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockRewards);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical block rewards');
        }
    }
    async $getHistoricalBlockFeeRates(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockFeeRates = await (0, mining_aggregates_1.cachedMiningAggregate)(`fee-rates|${req.params.interval}`, () => mining_1.default.$getHistoricalBlockFeeRates(req.params.interval));
            // const blockFeeRates = await mining.$getHistoricalBlockFeeRates(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockFeeRates);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical block fee rates');
        }
    }
    async $getHistoricalBlockFeeRatesPrecise(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockFeeRates = await (0, mining_aggregates_1.cachedMiningAggregate)(`fee-rates-precise|${req.params.interval}`, () => mining_1.default.$getHistoricalBlockFeeRates(req.params.interval, true));
            // const blockFeeRates = await mining.$getHistoricalBlockFeeRates(req.params.interval, true);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockFeeRates);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get precise historical block fee rates');
        }
    }
    async $getHistoricalBlockSizeAndWeight(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockSizesAndWeights = await (0, mining_aggregates_1.cachedMiningAggregate)(`sizes-weights|${req.params.interval}`, () => mining_1.default.$getHistoricalBlockSizesAndWeights(req.params.interval));
            // const blockSizesAndWeights = await mining.$getHistoricalBlockSizesAndWeights(req.params.interval);
            const blockCount = await getCachedTotalBlockCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blockSizesAndWeights);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical block size and weight');
        }
    }
    async $getDifficultyAdjustments(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const difficulty = await (0, mining_aggregates_1.cachedMiningAggregate)(`difficulty-adjustments|${req.params.interval}`, () => DifficultyAdjustmentsRepository_1.default.$getRawAdjustments(req.params.interval, true));
            // const difficulty = await DifficultyAdjustmentsRepository.$getRawAdjustments(req.params.interval, true);
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            res.json(difficulty.map(adj => [adj.time, adj.height, adj.difficulty, adj.adjustment]));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical difficulty adjustments');
        }
    }
    async $getRewardStats(req, res) {
        // HACK -- Ordpool: 1 to MAX_REWARD_STATS_BLOCKS, else 400, and through the
        // shared aggregation cache (api/_ordpool/mining-aggregates.ts).
        const blockCount = (0, mining_aggregates_1.parseRewardStatsBlockCount)(req.params.blockCount);
        if (blockCount === null) {
            res.status(400).type('text/plain').send(`blockCount must be an integer from 1 to ${mining_aggregates_1.MAX_REWARD_STATS_BLOCKS}.`);
            return;
        }
        try {
            /* HACK -- Ordpool: the count is checked above
            const REWARD_STATS_CAP = 52_560;
            if (!/^[1-9]\d*$/.test(req.params.blockCount)) {
              handleError(req, res, 400, `Parameter 'blockCount' must be a valid non-zero integer`);
              return;
            }
            const blockCount = parseInt(req.params.blockCount, 10);
            if (blockCount > REWARD_STATS_CAP) {
              handleError(req, res, 400, `Parameter 'blockCount' can be at most ${REWARD_STATS_CAP} / ~1 year`);
              return;
            }
            const response = await mining.$getRewardStats(blockCount);
            */
            const response = await (0, mining_aggregates_1.cachedMiningAggregate)(`reward-stats|${blockCount}`, () => mining_1.default.$getRewardStats(blockCount));
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(response);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get reward stats');
        }
    }
    async $getHistoricalBlocksHealth(req, res) {
        try {
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blocksHealth = await (0, mining_aggregates_1.cachedMiningAggregate)(`blocks-health|${req.params.interval}`, () => mining_1.default.$getBlocksHealthHistory(req.params.interval));
            // const blocksHealth = await mining.$getBlocksHealthHistory(req.params.interval);
            // HACK -- Ordpool: shared aggregation cache (api/_ordpool/mining-aggregates.ts); upstream line kept below.
            const blockCount = await (0, mining_aggregates_1.cachedMiningAggregate)('blocks-health-count', () => BlocksAuditsRepository_1.default.$getBlocksHealthCount());
            // const blockCount = await BlocksAuditsRepository.$getBlocksHealthCount();
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.header('X-total-count', blockCount.toString());
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(blocksHealth.map(health => [health.time, health.height, health.match_rate]));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get historical blocks health');
        }
    }
    async $getBlockAudit(req, res) {
        try {
            const audit = await BlocksAuditsRepository_1.default.$getBlockAudit(req.params.hash);
            if (!audit) {
                (0, api_1.handleError)(req, res, 204, `This block has not been audited.`);
                return;
            }
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 3600 * 24).toUTCString());
            res.json(audit);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get block audit');
        }
    }
    async $getHeightFromTimestamp(req, res) {
        try {
            const timestamp = parseInt(req.params.timestamp, 10);
            // This will prevent people from entering milliseconds etc.
            // Block timestamps are allowed to be up to 2 hours off, so 24 hours
            // will never put the maximum value before the most recent block
            const nowPlus1day = Math.floor(Date.now() / 1000) + 60 * 60 * 24;
            // Prevent non-integers that are not seconds
            if (!/^[1-9][0-9]*$/.test(req.params.timestamp) || timestamp > nowPlus1day) {
                (0, api_1.handleError)(req, res, 400, `Invalid timestamp, value must be Unix seconds`);
                return;
            }
            const result = await BlocksRepository_1.default.$getBlockHeightFromTimestamp(timestamp);
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 300).toUTCString());
            res.json(result);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get height from timestamp');
        }
    }
    async $getBlockAuditScores(req, res) {
        if (req.params.height !== undefined && !HEIGHT_REGEX.test(req.params.height)) {
            (0, api_1.handleError)(req, res, 400, 'Invalid block height');
            return;
        }
        try {
            let height = req.params.height === undefined ? undefined : parseInt(req.params.height, 10);
            if (height == null) {
                height = await BlocksRepository_1.default.$mostRecentBlockHeight();
            }
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            res.json(await BlocksAuditsRepository_1.default.$getBlockAuditScores(height, height - 15));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get block audit scores');
        }
    }
    async $getBlockAuditScore(req, res) {
        try {
            const audit = await BlocksAuditsRepository_1.default.$getBlockAuditScore(req.params.hash);
            if (!audit) {
                (0, api_1.handleError)(req, res, 204, `This block has not been audited.`);
                return;
            }
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 3600 * 24).toUTCString());
            res.json(audit);
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get block audit score');
        }
    }
    async $getAccelerationsByPool(req, res) {
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            if (!config_1.default.MEMPOOL_SERVICES.ACCELERATIONS || ['testnet', 'signet', 'liquidtestnet', 'liquid', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Acceleration data is not available.');
                return;
            }
            res.status(200).send(await AccelerationRepository_1.default.$getAccelerationInfo(req.params.slug));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get accelerations by pool');
        }
    }
    async $getAccelerationsByHeight(req, res) {
        if (!HEIGHT_REGEX.test(req.params.height)) {
            (0, api_1.handleError)(req, res, 400, 'Invalid block height');
            return;
        }
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 3600 * 24).toUTCString());
            if (!config_1.default.MEMPOOL_SERVICES.ACCELERATIONS || ['testnet', 'signet', 'liquidtestnet', 'liquid', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Acceleration data is not available.');
                return;
            }
            const height = req.params.height === undefined ? undefined : parseInt(req.params.height, 10);
            res.status(200).send(await AccelerationRepository_1.default.$getAccelerationInfo(null, height));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get accelerations by height');
        }
    }
    async $getRecentAccelerations(req, res) {
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            if (!config_1.default.MEMPOOL_SERVICES.ACCELERATIONS || ['testnet', 'signet', 'liquidtestnet', 'liquid', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Acceleration data is not available.');
                return;
            }
            res.status(200).send(await AccelerationRepository_1.default.$getAccelerationInfo(null, null, req.params.interval));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get recent accelerations');
        }
    }
    async $getAccelerationTotals(req, res) {
        const { pool, interval } = req.query;
        if ((pool !== undefined && (typeof pool !== 'string' || !POOL_SLUG_REGEX.test(pool))) || (interval !== undefined && typeof interval !== 'string')) {
            (0, api_1.handleError)(req, res, 400, 'Invalid pool or interval');
            return;
        }
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            if (!config_1.default.MEMPOOL_SERVICES.ACCELERATIONS || ['testnet', 'signet', 'liquidtestnet', 'liquid', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Acceleration data is not available.');
                return;
            }
            res.status(200).send(await AccelerationRepository_1.default.$getAccelerationTotals(pool, interval));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get acceleration totals');
        }
    }
    async $getActiveAccelerations(req, res) {
        try {
            res.header('Pragma', 'public');
            res.header('Cache-control', 'public');
            res.setHeader('Expires', new Date(Date.now() + 1000 * 60).toUTCString());
            if (!config_1.default.MEMPOOL_SERVICES.ACCELERATIONS || ['testnet', 'signet', 'liquidtestnet', 'liquid', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                (0, api_1.handleError)(req, res, 400, 'Acceleration data is not available.');
                return;
            }
            res.status(200).send(Object.values(acceleration_1.default.getAccelerations() || {}));
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to get active accelerations');
        }
    }
    async $requestAcceleration(req, res) {
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Cache-control', 'private, no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0');
        res.setHeader('expires', -1);
        if (!TXID_REGEX.test(req.params.txid)) {
            (0, api_1.handleError)(req, res, 400, 'Invalid transaction ID');
            return;
        }
        try {
            acceleration_1.default.accelerationRequested(req.params.txid);
            res.status(200).send();
        }
        catch (e) {
            (0, api_1.handleError)(req, res, 500, 'Failed to request acceleration');
        }
    }
}
exports.default = new MiningRoutes();
