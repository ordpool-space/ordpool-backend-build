"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.broadcastLogDeps = exports.recordBroadcast = exports.electrsTxFetcher = exports.traitsOf = exports.acceptedTxids = exports.MAX_ORIGIN_LENGTH = void 0;
const ordpool_parser_1 = require("ordpool-parser");
const database_1 = __importDefault(require("../../database"));
const logger_1 = __importDefault(require("../../logger"));
const esplora_fetch_1 = require("./esplora-fetch");
const esplora_proxy_limits_1 = require("./esplora-proxy-limits");
const TXID = /^[0-9a-f]{64}$/;
/** The longest `Origin` stored; a real origin is far shorter. */
exports.MAX_ORIGIN_LENGTH = 255;
/**
 * The txids electrs accepted, read from its answer.
 *
 * - `POST /tx`: a 200 whose body is the txid.
 * - `POST /txs/package`: a 200 whose body is bitcoind's `submitpackage`
 *   result (HTTP 200 whether or not the package went in). Each `tx-results`
 *   entry whose `error` is absent or null is in the mempool (newly accepted
 *   or already there); an entry with an `error` was refused, and a
 *   transaction bitcoind did not get to has no entry.
 *
 * Anything else (non-200, unparseable body) accepted nothing.
 */
function acceptedTxids(endpoint, status, body) {
    if (status !== 200) {
        return [];
    }
    if (endpoint === 'tx') {
        const txid = body.trim();
        return TXID.test(txid) ? [txid] : [];
    }
    let parsed;
    try {
        parsed = JSON.parse(body);
    }
    catch {
        return [];
    }
    const results = parsed?.['tx-results'];
    if (!results || typeof results !== 'object') {
        return [];
    }
    const txids = [];
    for (const entry of Object.values(results)) {
        const { txid, error } = (entry ?? {});
        if (typeof txid === 'string' && TXID.test(txid) && (error === undefined || error === null)) {
            txids.push(txid);
        }
    }
    return txids;
}
exports.acceptedTxids = acceptedTxids;
/** Inscriptions and ordpool flags of an Esplora-shaped transaction. */
async function traitsOf(tx) {
    return {
        inscriptionCount: ordpool_parser_1.InscriptionParserService.parse(tx).length,
        ordpoolFlags: await ordpool_parser_1.DigitalArtifactAnalyserService.analyseTransaction(tx, 0n),
    };
}
exports.traitsOf = traitsOf;
/** The electrs `GET /tx/<txid>` reader for an electrs base URL. */
function electrsTxFetcher(electrsBaseUrl) {
    const base = electrsBaseUrl.replace(/\/+$/, '');
    // Each read holds a slot of the shared Esplora limiter, class broadcast,
    // counted as one client: the log reads one transaction at a time anyway.
    return async (txid) => {
        const res = await (0, esplora_proxy_limits_1.withEsploraSlot)('broadcast', 'broadcast-log', () => (0, esplora_fetch_1.esploraFetch)(`${base}/tx/${txid}`));
        if (!res.ok) {
            throw new Error(`electrs /tx/${txid} answered ${res.status}`);
        }
        return res.json();
    };
}
exports.electrsTxFetcher = electrsTxFetcher;
const INSERT_SQL = 'INSERT INTO ordpool_broadcast_txs (txid, first_accepted_at, endpoint, origin, inscription_count, ordpool_flags) ' +
    'VALUES (?, UTC_TIMESTAMP(), ?, ?, ?, ?) ' +
    // The first acceptance wins: a second send of the same transaction keeps
    // the row as it was.
    'ON DUPLICATE KEY UPDATE txid = txid';
/**
 * Record the accepted transactions. Traits a transaction cannot be read for
 * are stored as NULL (unknown), never guessed. Resolves in every case.
 */
async function recordBroadcast(deps, endpoint, origin, txids) {
    const storedOrigin = origin === undefined || origin === '' ? null : origin.slice(0, exports.MAX_ORIGIN_LENGTH);
    for (const txid of txids) {
        let traits = null;
        try {
            traits = await traitsOf(await deps.fetchTx(txid));
        }
        catch (e) {
            logger_1.default.warn(`broadcast log: traits of ${txid} unknown: ${e instanceof Error ? e.message : e}`, 'Ordpool');
        }
        try {
            await deps.query(INSERT_SQL, [
                txid,
                endpoint,
                storedOrigin,
                traits ? traits.inscriptionCount : null,
                traits ? traits.ordpoolFlags.toString() : null,
            ]);
        }
        catch (e) {
            logger_1.default.err(`broadcast log: could not record ${txid}: ${e instanceof Error ? e.message : e}`, 'Ordpool');
        }
    }
}
exports.recordBroadcast = recordBroadcast;
/** The production dependencies: electrs at `electrsBaseUrl`, the backend's database. */
function broadcastLogDeps(electrsBaseUrl) {
    return {
        fetchTx: electrsTxFetcher(electrsBaseUrl),
        query: (sql, params) => database_1.default.query(sql, params),
    };
}
exports.broadcastLogDeps = broadcastLogDeps;
