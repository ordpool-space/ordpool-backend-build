"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.decodeSimulateData = exports.AlkanesMetadataService = exports.alkaneIdOf = exports.AlkanesBusyError = exports.ALKANES_NAMELESS_MAX = exports.ALKANES_HOST_PAUSE_MS = exports.ALKANES_RETRY_AFTER_S = exports.ALKANES_LOOKUP_LIMITS = void 0;
const ordpool_parser_1 = require("ordpool-parser");
const AlkaneMetadataRepository_1 = __importDefault(require("../repositories/AlkaneMetadataRepository"));
const alkanes_rpc_config_1 = require("./explorer/_ordpool/alkanes-rpc-config");
const esplora_proxy_limits_1 = require("./_ordpool/esplora-proxy-limits");
const ordpool_fetch_1 = require("./ordpool-fetch");
/** A name, a symbol or a number, wrapped in JSON. */
const RPC_ANSWER_MAX_BYTES = 1024 * 1024;
const U128_MAX = (1n << 128n) - 1n;
// The widths of the columns in `alkane_metadata`. What does not fit cannot be
// kept, so it is refused (an id) or counts as not given (a name, a symbol).
const ID_MAX_LENGTH = 40;
const NAME_MAX_LENGTH = 64;
const SYMBOL_MAX_LENGTH = 32;
/**
 * Lookups at the RPC servers at once, each with three calls per server. The
 * servers are free and belong to others, so few run at a time and one visitor
 * has one; the rest waits.
 */
exports.ALKANES_LOOKUP_LIMITS = { concurrency: 2, perClient: 1, maxWaitMs: 10_000, maxQueue: 20 };
exports.ALKANES_RETRY_AFTER_S = 5;
/** How long a server that answers 429 is left alone. */
exports.ALKANES_HOST_PAUSE_MS = 60 * 1000;
/** Ids without a name that are remembered; only ids with a name go to the database. */
exports.ALKANES_NAMELESS_MAX = 1000;
/** No lookup became free in time, or every server asked for a pause. Answer 503 with Retry-After. */
class AlkanesBusyError extends Error {
    constructor() {
        super('alkanes lookups busy');
        this.name = 'AlkanesBusyError';
    }
}
exports.AlkanesBusyError = AlkanesBusyError;
class RpcPauseError extends Error {
}
/**
 * The id as the database keys it, or null when block or tx is no number or the
 * id is longer than a stored one. A number that fits is a u128: the first one
 * beyond has 39 digits.
 */
