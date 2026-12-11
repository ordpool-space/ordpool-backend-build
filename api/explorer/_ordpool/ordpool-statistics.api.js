"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const ordpool_parser_1 = require("ordpool-parser");
const config_1 = __importDefault(require("../../../config"));
const database_1 = __importDefault(require("../../../database"));
const logger_1 = __importDefault(require("../../../logger"));
const get_sql_interval_1 = require("./get-sql-interval");
const ordpool_stats_daily_1 = __importStar(require("./ordpool-stats-daily"));
class OrdpoolStatisticsApi {
    /** True for every chart type getOrdpoolStatistics serves; the route refuses anything else from the URL. */
    isChartType(type) {
        return (0, ordpool_stats_daily_1.isChartType)(type);
    }
    /** Every chart type the route serves, in a fixed order: the rollup charts, then the satellite charts. */
    chartTypes() {
        return [...Object.keys(ordpool_stats_daily_1.CHART_METRICS), ...ordpool_stats_daily_1.SATELLITE_ROLLUPS.map((c) => c.chartType)];
    }
    /** Whether a daily rollup table may be read (ordpool-stats-daily.ts `isReady`). */
    isRollupReady(table) {
        return ordpool_stats_daily_1.default.isReady(table);
    }
    /** The rows of one statistics query. */
    async runQuery(sql) {
        const [rows] = await database_1.default.query(sql);
        return rows;
    }
    async getOrdpoolStatistics(type, interval, aggregation) {
        const plan = this.planOrdpoolStatistics(type, interval, aggregation);
        // A rollup that is not ready yet falls back to the live query.
        const sql = plan.kind === 'rollup' && !(await ordpool_stats_daily_1.default.isReady(plan.table)) ? plan.liveSql : plan.sql;
        try {
            const [rows] = await database_1.default.query(sql);
            return rows;
        }
        catch (error) {
            logger_1.default.err(`Error executing ${plan.kind} statistics query: ${error}`, 'Ordpool');
            throw error;
        }
    }
    /**
     * The query that answers a chart: from a daily rollup table (`rollup`, with
     * the live query for a rollup that is not ready) or live over the blocks
     * (`live`). Historical day/week/month/year charts read the pre-aggregated
     * daily rollup (milliseconds) instead of re-scanning every block in the
     * window (~27s); block/hour over a long interval is coarsened to day.
     * Satellite-table charts (atomical-ops, counterparty-messages, ots) get the
     * same treatment; their short block/hour windows stay live.
     */
    planOrdpoolStatistics(type, interval, aggregation) {
        const firstInscriptionHeight = (0, ordpool_parser_1.getFirstInscriptionHeight)(config_1.default.MEMPOOL.NETWORK);
        const effectiveAggregation = this.coarsenAggregation(interval, aggregation);
        const useRollup = effectiveAggregation !== 'block' && effectiveAggregation !== 'hour';
        const satellite = ordpool_stats_daily_1.SATELLITE_ROLLUPS.find((c) => c.chartType === type);
        if (satellite) {
            let liveSql;
            if (type === 'atomical-ops') {
                liveSql = this.satelliteBreakdownSql(firstInscriptionHeight, interval, aggregation, 'ordpool_stats_atomical_op', 'sat.operation', 'operation');
            }
            else if (type === 'counterparty-messages') {
                liveSql = this.satelliteBreakdownSql(firstInscriptionHeight, interval, aggregation, 'ordpool_stats_counterparty', 'sat.message_type', 'messageType');
            }
            else {
                // ordpool_stats_ots only carries confirmed-by-block rows once the poller's
                // confirm step fills in blockhash/blockheight; pending rows (NULL blockhash)
                // are filtered by the INNER JOIN.
                liveSql = this.satelliteTotalSql(firstInscriptionHeight, interval, aggregation, 'ordpool_stats_ots');
            }
            const rollupSql = useRollup ? (0, ordpool_stats_daily_1.getSatelliteRollupRead)(type, interval, effectiveAggregation) : null;
            return rollupSql
                ? { kind: 'rollup', table: satellite.rollupTable, sql: rollupSql, liveSql }
                : { kind: 'live', sql: liveSql };
        }
        const liveSql = `
      SELECT ${(0, ordpool_stats_daily_1.getLiveSelectClause)(type)}
      FROM blocks b
      LEFT JOIN ordpool_stats bos ON b.hash = bos.hash
      WHERE b.stale = 0 AND b.height >= ${firstInscriptionHeight}
        AND ${(0, get_sql_interval_1.windowCondition)(interval, 'b.blockTimestamp', 'NOW()')}
      ${this.getGroupByClause(aggregation)}
      ORDER BY b.blockTimestamp DESC
    `;
        if (!useRollup) {
            return { kind: 'live', sql: liveSql };
        }
        // Read a main (non-satellite) chart from the daily rollup: a GROUP BY over
        // ~700 immutable daily rows, indexed, no temp-table scan over 100k+ blocks.
        const rollupSql = `
      SELECT ${(0, ordpool_stats_daily_1.getRollupSelectClause)(type)}
      FROM ordpool_stats_daily d
      WHERE ${(0, get_sql_interval_1.windowCondition)(interval, 'd.day', 'CURDATE()')}
      ${(0, ordpool_stats_daily_1.rollupGroupBy)(effectiveAggregation)}
      ORDER BY minTime DESC
    `;
        return { kind: 'rollup', table: 'ordpool_stats_daily', sql: rollupSql, liveSql };
    }
    /** block/hour aggregation over a long interval produces thousands of
     *  unreadable points and a slow scan; coarsen to day past a small budget so
     *  those requests serve fast from the rollup instead. */
    coarsenAggregation(interval, aggregation) {
        if (aggregation !== 'block' && aggregation !== 'hour') {
            return aggregation;
        }
        const days = this.intervalToDays(interval);
        if (aggregation === 'block' && days > 2) {
            return 'day';
        }
        if (aggregation === 'hour' && days > 14) {
            return 'day';
        }
        return aggregation;
    }
    intervalToDays(interval) {
        // Since the first inscription: years, past every coarsening budget, so
        // block and hour become day as they do for 1y.
        if (interval === 'all') {
            return Infinity;
        }
        const m = /^(\d+)([hwdmy])$/.exec(interval);
        if (!m) {
            return 0;
        }
        const n = parseInt(m[1], 10);
        switch (m[2]) {
            case 'h': return n / 24;
            case 'd': return n;
            case 'w': return n * 7;
            case 'm': return n * 30;
            case 'y': return n * 365;
            default: return 0;
        }
    }
    /** Single-series total per period from a satellite table (no discriminator
     *  column). Used by the `ots` chart -- one COUNT(*) per period. The
     *  satellite is joined on `sat.blockhash = b.hash`; rows whose blockhash
     *  is NULL (i.e. still pending, not yet confirmed) are filtered by the
     *  INNER JOIN. */
    satelliteTotalSql(firstInscriptionHeight, interval, aggregation, satelliteTable) {
        const groupByTime = this.getGroupByClause(aggregation).replace(/^GROUP BY/, '');
        return `
      SELECT
        MIN(b.height) AS minHeight,
        MAX(b.height) AS maxHeight,
        MIN(UNIX_TIMESTAMP(b.blockTimestamp)) AS minTime,
        MAX(UNIX_TIMESTAMP(b.blockTimestamp)) AS maxTime,
        COUNT(*) AS count
      FROM blocks b
      JOIN ${satelliteTable} sat ON sat.blockhash = b.hash
      WHERE b.stale = 0 AND b.height >= ${firstInscriptionHeight}
        AND ${(0, get_sql_interval_1.windowCondition)(interval, 'b.blockTimestamp', 'NOW()')}
      GROUP BY ${groupByTime}
      ORDER BY b.blockTimestamp DESC
    `;
    }
    /** Per-discriminator breakdown for charts whose data lives in a satellite
     *  table (atomical-ops, counterparty-messages). Each chart has one row per
     *  (period, discriminator) combination: one ECharts series per distinct
     *  discriminator value. Rows are ordered newest period first, then by
     *  discriminator, so the same data always gives the same bytes (and ETag).
     *  Examples:
     *    atomical-ops          → discriminator = sat.operation
     *    counterparty-messages → discriminator = sat.message_type   */
    satelliteBreakdownSql(firstInscriptionHeight, interval, aggregation, satelliteTable, discriminatorCol, discriminatorAlias) {
        // Strip the leading 'GROUP BY' so we can append our discriminator column.
        const groupByTime = this.getGroupByClause(aggregation).replace(/^GROUP BY/, '');
        return `
      SELECT
        MIN(b.height) AS minHeight,
        MAX(b.height) AS maxHeight,
        MIN(UNIX_TIMESTAMP(b.blockTimestamp)) AS minTime,
        MAX(UNIX_TIMESTAMP(b.blockTimestamp)) AS maxTime,
        ${discriminatorCol} AS ${discriminatorAlias},
        COUNT(*) AS count
      FROM blocks b
      JOIN ${satelliteTable} sat ON sat.hash = b.hash
      WHERE b.stale = 0 AND b.height >= ${firstInscriptionHeight}
        AND ${(0, get_sql_interval_1.windowCondition)(interval, 'b.blockTimestamp', 'NOW()')}
      GROUP BY ${groupByTime}, ${discriminatorCol}
      ORDER BY MAX(b.blockTimestamp) DESC, ${discriminatorCol}
    `;
    }
    getGroupByClause(aggregation) {
        switch (aggregation) {
            case 'hour':
                return `GROUP BY YEAR(b.blockTimestamp), MONTH(b.blockTimestamp), DAY(b.blockTimestamp), HOUR(b.blockTimestamp)`;
            case 'day':
                return `GROUP BY YEAR(b.blockTimestamp), MONTH(b.blockTimestamp), DAY(b.blockTimestamp)`;
            case 'week':
                return `GROUP BY YEAR(b.blockTimestamp), WEEK(b.blockTimestamp)`;
            case 'month':
                return `GROUP BY YEAR(b.blockTimestamp), MONTH(b.blockTimestamp)`;
            case 'year':
                return `GROUP BY YEAR(b.blockTimestamp)`;
            default:
                return `GROUP BY b.blockTimestamp`; // Default to block-level aggregation
        }
    }
}
exports.default = new OrdpoolStatisticsApi();
