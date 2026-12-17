"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendNotReady = exports.assertEsploraReady = exports.closeEsploraGateOnSocketGone = exports.esploraIsReady = exports.setEsploraReadiness = exports.esploraReadiness = exports.RbitcoinReadiness = exports.isSocketGone = exports.EsploraNotReadyError = exports.DEFAULT_READYZ_URL = exports.READYZ_FAILED_POLLS_LIMIT = exports.READYZ_TIMEOUT_MS = exports.READYZ_POLL_MS = exports.NOT_READY_RETRY_AFTER_S = exports.UPSTREAM_NOT_READY = void 0;
const config_1 = __importDefault(require("../../config"));
const logger_1 = __importDefault(require("../../logger"));
/**
 * Readiness gate for the Esplora upstream when it is rbitcoin on a unix socket.
 *
 * rbitcoin answers `GET /readyz` on its health listener (`--health-listen`,
 * `crates/rbitcoin-node/src/health.rs`), not on the Esplora socket: 200 "ok"
 * when it follows the chain and its indexes and mempool are usable, otherwise
 * 503 "not ready: <reason>" (after a restart e.g. "not ready: mempool not yet
 * checked against the peer"). While it is not ready its answers can be
 * incomplete, so nothing of ours asks it: the public Esplora routes answer 503
 * "upstream not ready" with Retry-After, and the backend's own Esplora calls
 * (mempool sync, block and address lookups, the OTS poller) fail with
 * `EsploraNotReadyError` and retry on their own schedule.
 *
 * Fail closed: the gate starts not ready, turns ready on the first "ok", and
 * not ready on the first other answer, on two failed polls in a row, or at
 * once when a request on the socket finds no server listening (a restart of
 * rbitcoin, `closeOnSocketGone`).
 *
 * electrs has no `/readyz`, so the gate exists only when
 * `ESPLORA.UNIX_SOCKET_PATH` is set (the socket is how the backend reaches
 * rbitcoin, see `esplora-fetch.ts`).
 */
/** The body of every answer refused because the upstream is not ready. */
exports.UPSTREAM_NOT_READY = 'upstream not ready';
/** Retry-After of that answer, in seconds. */
exports.NOT_READY_RETRY_AFTER_S = 15;
/** How often `/readyz` is asked. */
exports.READYZ_POLL_MS = 5_000;
/** How long one `/readyz` answer may take before the poll counts as failed. */
exports.READYZ_TIMEOUT_MS = 2_000;
/** Failed polls in a row (no answer at all) that turn the gate not ready. */
exports.READYZ_FAILED_POLLS_LIMIT = 2;
/** rbitcoin's health listener default: `DEFAULT_HEALTH_PORT` 9332 (`crates/rbitcoin-primitives/src/lib.rs`), on loopback. */
exports.DEFAULT_READYZ_URL = 'http://127.0.0.1:9332/readyz';
/** An Esplora call refused because the upstream is not ready. */
class EsploraNotReadyError extends Error {
    constructor() {
        super(exports.UPSTREAM_NOT_READY);
        this.name = 'EsploraNotReadyError';
    }
}
exports.EsploraNotReadyError = EsploraNotReadyError;
/**
 * Socket errors that mean no server listens on the socket: `ENOENT` (the
 * socket file is gone, as while rbitcoin restarts) and `ECONNREFUSED` (the
 * file is there and nobody accepts).
 */
