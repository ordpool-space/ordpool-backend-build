"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.logShCreatesFallback = exports.isShCreatesCapRefusal = exports.isAddressRoute = exports.SH_SPEND_PAGE_BUDGET_MARKER = exports.SH_SPEND_BUILDING_MARKER = exports.SH_TOTALS_SEEDING_MARKER = exports.SH_CREATES_CAP_MARKER = void 0;
const logger_1 = __importDefault(require("../../logger"));
/**
 * rbitcoin refuses an unpaged address or scripthash query whose history is
 * larger than `--max-sh-creates` with 503 and a plain-text body. Source:
 * rbitcoin `ordpool-patched` ef5cb3d, `crates/rbitcoin-store/src/error.rs:103-106`
 * (`scripthash join exceeds --max-sh-creates ({creates} creates, cap {cap})`),
 * mapped to `SERVICE_UNAVAILABLE` in `crates/rbitcoin-esplora/src/server.rs:2398-2400`.
 * electrs answers the same query, so the backend asks electrs for that
 * request instead, in the form electrs reads (`electrsQuery` in
 * `electrs-proxy-middleware.ts`): `/txs/summary?limit=5000` goes there without
 * its `limit`, because 5000 rows are what electrs answers by itself, and a
 * summary's `after_txid` goes there as a path segment.
 *
 * rbitcoin also answers 503 while it cannot yet serve a large script and
 * electrs can (rbitcoin `largeaddr/totals-fold` 6381380df,
 * `crates/rbitcoin-store/src/error.rs`):
 * - `scripthash totals not yet kept, seeding` (`SH_TOTALS_SEEDING`): the
 *   totals of a tracked script are computed in the background, never inside
 *   a request.
 * - `scripthash spend index: building` and `scripthash spend index: page read
 *   budget exceeded` (`SH_SPEND_REFUSAL_PREFIX` plus `ShSpendRefusal::cause`):
 *   the script's spend history is still filling, or a read of it is larger
 *   than one page budget.
 *
 * Only these refusals are answered by electrs. Every other 503 (`chain view
 * moved`, a reorg hold, `view too far ahead`) and every other error is
 * rbitcoin's real answer and passes through.
 */
exports.SH_CREATES_CAP_MARKER = 'exceeds --max-sh-creates';
exports.SH_TOTALS_SEEDING_MARKER = 'scripthash totals not yet kept, seeding';
exports.SH_SPEND_BUILDING_MARKER = 'scripthash spend index: building';
exports.SH_SPEND_PAGE_BUDGET_MARKER = 'scripthash spend index: page read budget exceeded';
/** Every rbitcoin 503 body that electrs answers in its place. */
const ELECTRS_ANSWERS = [exports.SH_CREATES_CAP_MARKER, exports.SH_TOTALS_SEEDING_MARKER, exports.SH_SPEND_BUILDING_MARKER, exports.SH_SPEND_PAGE_BUDGET_MARKER];
/** Mount-stripped Esplora paths that run a scripthash join. */
const ADDRESS_ROUTE = /^\/(address|scripthash)\//;
function isAddressRoute(path) {
    return ADDRESS_ROUTE.test(path);
}
exports.isAddressRoute = isAddressRoute;
/** Whether an answer is one of rbitcoin's refusals that electrs answers instead (`ELECTRS_ANSWERS`). */
function isShCreatesCapRefusal(status, body) {
    return status === 503 && typeof body === 'string' && ELECTRS_ANSWERS.some((marker) => body.includes(marker));
}
exports.isShCreatesCapRefusal = isShCreatesCapRefusal;
let fallbackCount = 0;
/** Logs one fallback to electrs with its running count, and returns the count. */
function logShCreatesFallback(source, path) {
    fallbackCount++;
    logger_1.default.warn(`rbitcoin max-sh-creates refusal, answered by electrs (${source}) #${fallbackCount}: GET ${path}`);
    return fallbackCount;
}
exports.logShCreatesFallback = logShCreatesFallback;
