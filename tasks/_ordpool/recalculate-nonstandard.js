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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.NonstandardRun = exports.withoutMarks = exports.judge = exports.readNonstandardOptions = void 0;
/**
 * Takes the mark "non-standard" (bit 5 of the flags) off stored transactions
 * that carry it only because the esplora server gave an anchor output they
 * spend the type "unknown".
 *
 * MUTATES PRODUCTION DATA, and only when someone starts it: it is a program of
 * its own, not part of the backend service. No restart, no deploy and no
 * version number starts or continues a run.
 *
 * Run from the build root, with the config of the backend in
 * MEMPOOL_CONFIG_FILE:
 *
 *   MODE=dry-run TEMPLATES=yes START=863501 END=981000 CONTROL=971000,980800 \
 *     PAUSE_MS=50 PAUSE_FROM=03:20 PAUSE_TO=04:30 MIN_FREE_GB=100 DISK_PATH=/ \
 *     node tasks/_ordpool/recalculate-nonstandard.js
 *
 *   MODE          dry-run computes, writes and compares inside a transaction and
 *                 rolls it back; write commits it
 *   TEMPLATES     yes also works on the expected blocks (blocks_templates), no
 *                 leaves them alone
 *   START, END    a range of heights, both ends included. Up to 863500 spending an
 *                 anchor output was non-standard, so no mark there is wrong
 *   CONTROL       required for a dry run, refused for write: heights that are known
 *                 to hold a wrong mark. The run fails when it finds none in one
 *   PAUSE_MS      pause after every block and after every request to the node
 *   PAUSE_FROM, PAUSE_TO
 *                 a time of day, Berlin time, in which no block is started; it
 *                 may go past midnight
 *   MIN_FREE_GB   the run stops when DISK_PATH has less free space than this
 *   FLAG_LOG      required for write, which appends every row it changes; refused
 *                 for a dry run. recalculate-blocks.js with KIND=flags-undo takes
 *                 the run back with it, and only then an earlier KIND=flags run
 *
 * A row without a marked transaction is done once it is read. For the others
 * only the marked transactions are fetched. The mark goes where a transaction
 * spends an anchor output and the rule of the backend (Common.isNonStandard, at
 * the height of the block) calls it standard. It is never set, and a
 * transaction that is standard for another reason keeps it and is counted.
 *
 * The same command continues a run that was stopped: rows that are done hold no
 * wrong mark any more. SIGTERM and SIGINT stop it after the current row, any
 * error ends it with that row rolled back.
 * Exit code: 0 complete, 1 stopped by an error, 2 wrong usage, 3 stopped by a signal.
 */
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const rbitcoin_readiness_1 = require("../../api/_ordpool/rbitcoin-readiness");
const bitcoin_api_factory_1 = __importDefault(require("../../api/bitcoin/bitcoin-api-factory"));
const common_1 = require("../../api/common");
const ordpool_parser_flag_version_1 = require("../../api/ordpool-parser-flag-version");
const transaction_utils_1 = __importDefault(require("../../api/transaction-utils"));
const mempool_interfaces_1 = require("../../mempool.interfaces");
const flag_log_1 = require("./flag-log");
const locked_run_1 = require("./locked-run");
const manual_run_1 = require("./manual-run");
const USAGE = 'MODE=dry-run|write TEMPLATES=yes|no START=n END=n [CONTROL=n,n] [FLAG_LOG=path] PAUSE_MS=n PAUSE_FROM=hh:mm PAUSE_TO=hh:mm MIN_FREE_GB=n DISK_PATH=path node tasks/_ordpool/recalculate-nonstandard.js';
const ANCHOR_SCRIPT = '51024e73';
/** Transactions fetched with one request. */
const FETCH_SIZE = 50;
/** Every setting is required and none is defaulted. */
function readNonstandardOptions(env) {
    if (env.MODE !== 'dry-run' && env.MODE !== 'write') {
        throw new Error(`MODE is neither dry-run nor write: ${env.MODE}`);
    }
    if (env.TEMPLATES !== 'yes' && env.TEMPLATES !== 'no') {
        throw new Error(`TEMPLATES is neither yes nor no: ${env.TEMPLATES}`);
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
    if (!env.DISK_PATH) {
        throw new Error('DISK_PATH is missing');
    }
    const start = (0, manual_run_1.readWhole)(env, 'START');
    const end = (0, manual_run_1.readWhole)(env, 'END');
    if (start > end) {
        throw new Error(`START ${start} is above END ${end}`);
    }
    const control = env.CONTROL ? env.CONTROL.split(',').map((height) => (0, manual_run_1.readWhole)({ CONTROL: height }, 'CONTROL')) : [];
    const outside = control.filter((height) => height < start || height > end);
    if (outside.length) {
        throw new Error(`CONTROL names ${outside.join(' ')}, outside START and END`);
    }
    return {
        write, start, end, control,
        templates: env.TEMPLATES === 'yes',
        pauseMs: (0, manual_run_1.readWhole)(env, 'PAUSE_MS'),
        dailyPause: (0, manual_run_1.readDailyPause)(env),
        minFreeBytes: (0, manual_run_1.readWhole)(env, 'MIN_FREE_GB') * 1e9,
        diskPath: env.DISK_PATH,
        flagLog: env.FLAG_LOG ?? null,
    };
}
exports.readNonstandardOptions = readNonstandardOptions;
const isMarked = ({ flags }) => (BigInt(flags ?? 0) & mempool_interfaces_1.TransactionFlags.nonstandard) !== 0n;
/** What a marked transaction is by the rule of the backend. */
function judge(tx, height) {
    if (!tx || tx.vin.some((vin) => !vin.is_coinbase && !vin.prevout)) {
        return 'unknown';
    }
    if (common_1.Common.isNonStandard(transaction_utils_1.default.extendMempoolTransaction(tx), height)) {
        return 'nonstandard';
    }
    return tx.vin.some((vin) => vin.prevout?.scriptpubkey === ANCHOR_SCRIPT) ? 'cleared' : 'otherCause';
}
exports.judge = judge;
/** Takes the mark off the named transactions and proves that nothing else in the text moved. */
function withoutMarks(text, txids) {
    const transactions = JSON.parse(text);
    const changes = [];
    for (const tx of transactions) {
        if (tx.flags === undefined || !txids.has(tx.txid) || !isMarked(tx)) {
            continue;
        }
        const before = tx.flags;
        const flags = BigInt(before) & ~mempool_interfaces_1.TransactionFlags.nonstandard;
        // A number stays one as long as it can hold the value.
        tx.flags = typeof before === 'number' && Number.isSafeInteger(before) ? Number(flags) : flags.toString();
        changes.push([tx.txid, before, tx.flags]);
    }
    const result = JSON.stringify(transactions);
    for (const [txid, before, after] of changes) {
        if ((BigInt(before) ^ BigInt(after)) !== mempool_interfaces_1.TransactionFlags.nonstandard) {
            throw new Error(`${txid} would change from ${before} to ${after}`);
        }
    }
    if ((0, flag_log_1.undoChanges)(result, changes) !== text) {
        throw new Error('the stored text could not be restored to the character');
    }
    return { text: result, changes };
}
exports.withoutMarks = withoutMarks;
class NonstandardRun extends locked_run_1.LockedRun {
    options;
    sources;
    counts = {};
    tables;
    constructor(options, sources, stop) {
        super(options.write, stop, (line) => sources.log(line));
        this.options = options;
        this.sources = sources;
        this.tables = options.templates ? ['blocks_summaries', 'blocks_templates'] : ['blocks_summaries'];
        for (const table of this.tables) {
            this.counts[table] = { changedRows: 0, unchangedRows: 0, withoutRow: 0, leftToBackend: 0, unreadable: 0, cleared: 0, nonstandard: 0, otherCause: 0, unknown: 0 };
        }
    }
    async runLocked() {
        const { write, start, end, control, pauseMs, dailyPause, minFreeBytes, diskPath, flagLog } = this.options;
        const { log } = this.sources;
        if (write) {
            await this.logWriter().markCut();
        }
        const blocks = await this.selectBlocks();
        log(`${write ? 'write' : 'dry run'}, heights ${start} to ${end}, ${blocks.length} blocks, ${this.tables.join(' and ')}, pause ${pauseMs} ms and from ${dailyPause.from} to ${dailyPause.to}, at least ${minFreeBytes / 1e9} GB free on ${diskPath}`);
        const wrong = new Set();
        let done = 0;
        let last = 'none';
        const progress = () => `${done} of ${blocks.length} blocks, the last one ${last}, ${JSON.stringify(this.counts)}`;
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
                const verdicts = new Map();
                for (const table of this.tables) {
                    const cleared = await this.recalculate(table, height, hash, verdicts);
                    if (cleared === null) {
                        log(`stopped, ${progress()}`);
                        return 'stopped';
                    }
                    if (cleared && table === 'blocks_summaries') {
                        wrong.add(height);
                    }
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
            throw new Error(`no wrong mark found at ${without.join(' ')}, which CONTROL names, ${progress()}`);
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
    /** The blocks of the best chain in the range, from below. */
    async selectBlocks() {
        const { start, end } = this.options;
        const rows = await this.query('SELECT height, hash FROM blocks WHERE stale = 0 AND height BETWEEN ? AND ? ORDER BY height', [start, end]);
        const found = new Set(rows.map((row) => row.height));
        const missing = [];
        for (let height = start; height <= end; height++) {
            if (!found.has(height)) {
                missing.push(height);
            }
        }
        if (missing.length) {
            throw new Error(`no block is stored at ${missing.length} heights, the first is ${missing[0]}`);
        }
        return rows;
    }
    /** One row of one table: how many marks went. Null: a signal came before the row was written. */
    async recalculate(table, height, hash, verdicts) {
        const counts = this.counts[table];
        const column = flag_log_1.FLAG_COLUMNS[table];
        const name = `block ${height} ${hash}${table === 'blocks_templates' ? ' template' : ''}`;
        const [row] = await this.query(`SELECT ${column} AS transactions, version FROM ${table} WHERE id = ?`, [hash]);
        if (!row) {
            counts.withoutRow++;
            return 0;
        }
        if (table === 'blocks_summaries' && row.version < ordpool_parser_flag_version_1.ORDPOOL_PARSER_FLAG_GENERATION) {
            counts.leftToBackend++;
            return 0;
        }
        const stored = JSON.parse(row.transactions ?? '[]');
        const marked = stored.filter(isMarked).map((tx) => tx.txid);
        if (!marked.length) {
            counts.unchangedRows++;
            return 0;
        }
        if (JSON.stringify(stored) !== row.transactions || new Set(stored.map((tx) => tx.txid)).size !== stored.length) {
            counts.unreadable++;
            this.sources.log(`${name}: the row does not hold the text the backend writes, left as it is`);
            return 0;
        }
        if (!await this.judgeAll(marked, height, verdicts)) {
            return null;
        }
        const wrong = new Set(marked.filter((txid) => verdicts.get(txid) === 'cleared'));
        const cleared = wrong.size ? await this.clear(table, height, hash, wrong) : 0;
        const kept = { nonstandard: 0, otherCause: 0, unknown: 0 };
        for (const txid of marked) {
            const verdict = verdicts.get(txid);
            if (verdict && verdict !== 'cleared') {
                kept[verdict]++;
            }
        }
        counts.cleared += cleared;
        counts.nonstandard += kept.nonstandard;
        counts.otherCause += kept.otherCause;
        counts.unknown += kept.unknown;
        counts[cleared ? 'changedRows' : 'unchangedRows']++;
        if (cleared || kept.otherCause || kept.unknown) {
            this.sources.log(`${name}: ${marked.length} of ${stored.length} marked, ${cleared} cleared, ${kept.nonstandard} non-standard, ${kept.otherCause} standard for another reason, ${kept.unknown} unknown to the node`);
        }
        return cleared;
    }
    /** Fetches the transactions that have no verdict yet. False: a signal came first. */
    async judgeAll(txids, height, verdicts) {
        const open = txids.filter((txid) => !verdicts.has(txid));
        for (let i = 0; i < open.length; i += FETCH_SIZE) {
            if (this.stop.aborted) {
                return false;
            }
            const asked = open.slice(i, i + FETCH_SIZE);
            const answered = new Map((await this.sources.readTransactions(asked)).map((tx) => [tx.txid, tx]));
            for (const txid of asked) {
                verdicts.set(txid, judge(answered.get(txid), height));
            }
            await this.pause(this.options.pauseMs);
        }
        return !this.stop.aborted;
    }
    /**
     * Writes one row. It is locked from the read to the write, so nothing the
     * backend stores in between is lost, and the log has it on disk before it is
     * committed. The version stays: the row holds what the backend would compute.
     */
    async clear(table, height, hash, wrong) {
        const column = flag_log_1.FLAG_COLUMNS[table];
        return this.transaction(async (query) => {
            const [row] = await query(`SELECT ${column} AS transactions, version FROM ${table} WHERE id = ? FOR UPDATE`, [hash]);
            if (!row) {
                return 0;
            }
            const { text, changes } = withoutMarks(row.transactions, wrong);
            if (!changes.length) {
                return 0;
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
            return changes.length;
        });
    }
}
exports.NonstandardRun = NonstandardRun;
if (require.main === module) {
    (0, manual_run_1.startManually)({
        name: 'non-standard',
        usage: USAGE,
        prepare: async () => {
            const options = readNonstandardOptions(process.env);
            return { options, flagLog: options.flagLog === null ? null : await flag_log_1.FlagLogWriter.open(options.flagLog) };
        },
        run: ({ options, flagLog }, stop, log) => new NonstandardRun(options, {
            readTransactions: async (txids) => {
                // Only the backend service polls on a timer; without an answer the gate stays closed.
                const gate = (0, rbitcoin_readiness_1.esploraReadiness)();
                await gate?.poll();
                if (gate && !gate.isReady()) {
                    throw new Error(`the esplora server is not ready: ${gate.why()}`);
                }
                return bitcoin_api_factory_1.default.$getRawTransactions(txids);
            },
            freeBytes: async (place) => { const { bavail, bsize } = await fs.promises.statfs(place); return bavail * bsize; },
            now: () => new Date(),
            flagLog,
            log,
        }, stop).run(),
    });
}
