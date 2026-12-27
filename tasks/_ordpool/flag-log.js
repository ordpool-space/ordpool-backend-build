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
exports.FlagLogReader = exports.FlagLogWriter = exports.undoChanges = exports.sha256 = exports.tableOf = exports.FLAG_COLUMNS = void 0;
const crypto_1 = require("crypto");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
/** The two tables that keep flags, and the column each keeps them in: the transactions of a block, and those of its expected block (the template). */
exports.FLAG_COLUMNS = { blocks_summaries: 'transactions', blocks_templates: 'template' };
const tableOf = ({ table }) => table ?? 'blocks_summaries';
exports.tableOf = tableOf;
/** Stands behind a line that was only half written. */
const CUT = '{"cut":true}';
const sha256 = (text) => (0, crypto_1.createHash)('sha256').update(text, 'utf8').digest('hex');
exports.sha256 = sha256;
/**
 * The stored text a block had before: puts the old flags of the log back into
 * the new text. The recalculation proves each block with it before it is
 * written, and `KIND=flags-undo` takes the block back with it.
 */
function undoChanges(text, changes) {
    const transactions = JSON.parse(text);
    const byTxid = new Map(transactions.map((tx) => [tx.txid, tx]));
    for (const [txid, before, after] of changes) {
        const tx = byTxid.get(txid);
        if (!tx) {
            throw new Error(`the log names ${txid}, which the summary does not hold`);
        }
        if (tx.flags !== after) {
            throw new Error(`the flags of ${txid} are ${JSON.stringify(tx.flags)}, not ${JSON.stringify(after)} as logged`);
        }
        tx.flags = before;
    }
    return JSON.stringify(transactions);
}
exports.undoChanges = undoChanges;
function parseEntry(line) {
    let entry;
    try {
        entry = JSON.parse(line);
    }
    catch {
        return null;
    }
    const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
    const isFlags = (value) => typeof value === 'string' || typeof value === 'number';
    const valid = entry !== null && typeof entry === 'object'
        && (entry.table === undefined || entry.table === 'blocks_templates')
        && [entry.height, entry.from, entry.to].every(Number.isInteger)
        && [entry.hash, entry.before, entry.after].every(isHash)
        && Array.isArray(entry.changes)
        && entry.changes.every((c) => Array.isArray(c) && c.length === 3 && isHash(c[0]) && isFlags(c[1]) && isFlags(c[2]));
    return valid ? entry : null;
}
/** Appends the recalculated blocks to a file that only its owner can read. */
class FlagLogWriter {
    path;
    file;
    constructor(path, file) {
        this.path = path;
        this.file = file;
    }
    static async open(file) {
        let handle;
        let created = true;
        try {
            handle = await fs.promises.open(file, 'ax+', 0o600);
        }
        catch (e) {
            if (e.code !== 'EEXIST') {
                throw e;
            }
            created = false;
            handle = await fs.promises.open(file, 'a+');
        }
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) {
            await handle.close();
            throw new Error(`${file} is not a file with the permissions 600`);
        }
        if (created) {
            const folder = await fs.promises.open(path.dirname(file), 'r');
            try {
                await folder.sync();
            }
            finally {
                await folder.close();
            }
        }
        return new FlagLogWriter(file, handle);
    }
    /** Marks a last line that an earlier run only half wrote. Only the run that holds the lock of the database may call it. */
    async markCut() {
        const { size } = await this.file.stat();
        if (size === 0) {
            return;
        }
        let tail = '';
        for (let length = Math.min(size, 65_536);; length = Math.min(size, length * 2)) {
            const { buffer } = await this.file.read(Buffer.alloc(length), 0, length, size - length);
            const from = buffer.lastIndexOf('\n', -2);
            if (from !== -1 || length === size) {
                tail = buffer.toString('utf8', from + 1);
                break;
            }
        }
        const ended = tail.endsWith('\n');
        const line = ended ? tail.slice(0, -1) : tail;
        if (ended && (line === CUT || parseEntry(line))) {
            return;
        }
        await this.write(`${ended ? '' : '\n'}${CUT}\n`);
    }
    async append(entry) {
        await this.write(`${JSON.stringify(entry)}\n`);
    }
    async close() { await this.file.close(); }
    /** Returns once the disk has it. */
    async write(text) {
        await this.file.appendFile(text);
        await this.file.sync();
    }
}
exports.FlagLogWriter = FlagLogWriter;
/** Reads what a `FlagLogWriter` wrote. */
class FlagLogReader {
    path;
    file;
    constructor(path, file) {
        this.path = path;
        this.file = file;
    }
    static async open(file) {
        return new FlagLogReader(file, await fs.promises.open(file, 'r'));
    }
    /**
     * Every entry of the file by block hash, in the order of the file. A line that
     * cannot be read is only accepted where a run was cut off: at the end of the
     * file, or before the mark the next run set. That mark can have been cut off
     * itself.
     */
    async blocks() {
        const blocks = new Map();
        let unread = 0;
        let number = 0;
        for await (const { text, offset, length } of this.lines()) {
            number++;
            if (text === CUT) {
                unread = 0;
                continue;
            }
            const entry = parseEntry(text);
            if (unread && !(entry === null && CUT.startsWith(text))) {
                throw new Error(`line ${unread} of ${this.path} cannot be read`);
            }
            if (!entry) {
                unread ||= number;
                continue;
            }
            const { changes: _changes, ...block } = entry;
            const known = blocks.get(entry.hash);
            const logged = { ...block, offset, length };
            if (known) {
                known.push(logged);
            }
            else {
                blocks.set(entry.hash, [logged]);
            }
        }
        return blocks;
    }
    async changes({ offset, length }) {
        const { buffer } = await this.file.read(Buffer.alloc(length), 0, length, offset);
        const entry = parseEntry(buffer.toString('utf8'));
        if (!entry) {
            throw new Error(`${this.path} changed while it was read`);
        }
        return entry.changes;
    }
    async close() { await this.file.close(); }
    /** The lines with their place in the file in bytes; the text after the last line break counts as one. */
    async *lines() {
        let parts = [];
        let offset = 0;
        const take = () => {
            const line = Buffer.concat(parts);
            parts = [];
            return { text: line.toString('utf8'), offset, length: line.length };
        };
        for await (const chunk of this.file.createReadStream({ start: 0, autoClose: false })) {
            let from = 0;
            for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
                parts.push(chunk.subarray(from, end));
                const line = take();
                yield line;
                offset += line.length + 1;
                from = end + 1;
            }
            if (from < chunk.length) {
                parts.push(chunk.subarray(from));
            }
        }
        if (parts.length) {
            yield take();
        }
    }
}
exports.FlagLogReader = FlagLogReader;
