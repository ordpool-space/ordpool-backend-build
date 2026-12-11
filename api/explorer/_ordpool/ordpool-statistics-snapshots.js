"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OrdpoolStatisticsSnapshots = void 0;
const crypto_1 = require("crypto");
const logger_1 = __importDefault(require("../../../logger"));
const ordpool_statistics_api_1 = __importDefault(require("./ordpool-statistics.api"));
const loop_stall_monitor_1 = __importDefault(require("../../_ordpool/loop-stall-monitor"));
const ordpool_statistics_interface_1 = require("./ordpool-statistics-interface");
const defaultDeps = {
    chartTypes: () => ordpool_statistics_api_1.default.chartTypes(),
    plan: (t, i, a) => ordpool_statistics_api_1.default.planOrdpoolStatistics(t, i, a),
    isReady: (table) => ordpool_statistics_api_1.default.isRollupReady(table),
    query: (sql) => ordpool_statistics_api_1.default.runQuery(sql),
    now: () => Date.now(),
};
/** How many queries per kind the journal line names. */
const TOP_QUERIES = 3;
class OrdpoolStatisticsSnapshots {
    deps;
    monitor;
    store = new Map();
    running = new Set();
    stats = { rollup: emptyRunStats(), live: emptyRunStats() };
    constructor(deps = defaultDeps, monitor = loop_stall_monitor_1.default) {
        this.deps = deps;
        this.monitor = monitor;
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
    }
    /** `refresh` for a timer or event: an unexpected failure goes to the log. */
    refreshLogged(kind) {
        return this.monitor.span(`snapshot ${kind} run`, () => this.refresh(kind)).then(() => undefined, (e) => logger_1.default.err(`ordpool statistics ${kind} refresh failed: ${e instanceof Error ? e.message : e}`, 'Ordpool'));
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
        try {
            const bodies = new Map();
            const ready = new Map();
            for (const type of this.deps.chartTypes()) {
                for (const interval of ordpool_statistics_interface_1.INTERVALS) {
                    for (const aggregation of ordpool_statistics_interface_1.AGGREGATIONS) {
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
                            bodies.set(plan.sql, await this.compute(kind, plan.sql, OrdpoolStatisticsSnapshots.key(type, interval, aggregation)));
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
            this.stats[kind].runs++;
            this.stats[kind].durationsMs.push(this.deps.now() - started);
            this.running.delete(kind);
        }
    }
    async compute(kind, sql, chart) {
        const asOf = this.deps.now();
        const span = this.monitor.begin(`snapshot ${kind} ${chart}`);
        try {
            const started = this.monitor.clock();
            const rows = await this.deps.query(sql);
            const fetched = this.monitor.clock();
            const body = JSON.stringify(rows);
            const etag = `"${(0, crypto_1.createHash)('sha256').update(body).digest('base64url').slice(0, 27)}"`;
            const syncMs = this.monitor.clock() - fetched;
            const { blockedMs } = this.monitor.end(span);
            this.record(kind, { chart, dbMs: fetched - started, blockedMs, syncMs, rows: rows.length, bytes: body.length });
            return { body, etag, asOf };
        }
        catch (e) {
            this.monitor.end(span);
            this.stats[kind].failedQueries++;
            logger_1.default.err(`ordpool statistics snapshot query failed: ${e instanceof Error ? e.message : e}`, 'Ordpool');
            return null;
        }
    }
    /** Keeps the TOP_QUERIES queries of a kind that held the loop longest (stall plus synchronous time). */
    record(kind, cost) {
        const held = (c) => c.blockedMs + c.syncMs;
        const list = this.stats[kind].costliest;
        list.push(cost);
        list.sort((a, b) => held(b) - held(a));
        list.length = Math.min(list.length, TOP_QUERIES);
    }
    /** One line for the journal: per kind runs, skipped ticks, failed queries, run duration median and max, the costliest queries. Resets the counters. */
    statsLine() {
        const part = (kind) => {
            const s = this.stats[kind];
            const sorted = [...s.durationsMs].sort((a, b) => a - b);
            const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : 0;
            const max = sorted.length ? sorted[sorted.length - 1] : 0;
            const top = s.costliest.map((c) => `${c.chart} db=${Math.round(c.dbMs)}ms blocked=${Math.round(c.blockedMs)}ms sync=${Math.round(c.syncMs)}ms rows=${c.rows} bytes=${c.bytes}`).join(', ');
            return `${kind} runs=${s.runs} skipped=${s.skipped} failed queries=${s.failedQueries} median=${median}ms max=${max}ms top=[${top}]`;
        };
        const line = `ordpool statistics snapshots: ${this.store.size} charts; ${part('rollup')}; ${part('live')}`;
        this.stats = { rollup: emptyRunStats(), live: emptyRunStats() };
        return line;
    }
}
exports.OrdpoolStatisticsSnapshots = OrdpoolStatisticsSnapshots;
function emptyRunStats() {
    return { runs: 0, skipped: 0, failedQueries: 0, durationsMs: [], costliest: [] };
}
exports.default = new OrdpoolStatisticsSnapshots();
