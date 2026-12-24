"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.SingleFlightCache = exports.DEFAULT_MAX_ENTRIES = void 0;
const logger_1 = __importDefault(require("../../logger"));
// HACK -- Ordpool: generic single-flight + TTL + stale-while-revalidate cache.
//
// Extracted from the pools-stats prod-incident fix so the MECHANISM lives in
// owned code (never merge-conflicts with upstream mempool) and the upstream
// files keep only a thin, fenced wrapper.
//
// Why this exists at all: Cloudflare's free plan has no origin shield — it does
// not coalesce concurrent edge-misses and has no edge stale-while-revalidate.
// This is the in-process stand-in for nginx's `proxy_cache_use_stale updating`
// (mempool gets that from their nginx tier; we don't run nginx). It is NOT
// redundant with the Cloudflare edge cache. See cloudflare/CACHING.md §0.
//
//   - single-flight: concurrent misses for a key collapse onto ONE computation.
//   - TTL: a fresh value is served without recomputing.
//   - stale-while-revalidate: an expired-but-present value is served immediately
//     while ONE background refresh runs; only a true cold start (nothing cached
//     yet) awaits the computation. A failed refresh is logged and the stale
//     value keeps serving, so a transient error is never cached.
//   - bounded: at most `maxEntries` values are kept; the one unused for longest
//     goes first.
/** Enough for a cache whose keys are a fixed handful (an interval, a route). */
exports.DEFAULT_MAX_ENTRIES = 200;
class SingleFlightCache {
    ttlMs;
    label;
    maxEntries;
    cache = new Map();
    inflight = new Map();
    constructor(ttlMs, label = 'cache', maxEntries = exports.DEFAULT_MAX_ENTRIES) {
        this.ttlMs = ttlMs;
        this.label = label;
        this.maxEntries = maxEntries;
    }
    /**
     * Return the cached value for `key`, or compute it. Fresh → served as-is;
     * stale-but-present → served immediately while one background refresh runs;
     * absent → awaits a single-flighted computation. `compute` is a thunk so the
     * caller can close over whatever arguments the key maps to.
     */
    get(key, compute) {
        const cached = this.cache.get(key);
        if (cached) {
            // A Map keeps insertion order: the entry just used moves to the end.
            this.cache.delete(key);
            this.cache.set(key, cached);
        }
        if (cached && (Date.now() - cached.at) < this.ttlMs) {
            return Promise.resolve(cached.data);
        }
        const inflight = this.inflight.get(key) ?? this.startRefresh(key, compute);
        return cached ? Promise.resolve(cached.data) : inflight;
    }
    startRefresh(key, compute) {
        const promise = compute()
            .then((data) => { this.store(key, data); return data; })
            .finally(() => { this.inflight.delete(key); });
        this.inflight.set(key, promise);
        // Stale-while-revalidate callers don't await this promise, so a rejection
        // would surface as an unhandled rejection. Log it; the stale value keeps
        // serving and the next request retries. Cold-start callers still receive
        // the rejection through the returned promise.
        promise.catch((e) => {
            logger_1.default.err(`Cannot refresh ${this.label} (${key}). Reason: ` + (e instanceof Error ? e.message : e));
        });
        return promise;
    }
    store(key, data) {
        this.cache.delete(key);
        this.cache.set(key, { at: Date.now(), data });
        for (const oldest of this.cache.keys()) {
            if (this.cache.size <= this.maxEntries) {
                break;
            }
            this.cache.delete(oldest);
        }
    }
    /** Values kept now. */
    get size() { return this.cache.size; }
    /** Drop all cached + in-flight state (used by tests). */
    clear() {
        this.cache.clear();
        this.inflight.clear();
    }
}
exports.SingleFlightCache = SingleFlightCache;
