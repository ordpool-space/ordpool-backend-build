"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.StreamingProxy = exports.STREAMING_PROXY_LIMITS = void 0;
const logger_1 = __importDefault(require("../../logger"));
const esplora_proxy_limits_1 = require("./esplora-proxy-limits");
// A recursive inscription may ask for hundreds of small answers at once, so a
// request over the share of its client waits instead of being refused.
const CLASS_LIMITS = { concurrency: 256, perClient: 32, maxWaitMs: 10_000, maxQueue: 1000 };
exports.STREAMING_PROXY_LIMITS = {
    classes: { recursion: CLASS_LIMITS, assets: CLASS_LIMITS },
    idleTimeoutMs: 30_000,
    retryAfterS: 2,
};
/** Answers `res` from upstreams, at most `perClient` at a time for one client. */
class StreamingProxy {
    limits;
    limiter;
    constructor(limits = exports.STREAMING_PROXY_LIMITS) {
        this.limits = limits;
        this.limiter = new esplora_proxy_limits_1.EsploraProxyLimiter(limits.classes);
    }
    stream(route, req, res, exchange) {
        const ticket = this.limiter.acquire(route, (0, esplora_proxy_limits_1.clientKey)(req.headers['cf-connecting-ip'], req.socket.remoteAddress));
        let upstreamReq = null;
        let timer = null;
        let over = false;
        const finish = () => {
            over = true;
            if (timer) {
                clearTimeout(timer);
            }
            upstreamReq?.destroy();
        };
        /** Ends an exchange that cannot go on: with an answer while one can still be sent, otherwise by closing. */
        const giveUp = (status, text) => {
            if (over) {
                return;
            }
            finish();
            if (res.headersSent) {
                res.destroy();
                return;
            }
            for (const [name, value] of Object.entries(exchange.ownHeaders ?? {})) {
                res.setHeader(name, value);
            }
            res.setHeader('Cache-Control', 'no-store');
            if (status === 503) {
                res.setHeader('Retry-After', String(this.limits.retryAfterS));
            }
            res.status(status).type('text/plain').send(text);
        };
        const fail = (e) => {
            if (over) {
                return;
            }
            logger_1.default.warn(`${exchange.label} error for ${req.method} ${req.originalUrl}: ${e instanceof Error ? e.message : e}`);
            giveUp(502, `${exchange.label} error`);
        };
        const somethingMoved = () => {
            if (timer) {
                clearTimeout(timer);
            }
            if (over) {
                return;
            }
            timer = setTimeout(() => {
                logger_1.default.warn(`${exchange.label}: nothing moved for ${req.method} ${req.originalUrl} in ${this.limits.idleTimeoutMs} ms, the upstream is silent or the client does not read`);
                giveUp(503, 'upstream timeout');
            }, this.limits.idleTimeoutMs);
        };
        res.on('close', () => {
            finish();
            // Gives the slot back, or leaves the queue.
            ticket.cancel();
        });
        void ticket.granted.then((granted) => {
            if (over) {
                return;
            }
            if (!granted) {
                giveUp(503, 'busy, retry shortly');
                return;
            }
            somethingMoved();
            try {
                upstreamReq = exchange.open();
                upstreamReq.on('error', fail);
                upstreamReq.on('response', (upstreamRes) => {
                    upstreamRes.on('error', fail);
                    upstreamRes.on('data', somethingMoved);
                    upstreamRes.on('end', () => { if (timer) {
                        clearTimeout(timer);
                    } });
                    somethingMoved();
                    res.writeHead(upstreamRes.statusCode || 502, exchange.responseHeaders(upstreamRes));
                    upstreamRes.pipe(res);
                });
                upstreamReq.end();
            }
            catch (e) {
                fail(e);
            }
        });
    }
}
exports.StreamingProxy = StreamingProxy;
