"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OrdpoolStatsDaily = exports.REFRESH_INTERVAL_MS = exports.findDayDifferences = exports.rebuildOtsDay = exports.rebuildDay = exports.getSatelliteRollupRead = exports.buildSatelliteUpsert = exports.satelliteRollupDdls = exports.SATELLITE_ROLLUPS = exports.rollupGroupBy = exports.getRollupSelectClause = exports.buildUpsertQuery = exports.rollupTableDdl = exports.getLiveSelectClause = exports.isChartType = exports.isRollupChart = exports.CHART_METRICS = void 0;
const ordpool_parser_1 = require("ordpool-parser");
const config_1 = __importDefault(require("../../../config"));
const database_1 = __importDefault(require("../../../database"));
const logger_1 = __importDefault(require("../../../logger"));
const get_sql_interval_1 = require("./get-sql-interval");
const loop_stall_monitor_1 = __importDefault(require("../../_ordpool/loop-stall-monitor"));
/** ordpool_stats columns that are DOUBLE (fee rates); everything else is INT. */
const DOUBLE_COLS = new Set([
    'cat21_avg_fee_rate',
    'cat21_min_fee_rate',
    'cat21_max_fee_rate',
]);
/**
 * The single source of truth for which ordpool_stats columns each (non-satellite)
 * chart reads and how it aggregates them. The live SELECT clause, the rollup
 * table shape, the backfill query and the rollup read query are all generated
 * from this, so they cannot drift.
 */
