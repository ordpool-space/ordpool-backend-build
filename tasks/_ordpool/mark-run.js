"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.MarkRun = exports.editFlags = exports.isReadable = exports.readRunOptions = exports.readMarkOptions = void 0;
const path = __importStar(require("path"));
const flag_log_1 = require("./flag-log");
const locked_run_1 = require("./locked-run");
const manual_run_1 = require("./manual-run");
/** Every setting is required and none is defaulted. */
function readMarkOptions(env) {
    if (env.MODE !== 'dry-run' && env.MODE !== 'write') {
        throw new Error(`MODE is neither dry-run nor write: ${env.MODE}`);
    }
    const write = env.MODE === 'write';
    if (write && !env.FLAG_LOG) {
        throw new Error('FLAG_LOG is missing');
    }
    if (!write && env.FLAG_LOG !== undefined) {
        throw new Error('MODE=dry-run keeps no log, FLAG_LOG has no meaning');
    }
    if (!write && !env.CONTROL) {
        throw new Error('CONTROL is missing');
    }
    if (write && env.CONTROL !== undefined) {
        throw new Error('CONTROL belongs to a dry run: a run that is continued finds nothing in a block it has done');
    }
    const options = readRunOptions(env);
    const control = env.CONTROL ? env.CONTROL.split(',').map((height) => (0, manual_run_1.readWhole)({ CONTROL: height }, 'CONTROL')) : [];
    const outside = control.filter((height) => height < options.start || height > options.end);
    if (outside.length) {
        throw new Error(`CONTROL names ${outside.join(' ')}, outside START and END`);
    }
    return { ...options, write, control, flagLog: env.FLAG_LOG ?? null };
}
exports.readMarkOptions = readMarkOptions;
/** What a run over a range of blocks needs, whether it writes or only reads. */
function readRunOptions(env) {
    if (!env.DISK_PATH) {
        throw new Error('DISK_PATH is missing');
    }
    const start = (0, manual_run_1.readWhole)(env, 'START');
    const end = (0, manual_run_1.readWhole)(env, 'END');
    if (start > end) {
        throw new Error(`START ${start} is above END ${end}`);
    }
    return {
        start, end,
        pauseMs: (0, manual_run_1.readWhole)(env, 'PAUSE_MS'),
        dailyPause: (0, manual_run_1.readDailyPause)(env),
        minFreeBytes: (0, manual_run_1.readWhole)(env, 'MIN_FREE_GB') * 1e9,
        diskPath: env.DISK_PATH,
    };
}
exports.readRunOptions = readRunOptions;
/** Whether the row holds the text the backend writes, with each transaction once. */
const isReadable = (stored, text) => JSON.stringify(stored) === text && new Set(stored.map((tx) => tx.txid)).size === stored.length;
exports.isReadable = isReadable;
/** Changes the named bits of the named transactions and proves that nothing else in the text moved. */
function editFlags(text, edits) {
    const transactions = JSON.parse(text);
    const changes = [];
    for (const tx of transactions) {
        const edit = edits.get(tx.txid);
        if (tx.flags === undefined || !edit) {
            continue;
        }
        const before = tx.flags;
        const flags = (BigInt(before) | edit.set) & ~edit.clear;
        if (flags === BigInt(before)) {
            continue;
        }
        // A number stays one as long as it can hold the value.
        tx.flags = typeof before === 'number' && Number.isSafeInteger(before) ? Number(flags) : flags.toString();
        changes.push([tx.txid, before, tx.flags]);
    }
    const result = JSON.stringify(transactions);
    for (const [txid, before, after] of changes) {
        const edit = edits.get(txid);
        if (!edit || ((BigInt(before) ^ BigInt(after)) & ~(edit.set | edit.clear)) !== 0n) {
            throw new Error(`${txid} would change from ${before} to ${after}`);
        }
    }
    if ((0, flag_log_1.undoChanges)(result, changes) !== text) {
        throw new Error('the stored text could not be restored to the character');
    }
    return { text: result, changes };
}
exports.editFlags = editFlags;
/**
 * Goes through the stored blocks of a range from below and lets `visit` change
 * the flags of each. It waits during the daily pause, ends itself when the disk
 * runs full, and a dry run fails when a block of CONTROL turns out to be right.
 */
