"use strict";
// HACK -- Ordpool: connection limits for the public websocket
// (`websocket-handler.ts`). The per-message rate limit there bounds what one
// connection sends, not how many connections one client opens; every
// connection costs memory and a share of each broadcast. A connection beyond
// the global limit or beyond its client's share (CF-Connecting-IP, IPv6 per
// /64, as in esplora-proxy-limits.ts) is closed at once with 1013 "Try Again
// Later"; the frontend then reconnects with backoff.
Object.defineProperty(exports, "__esModule", { value: true });
exports.WebsocketConnectionLimiter = exports.WEBSOCKET_LIMITS_DEFAULTS = exports.WEBSOCKET_CLOSE_GRACE_MS = exports.WEBSOCKET_TRY_AGAIN_LATER = void 0;
/** Close code for a refused connection (RFC 6455 registry: Try Again Later). */
exports.WEBSOCKET_TRY_AGAIN_LATER = 1013;
/** How long a connection closed that way has to answer the close. */
exports.WEBSOCKET_CLOSE_GRACE_MS = 2000;
/** Defaults of config WEBSOCKET_LIMITS. */
exports.WEBSOCKET_LIMITS_DEFAULTS = {
    'MAX_CONNECTIONS': 10000,
    'MAX_PER_CLIENT': 50,
    // A client whose unsent data passes this is too slow for the broadcasts and is dropped.
    'MAX_BUFFERED_BYTES': 1_000_000,
};
/** Counts open connections in total and per client. */
class WebsocketConnectionLimiter {
    maxConnections;
    maxPerClient;
    total = 0;
    byClient = new Map();
    refusedCount = 0;
    constructor(maxConnections, maxPerClient) {
        this.maxConnections = maxConnections;
        this.maxPerClient = maxPerClient;
    }
    /** Admit a connection of `client`: its release (call once on close, extra calls do nothing), or null when it is refused. */
    admit(client) {
        const own = this.byClient.get(client) ?? 0;
        if (this.total >= this.maxConnections || own >= this.maxPerClient) {
            this.refusedCount++;
            return null;
        }
        this.total++;
        this.byClient.set(client, own + 1);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            this.total--;
            const left = (this.byClient.get(client) ?? 1) - 1;
            if (left > 0) {
                this.byClient.set(client, left);
            }
            else {
                this.byClient.delete(client);
            }
        };
    }
    /** Open connections now. */
    open() { return this.total; }
    /** Connections of `client` now. */
    openFor(client) { return this.byClient.get(client) ?? 0; }
    /** Refused since the last call; resets. */
    takeRefused() {
        const n = this.refusedCount;
        this.refusedCount = 0;
        return n;
    }
}
exports.WebsocketConnectionLimiter = WebsocketConnectionLimiter;
