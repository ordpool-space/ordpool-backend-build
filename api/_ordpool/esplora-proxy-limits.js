"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.lookupTrackedTx = exports.visitorIsGone = exports.currentEsploraClient = exports.esploraClientContext = exports.sendBusy = exports.coreVisitorSlot = exports.esploraVisitorSlot = exports.withEsploraSlot = exports.EsploraBusyError = exports.sharedEsploraLimiter = exports.startLimiterStatsLog = exports.EsploraProxyLimiter = exports.clientKey = exports.esploraRouteClass = exports.MAX_OUTSPENDS_TXIDS = exports.MAX_SUMMARY_LIMIT = exports.MAX_HISTORY_LIMIT = exports.QUEUE_SHARE_PER_CLIENT = exports.esploraProxyLimitsFromConfig = exports.ESPLORA_ROUTE_CLASSES = void 0;
const async_hooks_1 = require("async_hooks");
const net_1 = require("net");
const config_1 = __importDefault(require("../../config"));
const logger_1 = __importDefault(require("../../logger"));
const rbitcoin_readiness_1 = require("./rbitcoin-readiness");
const visitor_work_1 = require("./visitor-work");
exports.ESPLORA_ROUTE_CLASSES = ['address', 'tx', 'block', 'broadcast'];
/** The limits from config `ESPLORA_PROXY`. */
function esploraProxyLimitsFromConfig() {
    const c = config_1.default.ESPLORA_PROXY;
    return {
        classes: {
            address: { concurrency: c.ADDRESS_CONCURRENCY, perClient: c.ADDRESS_PER_CLIENT, maxWaitMs: c.ADDRESS_MAX_WAIT_MS, maxQueue: c.MAX_QUEUE },
            tx: { concurrency: c.TX_CONCURRENCY, perClient: c.TX_PER_CLIENT, maxWaitMs: c.TX_MAX_WAIT_MS, maxQueue: c.MAX_QUEUE },
            block: { concurrency: c.BLOCK_CONCURRENCY, perClient: c.BLOCK_PER_CLIENT, maxWaitMs: c.BLOCK_MAX_WAIT_MS, maxQueue: c.MAX_QUEUE },
            broadcast: { concurrency: c.BROADCAST_CONCURRENCY, perClient: c.BROADCAST_PER_CLIENT, maxWaitMs: c.BROADCAST_MAX_WAIT_MS, maxQueue: c.MAX_QUEUE },
        },
        retryAfterS: c.RETRY_AFTER_S,
        upstreamTimeoutMs: c.UPSTREAM_TIMEOUT_MS,
        statsIntervalMs: c.STATS_LOG_INTERVAL_MS,
    };
}
exports.esploraProxyLimitsFromConfig = esploraProxyLimitsFromConfig;
/** One client's requests may fill at most this part of a class' queue; the rest stays free for everyone else. */
exports.QUEUE_SHARE_PER_CLIENT = 1 / 4;
/** Largest `limit` the proxy passes on: 100 on /txs and /txs/chain (the paging UI's largest page); 5000 on /txs/summary, rbitcoin's HISTORY_SUMMARY_MAX_LIMIT and electrs' summary length, so the balance chart covers the same history on either upstream. */
exports.MAX_HISTORY_LIMIT = 100;
exports.MAX_SUMMARY_LIMIT = 5000;
/** Most txids one `/txs/outspends` may ask for; ordpool.space sends batches of 50 (`transactions-list.component.ts`). */
exports.MAX_OUTSPENDS_TXIDS = 50;
/** The route class of a public Esplora request (`reqPath` mount-stripped, no query). */
function esploraRouteClass(method, reqPath) {
    if (method === 'POST') {
        return 'broadcast';
    }
    if (reqPath.startsWith('/address') || reqPath.startsWith('/scripthash/')) {
        return 'address';
    }
    if (reqPath.startsWith('/block')) {
        return 'block';
    }
    return 'tx';
}
exports.esploraRouteClass = esploraRouteClass;
/** The eight 16-bit groups of an IPv6 address, or null. */
function ipv6Groups(ip) {
    if (!(0, net_1.isIPv6)(ip)) {
        return null;
    }
    let addr = ip.toLowerCase().split('%')[0];
    // An embedded IPv4 tail (::ffff:1.2.3.4) becomes two groups.
    const v4 = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (v4) {
        const [a, b, c, d] = v4.slice(1).map(Number);
        addr = addr.slice(0, -v4[0].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
    }
    const [head, tail] = addr.includes('::') ? addr.split('::') : [addr, null];
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = tail === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
    return groups.length === 8 ? groups.map((g) => parseInt(g, 16).toString(16)) : null;
}
/**
 * The client a request is counted for: Cloudflare's `CF-Connecting-IP`
 * (Cloudflare sets it on every request through the tunnel and overwrites a
 * client's own), an IPv6 address by its /64, since one host holds a whole
 * /64. Without the header (a direct local request) the socket address.
 */
function clientKey(cfConnectingIp, socketAddress) {
    const raw = (Array.isArray(cfConnectingIp) ? cfConnectingIp[0] : cfConnectingIp)?.trim() || socketAddress || 'unknown';
    const groups = ipv6Groups(raw);
    if (groups && !(groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff')) {
        return groups.slice(0, 4).join(':') + '::/64';
    }
    if (groups) {
        // IPv4-mapped: count the IPv4 address itself.
        const n = (parseInt(groups[6], 16) << 16) | parseInt(groups[7], 16);
        return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
    }
    return raw;
}
exports.clientKey = clientKey;
class ClassState {
    limits;
    active = 0;
    byClient = new Map();
    queue = [];
    stats = ClassState.emptyStats();
    constructor(limits) {
        this.limits = limits;
    }
    static emptyStats() {
        return { granted: 0, rejectedQueueFull: 0, rejectedWait: 0, waitSumMs: 0, waitMaxMs: 0 };
    }
    canRun(client) {
        return this.active < this.limits.concurrency && (this.byClient.get(client) ?? 0) < this.limits.perClient;
    }
    canWait(client) {
        if (this.queue.length >= this.limits.maxQueue) {
            return false;
        }
        const share = Math.ceil(this.limits.maxQueue * exports.QUEUE_SHARE_PER_CLIENT);
        return this.queue.filter((w) => w.client === client).length < share;
    }
}
/** Counts in-flight upstream requests per class and client, and queues the rest. */
class EsploraProxyLimiter {
    state;
    gated = 0;
    constructor(limits) {
        this.state = Object.fromEntries(Object.keys(limits).map((cls) => [cls, new ClassState(limits[cls])]));
    }
    acquire(cls, client) {
        const s = this.state[cls];
        let release = null;
        let waiter = null;
        const granted = new Promise((resolve) => {
            // Run at once when there is room. Every waiter that could run gets a
            // slot the moment one frees (dispatch), so the queue only holds requests
            // of a full class or of a client at its share; none of them is passed.
            if (s.canRun(client)) {
                release = this.takeFor(s, client, Date.now());
                resolve(release);
                return;
            }
            if (!s.canWait(client)) {
                s.stats.rejectedQueueFull++;
                resolve(null);
                return;
            }
            const w = {
                client,
                since: Date.now(),
                grant: (r) => { waiter = null; release = r; resolve(r); },
                timer: setTimeout(() => {
                    s.queue = s.queue.filter((q) => q !== w);
                    s.stats.rejectedWait++;
                    waiter = null;
                    resolve(null);
                }, s.limits.maxWaitMs),
            };
            waiter = w;
            s.queue.push(w);
        });
        return {
            granted,
            cancel: () => {
                if (release) {
                    release();
                    return;
                }
                const w = waiter;
                if (w) {
                    clearTimeout(w.timer);
                    s.queue = s.queue.filter((q) => q !== w);
                    w.grant(null);
                }
            },
        };
    }
    /** Hand free slots to waiting requests, oldest first, skipping clients at their share. */
    dispatch(s) {
        for (let i = 0; i < s.queue.length && s.active < s.limits.concurrency;) {
            const w = s.queue[i];
            if (!s.canRun(w.client)) {
                i++;
                continue;
            }
            s.queue.splice(i, 1);
            clearTimeout(w.timer);
            w.grant(this.takeFor(s, w.client, w.since));
        }
    }
    takeFor(s, client, since) {
        s.active++;
        s.byClient.set(client, (s.byClient.get(client) ?? 0) + 1);
        const waited = Date.now() - since;
        s.stats.granted++;
        s.stats.waitSumMs += waited;
        s.stats.waitMaxMs = Math.max(s.stats.waitMaxMs, waited);
        let done = false;
        return () => {
            if (done) {
                return;
            }
            done = true;
            s.active--;
            const left = (s.byClient.get(client) ?? 1) - 1;
            if (left > 0) {
                s.byClient.set(client, left);
            }
            else {
                s.byClient.delete(client);
            }
            this.dispatch(s);
        };
    }
    /** Requests of `cls` in flight now. */
    active(cls) { return this.state[cls].active; }
    /** Requests of `cls` waiting now. */
    waiting(cls) { return this.state[cls].queue.length; }
    /** A request refused before taking a slot because the upstream is not ready (rbitcoin-readiness.ts). */
    noteGated() { this.gated++; }
    /** One line per period: per class in flight, waiting, granted, refused and wait times, and the requests refused as not ready, since the last line. Resets the period counters. */
    statsLine() {
        const parts = Object.keys(this.state).map((cls) => {
            const s = this.state[cls];
            const st = s.stats;
            const avg = st.granted ? Math.round(st.waitSumMs / st.granted) : 0;
            s.stats = ClassState.emptyStats();
            return `${cls} active=${s.active} waiting=${s.queue.length} granted=${st.granted} refused=${st.rejectedQueueFull + st.rejectedWait}`
                + ` (queue full ${st.rejectedQueueFull}, wait ${st.rejectedWait}) wait avg=${avg}ms max=${st.waitMaxMs}ms`;
        });
        const gated = this.gated;
        this.gated = 0;
        return `Esplora proxy: ${parts.join('; ')}; not ready gated=${gated}`;
    }
}
exports.EsploraProxyLimiter = EsploraProxyLimiter;
/** Log `limiter.statsLine()` every `intervalMs` (not at all for 0). The timer does not keep the process alive. */
function startLimiterStatsLog(limiter, intervalMs) {
    if (!intervalMs) {
        return null;
    }
    const t = setInterval(() => logger_1.default.info(limiter.statsLine()), intervalMs);
    t.unref?.();
    return t;
}
exports.startLimiterStatsLog = startLimiterStatsLog;
// ---------------------------------------------------------------------------
// The same limits for visitor requests the backend answers by calling Esplora
// itself (block routes, bitmap, content of a transaction outside the mempool,
// the websocket's track-tx, the broadcast log). One shared limiter counts them
// together with the proxy, because all of it lands on the same Esplora server.
// The backend's own loops (mempool sync, indexer, stats, OTS poller) never take
// a slot.
let shared = null;
/** The limiter shared by the proxy and the visitor paths, with its journal line. Built from config at first use. */
function sharedEsploraLimiter() {
    if (!shared) {
        const limits = esploraProxyLimitsFromConfig();
        shared = new EsploraProxyLimiter(limits.classes);
        startLimiterStatsLog(shared, limits.statsIntervalMs);
    }
    return shared;
}
exports.sharedEsploraLimiter = sharedEsploraLimiter;
/** No slot of the class became free within its wait. Answer 503 with Retry-After. */
class EsploraBusyError extends Error {
    cls;
    constructor(cls) {
        super(`${cls} slots busy`);
        this.cls = cls;
        this.name = 'EsploraBusyError';
    }
}
exports.EsploraBusyError = EsploraBusyError;
/** Run `fn` holding a slot of `cls` for `client`; EsploraBusyError when none became free in time. */
async function withEsploraSlot(cls, client, fn, limiter = sharedEsploraLimiter()) {
    const release = await limiter.acquire(cls, client).granted;
    if (!release) {
        throw new EsploraBusyError(cls);
    }
    try {
        return await (0, visitor_work_1.runForVisitor)(new visitor_work_1.VisitorWork(), fn);
    }
    finally {
        release();
    }
}
exports.withEsploraSlot = withEsploraSlot;
/**
 * Express middleware for a visitor route whose handler calls Esplora: the
 * handler runs holding a slot of `cls` and the slot is freed when the response
 * closes and no Esplora request of the handler is under way any more. A request
 * that gets no slot in time is 503 with Retry-After; one whose client leaves
 * while waiting leaves the queue.
 */
function esploraVisitorSlot(cls, limiter, retryAfterS) {
    return visitorSlot(cls, true, limiter, retryAfterS);
}
exports.esploraVisitorSlot = esploraVisitorSlot;
/**
 * The same for a route whose handler asks bitcoind only: it shares the slots of
 * the class, and it is served while Esplora is not ready.
 */
function coreVisitorSlot(cls, limiter) {
    return visitorSlot(cls, false, limiter);
}
exports.coreVisitorSlot = coreVisitorSlot;
function visitorSlot(cls, asksEsplora, limiter, retryAfterS) {
    return (req, res, next) => {
        const l = limiter ?? sharedEsploraLimiter();
        if (asksEsplora && !(0, rbitcoin_readiness_1.esploraIsReady)()) {
            l.noteGated();
            (0, rbitcoin_readiness_1.sendNotReady)(res);
            return;
        }
        const ticket = l.acquire(cls, clientKey(req.headers['cf-connecting-ip'], req.socket?.remoteAddress));
        let release = null;
        const work = new visitor_work_1.VisitorWork(undefined, () => res.destroyed);
        res.on('close', () => { if (release) {
            work.whenIdle(release);
        }
        else {
            ticket.cancel();
        } });
        ticket.granted.then((granted) => {
            if (!granted) {
                if (!res.headersSent && !res.destroyed) {
                    sendBusy(res, retryAfterS);
                }
                return;
            }
            if (res.destroyed || res.writableEnded) {
                granted();
                return;
            }
            release = granted;
            (0, visitor_work_1.runForVisitor)(work, () => next());
        });
    };
}
/** The 503 of a request that got no Esplora slot in time. */
function sendBusy(res, retryAfterS = esploraProxyLimitsFromConfig().retryAfterS) {
    res.setHeader('Retry-After', String(retryAfterS));
    res.status(503).type('text/plain').send('busy, retry shortly');
}
exports.sendBusy = sendBusy;
const visitor = new async_hooks_1.AsyncLocalStorage();
/**
 * Express middleware that records the visitor for the rest of the request, so
 * a helper deep below (`ordpool-tx-fetch.helper.ts`) can take a slot only when
 * it really calls Esplora (a transaction outside the mempool).
 */
function esploraClientContext(req, res, next) {
    visitor.run({ client: clientKey(req.headers['cf-connecting-ip'], req.socket?.remoteAddress), res }, () => next());
}
exports.esploraClientContext = esploraClientContext;
/** The visitor of the current request, or undefined outside one (the backend's own work). */
function currentEsploraClient() {
    return visitor.getStore()?.client;
}
exports.currentEsploraClient = currentEsploraClient;
/** Whether the visitor of the current request has closed the connection. */
function visitorIsGone() {
    return visitor.getStore()?.res.destroyed === true;
}
exports.visitorIsGone = visitorIsGone;
/** The websocket's `track-tx` lookup of a txid outside the mempool: one Esplora read holding a slot of class tx for the connection's visitor. */
function lookupTrackedTx(client, lookup, limiter) {
    return withEsploraSlot('tx', client, lookup, limiter);
}
exports.lookupTrackedTx = lookupTrackedTx;
