"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.LoopStallMonitor = void 0;
const perf_hooks_1 = require("perf_hooks");
const logger_1 = __importDefault(require("../../logger"));
class LoopStallMonitor {
    opts;
    open = new Map();
    nextId = 1;
    /** When the drift timer is next due. */
    due = 0;
    /** Lateness up to this time is already charged. */
    settledUntil = 0;
    /** Labels that were charged since the last tick, for the stall line. */
    chargedLabels = new Set();
    timer;
    constructor(opts = {
        tickMs: 20,
        reportMs: 50,
        now: () => perf_hooks_1.performance.now(),
        log: (line) => logger_1.default.info(line, 'Ordpool'),
    }) {
        this.opts = opts;
    }
    /** Starts the drift timer. The timer does not keep the process alive. */
    start() {
        if (this.timer) {
            return;
        }
        const now = this.opts.now();
        this.due = now + this.opts.tickMs;
        this.settledUntil = now;
        this.timer = setInterval(() => this.tick(), this.opts.tickMs);
        this.timer.unref?.();
    }
    /** The clock the monitor measures with (ms). */
    clock() {
        return this.opts.now();
    }
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
        }
        this.timer = undefined;
    }
    begin(label) {
        this.settle(this.opts.now());
        const id = this.nextId++;
        this.open.set(id, { label, started: this.opts.now(), blockedMs: 0 });
        return id;
    }
    end(id) {
        const now = this.opts.now();
        this.settle(now);
        const span = this.open.get(id);
        this.open.delete(id);
        if (!span) {
            return { durationMs: 0, blockedMs: 0 };
        }
        return { durationMs: now - span.started, blockedMs: span.blockedMs };
    }
    /** Runs `fn` as a span named `label`. */
    async span(label, fn) {
        const id = this.begin(label);
        try {
            return await fn();
        }
        finally {
            this.end(id);
        }
    }
    /** The drift timer: settles, and names a stall of `reportMs` or more. */
    tick() {
        const now = this.opts.now();
        const late = now - this.due;
        this.settle(now);
        if (late >= this.opts.reportMs) {
            const labels = [...this.chargedLabels].sort().join(', ') || 'none of the named jobs';
            this.opts.log(`ordpool loop stall ${Math.round(late)}ms ending ${new Date().toISOString()} during: ${labels}`);
        }
        this.chargedLabels.clear();
        this.due = now + this.opts.tickMs;
    }
    /** Charges the lateness that built up since it was last settled to every open span. */
    settle(now) {
        // Not started: no drift timer, nothing to measure against.
        if (!this.timer) {
            return;
        }
        const from = Math.max(this.due, this.settledUntil);
        const late = now - from;
        if (late > 0) {
            for (const span of this.open.values()) {
                span.blockedMs += late;
                this.chargedLabels.add(span.label);
            }
        }
        this.settledUntil = Math.max(this.settledUntil, now);
    }
}
exports.LoopStallMonitor = LoopStallMonitor;
exports.default = new LoopStallMonitor();
