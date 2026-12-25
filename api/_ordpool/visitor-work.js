"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SharedVisitorWork = exports.fetchForCaller = exports.visitorHasLeft = exports.isForVisitor = exports.runForVisitor = exports.VisitorWork = exports.firstOf = exports.VISITOR_FETCH = void 0;
const async_hooks_1 = require("async_hooks");
// HACK -- Ordpool: what the backend asks of Esplora for a visitor. Such a
// request has a total duration, which covers an answer that never comes and
// one that comes in small pieces (axios' `timeout` ends only the first), and
// it is cut off at the end of it, so Esplora is rid of it too. The backend's
// own work (mempool sync, indexer, statistics) is not under it.
/** The total duration of one Esplora request for a visitor, whatever `ESPLORA.REQUEST_TIMEOUT` says. */
exports.VISITOR_FETCH = { maxMs: 30_000 };
/** A signal that fires with the first of `signals`. */
function firstOf(...signals) {
    const present = signals.filter((signal) => !!signal);
    // why: Node has AbortSignal.any, the DOM types of this TypeScript version do not.
    return AbortSignal.any(present);
}
exports.firstOf = firstOf;
class VisitorWork {
    signal;
    gone;
    outer;
    running = 0;
    idle = [];
    /**
     * `signal` ends the requests early, `isGone` tells whether the visitor has
     * closed the connection. Work inside `outer` is under its signal and its
     * visitor too.
     */
    constructor(signal, gone = () => false, outer) {
        this.signal = signal;
        this.gone = gone;
        this.outer = outer;
    }
    isGone() {
        return this.gone() || this.outer?.isGone() === true;
    }
    within(outer) {
        return outer ? new VisitorWork(this.signal, () => this.isGone(), outer) : this;
    }
    async fetch(send) {
        if (this.outer) {
            return this.outer.fetch((signal) => send(firstOf(signal, this.signal)));
        }
        const deadline = AbortSignal.timeout(exports.VISITOR_FETCH.maxMs);
        this.running++;
        try {
            return await send(firstOf(this.signal, deadline));
        }
        finally {
            if (--this.running === 0) {
                this.idle.splice(0).forEach((then) => then());
            }
        }
    }
    /** Runs `then` once no request is under way, at once if none is. */
    whenIdle(then) {
        if (this.running === 0) {
            then();
        }
        else {
            this.idle.push(then);
        }
    }
}
exports.VisitorWork = VisitorWork;
const current = new async_hooks_1.AsyncLocalStorage();
/** Runs `fn` as work for a visitor. Inside other such work the signal and the visitor of that one hold on. */
function runForVisitor(work, fn) {
    return current.run(work.within(current.getStore()), fn);
}
exports.runForVisitor = runForVisitor;
/** Whether the code runs for a visitor. */
function isForVisitor() {
    return current.getStore() !== undefined;
}
exports.isForVisitor = isForVisitor;
/** Whether the code runs for a visitor who has closed the connection. A loop over blocks asks before each one. */
function visitorHasLeft() {
    return current.getStore()?.isGone() === true;
}
exports.visitorHasLeft = visitorHasLeft;
/** Sends one request to Esplora, with a deadline if it is for a visitor. */
function fetchForCaller(send) {
    const work = current.getStore();
    return work ? work.fetch(send) : send();
}
exports.fetchForCaller = fetchForCaller;
/**
 * Visitors who ask for the same thing at the same time share one computation.
 * Nothing is kept once it has ended, and the backend's own work never joins one
 * of a visitor.
 */
class SharedVisitorWork {
    running = new Map();
    run(key, compute) {
        if (!isForVisitor()) {
            return compute();
        }
        const shared = this.running.get(key);
        if (shared) {
            return shared;
        }
        const started = compute().finally(() => { this.running.delete(key); });
        this.running.set(key, started);
        return started;
    }
}
exports.SharedVisitorWork = SharedVisitorWork;