// Built on a null prototype: the chart type comes from the URL, and on a plain
// object `constructor` or `__proto__` would resolve to Object's members.
exports.CHART_METRICS = Object.assign(Object.create(null), {
    'mints': [
        { alias: 'cat21Mints', col: 'amounts_cat21_mint', agg: 'SUM' },
        { alias: 'inscriptionMints', col: 'amounts_inscription_mint', agg: 'SUM' },
        { alias: 'runeMints', col: 'amounts_rune_mint', agg: 'SUM' },
        { alias: 'brc20Mints', col: 'amounts_brc20_mint', agg: 'SUM' },
        { alias: 'src20Mints', col: 'amounts_src20_mint', agg: 'SUM' },
    ],
    'new-tokens': [
        { alias: 'runeEtchings', col: 'amounts_rune_etch', agg: 'SUM' },
        { alias: 'brc20Deploys', col: 'amounts_brc20_deploy', agg: 'SUM' },
        { alias: 'src20Deploys', col: 'amounts_src20_deploy', agg: 'SUM' },
    ],
    'fees': [
        { alias: 'feesRuneMints', col: 'fees_rune_mints', agg: 'SUM' },
        { alias: 'feesNonUncommonRuneMints', col: 'fees_non_uncommon_rune_mints', agg: 'SUM' },
        { alias: 'feesBrc20Mints', col: 'fees_brc20_mints', agg: 'SUM' },
        { alias: 'feesSrc20Mints', col: 'fees_src20_mints', agg: 'SUM' },
        { alias: 'feesCat21Mints', col: 'fees_cat21_mints', agg: 'SUM' },
        { alias: 'feesAtomicals', col: 'fees_atomicals', agg: 'SUM' },
        { alias: 'feesInscriptionMints', col: 'fees_inscription_mints', agg: 'SUM' },
    ],
    'inscription-sizes': [
        { alias: 'totalEnvelopeSize', col: 'inscriptions_total_envelope_size', agg: 'SUM' },
        { alias: 'totalContentSize', col: 'inscriptions_total_content_size', agg: 'SUM' },
        { alias: 'largestEnvelopeSize', col: 'inscriptions_largest_envelope_size', agg: 'MAX' },
        { alias: 'largestContentSize', col: 'inscriptions_largest_content_size', agg: 'MAX' },
        { alias: 'avgEnvelopeSize', col: 'inscriptions_average_envelope_size', agg: 'AVG' },
        { alias: 'avgContentSize', col: 'inscriptions_average_content_size', agg: 'AVG' },
    ],
    'protocols': [
        { alias: 'counterparty', col: 'amounts_counterparty', agg: 'SUM' },
        { alias: 'stamp', col: 'amounts_stamp', agg: 'SUM' },
        { alias: 'src721', col: 'amounts_src721', agg: 'SUM' },
        { alias: 'src101', col: 'amounts_src101', agg: 'SUM' },
    ],
    'inscription-types': [
        { alias: 'inscriptionImages', col: 'amounts_inscription_image', agg: 'SUM' },
        { alias: 'inscriptionTexts', col: 'amounts_inscription_text', agg: 'SUM' },
        { alias: 'inscriptionJsons', col: 'amounts_inscription_json', agg: 'SUM' },
    ],
    'inscription-type-sizes': [
        { alias: 'imageTotalEnvelopeSize', col: 'inscriptions_image_total_envelope_size', agg: 'SUM' },
        { alias: 'imageTotalContentSize', col: 'inscriptions_image_total_content_size', agg: 'SUM' },
        { alias: 'imageAvgEnvelopeSize', col: 'inscriptions_image_average_envelope_size', agg: 'AVG' },
        { alias: 'imageAvgContentSize', col: 'inscriptions_image_average_content_size', agg: 'AVG' },
        { alias: 'textTotalEnvelopeSize', col: 'inscriptions_text_total_envelope_size', agg: 'SUM' },
        { alias: 'textTotalContentSize', col: 'inscriptions_text_total_content_size', agg: 'SUM' },
        { alias: 'textAvgEnvelopeSize', col: 'inscriptions_text_average_envelope_size', agg: 'AVG' },
        { alias: 'textAvgContentSize', col: 'inscriptions_text_average_content_size', agg: 'AVG' },
        { alias: 'jsonTotalEnvelopeSize', col: 'inscriptions_json_total_envelope_size', agg: 'SUM' },
        { alias: 'jsonTotalContentSize', col: 'inscriptions_json_total_content_size', agg: 'SUM' },
        { alias: 'jsonAvgEnvelopeSize', col: 'inscriptions_json_average_envelope_size', agg: 'AVG' },
        { alias: 'jsonAvgContentSize', col: 'inscriptions_json_average_content_size', agg: 'AVG' },
    ],
    'inscription-type-fees': [
        { alias: 'feesInscriptionImageMints', col: 'fees_inscription_image_mints', agg: 'SUM' },
        { alias: 'feesInscriptionTextMints', col: 'fees_inscription_text_mints', agg: 'SUM' },
        { alias: 'feesInscriptionJsonMints', col: 'fees_inscription_json_mints', agg: 'SUM' },
    ],
    'inscription-compression': [
        { alias: 'brotliCount', col: 'inscriptions_brotli_count', agg: 'SUM' },
        { alias: 'gzipCount', col: 'inscriptions_gzip_count', agg: 'SUM' },
        { alias: 'compressedEnvelopeBytes', col: 'inscriptions_compressed_envelope_bytes', agg: 'SUM' },
    ],
    'cat21-stats': [
        { alias: 'cat21Mints', col: 'amounts_cat21_mint', agg: 'SUM' },
        { alias: 'cat21GenesisCount', col: 'cat21_genesis_count', agg: 'SUM' },
        { alias: 'cat21AvgFeeRate', col: 'cat21_avg_fee_rate', agg: 'AVG' },
        { alias: 'cat21MinFeeRate', col: 'cat21_min_fee_rate', agg: 'MIN' },
        { alias: 'cat21MaxFeeRate', col: 'cat21_max_fee_rate', agg: 'MAX' },
    ],
    'rune-activity': [
        { alias: 'uniqueMints', col: 'runes_unique_mints_count', agg: 'SUM' },
        { alias: 'uniqueMintsNonUncommon', col: 'runes_unique_mints_count_non_uncommon', agg: 'SUM' },
        { alias: 'topMintCount', col: 'runes_top_mint_count', agg: 'MAX' },
        { alias: 'topMintCountNonUncommon', col: 'runes_top_mint_count_non_uncommon', agg: 'MAX' },
    ],
});
/** True for chart types served by the daily rollup (everything except the
 *  satellite-table charts, which have their own tables + read paths). */
