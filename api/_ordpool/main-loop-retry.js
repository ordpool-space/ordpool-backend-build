"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.mainLoopRetry = void 0;
const rbitcoin_readiness_1 = require("./rbitcoin-readiness");
/** Failures in a row from which upstream mempool logs at warn and marks the mempool out of sync. */
const WARN_FROM_COUNT = 5;
/**
 * The retry after a failed main loop run. A real error keeps upstream
 * mempool's behaviour (debug for the first four in a row, then warn with the
 * stack and out of sync, retry after `retryIntervalSec`). A closed rbitcoin
 * readiness gate is a known state whose changes the gate logs itself
 * (rbitcoin-readiness.ts), so it logs nothing and the loop waits one /readyz
 * poll; the out-of-sync mark follows the same count as any failure.
 */
function mainLoopRetry(e, retryCount, retryIntervalSec) {
    const outOfSync = retryCount >= WARN_FROM_COUNT;
    if (e instanceof rbitcoin_readiness_1.EsploraNotReadyError) {
        return { level: 'none', message: null, delayMs: rbitcoin_readiness_1.READYZ_POLL_MS, outOfSync };
    }
    let message = `Exception in runMainUpdateLoop() (count: ${retryCount}). Retrying in ${retryIntervalSec} sec.`;
    message += ` Reason: ${(e instanceof Error ? e.message : e)}.`;
    const stack = e?.stack;
    if (stack) {
        message += ` Stack trace: ${stack}`;
    }
    return { level: outOfSync ? 'warn' : 'debug', message, delayMs: 1000 * retryIntervalSec, outOfSync };
}
exports.mainLoopRetry = mainLoopRetry;
