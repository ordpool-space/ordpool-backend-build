"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.KNOWN_CALENDARS = void 0;
const logger_1 = __importDefault(require("../logger"));
const OrdpoolOtsRepository_1 = __importDefault(require("../repositories/OrdpoolOtsRepository"));
const ordpool_ots_txid_set_1 = __importDefault(require("./ordpool-ots-txid-set"));
const ordpool_ots_user_agent_1 = require("./ordpool-ots-user-agent");
const ots_calendars_config_1 = require("./explorer/_ordpool/ots-calendars-config");
const ordpool_fetch_1 = require("./ordpool-fetch");
const esplora_fetch_1 = require("./_ordpool/esplora-fetch");
const config_1 = __importDefault(require("../config"));
const ordpool_ots_backfill_1 = require("./ordpool-ots-backfill");
function withTrailingSlash(c) {
    return { nickname: c.nickname, url: c.url.endsWith('/') ? c.url : c.url + '/' };
}
function knownCalendars() {
    return (0, ots_calendars_config_1.getOtsCalendars)().map(withTrailingSlash);
}
/**
 * Backwards-compatible export so tests / callers can do
 *   `KNOWN_CALENDARS.find(c => c.nickname === 'alice')`.
 * Computed lazily on every property access; safe even before fs/JSON load
 * completes.
 */
exports.KNOWN_CALENDARS = new Proxy([], {
    get(_target, prop) {
        const arr = knownCalendars();
        const v = arr[prop];
        return typeof v === 'function' ? v.bind(arr) : v;
    },
});
/**
 * Default poll cadence. Calendars aggregate and commit on a far slower rhythm
 * than this, and they are unpaid third parties, so a tighter loop mostly buys
 * request volume: four calendars at one minute is ~5.7k requests/day each.
 *
 * The cost of the slower cadence is bounded. Confirmed commitments stay in the
 * calendar's confirmed batch and are picked up whenever we next look, so
 * nothing durable is missed. What can slip past is an unconfirmed commitment
 * that is RBF-replaced between two polls: the calendar exposes only the latest
 * via `most_recent_tx`, so an intermediate version is flagged only if a poll
 * lands while it is current. Those versions never confirm, so the loss is a
 * transient mempool flag, not on-chain data.
 */
const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12 * 1000;
/**
 * Rows the fee repair rereads per tick. Each costs one electrs lookup over the
 * local socket; once no row is left at fee 0 the pass is a single empty query.
 */
