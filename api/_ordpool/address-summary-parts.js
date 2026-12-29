"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.readSummaryInParts = exports.fullSummaryRequest = exports.SUMMARY_PART_ROWS = void 0;
const esplora_proxy_limits_1 = require("./esplora-proxy-limits");
// HACK -- Ordpool: the full balance history of an address or a script, read from
// rbitcoin in parts.
//
// ordpool.space draws the balance chart from `/txs/summary?limit=5000`. rbitcoin
// gives every request its own page read budget, so a history that is refused as
// one page of 5000 rows (`page read budget exceeded`, `sh-creates-fallback.ts`)
// can be read as five pages of 1000. The parts are read one after the other: a
// large script has a single slot in rbitcoin, parallel parts would wait for each
// other. Nothing is sent to the visitor before the last part is there, so an
// answer never holds rows of two servers.
/** Rows of one part. */
exports.SUMMARY_PART_ROWS = 1000;
const TXID = /^[0-9a-f]{64}$/i;
/**
 * The path and the start cursor of a request for a history at its full length,
 * null for every other request. `url` is mount-stripped and in its public form
 * (`publicQuery`). A request with `order` or `offset`, a shorter `limit` or a
 * cursor that is not one txid goes to the server as it is.
 */
function fullSummaryRequest(url) {
    const q = url.indexOf('?');
    if (q === -1) {
        return null;
    }
    const path = url.slice(0, q);
    if (!/^\/(address|scripthash)\/[^/]+\/txs\/summary$/.test(path)) {
        return null;
    }
    const params = new URLSearchParams(url.slice(q + 1));
    if (params.get('limit') !== String(esplora_proxy_limits_1.MAX_SUMMARY_LIMIT) || params.has('order') || params.has('offset')) {
        return null;
    }
    const cursors = params.getAll('after_txid');
    if (cursors.length === 0) {
        return { path, cursor: null };
    }
    return cursors.length === 1 && TXID.test(cursors[0]) ? { path, cursor: cursors[0] } : null;
}
exports.fullSummaryRequest = fullSummaryRequest;
function rowsOf(part) {
    const rows = JSON.parse(part.body.toString('utf8'));
    if (!Array.isArray(rows) || rows.some((row) => typeof row?.txid !== 'string')) {
        throw new Error('the history summary is not a list of transactions');
    }
    return rows;
}
/**
 * Reads the history after `cursor` in parts of `SUMMARY_PART_ROWS`, up to
 * `MAX_SUMMARY_LIMIT` rows. `read` sends one request and resolves with its
 * complete answer.
 *
 * A new block between two parts changes nothing, because each part starts after
 * a txid. A reorg can: rbitcoin answers 422 when the last transaction of the
 * part before is gone, and a transaction that comes a second time was mined
 * again in another block. Either way the read starts over, once.
 */
async function readSummaryInParts(path, cursor, read) {
    for (let attempt = 0; attempt < 2; attempt++) {
        const rows = new Map();
        let headers = {};
        let after = cursor;
        let hasMoved = false;
        while (rows.size < esplora_proxy_limits_1.MAX_SUMMARY_LIMIT) {
            const isFirst = rows.size === 0;
            const part = await read(`${path}?limit=${exports.SUMMARY_PART_ROWS}${after ? `&after_txid=${after}` : ''}`);
            // On the first part a 422 is about the visitor's own cursor.
            if (part.status === 422 && !isFirst) {
                hasMoved = true;
                break;
            }
            if (part.status !== 200) {
                return { kind: 'answer', part };
            }
            if (isFirst) {
                headers = part.headers;
            }
            const found = rowsOf(part);
            hasMoved = found.some(({ txid }) => rows.has(txid));
            if (hasMoved) {
                break;
            }
            for (const row of found) {
                rows.set(row.txid, row);
            }
            if (found.length < exports.SUMMARY_PART_ROWS) {
                break;
            }
            after = found[found.length - 1].txid;
        }
        if (!hasMoved) {
            return { kind: 'rows', headers, body: Buffer.from(JSON.stringify([...rows.values()])) };
        }
    }
    return { kind: 'moved' };
}
exports.readSummaryInParts = readSummaryInParts;