function isRollupChart(type) {
    return Object.prototype.hasOwnProperty.call(exports.CHART_METRICS, type);
}
exports.isRollupChart = isRollupChart;
/** True for every chart type the statistics route serves: the rollup charts
 *  and the satellite-table charts. Anything else from the URL is refused. */
function isChartType(type) {
    return isRollupChart(type) || exports.SATELLITE_ROLLUPS.some((c) => c.chartType === type);
}
exports.isChartType = isChartType;
/** The base MIN/MAX height + time columns every chart response carries. */
const BASE_SELECT = `
      MIN(b.height) AS minHeight,
      MAX(b.height) AS maxHeight,
      MIN(UNIX_TIMESTAMP(b.blockTimestamp)) AS minTime,
      MAX(UNIX_TIMESTAMP(b.blockTimestamp)) AS maxTime`;
/**
 * Live SELECT clause (block/hour aggregation + fallback before the rollup is
 * ready): aggregate the ordpool_stats columns directly. Generated from
 * CHART_METRICS so it can never diverge from the rollup path.
 */
function getLiveSelectClause(type) {
    const metrics = exports.CHART_METRICS[type];
    if (!metrics) {
        throw new Error('Invalid chart type: ' + type);
    }
    const cols = metrics.map((m) => `${m.agg}(bos.${m.col}) AS ${m.alias}`);
    return `${BASE_SELECT},\n      ${cols.join(',\n      ')}`;
}
exports.getLiveSelectClause = getLiveSelectClause;
/** Distinct source columns across all rollup charts, each with its agg. A column
 *  always uses the same agg wherever it appears, so keying by column is safe. */
function distinctRollupColumns() {
    const seen = new Map();
    for (const metrics of Object.values(exports.CHART_METRICS)) {
        for (const m of metrics) {
            seen.set(m.col, m.agg);
        }
    }
    return [...seen.entries()].map(([col, agg]) => ({ col, agg }));
}
const sqlType = (col) => (DOUBLE_COLS.has(col) ? 'DOUBLE' : 'BIGINT');
/**
 * CREATE TABLE for the daily rollup. SUM/MAX/MIN columns store the day's
 * aggregate directly; AVG columns store SUM + COUNT so a coarser bucket
 * recomputes `SUM/COUNT` exactly (AVG-of-AVG would be wrong), matching the live
 * query's `AVG(col)` = `SUM(col)/COUNT(col)` over the period.
 */