const FEE_REPAIR_BATCH = 50;
class OrdpoolOtsPoller {
    timer = null;
    running = false;
    intervalMs = DEFAULT_INTERVAL_MS;
    inFlight = false; // de-overlap if a poll runs long
    // Calendar requests go out over the network, electrs requests over its
    // unix socket when one is configured (`esplora-fetch.ts`).
    fetchImpl = (...args) => (0, esplora_fetch_1.esploraFetch)(...args);
    /** Where the fee repair continues; null starts again at the oldest row. */
    repairCursor = null;
    /** Test-only: swap in a deterministic fetch. */
    setFetch(impl) {
        this.fetchImpl = impl;
    }
    /** Start the periodic polling loop. Idempotent: calling twice is a no-op. */
    start(intervalMs = DEFAULT_INTERVAL_MS) {
        if (this.running)
            return;
        this.intervalMs = intervalMs;
        this.running = true;
        logger_1.default.info(`OTS poller starting; interval=${this.intervalMs}ms; calendars=${exports.KNOWN_CALENDARS.length}`, 'Ordpool');
        // First poll immediately so we don't wait an interval on cold start.
        this.tick().catch(e => logger_1.default.err('OTS poll tick failed: ' + (e instanceof Error ? e.message : e), 'Ordpool'));
        this.timer = setInterval(() => {
            this.tick().catch(e => logger_1.default.err('OTS poll tick failed: ' + (e instanceof Error ? e.message : e), 'Ordpool'));
        }, this.intervalMs);
    }
    stop() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
        this.running = false;
    }
    /** One poll across every calendar. Returns per-calendar stats. */
    async tick() {
        if (this.inFlight)
            return [];
        this.inFlight = true;
        try {
            const out = [];
            for (const cal of exports.KNOWN_CALENDARS) {
                out.push(await this.pollOne(cal));
            }
            // One unreachable calendar is routine: they are independent operators
            // and the set is redundant on purpose, so the others still hydrate the
            // txid set. Losing every calendar in the same tick is ours to care
            // about — no calendar means no new OTS commits observed at all.
            if (out.length > 0 && out.every(r => !r.ok)) {
                logger_1.default.warn(`OTS poll: no calendar responded (${out.length} tried)`, 'Ordpool');
            }
            await this.repairZeroFees();
            return out;
        }
        finally {
            this.inFlight = false;
        }
    }
    async pollOne(cal) {
        let body;
        try {
            body = await this.fetchCalendarJson(cal.url);
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            logger_1.default.debug(`OTS poll ${cal.nickname}: unreachable -- ${message}`, 'Ordpool');
            return { calendar: cal.nickname, ok: false, errorMessage: message, newConfirmed: 0, newPending: 0, upgraded: 0, totalSeen: 0 };
        }
        let newConfirmed = 0;
        let newPending = 0;
        let upgraded = 0;
        const txList = Array.isArray(body.transactions) ? body.transactions : [];
        // The calendar names its txs; everything recorded about one (its Merkle
        // root, fee and fee rate) is read from the tx itself via electrs. A tx
        // electrs cannot give us is skipped and retried on the next poll, so no
        // row is written with a stand-in value (mapping OTSAPI-05, OTSAPI-06).
        for (const tx of txList) {
            if (!tx.txid)
                continue;
            if (tx.blockheight === undefined || tx.blockhash === undefined || tx.blocktime === undefined)
                continue;
            const inSet = ordpool_ots_txid_set_1.default.has(tx.txid);
            const existing = inSet ? await OrdpoolOtsRepository_1.default.getByTxid(tx.txid) : null;
            // Already in our set and confirmed: nothing to do.
            if (inSet && (!existing || existing.confirmedAt))
                continue;
            const commit = await this.fetchCommit(tx.txid);
            if (!commit)
                continue;
            await OrdpoolOtsRepository_1.default.upsertConfirmed({
                txid: tx.txid,
                calendar: cal.nickname,
                merkleRoot: commit.merkleRoot,
                blockhash: tx.blockhash,
                blockheight: tx.blockheight,
                blocktime: tx.blocktime,
                fee: commit.fee,
                feerate: commit.feerate,
            });
            if (inSet) {
                upgraded++;
            }
            else {
                ordpool_ots_txid_set_1.default.add(tx.txid);
                newConfirmed++;
            }
        }
        // Mempool: the server only surfaces the LATEST unconfirmed via most_recent_tx
        // (older RBF-replaced versions count via prior_versions, no txids exposed),
        // so a version is caught only if a poll lands while it is current. See
        // DEFAULT_INTERVAL_MS for why that is an accepted loss.
        const mr = body.most_recent_tx;
        if (mr && mr !== 'None' && !ordpool_ots_txid_set_1.default.has(mr)) {
            const commit = await this.fetchCommit(mr);
            if (commit) {
                await OrdpoolOtsRepository_1.default.upsertPending({ txid: mr, calendar: cal.nickname, merkleRoot: commit.merkleRoot });
                ordpool_ots_txid_set_1.default.add(mr);
                newPending++;
            }
        }
        return { calendar: cal.nickname, ok: true, newConfirmed, newPending, upgraded, totalSeen: txList.length };
    }
    async fetchCalendarJson(url) {
        const res = await (0, ordpool_fetch_1.fetchWithTimeout)(url, {
            headers: {
                // Identify ourselves on every poll so calendar operators recognise
                // the traffic and have a path to contact us instead of rate-limiting
                // an anonymous Node fetch UA.
                'Accept': 'application/json',
                'User-Agent': ordpool_ots_user_agent_1.OTS_OUTBOUND_USER_AGENT,
            },
        }, FETCH_TIMEOUT_MS, this.fetchImpl);
        if (!res.ok)
            throw new Error(`HTTP ${res.status}`);
        return await res.json();
    }
    /**
     * Repair pass for rows stored with fee 0, which the poller once copied from
     * a calendar's JSON (catallaxy reports 0 for txs that paid; mapping
     * OTSAPI-06). Each is reread from its transaction via electrs; a row electrs
     * cannot give is left at 0, never given a stand-in value. The pass walks on
     * from where the last tick stopped, so rows it cannot repair never block the
     * others; after the newest row it starts again at the oldest, which retries
     * the skipped ones. Runs on every tick and is a single empty query once
     * nothing is left. A failure is logged, it never stops the poll.
     */
    async repairZeroFees(limit = FEE_REPAIR_BATCH) {
        const result = { repaired: 0, skipped: 0 };
        let firstSkipped = null;
        try {
            const rows = await OrdpoolOtsRepository_1.default.getConfirmedZeroFeeRows(limit, this.repairCursor ?? undefined);
            for (const row of rows) {
                const commit = await this.fetchCommit(row.txid);
                if (commit && await OrdpoolOtsRepository_1.default.repairFee(row.txid, commit.fee, commit.feerate)) {
                    result.repaired++;
                }
                else {
                    result.skipped++;
                    firstSkipped ??= row.txid;
                }
            }
            this.repairCursor = rows.length === limit ? rows[rows.length - 1] : null;
            if (result.repaired || result.skipped) {
                // the first skipped txid makes a row electrs cannot give visible
                logger_1.default.info(`OTS fee repair: repaired ${result.repaired}, skipped ${result.skipped}`
                    + (firstSkipped ? ` (first skipped ${firstSkipped})` : ''), 'Ordpool');
            }
        }
        catch (e) {
            logger_1.default.warn('OTS fee repair failed: ' + (e instanceof Error ? e.message : e), 'Ordpool');
        }
        return result;
    }
    /**
     * A calendar tx as electrs has it: its Merkle root (its OWN OP_RETURN, not
     * the calendar's current `tip`, which is only the latest root) and the fee
     * it paid. `null` when electrs does not answer, the tx is not a calendar
     * commit, or electrs gives no fee; the caller then retries next poll.
     */
    async fetchCommit(txid) {
        try {
            const base = config_1.default.ESPLORA.REST_API_URL.replace(/\/$/, '');
            const res = await (0, ordpool_fetch_1.fetchWithTimeout)(`${base}/tx/${txid}`, {
                headers: { 'Accept': 'application/json' },
            }, FETCH_TIMEOUT_MS, this.fetchImpl);
            if (!res.ok)
                return null;
            const tx = await res.json();
            if (!(0, ordpool_ots_backfill_1.looksLikeCalendarCommit)(tx))
                return null;
            const paid = (0, ordpool_ots_backfill_1.commitFee)(tx);
            if (!paid)
                return null;
            return { merkleRoot: (0, ordpool_ots_backfill_1.extractMerkleRoot)(tx), ...paid };
        }
        catch {
            return null;
        }
    }
}
exports.default = new OrdpoolOtsPoller();
