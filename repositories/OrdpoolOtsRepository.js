"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const ordpool_parser_1 = require("ordpool-parser");
const config_1 = __importDefault(require("../config"));
const database_1 = __importDefault(require("../database"));
const ordpool_stats_daily_1 = require("../api/explorer/_ordpool/ordpool-stats-daily");
const logger_1 = __importDefault(require("../logger"));
function toHex(buf) {
    if (!buf)
        return null;
    return buf.toString('hex');
}
function rowToOrdpoolOts(r) {
    return {
        txid: r.txid,
        calendar: r.calendar,
        merkleRoot: toHex(r.merkle_root) ?? '',
        firstSeenAt: r.first_seen_at,
        confirmedAt: r.confirmed_at,
        blockhash: r.blockhash,
        blockheight: r.blockheight,
        blocktime: r.blocktime,
        fee: r.fee,
        feerate: r.feerate,
    };
}
class OrdpoolOtsRepository {
    /**
     * Insert a newly-observed pending OTS commit. Idempotent: re-inserting an
     * existing row is a no-op (we don't downgrade a confirmed row to pending).
     */
    async upsertPending(input) {
        try {
            await database_1.default.query(`INSERT INTO ordpool_stats_ots (txid, calendar, merkle_root)
         VALUES (?, ?, UNHEX(?))
         ON DUPLICATE KEY UPDATE txid = txid`, [input.txid, input.calendar, input.merkleRoot]);
        }
        catch (e) {
            logger_1.default.err('Cannot upsert pending ordpool_stats_ots row. Reason: ' + (e instanceof Error ? e.message : e), 'Ordpool');
            throw e;
        }
    }
    /**
     * Insert a confirmed OTS commit, or upgrade an existing pending row.
     * Idempotent: re-confirming preserves the original `first_seen_at` and
     * `confirmed_at`; only the chain-derived fields refresh.
     */
    async upsertConfirmed(input) {
        try {
            await database_1.default.query(`INSERT INTO ordpool_stats_ots
           (txid, calendar, merkle_root, confirmed_at, blockhash, blockheight, blocktime, fee, feerate)
         VALUES (?, ?, UNHEX(?), NOW(), ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           confirmed_at = COALESCE(confirmed_at, NOW()),
           blockhash = VALUES(blockhash),
           blockheight = VALUES(blockheight),
           blocktime = VALUES(blocktime),
           fee = VALUES(fee),
           feerate = VALUES(feerate)`, [
                input.txid, input.calendar, input.merkleRoot,
                input.blockhash, input.blockheight, input.blocktime, input.fee, input.feerate,
            ]);
        }
        catch (e) {
            logger_1.default.err('Cannot upsert confirmed ordpool_stats_ots row. Reason: ' + (e instanceof Error ? e.message : e), 'Ordpool');
            throw e;
        }
    }
    /**
     * Confirmed rows stored with fee 0, in (blockheight, txid) order, starting
     * after `after` when given. A calendar commit always pays a fee, so 0 is the
     * stand-in the poller once took from a calendar's JSON (catallaxy reports 0;
     * mapping OTSAPI-06). The repair pass rereads these from the transaction and
     * walks on with `after`, so rows it cannot repair never block the rest.
     */
    async getConfirmedZeroFeeRows(limit, after) {
        const [rows] = await database_1.default.query(after
            ? `SELECT blockheight, txid FROM ordpool_stats_ots
            WHERE confirmed_at IS NOT NULL AND fee = 0
              AND (blockheight > ? OR (blockheight = ? AND txid > ?))
            ORDER BY blockheight ASC, txid ASC
            LIMIT ?`
            : `SELECT blockheight, txid FROM ordpool_stats_ots
            WHERE confirmed_at IS NOT NULL AND fee = 0
            ORDER BY blockheight ASC, txid ASC
            LIMIT ?`, after ? [after.blockheight, after.blockheight, after.txid, limit] : [limit]);
        return rows.map(r => ({ blockheight: r.blockheight, txid: r.txid }));
    }
    /**
     * Set the fee a commit paid, read from the transaction. Only a row still at
     * fee 0 is touched, so a concurrent poller write is never overwritten.
     */
    async repairFee(txid, fee, feerate) {
        const [result] = await database_1.default.query(`UPDATE ordpool_stats_ots SET fee = ?, feerate = ? WHERE txid = ? AND fee = 0`, [fee, feerate, txid]);
        return (result?.affectedRows ?? 0) > 0;
    }
    /**
     * Confirmed rows whose block is not in our chain: we know it as stale, or not
     * at all at that height. In txid order, starting after `after` when given.
     */
    async getConfirmedOutsideChain(limit, after = '') {
        const [rows] = await database_1.default.query(`SELECT o.txid, o.blockhash, COALESCE(b.stale, 0) AS stale
         FROM ordpool_stats_ots o
         LEFT JOIN blocks b ON b.hash = o.blockhash
         WHERE o.confirmed_at IS NOT NULL AND o.txid > ?
           AND (b.hash IS NULL OR b.stale = 1 OR b.height <> o.blockheight)
         ORDER BY o.txid ASC
         LIMIT ?`, [after, limit]);
        return rows.map(r => ({ txid: r.txid, blockhash: r.blockhash, stale: Number(r.stale) === 1 }));
    }
    /**
     * Moves a confirmed row from the block `from` to the block its transaction
     * is in, or back to unconfirmed when it is in none. A row that names another
     * block by now is left alone. The daily counts of both blocks' days are built
     * anew in the same transaction, because a day further back is not refreshed
     * any more.
     */
    async moveToBlock(txid, from, block) {
        return database_1.default.$transaction(async (query) => {
            const result = await query(block
                ? `UPDATE ordpool_stats_ots SET blockhash = ?, blockheight = ?, blocktime = ? WHERE txid = ? AND blockhash = ?`
                : `UPDATE ordpool_stats_ots SET confirmed_at = NULL, blockhash = NULL, blockheight = NULL, blocktime = NULL, fee = NULL, feerate = NULL WHERE txid = ? AND blockhash = ?`, block ? [block.blockhash, block.blockheight, block.blocktime, txid, from] : [txid, from]);
            if (result.affectedRows === 0) {
                return false;
            }
            const days = await query(`SELECT DISTINCT DATE_FORMAT(blockTimestamp, '%Y-%m-%d') AS day FROM blocks WHERE hash IN (?, ?) ORDER BY day`, [from, block?.blockhash ?? from]);
            for (const { day } of days) {
                await (0, ordpool_stats_daily_1.rebuildOtsDay)(query, day, (0, ordpool_parser_1.getFirstInscriptionHeight)(config_1.default.MEMPOOL.NETWORK));
            }
            return true;
        });
    }
    async getByTxid(txid) {
        const [rows] = await database_1.default.query(`SELECT txid, calendar, merkle_root, first_seen_at, confirmed_at,
              blockhash, blockheight, blocktime, fee, feerate
         FROM ordpool_stats_ots WHERE txid = ?`, [txid]);
        if (!rows || rows.length === 0)
            return null;
        return rowToOrdpoolOts(rows[0]);
    }
    /**
     * Bulk read every txid in the table. Used to populate the in-memory set on
     * backend boot; never serves user-facing requests.
     */
    async getAllTxids() {
        const [rows] = await database_1.default.query(`SELECT txid FROM ordpool_stats_ots`);
        return rows.map((r) => r.txid);
    }
    /** Per-calendar summary for the /ots/calendars dashboard. */
    async getCalendarStats() {
        const [rows] = await database_1.default.query(`SELECT
         calendar,
         COUNT(*) AS total_commits,
         MAX(blockheight) AS last_blockheight,
         MAX(blocktime)   AS last_blocktime,
         SUM(CASE WHEN confirmed_at IS NULL THEN 1 ELSE 0 END) AS pending_count
       FROM ordpool_stats_ots
       GROUP BY calendar
       ORDER BY total_commits DESC`);
        return rows.map((r) => ({
            calendar: r.calendar,
            totalCommits: Number(r.total_commits),
            lastBlockheight: r.last_blockheight === null ? null : Number(r.last_blockheight),
            lastBlocktime: r.last_blocktime === null ? null : Number(r.last_blocktime),
            pendingCount: Number(r.pending_count),
        }));
    }
    /** Most-recent confirmed commits across all calendars. */
    async getRecent(limit = 50) {
        const [rows] = await database_1.default.query(`SELECT txid, calendar, merkle_root, first_seen_at, confirmed_at,
              blockhash, blockheight, blocktime, fee, feerate
         FROM ordpool_stats_ots
         WHERE confirmed_at IS NOT NULL
         ORDER BY blockheight DESC, blocktime DESC
         LIMIT ?`, [limit]);
        return rows.map(rowToOrdpoolOts);
    }
    /** All commits in a given block. Used by block-page enrichment. */
    async getByBlockheight(blockheight) {
        const [rows] = await database_1.default.query(`SELECT txid, calendar, merkle_root, first_seen_at, confirmed_at,
              blockhash, blockheight, blocktime, fee, feerate
         FROM ordpool_stats_ots WHERE blockheight = ?`, [blockheight]);
        return rows.map(rowToOrdpoolOts);
    }
}
exports.default = new OrdpoolOtsRepository();
