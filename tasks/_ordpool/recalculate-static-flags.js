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
exports.StaticFlagRun = exports.spread = exports.readStaticFlagOptions = void 0;
/**
 * Compares the stored flags of mempool with the ones the backend computes, and
 * corrects the ones named in BITS.
 *
 * MUTATES PRODUCTION DATA with MODE=write, and only when someone starts it: it is
 * a program of its own, not part of the backend service. No restart, no deploy
 * and no version number starts or continues a run.
 *
 * Run from the build root, with the config of the backend in
 * MEMPOOL_CONFIG_FILE:
 *
 *   MODE=compare SAMPLE=200 START=0 END=981000 \
 *     PAUSE_MS=0 PAUSE_FROM=03:20 PAUSE_TO=04:30 MIN_FREE_GB=100 DISK_PATH=/ \
 *     node tasks/_ordpool/recalculate-static-flags.js
 *   MODE=dry-run BITS=nonstandard,coinjoin START=767505 END=981000 CONTROL=971000 ...
 *   MODE=write BITS=nonstandard,coinjoin START=767505 END=981000 FLAG_LOG=path ...
 *   MODE=write BITS=nonstandard,coinjoin START=0 END=981000 HEIGHTS_FILE=path SOURCE=bitcoind FLAG_LOG=path ...
 *
 *   MODE          compare only reads and takes no lock, so it may go on beside a
 *                 run that writes; dry-run computes, writes and compares inside a
 *                 transaction and rolls it back; write commits it
 *   SAMPLE        required for compare, refused otherwise: "all", or how many
 *                 blocks, spread evenly over the stored ones, the first and the
 *                 last included
 *   SOURCE        who gives the transactions of a block: "esplora", as without
 *                 this setting, or "bitcoind", which is asked for one block
 *                 after the other
 *   BITS          required for dry-run and write, refused for compare: the flags
 *                 to correct, by the names below. Every other flag is compared
 *                 and counted, and stays as it is stored
 *   START, END    a range of heights, both ends included. compare leaves out a
 *                 height without a stored block and names their number at the
 *                 end; dry-run and write end at once when there is one
 *   HEIGHTS_FILE  for dry-run and write, refused for compare: a file with one
 *                 height per line, in any order. The run visits these heights
 *                 only and judges each block anew, and ends at once when no block
 *                 is stored at one of them; what is stored at the others does not
 *                 matter. A line that is no height, a height that stands there
 *                 twice and one outside START and END are refused
 *   CONTROL       required for a dry run, refused otherwise: heights that are known
 *                 to hold a wrong flag of BITS, with HEIGHTS_FILE out of that file.
 *                 The run fails when it finds none in one
 *   PAUSE_MS      pause after every block
 *   PAUSE_FROM, PAUSE_TO
 *                 a time of day, Berlin time, in which no block is started; it
 *                 may go past midnight
 *   MIN_FREE_GB   the run stops when DISK_PATH has less free space than this
 *   FLAG_LOG      required for write, which appends every row it changes; refused
 *                 otherwise. recalculate-blocks.js with KIND=flags-undo takes
 *                 the run back with it, and only then an earlier KIND=flags run
 *
 * Compared are the flags that follow from a transaction, the outputs it spends
 * and its height alone:
 *   rbf no_rbf v1 v2 v3 nonstandard
 *   p2pk p2ms p2pkh p2sh p2wpkh p2wsh p2tr post_quantum
 *   op_return fake_pubkey inscription fake_scripthash annex
 *   coinjoin consolidation batch_payout
 *   sighash_all sighash_none sighash_single sighash_default sighash_acp
 *
 * Not compared, and never changed:
 *   cpfp_parent, cpfp_child   depend on the other transactions of the mempool or block
 *   replacement               depends on what the mempool held before
 *   acceleration              depends on an order somebody placed
 *   every flag of ordpool-parser (ordpool_*)   recalculate-blocks.js with KIND=flags
 *   the expected blocks (blocks_templates)     their transactions need no block that holds them
 *
 * Every deviation is counted by flag, direction (set: stored, but wrong; missing:
 * right, but not stored) and reason (flag-reasons.ts). One without a reason is
 * named on its own. A block that holds one is never changed, nor is a block whose
 * row or scripts cannot be judged, and such a run ends with exit code 1.
 *
 * Rows below the current flag version are left to the backend, which computes
 * them anew. The version of a corrected row stays.
 *
 * The same command continues a run that was stopped: rows that are done hold no
 * wrong flag any more. SIGTERM and SIGINT stop it after the current row, any
 * error ends it with that row rolled back.
 * Exit code: 0 complete, 1 stopped by an error or something is left unexplained,
 * 2 wrong usage, 3 stopped by a signal.
 */
