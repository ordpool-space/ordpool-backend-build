"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.TARGET_FLAG_VALUES_VERSION = exports.INTERVAL_PRESETS = exports.INDEXING_PRESETS = void 0;
const database_1 = __importDefault(require("../database"));
const logger_1 = __importDefault(require("../logger"));
const mempool_interfaces_1 = require("../mempool.interfaces");
exports.INDEXING_PRESETS = [
    { name: 'per block', bucketSize: 1, retentionSpan: 144 },
    { name: 'per week', bucketSize: 1008, retentionSpan: -1 },
    { name: 'per month', bucketSize: 4032, retentionSpan: -1 }, // all
];
exports.INTERVAL_PRESETS = {
    '24h': { retentionSpan: 144, bucketSizes: [1] },
    '6m': { retentionSpan: 24192, bucketSizes: [1008, 4032] },
    '1y': { retentionSpan: 48384, bucketSizes: [1008, 4032] },
    '2y': { retentionSpan: 96768, bucketSizes: [1008, 4032] },
    '3y': { retentionSpan: 145152, bucketSizes: [1008, 4032] },
    'all': { retentionSpan: -1, bucketSizes: [1008, 4032] },
};
exports.TARGET_FLAG_VALUES_VERSION = 1;
class FlagValuesRepository {
    /**
     * Get the latest indexed day from the database
     *
     * @asyncSafe */
    async $getTipAndTailIndexedByBucketSize(bucketSize) {
        try {
            const [rows] = await database_1.default.query(`SELECT (MAX(start_height) + ?) as tip, MIN(start_height) as tail FROM flag_values WHERE bucket_size = ?`, [bucketSize, bucketSize.toString()]);
            if (rows !== null && rows.length > 0 && rows[0].tip !== null && rows[0].tail !== null) {
                return rows[0];
            }
        }
        catch (e) {
            logger_1.default.err(`Cannot get tip and tail indexed from flag_values. Reason: ` + (e instanceof Error ? e.message : e));
        }
        return null;
    }
    /**
     * Get the version (min version across rows) of buckets already indexed between heights by bucketSize
     *
     * @asyncSafe */
    async $getIndexedStartHeights(bucketSize, startHeight, latestHeight) {
        const versions = new Map();
        try {
            const [rows] = await database_1.default.query(`SELECT start_height, MIN(version) as version FROM flag_values WHERE bucket_size = ? AND start_height <= ? AND start_height >= ? GROUP BY start_height`, [bucketSize.toString(), startHeight, latestHeight]);
            for (const row of rows) {
                versions.set(Number(row.start_height), Number(row.version));
            }
        }
        catch (e) {
            logger_1.default.err(`Cannot get indexed start heights from flag_values. Reason: ` + (e instanceof Error ? e.message : e));
        }
        return versions;
    }
    async $saveBatchFlagValues(bucketSize, startHeight, dataPerFlag, avgTimestamp, version = exports.TARGET_FLAG_VALUES_VERSION) {
        const { query, params } = this.getInsertQueryAndParams(bucketSize, startHeight, dataPerFlag, avgTimestamp, version);
        try {
            await database_1.default.query(query, [params]);
        }
        catch (e) {
            logger_1.default.debug(`Cannot save flag batched values. Reason: ${e instanceof Error ? e.message : e}`);
            throw e;
        }
    }
    async $queryTxCountBasedOnMask(mask, bucketSize, op, startHeight) {
        let flagPredicate = '';
        let params = [];
        switch (op) {
            case 'and':
                {
                    flagPredicate = 'AND (flag_value & ?) = ?';
                    params = [bucketSize.toString(), startHeight, mask, mask];
                }
                break;
            case 'or':
                {
                    flagPredicate = 'AND (flag_value & ?) > 0';
                    params = [bucketSize.toString(), startHeight, mask];
                }
                break;
            case 'nor':
                {
                    flagPredicate = 'AND (flag_value & ?) = 0';
                    params = [bucketSize.toString(), startHeight, mask];
                }
                break;
            case undefined: { // op not passed, no boolean operations
                params = [bucketSize.toString(), startHeight];
                break;
            }
            default: throw new Error(`Invalid op '${op}', expected 'and' | 'or' | 'nor' | undefined`);
        }
        try {
            const [rows] = await database_1.default.query(`
        SELECT bucket_size as bucketSize, start_height as startHeight, UNIX_TIMESTAMP(avg_timestamp) as avgTimestamp,
          SUM(tx_count) as txCount, SUM(vsize_total) as vSizeTotal
        FROM flag_values
        WHERE bucket_size = ? AND start_height >= ? ${flagPredicate}
        GROUP BY start_height ORDER BY start_height DESC
        `, params);
            if (rows !== null && rows.length > 0) {
                return rows;
            }
        }
        catch (e) {
            logger_1.default.debug(`Cannot get tx counts. Reason: ${e instanceof Error ? e.message : e}`);
        }
        return [];
    }
    /** @asyncSafe */
    async $deleteFlagValuesBelowHeight(height, bucketSize) {
        try {
            await database_1.default.query(`DELETE FROM flag_values WHERE start_height < ? AND bucket_size = ?`, [height, bucketSize.toString()]);
        }
        catch (e) {
            logger_1.default.err(`Cannot delete flag values below block #${height}. Reason: ` + (e instanceof Error ? e.message : e));
        }
    }
    /** @asyncSafe */
    async $deleteFlagValuesFromHeight(height, bucketSize) {
        try {
            const bucketSizes = bucketSize !== undefined ? [bucketSize] : exports.INDEXING_PRESETS.map((preset) => preset.bucketSize);
            for (const size of bucketSizes) {
                const startHeight = Math.floor(height / size) * size;
                await database_1.default.query(`DELETE FROM flag_values WHERE start_height >= ? AND bucket_size = ?`, [startHeight, size.toString()]);
            }
        }
        catch (e) {
            logger_1.default.err(`Cannot delete flag values above ${height}. Reason: ` + (e instanceof Error ? e.message : e));
        }
    }
    async $getTotalBlocksIndexedByBucketSize(bucketSize) {
        try {
            const [rows] = await database_1.default.query(`SELECT (count(distinct start_height) * ?) as total FROM flag_values WHERE bucket_size = ?`, [bucketSize, bucketSize.toString()]);
            if (rows !== null && rows.length > 0) {
                return rows[0].total;
            }
        }
        catch (e) {
            logger_1.default.err(`Cannot get total blocks indexed in flag_values. Reason: ` + (e instanceof Error ? e.message : e));
        }
        return null;
    }
    /** @asyncSafe */
    async $getIndexedAccCountsPerStartHeight(bucketSize) {
        try {
            const accFlag = mempool_interfaces_1.TransactionFlags.acceleration;
            const [rows] = await database_1.default.query(`
        SELECT start_height AS startHeight,
        SUM(tx_count) AS txCount FROM flag_values 
        WHERE bucket_size = ? AND (flag_value & ?) = ? 
        GROUP BY start_height 
        ORDER BY start_height`, [bucketSize.toString(), accFlag, accFlag]);
            if (Array.isArray(rows) && rows.length > 0) {
                const obj = {};
                rows.forEach((row) => {
                    obj[row.startHeight] = Number(row.txCount);
                });
                return obj;
            }
            else {
                return {};
            }
        }
        catch (e) {
            logger_1.default.err(`Failed to get indexed txs with acceleration flags. Reason: ` + (e instanceof Error ? e.message : e));
        }
    }
    /** @asyncUnsafe */
    async $updateFlagValues(bucketSize, startHeight, dataPerFlag, avgTimestamp, version = exports.TARGET_FLAG_VALUES_VERSION) {
        const { query, params } = this.getInsertQueryAndParams(bucketSize, startHeight, dataPerFlag, avgTimestamp, version);
        try {
            await database_1.default.$atomicQuery([
                {
                    query: 'DELETE FROM flag_values WHERE bucket_size = ? AND start_height = ?',
                    params: [bucketSize.toString(), startHeight]
                },
                {
                    query: query,
                    params: [params]
                }
            ]);
        }
        catch (e) {
            logger_1.default.err(`Failed to update flag values in bucket #${startHeight}. Reason: ` + (e instanceof Error ? e.message : e));
            throw e;
        }
    }
    getInsertQueryAndParams(bucketSize, startHeight, dataPerFlag, avgTimestamp, version = exports.TARGET_FLAG_VALUES_VERSION) {
        const query = `INSERT INTO flag_values (bucket_size, start_height, avg_timestamp, flag_value, tx_count, vsize_total, version) 
                  VALUES ?
                  ON DUPLICATE KEY UPDATE
                  avg_timestamp = VALUES(avg_timestamp),
                  tx_count = VALUES(tx_count),
                  vsize_total = VALUES(vsize_total),
                  version = VALUES(version)`;
        const params = [];
        const distinctFlags = Object.keys(dataPerFlag);
        const avgDate = new Date(Math.round(avgTimestamp) * 1000);
        for (const flag of distinctFlags) {
            params.push([bucketSize.toString(), startHeight, avgDate, BigInt(flag), dataPerFlag[flag].txCount, dataPerFlag[flag].vSizeTotal, version]);
        }
        return { query, params };
    }
}
exports.default = new FlagValuesRepository();