function alkaneIdOf(block, tx) {
    // Longer input is not turned into a number at all.
    if (!/^\d{1,39}$/.test(block) || !/^\d{1,39}$/.test(tx)) {
        return null;
    }
    const id = `${BigInt(block)}:${BigInt(tx)}`;
    return id.length <= ID_MAX_LENGTH ? id : null;
}
exports.alkaneIdOf = alkaneIdOf;
class AlkanesMetadataService {
    limiter = new esplora_proxy_limits_1.EsploraProxyLimiter({ alkanes: exports.ALKANES_LOOKUP_LIMITS });
    pausedUntil = new Map();
    /** Answers without a name, the oldest first. */
    nameless = new Map();
    // In-flight dedupe: a thundering herd on the same uncached alkaneId fires
    // one RPC fanout, not N. Resolved promises are removed in the .finally().
    pending = new Map();
    /**
     * Returns the metadata row for an alkane, fetching from RPC on first access
     * (or after the negative-cache window has expired). A result with a name is
     * kept in the DB, one without in memory. `client` is the visitor the lookup
     * is made for. Returns null when no RPC server is configured, and throws
     * AlkanesBusyError when no lookup became free in time.
     */
    async $getAlkaneMetadata(alkaneId, client) {
        const [block, tx] = alkaneId.split(':').map(BigInt);
        const existing = this.nameless.get(alkaneId) ?? await AlkaneMetadataRepository_1.default.$getByAlkaneId(alkaneId);
        if (existing && this.isRowFresh(existing)) {
            return existing;
        }
        const inflight = this.pending.get(alkaneId);
        if (inflight) {
            return inflight;
        }
        const promise = this.$resolveAlkane(alkaneId, block, tx, existing, client)
            .finally(() => this.pending.delete(alkaneId));
        this.pending.set(alkaneId, promise);
        return promise;
    }
    async $resolveAlkane(alkaneId, block, tx, existing, client) {
        const { urls } = (0, alkanes_rpc_config_1.getAlkanesRpcConfig)();
        if (urls.length === 0) {
            return existing ?? null;
        }
        const release = await this.limiter.acquire('alkanes', client).granted;
        if (!release) {
            throw new AlkanesBusyError();
        }
        let fetched;
        try {
            fetched = await this.$fetchFromRpcs(block, tx);
        }
        finally {
            release();
        }
        const fetchedAt = new Date();
        const row = {
            alkaneId,
            name: fetched.name,
            symbol: fetched.symbol,
            totalSupply: fetched.totalSupply,
            lastError: fetched.error ?? null,
            fetchAttempts: (existing?.fetchAttempts ?? 0) + 1,
            fetchedAt,
        };
        this.nameless.delete(alkaneId);
        if (row.name !== null) {
            await AlkaneMetadataRepository_1.default.$upsert(row);
        }
        else {
            this.nameless.set(alkaneId, row);
            if (this.nameless.size > exports.ALKANES_NAMELESS_MAX) {
                this.nameless.delete(this.nameless.keys().next().value);
            }
        }
        return row;
    }
    isRowFresh(row) {
        // Resolved rows are immutable: name/symbol never change on-chain.
        if (row.name !== null) {
            return true;
        }
        // Negative cache: retry after the configured window has elapsed.
        const { negativeCacheMs } = (0, alkanes_rpc_config_1.getAlkanesRpcConfig)();
        return Date.now() - row.fetchedAt.getTime() < negativeCacheMs;
    }
    /**
     * Try each configured RPC URL in order. The first URL that returns a
     * name (even if symbol/totalSupply fail) wins. Returns aggregated
     * metadata, or `{ error }` when every URL failed. A server that answered
     * 429 is passed over for a while; when no server answered and one of them is
     * passed over, nothing is known about the alkane and the caller is told to
     * come back.
     */
    async $fetchFromRpcs(block, tx) {
        const { urls } = (0, alkanes_rpc_config_1.getAlkanesRpcConfig)();
        const errors = [];
        let paused = false;
        for (const url of urls) {
            if (Date.now() < (this.pausedUntil.get(url) ?? 0)) {
                paused = true;
                continue;
            }
            try {
                // Three selectors in parallel against the same URL. If `name`
                // succeeds, we accept this URL's result even if symbol/supply
                // fail (many non-fungibles still expose `name`).
                const [name, symbol, totalSupply] = await Promise.all([
                    this.$callSimulate(url, block, tx, ordpool_parser_1.ALKANE_SELECTOR_NAME),
                    this.$callSimulate(url, block, tx, ordpool_parser_1.ALKANE_SELECTOR_SYMBOL),
                    this.$callSimulate(url, block, tx, ordpool_parser_1.ALKANE_SELECTOR_TOTAL_SUPPLY),
                ]);
                if (typeof name === 'string' && name.length > 0 && name.length <= NAME_MAX_LENGTH) {
                    return {
                        name,
                        symbol: typeof symbol === 'string' && symbol.length > 0 && symbol.length <= SYMBOL_MAX_LENGTH ? symbol : null,
                        totalSupply: typeof totalSupply === 'bigint' && totalSupply <= U128_MAX ? totalSupply.toString() : null,
                    };
                }
                errors.push(`${url}: no name returned`);
            }
            catch (e) {
                if (e instanceof RpcPauseError) {
                    this.pausedUntil.set(url, Date.now() + exports.ALKANES_HOST_PAUSE_MS);
                    paused = true;
                }
                errors.push(`${url}: ${e instanceof Error ? e.message : String(e)}`);
            }
        }
        if (paused) {
            throw new AlkanesBusyError();
        }
        return {
            name: null,
            symbol: null,
            totalSupply: null,
            error: errors.join(' | ').slice(0, 250),
        };
    }
    /**
     * Single JSON-RPC `alkanes_simulate` call. Returns a string (for name /
     * symbol) or bigint (for total_supply). Throws on network / timeout /
     * non-2xx / parse error.
     */
    async $callSimulate(url, block, tx, selector) {
        const { timeoutMs } = (0, alkanes_rpc_config_1.getAlkanesRpcConfig)();
        const resp = await (0, ordpool_fetch_1.fetchWithTimeout)(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: selector,
                method: 'alkanes_simulate',
                params: [{
                        target: { block: block.toString(), tx: tx.toString() },
                        alkanes: [],
                        transaction: '0x',
                        block: '0x',
                        height: '20000',
                        txindex: 0,
                        inputs: [selector.toString()],
                        pointer: 0,
                        refundPointer: 0,
                        vout: 0,
                    }],
            }),
        }, { timeoutMs, maxBytes: RPC_ANSWER_MAX_BYTES });
        if (resp.status === 429) {
            throw new RpcPauseError('HTTP 429');
        }
        if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
        }
        const json = await resp.json();
        if (json.error) {
            throw new Error(`rpc: ${json.error.message ?? 'unknown'}`);
        }
        const data = json.result?.execution?.data;
        if (typeof data !== 'string' || !data.startsWith('0x')) {
            return null;
        }
        return decodeSimulateData(data, selector);
    }
}
exports.AlkanesMetadataService = AlkanesMetadataService;
/**
 * Decode the `data` field from an `alkanes_simulate` response. String
 * getters (name, symbol) return ASCII bytes; integer getters return
 * little-endian u128 as a bigint.
 */
function decodeSimulateData(hex, selector) {
    if (hex === '0x' || hex.length < 4) {
        return null;
    }
    const bytes = (0, ordpool_parser_1.hexToBytes)(hex.slice(2));
    if (selector === ordpool_parser_1.ALKANE_SELECTOR_NAME || selector === ordpool_parser_1.ALKANE_SELECTOR_SYMBOL) {
        // ASCII bytes; stop at the first NUL (the contract pads with zeros).
        let chars = '';
        for (const byte of bytes) {
            if (byte === 0)
                break;
            if (byte < 0x20 || byte > 0x7e)
                return null;
            chars += String.fromCharCode(byte);
        }
        return chars.length > 0 ? chars : null;
    }
    // Numeric: little-endian bigint (up to 16 bytes for u128).
    return (0, ordpool_parser_1.littleEndianBytesToBigInt)(bytes);
}
exports.decodeSimulateData = decodeSimulateData;
exports.default = new AlkanesMetadataService();