// First, because esplora-api and common import each other: loaded from this end, Common is there when esplora-api reads it.
const node_sources_1 = require("./node-sources");
const fs = __importStar(require("fs"));
const ordpool_parser_1 = require("ordpool-parser");
const ordpool_parser_flag_version_1 = require("../../api/ordpool-parser-flag-version");
const transaction_utils_1 = __importDefault(require("../../api/transaction-utils"));
const mempool_interfaces_1 = require("../../mempool.interfaces");
const flag_log_1 = require("./flag-log");
const flag_reasons_1 = require("./flag-reasons");
const manual_run_1 = require("./manual-run");
const mark_run_1 = require("./mark-run");
const USAGE = 'MODE=compare|dry-run|write [SAMPLE=all|n] [SOURCE=esplora|bitcoind] [BITS=name,name] START=n END=n [HEIGHTS_FILE=path] [CONTROL=n,n] [FLAG_LOG=path] PAUSE_MS=n PAUSE_FROM=hh:mm PAUSE_TO=hh:mm MIN_FREE_GB=n DISK_PATH=path node tasks/_ordpool/recalculate-static-flags.js';
function readSource(env) {
    const source = node_sources_1.BLOCK_SOURCES.find((known) => known === (env.SOURCE ?? 'esplora'));
    if (!source) {
        throw new Error(`SOURCE is none of ${node_sources_1.BLOCK_SOURCES.join(' ')}: ${env.SOURCE}`);
    }
    return source;
}
/** The heights of a file, one per line, the last one with or without a line break. */
function readHeights(text, start, end) {
    const heights = new Set();
    for (const [i, line] of text.replace(/\n$/, '').split('\n').entries()) {
        const refuse = (why) => { throw new Error(`line ${i + 1} of HEIGHTS_FILE ${why}`); };
        if (!/^\d+$/.test(line)) {
            refuse(`is not a height: ${JSON.stringify(line)}`);
        }
        const height = Number(line);
        if (height < start || height > end) {
            refuse(`names ${height}, outside START and END`);
        }
        if (heights.has(height)) {
            refuse(`names ${height} a second time`);
        }
        heights.add(height);
    }
    return heights;
}
/** Every setting is required in its mode and none is defaulted, except that without SOURCE it is esplora and without HEIGHTS_FILE the whole range. */
function readStaticFlagOptions(env, readFile) {
    const source = readSource(env);
    if (env.MODE === 'compare') {
        for (const name of ['BITS', 'CONTROL', 'FLAG_LOG', 'HEIGHTS_FILE']) {
            if (env[name] !== undefined) {
                throw new Error(`MODE=compare changes nothing, ${name} has no meaning`);
            }
        }
        const options = (0, mark_run_1.readRunOptions)(env);
        const sample = env.SAMPLE === 'all' ? null : (0, manual_run_1.readWhole)(env, 'SAMPLE');
        if (sample !== null && (sample < 2 || sample > options.end - options.start + 1)) {
            throw new Error(`SAMPLE ${sample} is not between 2 and the ${options.end - options.start + 1} heights of the range`);
        }
        return { ...options, write: false, control: [], flagLog: null, bits: null, sample, source, heights: null };
    }
    if (env.MODE !== 'dry-run' && env.MODE !== 'write') {
        throw new Error(`MODE is neither compare nor dry-run nor write: ${env.MODE}`);
    }
    if (env.SAMPLE !== undefined) {
        throw new Error('SAMPLE belongs to MODE=compare');
    }
    if (!env.BITS) {
        throw new Error('BITS is missing');
    }
    const bits = env.BITS.split(',').map((name) => {
        const flag = flag_reasons_1.STATIC_FLAGS.find((known) => known === name);
        if (!flag) {
            throw new Error(`BITS names ${name}, which is none of ${flag_reasons_1.STATIC_FLAGS.join(' ')}`);
        }
        return flag;
    });
    const options = (0, mark_run_1.readMarkOptions)(env);
    const heights = env.HEIGHTS_FILE === undefined ? null : readHeights(readFile(env.HEIGHTS_FILE), options.start, options.end);
    const unlisted = options.control.filter((height) => heights !== null && !heights.has(height));
    if (unlisted.length) {
        throw new Error(`CONTROL names ${unlisted.join(' ')}, which HEIGHTS_FILE does not`);
    }
    return { ...options, bits, sample: null, source, heights };
}
exports.readStaticFlagOptions = readStaticFlagOptions;
/** Whole numbers spread evenly over a range, both ends included. */
const spread = (start, end, count) => new Set(Array.from({ length: count }, (_, i) => start + Math.round(i * (end - start) / (count - 1))));
exports.spread = spread;
/** A script that only one of the two calls multisig: the esplora server by its type name, or Bitcoin Core's Solver. */
function findOtherMultisig(tx) {
    const outputs = [...tx.vin.map((vin) => vin.prevout), ...tx.vout];
    return outputs.find((out) => out && (out.scriptpubkey_type === 'multisig') !== ((0, ordpool_parser_1.solveScript)(out.scriptpubkey).type === 'multisig'))?.scriptpubkey ?? null;
}
class StaticFlagRun extends mark_run_1.MarkRun {
    options;
    sources;
    expected = 'no wrong flag of BITS';
    counts = { transactions: 0, changedRows: 0, unchangedRows: 0, withoutRow: 0, leftToBackend: 0, unreadable: 0, otherMultisig: 0, unexplained: 0, deviations: {} };
    /** Milliseconds spent on the database, the node and the comparison. */
    spent = { database: 0, node: 0, comparison: 0 };
    constructor(options, sources, stop) {
        super(options, sources, stop, ['blocks_summaries'], options.bits !== null);
        this.options = options;
        this.sources = sources;
    }
    tally() {
        const spent = Object.entries(this.spent).map(([name, ms]) => `${name} ${Math.round(ms)} ms`).join(', ');
        return `${JSON.stringify(this.counts)}, ${spent}`;
    }
    details() { return `${this.options.heights ? ', only the heights of HEIGHTS_FILE' : ''}, transactions from ${this.options.source}`; }
    wanted() { return this.options.heights; }
    choose(blocks) {
        const { sample } = this.options;
        if (sample === null) {
            return blocks;
        }
        // More places than blocks give every block once.
        const chosen = (0, exports.spread)(0, blocks.length - 1, sample);
        return blocks.filter((_, i) => chosen.has(i));
    }
    failure() {
        const { unexplained, unreadable, otherMultisig } = this.counts;
        return unexplained + unreadable + otherMultisig === 0 ? null
            : `${unexplained} blocks with an unexplained deviation, ${unreadable} unreadable rows and ${otherMultisig} blocks with another multisig are left as they are`;
    }
    async visit(height, hash) {
        const { counts } = this;
        const name = `block ${height} ${hash}`;
        const [row] = await this.timed('database', () => this.query('SELECT transactions, version FROM blocks_summaries WHERE id = ?', [hash]));
        if (!row) {
            counts.withoutRow++;
            return false;
        }
        if (row.version < ordpool_parser_flag_version_1.ORDPOOL_PARSER_FLAG_GENERATION) {
            counts.leftToBackend++;
            return false;
        }
        const txs = await this.timed('node', () => this.sources.readBlockTransactions(hash));
        if (this.stop.aborted) {
            return null;
        }
        const t0 = performance.now();
        const stored = JSON.parse(row.transactions ?? '[]');
        const flags = new Map(stored.map((tx) => [tx.txid, tx.flags]));
        if (!(0, mark_run_1.isReadable)(stored, row.transactions) || stored.length !== txs.length || txs.some((tx) => flags.get(tx.txid) === undefined)) {
            counts.unreadable++;
            this.sources.log(`${name}: the row holds ${stored.length} transactions, not the ${txs.length} of the block with their flags in the text the backend writes, left as it is`);
            return false;
        }
        const without = txs.find((tx) => tx.vin.some((vin) => !vin.is_coinbase && !vin.prevout));
        if (without) {
            throw new Error(`the node gives ${without.txid} without an output it spends`);
        }
        const edits = new Map();
        const found = {};
        const unexplained = [];
        let otherMultisig = false;
        for (const tx of txs) {
            const script = findOtherMultisig(tx);
            if (script !== null) {
                otherMultisig = true;
                this.sources.log(`${name}: ${tx.txid} has the script ${script}, which only one of the esplora server and Bitcoin Core calls multisig`);
            }
            for (const { flag, stored: isStored, reason } of (0, flag_reasons_1.deviationsOf)(BigInt(flags.get(tx.txid) ?? 0), transaction_utils_1.default.extendMempoolTransaction(tx), height)) {
                const kind = `${flag} ${isStored ? 'set' : 'missing'}: ${reason ?? 'unexplained'}`;
                found[kind] = (found[kind] ?? 0) + 1;
                if (reason === null) {
                    unexplained.push(`${tx.txid} ${flag} ${isStored ? 'set' : 'missing'}`);
                }
                if (this.options.bits !== null && !this.options.bits.includes(flag)) {
                    continue;
                }
                const edit = edits.get(tx.txid) ?? { set: 0n, clear: 0n };
                edit[isStored ? 'clear' : 'set'] |= mempool_interfaces_1.TransactionFlags[flag];
                edits.set(tx.txid, edit);
            }
        }
        this.spent.comparison += performance.now() - t0;
        counts.transactions += txs.length;
        for (const [kind, count] of Object.entries(found)) {
            const known = counts.deviations[kind];
            counts.deviations[kind] = { count: (known?.count ?? 0) + count, lowest: known?.lowest ?? height, highest: height };
        }
        for (const line of unexplained) {
            this.sources.log(`${name}: UNEXPLAINED ${line}`);
        }
        if (Object.keys(found).length) {
            this.sources.log(`${name}: ${txs.length} txs, ${JSON.stringify(found)}`);
        }
        if (unexplained.length) {
            counts.unexplained++;
        }
        if (otherMultisig) {
            counts.otherMultisig++;
        }
        if (unexplained.length || otherMultisig) {
            return false;
        }
        if (!edits.size) {
            counts.unchangedRows++;
            return false;
        }
        if (this.options.bits !== null) {
            await this.timed('database', () => this.writeFlags('blocks_summaries', height, hash, edits));
        }
        counts.changedRows++;
        return true;
    }
    async timed(part, work) {
        const t0 = performance.now();
        try {
            return await work();
        }
        finally {
            this.spent[part] += performance.now() - t0;
        }
    }
}
exports.StaticFlagRun = StaticFlagRun;
if (require.main === module) {
    (0, manual_run_1.startManually)({
        name: 'static flags',
        usage: USAGE,
        prepare: async () => {
            const options = readStaticFlagOptions(process.env, (path) => fs.readFileSync(path, 'utf8'));
            return { options, flagLog: options.flagLog === null ? null : await flag_log_1.FlagLogWriter.open(options.flagLog) };
        },
        run: ({ options, flagLog }, stop, log) => new StaticFlagRun(options, { ...(0, node_sources_1.nodeSources)(options.source), flagLog, log }, stop).run(),
    });
}
