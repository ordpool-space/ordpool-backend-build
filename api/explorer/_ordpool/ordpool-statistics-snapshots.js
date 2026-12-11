"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.eventLoopLine = exports.OrdpoolStatisticsSnapshots = exports.PLAN_BATCH = void 0;
const crypto_1 = require("crypto");
const perf_hooks_1 = require("perf_hooks");
const logger_1 = __importDefault(require("../../../logger"));
const ordpool_statistics_api_1 = __importDefault(require("./ordpool-statistics.api"));
const ordpool_statistics_interface_1 = require("./ordpool-statistics-interface");
const defaultDeps = {
    chartTypes: () => ordpool_statistics_api_1.default.chartTypes(),
    plan: (t, i, a) => ordpool_statistics_api_1.default.planOrdpoolStatistics(t, i, a),
    isReady: (table) => ordpool_statistics_api_1.default.isRollupReady(table),
    query: (sql) => ordpool_statistics_api_1.default.runQuery(sql),
    now: () => Date.now(),
    yieldToLoop: () => new Promise((resolve) => setImmediate(resolve)),
    syncClock: () => perf_hooks_1.performance.now(),
};
/** Plans computed between two hand-backs of the event loop. */
exports.PLAN_BATCH = 50;
class OrdpoolStatisticsSnapshots {
    deps;
    store = new Map();
    running = new Set();
    stats = { rollup: emptyRunStats(), live: emptyRunStats() };
    constructor(deps = defaultDeps) {
        this.deps = deps;
    }
    /** Live charts are recomputed this often, besides on every new block. */
    static LIVE_INTERVAL_MS = 60 * 1000;
    /** The journal line comes this often. */
    static STATS_LOG_INTERVAL_MS = 5 * 60 * 1000;
    /**
     * Warm both kinds once, then refresh live charts every minute and log the
     * run statistics every 5 minutes. The rollup refresher and new blocks call
     * `refresh` themselves (wired in index.ts). The timers do not keep the
     * process alive.
     */
    start() {
        this.refreshLogged('rollup').then(() => this.refreshLogged('live'));
        setInterval(() => { this.refreshLogged('live'); }, OrdpoolStatisticsSnapshots.LIVE_INTERVAL_MS).unref?.();
        setInterval(() => logger_1.default.info(this.statsLine(), 'Ordpool'), OrdpoolStatisticsSnapshots.STATS_LOG_INTERVAL_MS).unref?.();
        startEventLoopLog(OrdpoolStatisticsSnapshots.STATS_LOG_INTERVAL_MS);
    }
    /** `refresh` for a timer or event: an unexpected failure goes to the log. */
    refreshLogged(kind) {
        return this.refresh(kind).then(() => undefined, (e) => logger_1.default.err(`ordpool statistics ${kind} refresh failed: ${e instanceof Error ? e.message : e}`, 'Ordpool'));
    }
    static key(type, interval, aggregation) {
        return `${type}|${interval}|${aggregation}`;
    }
    get(type, interval, aggregation) {
        return this.store.get(OrdpoolStatisticsSnapshots.key(type, interval, aggregation));
    }
    /**
     * Compute every chart of `kind` again. Each distinct SQL runs once per run
     * (several URLs share one query after coarsening). A rollup chart whose
     * table is not ready keeps its last body; a failing query too.
     * Returns false when a run of the same kind was still going (skipped).
     */
    async refresh(kind) {
        if (this.running.has(kind)) {
            this.stats[kind].skipped++;
            return false;
        }
        this.running.add(kind);
        const started = this.deps.now();
        let resumed = this.deps.syncClock();
        let plans = 0;
        // Ends the current synchronous stretch: records its length, hands the loop back.
        const pause = async () => {
            this.stats[kind].longestSyncMs = Math.max(this.stats[kind].longestSyncMs, this.deps.syncClock() - resumed);
            await this.deps.yieldToLoop();
            resumed = this.deps.syncClock();
        };
        try {
            const bodies = new Map();
            const ready = new Map();
            for (const type of this.deps.chartTypes()) {
                for (const interval of ordpool_statistics_interface_1.INTERVALS) {
                    for (const aggregation of ordpool_statistics_interface_1.AGGREGATIONS) {
                        if (plans > 0 && plans % exports.PLAN_BATCH === 0) {
                            await pause();
                        }
                        plans++;
                        const plan = this.deps.plan(type, interval, aggregation);
                        if (plan.kind !== kind) {
                            continue;
                        }
                        if (plan.kind === 'rollup') {
                            if (!ready.has(plan.table)) {
                                ready.set(plan.table, await this.deps.isReady(plan.table));
                            }
                            if (!ready.get(plan.table)) {
                                continue;
                            }
                        }
                        if (!bodies.has(plan.sql)) {
                            await pause();
                            bodies.set(plan.sql, await this.compute(kind, plan.sql));
                        }
                        const snapshot = bodies.get(plan.sql);
                        if (snapshot) {
                            this.store.set(OrdpoolStatisticsSnapshots.key(type, interval, aggregation), snapshot);
                        }
                    }
                }
            }
            return true;
        }
        finally {
            this.stats[kind].longestSyncMs = Math.max(this.stats[kind].longestSyncMs, this.deps.syncClock() - resumed);
            this.stats[kind].runs++;
            this.stats[kind].durationsMs.push(this.deps.now() - started);
            this.running.delete(kind);
        }
    }
    async compute(kind, sql) {
        const asOf = this.deps.now();
        try {
            const body = JSON.stringify(await this.deps.query(sql));
            this.stats[kind].largestBodyBytes = Math.max(this.stats[kind].largestBodyBytes, body.length);
            return { body, etag: `"${(0, crypto_1.createHash)('sha256').update(body).digest('base64url').slice(0, 27)}"`, asOf };
        }
        catch (e) {
            this.stats[kind].failedQueries++;
            logger_1.default.err(`ordpool statistics snapshot query failed: ${e instanceof Error ? e.message : e}`, 'Ordpool');
            return null;
        }
    }
    /** One line for the journal: per kind runs, skipped ticks, failed queries, run duration median and max. Resets the counters. */
    statsLine() {
        const part = (kind) => {
            const s = this.stats[kind];
            const sorted = [...s.durationsMs].sort((a, b) => a - b);
            const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
            const max = sorted.length ? sorted[sorted.length - 1] : 0;
            return `${kind} runs=${s.runs} skipped=${s.skipped} failed queries=${s.failedQueries} median=${median}ms max=${max}ms`
                + ` longest sync=${Math.round(s.longestSyncMs)}ms largest body=${s.largestBodyBytes}B`;
        };
        const line = `ordpool statistics snapshots: ${this.store.size} charts; ${part('rollup')}; ${part('live')}`;
        this.stats = { rollup: emptyRunStats(), live: emptyRunStats() };
        return line;
    }
}
exports.OrdpoolStatisticsSnapshots = OrdpoolStatisticsSnapshots;
function emptyRunStats() {
    return { runs: 0, skipped: 0, failedQueries: 0, durationsMs: [], longestSyncMs: 0, largestBodyBytes: 0 };
}
/** The loop delay (ns, from perf_hooks) and GC pauses (ms) of one log interval, as one journal line. */
function eventLoopLine(delay, gcPausesMs) {
    const ms = (ns) => Math.round(ns / 1e6);
    const gcMax = gcPausesMs.length ? Math.round(Math.max(...gcPausesMs)) : 0;
    const gcTotal = Math.round(gcPausesMs.reduce((a, b) => a + b, 0));
    return `ordpool event loop: delay max=${ms(delay.max)}ms p99=${ms(delay.p99)}ms; gc pauses=${gcPausesMs.length} max=${gcMax}ms total=${gcTotal}ms`;
}
exports.eventLoopLine = eventLoopLine;
/** Logs `eventLoopLine` every `intervalMs`, then resets. The timer does not keep the process alive. */
function startEventLoopLog(intervalMs) {
    const delay = (0, perf_hooks_1.monitorEventLoopDelay)({ resolution: 10 });
    delay.enable();
    let gc = [];
    new perf_hooks_1.PerformanceObserver((list) => { for (const e of list.getEntries()) {
        gc.push(e.duration);
    } }).observe({ entryTypes: ['gc'] });
    setInterval(() => {
        logger_1.default.info(eventLoopLine({ max: delay.max, p99: delay.percentile(99) }, gc), 'Ordpool');
        delay.reset();
        gc = [];
    }, intervalMs).unref?.();
}
exports.default = new OrdpoolStatisticsSnapshots();
