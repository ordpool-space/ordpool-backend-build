"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.probeUnavailable = exports.PROBE_UNAVAILABLE_RETRY_AFTER_S = exports.PROBE_UNAVAILABLE_BODY = exports.PROBE_UNAVAILABLE_PATH = void 0;
// HACK -- Ordpool: a fixed origin 503 on a path nothing else uses. It shows
// what the edge in front of api.ordpool.space (Cloudflare) does with an origin
// 503: whether body, Retry-After and the CORS headers reach the browser
// unchanged. Read-only, touches nothing, never cached.
exports.PROBE_UNAVAILABLE_PATH = '/api/v1/ordpool/probe/unavailable';
exports.PROBE_UNAVAILABLE_BODY = 'ordpool probe: unavailable on purpose';
exports.PROBE_UNAVAILABLE_RETRY_AFTER_S = 10;
function probeUnavailable(_req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', String(exports.PROBE_UNAVAILABLE_RETRY_AFTER_S));
    res.status(503).type('text/plain').send(exports.PROBE_UNAVAILABLE_BODY);
}
exports.probeUnavailable = probeUnavailable;
