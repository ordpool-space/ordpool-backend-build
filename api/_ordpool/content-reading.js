"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.contentReader = exports.ContentReader = exports.CONTENT_READING_LIMITS = void 0;
const esplora_proxy_limits_1 = require("./esplora-proxy-limits");
const visitor_work_1 = require("./visitor-work");
/**
 * Four visitors at their share fill the class. A page asks for a dozen
 * contents at once; those over the share of its visitor wait for a place.
 */
exports.CONTENT_READING_LIMITS = { concurrency: 12, perClient: 3, maxWaitMs: 5000, maxQueue: 200, maxHoldMs: 30_000 };
class ContentReader {
    limits;
    limiter;
    lastTurn = Promise.resolve();
    constructor(limits = exports.CONTENT_READING_LIMITS) {
        this.limits = limits;
        this.limiter = new esplora_proxy_limits_1.EsploraProxyLimiter({ content: limits });
    }
    /**
     * Fetch a transaction and read it, holding one place for the visitor of the
     * current request (`esploraClientContext`) from before the fetch until
     * `readTx` is done. Undefined when there is no such transaction.
     * EsploraBusyError when no place became free in time. Outside a request, the
     * backend's own work, no place is taken.
     *
     * `fetchTx` may wait for something else first; `isOver` tells it whether the
     * place is already given back.
     */
    async read(fetchTx, readTx) {
        const client = (0, esplora_proxy_limits_1.currentEsploraClient)();
        if (client === undefined) {
            return this.fetchAndRead(fetchTx, readTx, () => false);
        }
        const release = await this.limiter.acquire('content', client).granted;
        if (!release) {
            throw new esplora_proxy_limits_1.EsploraBusyError('content');
        }
        let over = false;
        const end = new AbortController();
        let timer;
        try {
            // Nobody is left to read the answer, so nothing is fetched for it.
            if ((0, esplora_proxy_limits_1.visitorIsGone)()) {
                throw new esplora_proxy_limits_1.EsploraBusyError('content');
            }
            const tooLong = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`reading a transaction took longer than ${this.limits.maxHoldMs} ms`)), this.limits.maxHoldMs);
            });
            return await Promise.race([(0, visitor_work_1.runForVisitor)(new visitor_work_1.VisitorWork(end.signal), () => this.fetchAndRead(fetchTx, readTx, () => over)), tooLong]);
        }
        finally {
            over = true;
            end.abort();
            clearTimeout(timer);
            release();
        }
    }
    /** A transaction that comes after the place is given back is not read any more. */
    async fetchAndRead(fetchTx, readTx, isOver) {
        const transaction = await fetchTx(isOver);
        if (transaction === undefined) {
            return undefined;
        }
        return this.inTurn(() => isOver() ? undefined : readTx(transaction));
    }
    /**
     * Run `reading` in its own turn of the event loop, so everything else the
     * process does gets its turn between two readings. The next one follows as
     * soon as `reading` has returned: what it still awaits holds up nobody else.
     */
    async inTurn(reading) {
        const previous = this.lastTurn;
        let returned;
        this.lastTurn = new Promise((resolve) => { returned = resolve; });
        await previous;
        await new Promise((next) => setImmediate(next));
        let result;
        try {
            result = reading();
        }
        finally {
            returned();
        }
        return result;
    }
}
exports.ContentReader = ContentReader;
exports.contentReader = new ContentReader();
