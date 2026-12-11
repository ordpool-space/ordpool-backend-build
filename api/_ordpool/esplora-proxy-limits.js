"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.startLimiterStatsLog = exports.EsploraProxyLimiter = exports.clientKey = exports.esploraRouteClass = exports.MAX_OUTSPENDS_TXIDS = exports.MAX_SUMMARY_LIMIT = exports.MAX_HISTORY_LIMIT = exports.esploraProxyLimitsFromConfig = exports.ESPLORA_ROUTE_CLASSES = void 0;
const net_1 = require("net");
const config_1 = __importDefault(require("../../config"));
const logger_1 = __importDefault(require("../../logger"));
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
/** Largest `limit` the proxy passes on: 100 on /txs and /txs/chain (the paging UI's largest page), 1000 on /txs/summary. */
exports.MAX_HISTORY_LIMIT = 100;
exports.MAX_SUMMARY_LIMIT = 1000;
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
}
/** Counts in-flight upstream requests per class and client, and queues the rest. */
class EsploraProxyLimiter {
    state;
    constructor(limits) {
        this.state = {
            address: new ClassState(limits.address),
            tx: new ClassState(limits.tx),
            block: new ClassState(limits.block),
            broadcast: new ClassState(limits.broadcast),
        };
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
            if (s.queue.length >= s.limits.maxQueue) {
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
    /** One line per period: per class in flight, waiting, granted, refused and wait times since the last line. Resets the period counters. */
    statsLine() {
        const parts = exports.ESPLORA_ROUTE_CLASSES.map((cls) => {
            const s = this.state[cls];
            const st = s.stats;
            const avg = st.granted ? Math.round(st.waitSumMs / st.granted) : 0;
            s.stats = ClassState.emptyStats();
            return `${cls} active=${s.active} waiting=${s.queue.length} granted=${st.granted} refused=${st.rejectedQueueFull + st.rejectedWait}`
                + ` (queue full ${st.rejectedQueueFull}, wait ${st.rejectedWait}) wait avg=${avg}ms max=${st.waitMaxMs}ms`;
        });
        return `Esplora proxy: ${parts.join('; ')}`;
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