function rollupTableDdl() {
    const cols = [
        '`day` DATE NOT NULL PRIMARY KEY',
        '`minHeight` INT NULL',
        '`maxHeight` INT NULL',
        '`minTime` BIGINT NULL',
        '`maxTime` BIGINT NULL',
    ];
    for (const { col, agg } of distinctRollupColumns()) {
        if (agg === 'AVG') {
            cols.push(`\`${col}_sum\` ${sqlType(col)} NULL`);
            cols.push(`\`${col}_cnt\` BIGINT NULL`);
        }
        else {
            cols.push(`\`${col}\` ${sqlType(col)} NULL`);
        }
    }
    return `CREATE TABLE IF NOT EXISTS ordpool_stats_daily (\n  ${cols.join(',\n  ')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;
}
exports.rollupTableDdl = rollupTableDdl;
/** Column list (excluding `day`) the backfill INSERT writes / ON DUPLICATE updates. */
function rollupValueColumns() {
    const out = ['minHeight', 'maxHeight', 'minTime', 'maxTime'];
    for (const { col, agg } of distinctRollupColumns()) {
        if (agg === 'AVG') {
            out.push(`${col}_sum`, `${col}_cnt`);
        }
        else {
            out.push(col);
        }
    }
    return out;
}
/**
 * INSERT ... SELECT that (re)computes one row per calendar day from
 * blocks LEFT JOIN ordpool_stats, upserting via ON DUPLICATE KEY UPDATE.
 * `extraWhere` bounds which blocks are read (empty = full backfill).
 */
function buildUpsertQuery(firstInscriptionHeight, extraWhere) {
    const selectCols = [
        'DATE(b.blockTimestamp) AS `day`',
        'MIN(b.height) AS minHeight',
        'MAX(b.height) AS maxHeight',
        'MIN(UNIX_TIMESTAMP(b.blockTimestamp)) AS minTime',
        'MAX(UNIX_TIMESTAMP(b.blockTimestamp)) AS maxTime',
    ];
    for (const { col, agg } of distinctRollupColumns()) {
        if (agg === 'AVG') {
            selectCols.push(`SUM(bos.${col}) AS ${col}_sum`);
            selectCols.push(`COUNT(bos.${col}) AS ${col}_cnt`);
        }
        else {
            selectCols.push(`${agg}(bos.${col}) AS ${col}`);
        }
    }
    const valueCols = rollupValueColumns();
    const updates = valueCols.map((c) => `${c} = VALUES(${c})`).join(',\n    ');
    return `
    INSERT INTO ordpool_stats_daily (\`day\`, ${valueCols.join(', ')})
    SELECT ${selectCols.join(',\n      ')}
    FROM blocks b
    LEFT JOIN ordpool_stats bos ON b.hash = bos.hash
    WHERE b.stale = 0 AND b.height >= ${firstInscriptionHeight}${extraWhere}
    GROUP BY DATE(b.blockTimestamp)
    ON DUPLICATE KEY UPDATE
    ${updates};`;
}
exports.buildUpsertQuery = buildUpsertQuery;
/**
 * SELECT clause reading the rollup: SUM/MAX/MIN roll up directly; AVG becomes
 * `SUM(col_sum)/NULLIF(SUM(col_cnt),0)`. Column names are validated against
 * CHART_METRICS, never interpolated from request input.
 */
function getRollupSelectClause(type) {
    const metrics = exports.CHART_METRICS[type];
    if (!metrics) {
        throw new Error('Invalid chart type: ' + type);
    }
    const base = `
      MIN(d.minHeight) AS minHeight,
      MAX(d.maxHeight) AS maxHeight,
      MIN(d.minTime) AS minTime,
      MAX(d.maxTime) AS maxTime`;
    const cols = metrics.map((m) => {
        if (m.agg === 'AVG') {
            return `SUM(d.${m.col}_sum) / NULLIF(SUM(d.${m.col}_cnt), 0) AS ${m.alias}`;
        }
        return `${m.agg}(d.${m.col}) AS ${m.alias}`;
    });
    return `${base},\n      ${cols.join(',\n      ')}`;
}
exports.getRollupSelectClause = getRollupSelectClause;
/** GROUP BY over the (already tiny) daily rollup for coarser buckets. */
function rollupGroupBy(aggregation) {
    switch (aggregation) {
        case 'week': return 'GROUP BY YEAR(d.day), WEEK(d.day)';
        case 'month': return 'GROUP BY YEAR(d.day), MONTH(d.day)';
        case 'year': return 'GROUP BY YEAR(d.day)';
        case 'day':
        default: return 'GROUP BY d.day';
    }
}
exports.rollupGroupBy = rollupGroupBy;
exports.SATELLITE_ROLLUPS = [
    {
        chartType: 'atomical-ops',
        sourceTable: 'ordpool_stats_atomical_op',
        rollupTable: 'ordpool_stats_atomical_op_daily',
        joinKey: 'sat.hash',
        discriminator: { col: 'operation', dbType: 'VARCHAR(16)', alias: 'operation' },
    },
    {
        chartType: 'counterparty-messages',
        sourceTable: 'ordpool_stats_counterparty',
        rollupTable: 'ordpool_stats_counterparty_daily',
        joinKey: 'sat.hash',
        discriminator: { col: 'message_type', dbType: 'VARCHAR(40)', alias: 'messageType' },
    },
    {
        chartType: 'ots',
        sourceTable: 'ordpool_stats_ots',
        rollupTable: 'ordpool_stats_ots_daily',
        joinKey: 'sat.blockhash',
    },
];
function satelliteRollupDdl(cfg) {
    const cols = ['`day` DATE NOT NULL'];
    if (cfg.discriminator) {
        cols.push(`\`${cfg.discriminator.col}\` ${cfg.discriminator.dbType} NOT NULL`);
    }
    cols.push('`count` BIGINT NULL', '`minHeight` INT NULL', '`maxHeight` INT NULL', '`minTime` BIGINT NULL', '`maxTime` BIGINT NULL');
    cols.push(cfg.discriminator ? `PRIMARY KEY (\`day\`, \`${cfg.discriminator.col}\`)` : 'PRIMARY KEY (`day`)');
    return `CREATE TABLE IF NOT EXISTS ${cfg.rollupTable} (\n  ${cols.join(',\n  ')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;`;
}
function satelliteRollupDdls() {
    return exports.SATELLITE_ROLLUPS.map(satelliteRollupDdl);
}
exports.satelliteRollupDdls = satelliteRollupDdls;
function buildSatelliteUpsert(cfg, firstInscriptionHeight, extraWhere) {
    const insertCols = ['`day`'];
    const selectCols = ['DATE(b.blockTimestamp) AS `day`'];
    const groupBy = ['DATE(b.blockTimestamp)'];
    if (cfg.discriminator) {
        insertCols.push(`\`${cfg.discriminator.col}\``);
        selectCols.push(`sat.${cfg.discriminator.col} AS \`${cfg.discriminator.col}\``);
        groupBy.push(`sat.${cfg.discriminator.col}`);
    }
    insertCols.push('count', 'minHeight', 'maxHeight', 'minTime', 'maxTime');
    selectCols.push('COUNT(*) AS count', 'MIN(b.height) AS minHeight', 'MAX(b.height) AS maxHeight', 'MIN(UNIX_TIMESTAMP(b.blockTimestamp)) AS minTime', 'MAX(UNIX_TIMESTAMP(b.blockTimestamp)) AS maxTime');
    const updates = ['count', 'minHeight', 'maxHeight', 'minTime', 'maxTime'].map((c) => `${c} = VALUES(${c})`).join(', ');
    return `
    INSERT INTO ${cfg.rollupTable} (${insertCols.join(', ')})
    SELECT ${selectCols.join(',\n      ')}
    FROM blocks b
    JOIN ${cfg.sourceTable} sat ON ${cfg.joinKey} = b.hash
    WHERE b.stale = 0 AND b.height >= ${firstInscriptionHeight}${extraWhere}
    GROUP BY ${groupBy.join(', ')}
    ON DUPLICATE KEY UPDATE ${updates};`;
}
exports.buildSatelliteUpsert = buildSatelliteUpsert;
/** Read a satellite chart from its daily rollup (SUM the daily COUNTs), or null
 *  if `chartType` is not a satellite chart. Rows of one period are ordered by
 *  the discriminator, so the same data always gives the same bytes. */
function getSatelliteRollupRead(chartType, interval, aggregation) {
    const cfg = exports.SATELLITE_ROLLUPS.find((c) => c.chartType === chartType);
    if (!cfg) {
        return null;
    }
    const selectCols = [
        'MIN(d.minHeight) AS minHeight',
        'MAX(d.maxHeight) AS maxHeight',
        'MIN(d.minTime) AS minTime',
        'MAX(d.maxTime) AS maxTime',
    ];
    const groupBy = [rollupGroupBy(aggregation).replace(/^GROUP BY /, '')];
    if (cfg.discriminator) {
        selectCols.push(`d.${cfg.discriminator.col} AS ${cfg.discriminator.alias}`);
        groupBy.push(`d.${cfg.discriminator.col}`);
    }
    selectCols.push('SUM(d.count) AS count');
    return `
    SELECT ${selectCols.join(',\n      ')}
    FROM ${cfg.rollupTable} d
    WHERE ${(0, get_sql_interval_1.windowCondition)(interval, 'd.day', 'CURDATE()')}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY minTime DESC${cfg.discriminator ? `, d.${cfg.discriminator.col}` : ''}`;
}
exports.getSatelliteRollupRead = getSatelliteRollupRead;
/** The satellite rollups whose source tables belong to the stats of a block. The calendar commits (`ots`) come from their own poller. */
const BLOCK_SATELLITE_ROLLUPS = exports.SATELLITE_ROLLUPS.flatMap((cfg) => cfg.discriminator ? [{ ...cfg, discriminator: cfg.discriminator }] : []);
/**
 * Builds the rows of one calendar day anew, in the transaction `query` belongs
 * to. The rows go first: an upsert alone would leave a message type or an
 * operation standing that no block of the day has any more.
 */
async function rebuildDay(query, day, firstInscriptionHeight) {
    const ofDay = onDay(day);
    await query('DELETE FROM ordpool_stats_daily WHERE `day` = ?', [day]);
    await query(buildUpsertQuery(firstInscriptionHeight, ofDay));
    for (const cfg of BLOCK_SATELLITE_ROLLUPS) {
        await rebuildSatelliteDay(query, cfg, day, firstInscriptionHeight);
    }
}
exports.rebuildDay = rebuildDay;
/** Builds the calendar commits of one day anew, in the transaction `query` belongs to. */
async function rebuildOtsDay(query, day, firstInscriptionHeight) {
    await rebuildSatelliteDay(query, exports.SATELLITE_ROLLUPS.find((cfg) => cfg.chartType === 'ots'), day, firstInscriptionHeight); // why: the constant above holds it
}
exports.rebuildOtsDay = rebuildOtsDay;
async function rebuildSatelliteDay(query, cfg, day, firstInscriptionHeight) {
    const ofDay = onDay(day);
    await query(`DELETE FROM ${cfg.rollupTable} WHERE \`day\` = ?`, [day]);
    await query(buildSatelliteUpsert(cfg, firstInscriptionHeight, ofDay));
}
/** The condition for the blocks of one day: a range on the column itself, so that only they are read and locked. */
function onDay(day) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        throw new Error(`Not a calendar day: ${day}`);
    }
    return `\n        AND b.blockTimestamp >= '${day}' AND b.blockTimestamp < '${day}' + INTERVAL 1 DAY`;
}
/** One value per period out of the values of its blocks, as MariaDB's aggregate of the same name forms it. */
function aggregate(agg, values) {
    const present = values.filter((v) => v !== null && v !== undefined).map(Number);
    if (!present.length) {
        return null;
    }
    switch (agg) {
        case 'MIN': return present.reduce((a, b) => Math.min(a, b));
        case 'MAX': return present.reduce((a, b) => Math.max(a, b));
        default: return present.reduce((a, b) => a + b, 0);
    }
}
/** Sums of fee rates are added up in another order than MariaDB does, so the last digits may differ. */
const sameNumber = (a, b) => a === b || (a !== null && b !== null && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
/**
 * Compares the rows of one day with its blocks, added up here and not by the
 * query that built them. Returns one line per value that differs.
 */
async function findDayDifferences(query, day, firstInscriptionHeight) {
    const differences = [];
    const compare = (name, stored, counted) => {
        const value = stored === null || stored === undefined ? null : Number(stored);
        if (!sameNumber(value, counted)) {
            differences.push(`${name}: stored ${value}, counted ${counted}`);
        }
    };
    const ofDay = 'b.stale = 0 AND b.height >= ? AND b.blockTimestamp >= ? AND b.blockTimestamp < ? + INTERVAL 1 DAY';
    const params = [firstInscriptionHeight, day, day];
    const blocks = await query(`SELECT bos.*, b.height AS blockHeight FROM blocks b LEFT JOIN ordpool_stats bos ON bos.hash = b.hash WHERE ${ofDay}`, params);
    const [row] = await query('SELECT * FROM ordpool_stats_daily WHERE `day` = ?', [day]);
    if (!row) {
        return blocks.length ? ['ordpool_stats_daily: no row'] : [];
    }
    compare('minHeight', row.minHeight, aggregate('MIN', blocks.map((b) => b.blockHeight)));
    compare('maxHeight', row.maxHeight, aggregate('MAX', blocks.map((b) => b.blockHeight)));
    for (const { col, agg } of distinctRollupColumns()) {
        const values = blocks.map((b) => b[col]);
        if (agg === 'AVG') {
            compare(`${col}_sum`, row[`${col}_sum`], aggregate('SUM', values));
            compare(`${col}_cnt`, row[`${col}_cnt`], values.filter((v) => v !== null).length);
        }
        else {
            compare(col, row[col], aggregate(agg, values));
        }
    }
    for (const cfg of BLOCK_SATELLITE_ROLLUPS) {
        const kind = cfg.discriminator.col;
        const entries = await query(`SELECT sat.${kind} AS kind FROM ${cfg.sourceTable} sat JOIN blocks b ON ${cfg.joinKey} = b.hash WHERE ${ofDay}`, params);
        const counted = new Map();
        for (const { kind: k } of entries) {
            counted.set(k, (counted.get(k) ?? 0) + 1);
        }
        const stored = await query(`SELECT ${kind} AS kind, count FROM ${cfg.rollupTable} WHERE \`day\` = ?`, [day]);
        const storedCounts = new Map(stored.map((r) => [r.kind, r.count]));
        for (const k of new Set([...counted.keys(), ...storedCounts.keys()])) {
            compare(`${cfg.rollupTable} ${k}`, storedCounts.get(k), counted.get(k) ?? null);
        }
    }
    return differences;
}
exports.findDayDifferences = findDayDifferences;
exports.REFRESH_INTERVAL_MS = 3 * 60 * 1000;
/** Recompute this many trailing days each tick: today's bucket always moves,
 *  and a small window absorbs late-arriving reorged/re-indexed blocks. */
const REFRESH_TRAILING_DAYS = 3;
class OrdpoolStatsDaily {
    now;
    timer = null;
    running = false;
    inFlight = false;
    /** Tables whose full backfill is complete. */
    backfilled = new Set();
    /** When each table's last refresh (backfill or trailing days) succeeded. */
    refreshedAt = new Map();
    /** Tables whose rows were looked for at their first read after boot. */
    probed = new Set();
    /** When this process started: the reference for a table not yet refreshed. */
    bootAt;
    /** Called after every refresh of all rollups that succeeded. */
    refreshedListeners = [];
    constructor(now = Date.now) {
        this.now = now;
        this.bootAt = now();
    }
    start() {
        if (this.running)
            return;
        this.running = true;
        this.refreshAll().catch((e) => logger_1.default.err('ordpool daily rollup first tick failed: ' + errMsg(e), 'Ordpool'));
        this.timer = setInterval(() => {
            loop_stall_monitor_1.default.span('ordpoolStatsDaily.refreshAll', () => this.refreshAll())
                .catch((e) => logger_1.default.err('ordpool daily rollup tick failed: ' + errMsg(e), 'Ordpool'));
        }, exports.REFRESH_INTERVAL_MS);
    }
    stop() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
        this.running = false;
    }
    /** Run `fn` after every refresh of all rollups that succeeded. */
    onRefreshed(fn) {
        this.refreshedListeners.push(fn);
    }
    /** One refresh of every rollup, the main table first. */
    async refreshAll() {
        if (this.inFlight)
            return;
        this.inFlight = true;
        try {
            const first = (0, ordpool_parser_1.getFirstInscriptionHeight)(config_1.default.MEMPOOL.NETWORK);
            await this.refreshTable('ordpool_stats_daily', (f, w) => buildUpsertQuery(f, w), first);
            for (const cfg of exports.SATELLITE_ROLLUPS) {
                await this.refreshTable(cfg.rollupTable, (f, w) => buildSatelliteUpsert(cfg, f, w), first);
            }
        }
        finally {
            this.inFlight = false;
        }
        for (const fn of this.refreshedListeners) {
            fn();
        }
    }
    /** Full backfill the first time a table is empty, else refresh the trailing
     *  days: today's bucket always moves and a small window absorbs re-indexed blocks. */
    async refreshTable(table, build, first) {
        if (await this.isEmpty(table)) {
            this.backfilled.delete(table);
            logger_1.default.info(`ordpool daily rollup ${table} empty -> full backfill`, 'Ordpool');
            await database_1.default.query({ sql: build(first, ''), timeout: 3600_000 });
            logger_1.default.notice(`ordpool daily rollup ${table} backfill complete`, 'Ordpool');
        }
        else {
            const extraWhere = `\n        AND b.blockTimestamp >= DATE_SUB(CURDATE(), INTERVAL ${REFRESH_TRAILING_DAYS} DAY)`;
            await database_1.default.query({ sql: build(first, extraWhere), timeout: 600_000 });
        }
        // The backfill is one INSERT ... SELECT, which InnoDB applies whole or not
        // at all: a table that has rows holds a complete backfill, whether this
        // process wrote it or an earlier one did.
        this.backfilled.add(table);
        this.refreshedAt.set(table, this.now());
    }
    async isEmpty(table) {
        const [rows] = await database_1.default.query(`SELECT COUNT(*) AS c FROM ${table};`);
        return (rows[0]?.c ?? 0) === 0;
    }
    /**
     * A rollup is trustworthy for reads once its full backfill is complete AND
     * its last refresh is recent (within two refresh intervals). Otherwise the
     * API falls back to the live query. Readiness comes from the refresh, not
     * from the data: a chart with sparse activity (atomicals, some days without
     * a single operation) has no row for recent days and is still current.
     *
     * Right after a restart no refresh has run yet, and the live queries cost up
     * to ~20 s each, just when a database restart has pulled the backend along.
     * A table that has rows holds a complete backfill (one atomic INSERT ...
     * SELECT) whose data is as fresh as before the restart, so it counts as
     * refreshed at boot: it is read until two intervals after boot, by which
     * time the first refresh has to have run.
     */
    async isReady(table = 'ordpool_stats_daily') {
        if (!this.probed.has(table) && !this.refreshedAt.has(table)) {
            try {
                if (!(await this.isEmpty(table)))
                    this.backfilled.add(table);
                this.probed.add(table);
            }
            catch {
                return false;
            }
        }
        const since = this.refreshedAt.get(table) ?? this.bootAt;
        return this.backfilled.has(table)
            && this.now() - since <= 2 * exports.REFRESH_INTERVAL_MS;
    }
}
exports.OrdpoolStatsDaily = OrdpoolStatsDaily;
function errMsg(e) {
    return e instanceof Error ? e.message : String(e);
}
exports.default = new OrdpoolStatsDaily();
