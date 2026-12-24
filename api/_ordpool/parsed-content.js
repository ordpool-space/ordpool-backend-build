"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ownText = exports.parsedContent = exports.ParsedContent = exports.PARSED_CONTENT_LIMITS = exports.SETTLED_DEPTH = void 0;
const perf_hooks_1 = require("perf_hooks");
const blocks_1 = __importDefault(require("../blocks"));
const mempool_1 = __importDefault(require("../mempool"));
const content_reading_1 = require("./content-reading");
const esplora_proxy_limits_1 = require("./esplora-proxy-limits");
// HACK -- Ordpool: what the content routes read from a transaction, shared
// between requests for the same transaction and kept for the next ones.
//
// A result is kept with where its transaction was found, and used only while
// the transaction is still exactly there: the same object in the mempool (the
// same txid with another witness is another object), or a block that is still
// in the main chain. "Nothing found" in an existing transaction is a result
// like any other; a transaction that does not exist is asked for again.
/** From this many blocks on top, what a block holds counts as settled. */
exports.SETTLED_DEPTH = 6;
exports.PARSED_CONTENT_LIMITS = {
    maxEntries: 500,
    maxBytes: 64_000_000,
    maxEntryBytes: 8_000_000,
    unsettledMs: 10_000,
    largeGapMs: 5000,
    maxLargeKnown: 1000,
};
class ParsedContent {
    reader;
    limits;
    kept = new Map();
    keptBytes = 0;
    running = new Map();
    large = new Set();
    largeRunning = false;
    largeEndedAt = -Infinity;
    /** Numbers the mempool's transaction objects without keeping them in memory. */
    objectNumbers = new WeakMap();
    lastObjectNumber = 0;
    constructor(reader = content_reading_1.contentReader, limits = exports.PARSED_CONTENT_LIMITS) {
        this.reader = reader;
        this.limits = limits;
    }
    /** The answer `use` makes, or undefined when the transaction or the part does not exist. */
    async get(request) {
        const { reading, part, txid, fetchTx, usesPlace } = request;
        const key = ownText(`${reading.kind}:${txid}`);
        const use = ({ value, settled }) => value === undefined ? undefined : request.use(value, settled);
        if (!usesPlace) {
            const ready = await this.find(key, part);
            if (ready) {
                return use(ready);
            }
        }
        if (!this.lookup(key, part) && !this.joinable(key)) {
            this.assertLargeAllowed(key);
        }
        // Registered only once this request has its place: nobody waits in the
        // queue of somebody else's share.
        let finish;
        let fail;
        let run;
        let isLarge = false;
        try {
            return await this.reader.read(async (isOver) => {
                const ready = await this.find(key, part);
                if (ready) {
                    return { ready };
                }
                // The place was given back while this request waited for another one's
                // reading: nothing may be registered any more, nobody would undo it.
                if (isOver()) {
                    return undefined;
                }
                this.assertLargeAllowed(key);
                isLarge = this.large.has(key);
                if (isLarge) {
                    this.largeRunning = true;
                }
                run = { object: mempool_1.default.getMempool()[txid], result: new Promise((resolve, reject) => { finish = resolve; fail = reject; }) };
                run.result.catch(() => undefined);
                this.running.set(key, run);
                const transaction = await fetchTx(txid);
                return transaction && { transaction };
            }, (source) => {
                if ('ready' in source) {
                    return use(source.ready);
                }
                const value = reading.parse(source.transaction);
                const origin = this.originOf(source.transaction);
                const settled = origin !== undefined && isSettled(origin);
                this.keep(key, reading, part, value, origin);
                finish?.({ value, settled });
                return use({ value: part.of(value), settled });
            });
        }
        catch (error) {
            fail?.(error);
            throw error;
        }
        finally {
            finish?.(undefined);
            if (this.running.get(key) === run) {
                this.running.delete(key);
            }
            if (isLarge) {
                this.largeRunning = false;
                this.largeEndedAt = perf_hooks_1.performance.now();
            }
        }
    }
    /** Results kept now, and their size. */
    get size() { return { entries: this.kept.size, bytes: this.keptBytes }; }
    /** A kept part, from the whole result or kept on its own. */
    lookup(key, part) {
        const whole = this.valid(key);
        if (whole) {
            return { value: part.of(whole.value), settled: isSettled(whole.origin) };
        }
        const own = this.valid(`${key}:${part.name}`);
        return own && { value: own.value, settled: isSettled(own.origin) };
    }
    /**
     * The part from what is kept, or from a reading of the same transaction that
     * is under way. The error of that reading is the error of everybody who
     * joined, except "busy": that is the share of the visitor who started it, so
     * the others look again and read for themselves.
     */
    async find(key, part) {
        for (;;) {
            const kept = this.lookup(key, part);
            if (kept) {
                return kept;
            }
            const run = this.joinable(key);
            if (!run) {
                return undefined;
            }
            try {
                const result = await run.result;
                return { value: result && part.of(result.value), settled: result?.settled === true };
            }
            catch (error) {
                if (!(error instanceof esplora_proxy_limits_1.EsploraBusyError)) {
                    throw error;
                }
            }
        }
    }
    /** The reading under way of the transaction as it is now. */
    joinable(key) {
        const run = this.running.get(key);
        return run && run.object === mempool_1.default.getMempool()[key.slice(key.indexOf(':') + 1)] ? run : undefined;
    }
    assertLargeAllowed(key) {
        if (this.large.has(key) && (this.largeRunning || perf_hooks_1.performance.now() - this.largeEndedAt < this.limits.largeGapMs)) {
            throw new esplora_proxy_limits_1.EsploraBusyError('content');
        }
    }
    keep(key, reading, part, value, origin) {
        const bytes = reading.bytes(value);
        const isLarge = bytes > this.limits.maxEntryBytes;
        if (isLarge) {
            this.large.add(key);
            if (this.large.size > this.limits.maxLargeKnown) {
                this.large.delete(this.large.values().next().value);
            }
            this.largeEndedAt = perf_hooks_1.performance.now();
        }
        if (!origin) {
            return;
        }
        if (!isLarge) {
            this.store(key, { value, bytes, origin });
            return;
        }
        const own = part.of(value);
        this.store(`${key}:${part.name}`, { value: own, bytes: own === undefined ? 0 : part.bytes(own), origin });
    }
    store(key, entry) {
        if (entry.bytes > this.limits.maxEntryBytes) {
            return;
        }
        this.drop(key);
        this.kept.set(key, entry);
        this.keptBytes += entry.bytes;
        for (const oldest of this.kept.keys()) {
            if (this.kept.size <= this.limits.maxEntries && this.keptBytes <= this.limits.maxBytes) {
                break;
            }
            this.drop(oldest);
        }
    }
    drop(key) {
        const entry = this.kept.get(key);
        if (!entry) {
            return;
        }
        this.kept.delete(key);
        this.keptBytes -= entry.bytes;
    }
    /** The entry when its transaction is still where it was found; it moves to the end, so the one unused for longest goes first. */
    valid(key) {
        const entry = this.kept.get(key);
        if (!entry) {
            return undefined;
        }
        if (!this.isStillThere(entry.origin, key.split(':')[1])) {
            this.drop(key);
            return undefined;
        }
        this.kept.delete(key);
        this.kept.set(key, entry);
        return entry;
    }
    /** Where a transaction was found; undefined when that cannot be checked later, so nothing is kept. */
    originOf(transaction) {
        if (mempool_1.default.getMempool()[transaction.txid] === transaction) {
            let object = this.objectNumbers.get(transaction);
            if (object === undefined) {
                object = ++this.lastObjectNumber;
                this.objectNumbers.set(transaction, object);
            }
            return { object };
        }
        const { confirmed, block_height: height, block_hash: hash } = transaction.status ?? {};
        const depth = blocks_1.default.getCurrentBlockHeight() - (height ?? NaN);
        if (!confirmed || height === undefined || !hash || !(depth >= 0)) {
            return undefined;
        }
        return { height, hash, until: depth >= exports.SETTLED_DEPTH ? Infinity : perf_hooks_1.performance.now() + this.limits.unsettledMs };
    }
    isStillThere(origin, txid) {
        if ('object' in origin) {
            const now = mempool_1.default.getMempool()[txid];
            return now !== undefined && this.objectNumbers.get(now) === origin.object;
        }
        if (perf_hooks_1.performance.now() >= origin.until || origin.height > blocks_1.default.getCurrentBlockHeight()) {
            return false;
        }
        // The backend holds the newest blocks; one below them has them all on top.
        const atHeight = blocks_1.default.getBlocks().find((block) => block.height === origin.height);
        return !atHeight || atHeight.id === origin.hash;
    }
}
exports.ParsedContent = ParsedContent;
function isSettled(origin) {
    return 'until' in origin && origin.until === Infinity;
}
exports.parsedContent = new ParsedContent();
/** A string with memory of its own. A cut from a longer one (a request path, a witness) would keep all of that. */
function ownText(text) {
    return Buffer.from(text, 'utf8').toString('utf8');
}
exports.ownText = ownText;
