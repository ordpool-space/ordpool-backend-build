"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.refuseServiceWorker = exports.refusedAsServiceWorker = exports.setContentPolicy = exports.CONTENT_SECURITY_POLICY = void 0;
/**
 * HACK -- Ordpool: the Content-Security-Policy of every answer that can carry
 * inscribed bytes: content, previews, stamps, atomical files and the recursion
 * endpoints (`/r/undelegated-content/<id>` serves content too).
 *
 * The sources are ord's own (`default-src 'self' <csp-origin> 'unsafe-eval'
 * 'unsafe-inline' data: blob:`): inline script, eval, data: and blob: work,
 * other hosts are out of reach. `https://ord.ordpool.space` and
 * `https://ordinals.com` are there for content that names them by absolute URL.
 *
 * `sandbox allow-scripts` gives a page opened by its own address what the
 * preview iframes give it: scripts run, in an origin of its own. All
 * inscriptions share this host, so without it they would share one origin.
 */
exports.CONTENT_SECURITY_POLICY = "default-src 'self' https://ord.ordpool.space https://ordinals.com 'unsafe-eval' 'unsafe-inline' data: blob:; sandbox allow-scripts";
function setContentPolicy(res) {
    res.setHeader('Content-Security-Policy', exports.CONTENT_SECURITY_POLICY);
}
exports.setContentPolicy = setContentPolicy;
/** Content is a page, an image or a script of a page, never a service worker, which would answer for the whole host. */
function refusedAsServiceWorker(req, res) {
    if (req.headers['service-worker'] === undefined) {
        return false;
    }
    setContentPolicy(res);
    res.setHeader('Cache-Control', 'no-store');
    res.status(403).type('text/plain').send('Content is not served as a service worker.');
    return true;
}
exports.refusedAsServiceWorker = refusedAsServiceWorker;
/** The same as a middleware, for the content routes. */
function refuseServiceWorker(req, res, next) {
    if (!refusedAsServiceWorker(req, res)) {
        next();
    }
}
exports.refuseServiceWorker = refuseServiceWorker;
