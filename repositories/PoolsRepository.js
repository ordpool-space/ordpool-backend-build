"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.POOLS_STATS_INTERVALS = void 0;
const common_1 = require("../api/common");
const pools_parser_1 = __importDefault(require("../api/pools-parser"));
const config_1 = __importDefault(require("../config"));
const database_1 = __importDefault(require("../database"));
const logger_1 = __importDefault(require("../logger"));
// Intervals the pools stats cache is built for. 'all' has no time filter; the rest resolve via Common.getSqlInterval
exports.POOLS_STATS_INTERVALS = ['24h', '3d', '1w', '1m', '3m', '6m', '1y', '2y', '3y', '4y', 'all'];
class PoolsRepository {
    /**
     * Get all pools tagging info
     * @asyncUnsafe
     */
    async $getPools(connection) {
        const [rows] = await database_1.default.query('SELECT id, unique_id as uniqueId, name, addresses, regexes, slug FROM pools', undefined, 'debug', connection);
        return rows;
    }
    /**
     * Get unknown pool tagging info
     * @asyncUnsafe
     */
    async $getUnknownPool() {
        let [rows] = await database_1.default.query('SELECT id, unique_id as uniqueId, name, slug FROM pools where name = "Unknown"');
        if (rows && rows.length === 0 && config_1.default.DATABASE.ENABLED) {
            await pools_parser_1.default.$insertUnknownPool();
            [rows] = await database_1.default.query('SELECT id, unique_id as uniqueId, name, slug FROM pools where name = "Unknown"');
        }
        return rows[0];
    }
    /**
     * Get basic pool info and block count
     * @asyncSafe
     */
    async $getPoolsInfo(interval = null) {
        interval = common_1.Common.getSqlInterval(interval);
        // HACK: START Ordpool -- force the blockTimestamp index for time-windowed queries.
        // For a bounded interval the optimizer otherwise drives the join off the
        // pool_id index and scans every block per pool (~654k rows, ~79s cold),
        // even though a 1-month window is only ~4.5k rows. ANALYZE does not change
        // its mind, so we point it at the selective range index (drops /1m from
        // ~79s to ~0.7s). Omitted for the all-time path (interval null), where a
        // full scan is unavoidable anyway and the range index would only slow it.
        const forceIndex = interval ? ' FORCE INDEX (blockTimestamp)' : '';
        // HACK: END Ordpool
        let query = `
      SELECT
        COUNT(blocks.height) As blockCount,
          COUNT(CASE WHEN blocks.tx_count = 1 THEN 1 END) AS emptyBlocks,
          pool_id AS poolId,
          pools.name AS name,
          pools.link AS link,
          slug,
          AVG(blocks_audits.match_rate) AS avgMatchRate,
          AVG((CAST(blocks.fees as SIGNED) - CAST(blocks_audits.expected_fees as SIGNED)) / NULLIF(CAST(blocks_audits.expected_fees as SIGNED), 0)) AS avgFeeDelta,
          unique_id as poolUniqueId
      FROM blocks${forceIndex}
      JOIN pools on pools.id = pool_id
      LEFT JOIN blocks_audits ON blocks_audits.hash = blocks.hash
      WHERE blocks.stale = 0
    `;
        if (interval) {
            query += ` AND blocks.blockTimestamp BETWEEN DATE_SUB(NOW(), INTERVAL ${interval}) AND NOW()`;
        }
        query += ` GROUP BY pool_id
      ORDER BY COUNT(blocks.height) DESC`;
        try {
            const [rows] = await database_1.default.query(query);
            return rows;
        }
        catch (e) {
            logger_1.default.err(`Cannot generate pools stats. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /** @asyncUnsafe */
    async $getPoolsInfoPerInterval() {
        const feeDelta = `(CAST(blocks.fees as SIGNED) - CAST(blocks_audits.expected_fees as SIGNED)) / NULLIF(CAST(blocks_audits.expected_fees as SIGNED), 0)`;
        const columns = exports.POOLS_STATS_INTERVALS.map((label) => {
            const sql = common_1.Common.getSqlInterval(label);
            const inWindow = sql ? `blocks.blockTimestamp BETWEEN DATE_SUB(NOW(), INTERVAL ${sql}) AND NOW()` : '1';
            return `
        COUNT(CASE WHEN ${inWindow} THEN blocks.height END) AS \`blockCount_${label}\`,
        COUNT(CASE WHEN ${inWindow} AND blocks.tx_count = 1 THEN 1 END) AS \`emptyBlocks_${label}\`,
        AVG(CASE WHEN ${inWindow} THEN blocks_audits.match_rate END) AS \`avgMatchRate_${label}\`,
        AVG(CASE WHEN ${inWindow} THEN ${feeDelta} END) AS \`avgFeeDelta_${label}\``;
        }).join(',');
        const query = `SELECT
        pool_id AS poolId,
        pools.name AS name,
        pools.link AS link,
        pools.slug AS slug,
        pools.unique_id AS poolUniqueId,
        ${columns}
      FROM blocks
      JOIN pools on pools.id = pool_id
      LEFT JOIN blocks_audits ON blocks_audits.hash = blocks.hash
      WHERE blocks.stale = 0
      GROUP BY pool_id`;
        try {
            const [rows] = await database_1.default.query(query);
            // every interval needs an array even with no rows, or callers iterate undefined
            const result = {};
            for (const label of exports.POOLS_STATS_INTERVALS) {
                result[label] = [];
            }
            for (const row of rows) {
                for (const label of exports.POOLS_STATS_INTERVALS) {
                    const blockCount = row[`blockCount_${label}`];
                    if (blockCount > 0) {
                        result[label].push({
                            poolId: row.poolId,
                            name: row.name,
                            link: row.link,
                            slug: row.slug,
                            poolUniqueId: row.poolUniqueId,
                            blockCount: blockCount,
                            emptyBlocks: row[`emptyBlocks_${label}`],
                            avgMatchRate: row[`avgMatchRate_${label}`],
                            avgFeeDelta: row[`avgFeeDelta_${label}`],
                        });
                    }
                }
            }
            // rank is assigned from this order, and unique_id breaks ties so it stays stable across rebuilds
            for (const pools of Object.values(result)) {
                pools.sort((a, b) => b.blockCount - a.blockCount || a.poolUniqueId - b.poolUniqueId);
            }
            return result;
        }
        catch (e) {
            logger_1.default.err(`Cannot generate pools stats per interval. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Get basic pool info and block count between two timestamp
     * @asyncSafe
     */
    async $getPoolsInfoBetween(from, to) {
        const query = `SELECT COUNT(height) as blockCount, pools.id as poolId, pools.name as poolName
      FROM pools
      LEFT JOIN blocks on pools.id = blocks.pool_id AND blocks.blockTimestamp BETWEEN FROM_UNIXTIME(?) AND FROM_UNIXTIME(?)
      WHERE blocks.stale = 0
      GROUP BY pools.id`;
        try {
            const [rows] = await database_1.default.query(query, [from, to]);
            return rows;
        }
        catch (e) {
            logger_1.default.err('Cannot generate pools blocks count. Reason: ' + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Get a mining pool info
     * @asyncSafe
     */
    async $getPool(slug, parse = true) {
        const query = `
      SELECT *
      FROM pools
      WHERE pools.slug = ?`;
        try {
            const [rows] = await database_1.default.query(query, [slug]);
            if (rows.length < 1) {
                return null;
            }
            if (parse) {
                rows[0].regexes = JSON.parse(rows[0].regexes);
            }
            if (['testnet', 'signet', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                rows[0].addresses = []; // pools-v2.json only contains mainnet addresses
            }
            else if (parse) {
                rows[0].addresses = JSON.parse(rows[0].addresses);
            }
            return rows[0];
        }
        catch (e) {
            logger_1.default.err('Cannot get pool from db. Reason: ' + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Get a mining pool info by its unique id
     * @asyncSafe
     */
    async $getPoolByUniqueId(id, parse = true) {
        const query = `
      SELECT *
      FROM pools
      WHERE pools.unique_id = ?`;
        try {
            const [rows] = await database_1.default.query(query, [id]);
            if (rows.length < 1) {
                return null;
            }
            if (parse) {
                rows[0].regexes = JSON.parse(rows[0].regexes);
            }
            if (['testnet', 'signet', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK)) {
                rows[0].addresses = []; // pools.json only contains mainnet addresses
            }
            else if (parse) {
                rows[0].addresses = JSON.parse(rows[0].addresses);
            }
            return rows[0];
        }
        catch (e) {
            logger_1.default.err('Cannot get pool from db. Reason: ' + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Insert a new mining pool in the database
     *
     * @param pool
     * @asyncUnsafe
     */
    async $insertNewMiningPool(pool, slug, connection) {
        try {
            await database_1.default.query(`
        INSERT INTO pools
        SET name = ?, link = ?, addresses = ?, regexes = ?, slug = ?, unique_id = ?`, [pool.name, pool.link, JSON.stringify(pool.addresses), JSON.stringify(pool.regexes), slug, pool.id], 'debug', connection);
        }
        catch (e) {
            logger_1.default.err(`Cannot insert new mining pool into db. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Rename an existing mining pool
     *
     * @param dbId
     * @param newSlug
     * @param newName
     * @asyncUnsafe
     */
    async $renameMiningPool(dbId, newSlug, newName, connection) {
        try {
            await database_1.default.query(`
        UPDATE pools
        SET slug = ?, name = ?
        WHERE id = ?`, [newSlug, newName, dbId], 'debug', connection);
        }
        catch (e) {
            logger_1.default.err(`Cannot rename mining pool id ${dbId}. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Update an exisiting mining pool link
     *
     * @param dbId
     * @param newLink
     * @asyncUnsafe
     */
    async $updateMiningPoolLink(dbId, newLink, connection) {
        try {
            await database_1.default.query(`
        UPDATE pools
        SET link = ?
        WHERE id = ?`, [newLink, dbId], 'debug', connection);
        }
        catch (e) {
            logger_1.default.err(`Cannot update link for mining pool id ${dbId}. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    /**
     * Update an existing mining pool addresses or coinbase tags
     *
     * @param dbId
     * @param addresses
     * @param regexes
     * @asyncUnsafe
     */
    async $updateMiningPoolTags(dbId, addresses, regexes, connection) {
        try {
            await database_1.default.query(`
        UPDATE pools
        SET addresses = ?, regexes = ?
        WHERE id = ?`, [JSON.stringify(addresses), JSON.stringify(regexes), dbId], 'debug', connection);
        }
        catch (e) {
            logger_1.default.err(`Cannot update mining pool id ${dbId}. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
}
exports.default = new PoolsRepository();
