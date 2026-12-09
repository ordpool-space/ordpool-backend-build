"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.logShCreatesFallback = exports.isShCreatesCapRefusal = exports.isAddressRoute = exports.SH_CREATES_CAP_MARKER = void 0;
const logger_1 = __importDefault(require("../../logger"));
/**
 * rbitcoin refuses an unpaged address or scripthash query whose history is
 * larger than `--max-sh-creates` with 503 and a plain-text body. Source:
 * rbitcoin `ordpool-patched` ef5cb3d, `crates/rbitcoin-store/src/error.rs:103-106`
 * (`scripthash join exceeds --max-sh-creates ({creates} creates, cap {cap})`),
 * mapped to `SERVICE_UNAVAILABLE` in `crates/rbitcoin-esplora/src/server.rs:2398-2400`.
 * electrs answers the same query, so the backend asks electrs for exactly
 * that request instead.
 *
 * Only this refusal is answered by electrs. Every other 503 (`chain view
 * moved`, a reorg hold) and every other error is rbitcoin's real answer and
 * passes through.
 */
exports.SH_CREATES_CAP_MARKER = 'exceeds --max-sh-creates';
/** Mount-stripped Esplora paths that run a scripthash join. */
const ADDRESS_ROUTE = /^\/(address|scripthash)\//;
function isAddressRoute(path) {
    return ADDRESS_ROUTE.test(path);
}
exports.isAddressRoute = isAddressRoute;
/** Whether an answer is rbitcoin's `--max-sh-creates` refusal. */
function isShCreatesCapRefusal(status, body) {
    return status === 503 && typeof body === 'string' && body.includes(exports.SH_CREATES_CAP_MARKER);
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