class MarkRun extends locked_run_1.LockedRun {
    options;
    sources;
    tables;
    changes;
    constructor(options, sources, stop, tables, 
    /** false: the run only reads and takes no lock. */
    changes = true) {
        super(options.write, stop, (line) => sources.log(line), changes);
        this.options = options;
        this.sources = sources;
        this.tables = tables;
        this.changes = changes;
    }
    /** The blocks the run goes through, out of the stored ones of the range. */
    choose(blocks) { return blocks; }
    /** The only heights of the range the run looks at; null: all of them. */
    wanted() { return null; }
    /** What else the first line of the log says about the run. */
    details() { return ''; }
    /** What makes the run fail once every block is done; null: nothing. */
    failure() { return null; }
    async runLocked() {
        const { write, start, end, control, pauseMs, dailyPause, minFreeBytes, diskPath, flagLog } = this.options;
        const { log } = this.sources;
        if (write) {
            await this.logWriter().markCut();
        }
        const { blocks, gaps } = await this.selectBlocks();
        log(`${write ? 'write' : this.changes ? 'dry run' : 'comparison'}, heights ${start} to ${end}, ${blocks.length} blocks, ${this.tables.join(' and ')}${this.details()}, pause ${pauseMs} ms and from ${dailyPause.from} to ${dailyPause.to}, at least ${minFreeBytes / 1e9} GB free on ${diskPath}`);
        const wrong = new Set();
        let done = 0;
        let last = 'none';
        const progress = () => `${done} of ${blocks.length} blocks, the last one ${last}, ${this.tally()}${gaps}`;
        for (const { height, hash } of blocks) {
            for (let announced = false; !this.stop.aborted && (0, manual_run_1.isPaused)(dailyPause, this.sources.now()); announced = true) {
                if (!announced) {
                    log(`waiting for the end of the daily pause at ${dailyPause.to}, ${progress()}`);
                }
                await this.pause(5000);
            }
            if (this.stop.aborted) {
                log(`stopped, ${progress()}`);
                return 'stopped';
            }
            for (const place of flagLog ? [diskPath, path.dirname(flagLog)] : [diskPath]) {
                const free = await this.sources.freeBytes(place);
                if (free < minFreeBytes) {
                    throw new Error(`only ${(free / 1e9).toFixed(1)} GB free on ${place}, ${progress()}`);
                }
            }
            try {
                const found = await this.visit(height, hash);
                if (found === null) {
                    log(`stopped, ${progress()}`);
                    return 'stopped';
                }
                if (found) {
                    wrong.add(height);
                }
            }
            catch (e) {
                throw new Error(`block ${height} ${hash}: ${e instanceof Error ? e.message : e}. ${progress()}`);
            }
            last = `${height}`;
            if (++done % 1000 === 0) {
                log(progress());
            }
            await this.pause(pauseMs);
        }
        const without = control.filter((height) => !wrong.has(height));
        if (without.length) {
            throw new Error(`${this.expected} found at ${without.join(' ')}, which CONTROL names, ${progress()}`);
        }
        const failure = this.failure();
        if (failure !== null) {
            throw new Error(`${failure}, ${progress()}`);
        }
        log(`complete, ${progress()}`);
        return 'complete';
    }
    logWriter() {
        if (!this.sources.flagLog) {
            throw new Error('no log to write the flags to');
        }
        return this.sources.flagLog;
    }
    /**
     * The blocks of the best chain at the wanted heights of the range, from below. The backend stores
     * every block from the first inscription on, and an older one when a visitor
     * asks for it. A run that only reads goes on without the others and says how
     * many they are; a run that changes something ends.
     */
    async selectBlocks() {
        const { start, end } = this.options;
        const wanted = this.wanted();
        const isWanted = (height) => wanted === null || wanted.has(height);
        const rows = (await this.query('SELECT height, hash FROM blocks WHERE stale = 0 AND height BETWEEN ? AND ? ORDER BY height', [start, end])).filter((row) => isWanted(row.height));
        const found = new Set(rows.map((row) => row.height));
        const missing = [];
        for (let height = start; height <= end; height++) {
            if (isWanted(height) && !found.has(height)) {
                missing.push(height);
            }
        }
        if (missing.length && (this.changes || !rows.length)) {
            throw new Error(`no block is stored at ${missing.length} heights, the first is ${missing[0]}`);
        }
        return {
            blocks: this.choose(rows),
            gaps: missing.length ? `, no block is stored at ${missing.length} heights between ${missing[0]} and ${missing[missing.length - 1]}` : '',
        };
    }
    /**
     * Writes one row and returns what changed in it. It is locked from the
     * read to the write, so nothing the backend stores in between is lost, and the
     * log has it on disk before it is committed. The version stays: the row holds
     * what the backend would compute.
     */
    async writeFlags(table, height, hash, edits) {
        const column = flag_log_1.FLAG_COLUMNS[table];
        return this.transaction(async (query) => {
            const [row] = await query(`SELECT ${column} AS transactions, version FROM ${table} WHERE id = ? FOR UPDATE`, [hash]);
            if (!row) {
                return [];
            }
            const { text, changes } = editFlags(row.transactions, edits);
            if (!changes.length) {
                return changes;
            }
            await query(`UPDATE ${table} SET ${column} = ? WHERE id = ?`, [text, hash]);
            const [after] = await query(`SELECT ${column} AS transactions, version FROM ${table} WHERE id = ?`, [hash]);
            if (after.transactions !== text || after.version !== row.version) {
                throw new Error('the row reads back differently');
            }
            if (this.options.write) {
                await this.logWriter().append({
                    ...(table === 'blocks_templates' ? { table } : {}),
                    height, hash, from: row.version, to: row.version, before: (0, flag_log_1.sha256)(row.transactions), after: (0, flag_log_1.sha256)(text), changes,
                });
            }
            return changes;
        });
    }
}
exports.MarkRun = MarkRun;