const SOCKET_GONE_CODES = new Set(['ENOENT', 'ECONNREFUSED']);
/** Whether `e` (a Node or axios error) is one of `SOCKET_GONE_CODES`. */
function isSocketGone(e) {
    const code = e?.code;
    return typeof code === 'string' && SOCKET_GONE_CODES.has(code);
}
exports.isSocketGone = isSocketGone;
class RbitcoinReadiness {
    url;
    fetchFn;
    ready = false;
    reason = 'not yet checked';
    failedPolls = 0;
    logged = null;
    timer = null;
    stopped = true;
    constructor(url, fetchFn = fetch) {
        this.url = url;
        this.fetchFn = fetchFn;
    }
    isReady() { return this.ready; }
    /** Why the gate is not ready ("ok" while it is). */
    why() { return this.reason; }
    /** Ask `/readyz` once and update the state from the answer. Never throws. */
    async poll() {
        const abort = new AbortController();
        const timeout = setTimeout(() => abort.abort(new Error(`no answer within ${exports.READYZ_TIMEOUT_MS} ms`)), exports.READYZ_TIMEOUT_MS);
        let status;
        let body;
        try {
            const res = await this.fetchFn(this.url, { signal: abort.signal });
            status = res.status;
            body = (await res.text()).trim();
        }
        catch (e) {
            this.failedPolls++;
            if (this.failedPolls >= exports.READYZ_FAILED_POLLS_LIMIT) {
                const cause = abort.signal.aborted ? abort.signal.reason : e;
                this.set(false, `readyz unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
            }
            return;
        }
        finally {
            clearTimeout(timeout);
        }
        this.failedPolls = 0;
        if (status === 200 && body === 'ok') {
            this.set(true, 'ok');
        }
        else {
            this.set(false, body || `readyz answered ${status}`);
        }
    }
    /**
     * A request on the socket failed with `e`. When no server listens there
     * (`isSocketGone`) the gate closes now, not at the next poll, and opens
     * again on the next "ok" from `/readyz`. Returns whether it was such a
     * failure, so the caller answers as for a closed gate.
     */
    closeOnSocketGone(e) {
        if (!isSocketGone(e)) {
            return false;
        }
        this.set(false, `no server on the socket (${e.code})`);
        return true;
    }
    /** Poll now and then every `READYZ_POLL_MS` after each answer. The timer does not keep the process alive. */
    start() {
        if (!this.stopped) {
            return;
        }
        this.stopped = false;
        const tick = () => {
            void this.poll().then(() => {
                if (this.stopped) {
                    return;
                }
                this.timer = setTimeout(tick, exports.READYZ_POLL_MS);
                this.timer.unref?.();
            });
        };
        tick();
    }
    stop() {
        this.stopped = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
    /** One journal line per change of state (the first answer counts as one). */
    set(ready, reason) {
        this.ready = ready;
        this.reason = reason;
        if (this.logged === ready) {
            return;
        }
        this.logged = ready;
        if (ready) {
            logger_1.default.notice(`Esplora upstream ready (${this.url})`);
        }
        else {
            logger_1.default.warn(`Esplora upstream not ready, gating Esplora requests: ${reason}`);
        }
    }
}
exports.RbitcoinReadiness = RbitcoinReadiness;
let gate;
/** The production gate: built from config at first use, null when the upstream is not on a socket. */
function esploraReadiness() {
    if (gate === undefined) {
        gate = config_1.default.ESPLORA?.UNIX_SOCKET_PATH
            ? new RbitcoinReadiness(config_1.default.ESPLORA.READYZ_URL || exports.DEFAULT_READYZ_URL)
            : null;
    }
    return gate;
}
exports.esploraReadiness = esploraReadiness;
/** Replace the production gate (tests). `undefined` rebuilds it from config at next use. */
function setEsploraReadiness(g) {
    gate = g;
}
exports.setEsploraReadiness = setEsploraReadiness;
/** Whether Esplora may be asked now. True when there is no gate. */
function esploraIsReady() {
    const g = esploraReadiness();
    return g === null || g.isReady();
}
exports.esploraIsReady = esploraIsReady;
/** `closeOnSocketGone` on the production gate; false when there is no gate. */
function closeEsploraGateOnSocketGone(e) {
    return esploraReadiness()?.closeOnSocketGone(e) ?? false;
}
exports.closeEsploraGateOnSocketGone = closeEsploraGateOnSocketGone;
/** Throw `EsploraNotReadyError` while the gate is closed. */
function assertEsploraReady() {
    if (!esploraIsReady()) {
        throw new EsploraNotReadyError();
    }
}
exports.assertEsploraReady = assertEsploraReady;
/** The answer to a visitor request refused because the upstream is not ready. */
function sendNotReady(res) {
    res.setHeader('Retry-After', String(exports.NOT_READY_RETRY_AFTER_S));
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).type('text/plain').send(exports.UPSTREAM_NOT_READY);
}
exports.sendNotReady = sendNotReady;
