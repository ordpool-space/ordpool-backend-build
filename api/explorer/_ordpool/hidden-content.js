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
exports.isHidden = exports.isHiddenListKnown = exports.loadHiddenList = exports.parseHiddenList = exports.checkHiddenList = exports.invalidHiddenEntries = exports.isHiddenInscription = void 0;
const fs = __importStar(require("fs"));
const config_1 = __importDefault(require("../../../config"));
const logger_1 = __importDefault(require("../../../logger"));
/**
 * Normalises an inscription id or bare txid to its leading 64-hex txid.
 * Returns null when the input doesn't start with a txid.
 */
function leadingTxid(value) {
    const match = value.toLowerCase().match(/^[0-9a-f]{64}/);
    return match ? match[0] : null;
}
/**
 * Pure membership check: is `inscriptionIdOrTxid` covered by `hidden`?
 *
 * Both sides are normalised to their leading txid, so one hidden entry
 * (`<txid>` or `<txid>i0`) matches every form the content routes accept:
 * `<txid>`, `<txid>i0`, `<txid>i37`, any letter case. The bare-txid form is
 * what the block-overview atlas requests (`/content/<txid>`), so txid-level
 * matching is required, not exact-id matching.
 */
function isHiddenInscription(hidden, inscriptionIdOrTxid) {
    const txid = leadingTxid(inscriptionIdOrTxid);
    if (txid === null) {
        return false;
    }
    return hidden.some((entry) => leadingTxid(entry) === txid);
}
exports.isHiddenInscription = isHiddenInscription;
/** A hidden-list entry: a txid, or an inscription id `<txid>i<n>`, any letter case. */
const HIDDEN_ENTRY = /^[0-9a-f]{64}(i\d+)?$/i;
/**
 * Positions of the entries that are not a txid or an inscription id. Such an
 * entry matches nothing, so whatever it was meant to hide stays visible.
 * Returns null when the list itself is not an array.
 */
function invalidHiddenEntries(hidden) {
    if (!Array.isArray(hidden)) {
        return null;
    }
    return hidden.flatMap((entry, index) => (typeof entry === 'string' && HIDDEN_ENTRY.test(entry) ? [] : [index]));
}
exports.invalidHiddenEntries = invalidHiddenEntries;
/**
 * Checks the configured hidden list once at boot and logs an error for every
 * entry that hides nothing. The log names the position only, never the value.
 */
function checkHiddenList(hidden = config_1.default.HIDDEN?.INSCRIPTIONS) {
    const invalid = invalidHiddenEntries(hidden);
    if (invalid === null) {
        logger_1.default.err('HIDDEN.INSCRIPTIONS is not a list; nothing is hidden', 'Ordpool');
        return;
    }
    for (const index of invalid) {
        logger_1.default.err(`HIDDEN.INSCRIPTIONS entry at position ${index} is not a txid or inscription id; it hides nothing`, 'Ordpool');
    }
}
exports.checkHiddenList = checkHiddenList;
/**
 * The hidden list of a file: one txid or inscription id per line, empty lines
 * and spaces around an id allowed. Returns the txids, or the number of the
 * first line that is neither.
 */
function parseHiddenList(text) {
    const txids = new Set();
    const lines = text.split('\n');
    for (let n = 0; n < lines.length; n++) {
        const entry = lines[n].trim();
        if (entry === '') {
            continue;
        }
        if (!HIDDEN_ENTRY.test(entry)) {
            return { invalidLine: n + 1 };
        }
        txids.add(entry.slice(0, 64).toLowerCase());
    }
    return { txids };
}
exports.parseHiddenList = parseHiddenList;
/**
 * Reads the list from the file named by HIDDEN_LIST_FILE. The list lives only
 * on the server and is never committed. A list that cannot be read as a whole
 * is no list (undefined): the log says why, never what a line holds. Without a
 * file nothing is hidden, except in production, where the file is expected.
 */
function readHiddenList() {
    const file = process.env.HIDDEN_LIST_FILE;
    if (!file) {
        if (process.env.NODE_ENV !== 'production') {
            return new Set();
        }
        logger_1.default.err('HIDDEN_LIST_FILE is not set; content is not served', 'Ordpool');
        return undefined;
    }
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    }
    catch (e) {
        logger_1.default.err(`The hidden list cannot be read (${e.code}); content is not served`, 'Ordpool');
        return undefined;
    }
    const list = parseHiddenList(text);
    if ('invalidLine' in list) {
        logger_1.default.err(`Line ${list.invalidLine} of the hidden list is not a txid or inscription id; content is not served`, 'Ordpool');
        return undefined;
    }
    return list.txids;
}
let fromFile;
/** Reads the hidden list once; the file changes only with a restart. */
function loadHiddenList() {
    fromFile = { txids: readHiddenList() };
}
exports.loadHiddenList = loadHiddenList;
function hiddenTxids() {
    if (!fromFile) {
        loadHiddenList();
    }
    return fromFile?.txids;
}
/** Whether it is known what is hidden. Until it is, no content is served. */
function isHiddenListKnown() {
    return hiddenTxids() !== undefined;
}
exports.isHiddenListKnown = isHiddenListKnown;
/**
 * Whether the inscription id / txid is hidden: by the list file, or by
 * HIDDEN.INSCRIPTIONS in the server's configuration. Everything counts as
 * hidden while the list is not known.
 */
function isHidden(inscriptionIdOrTxid) {
    const txids = hiddenTxids();
    if (!txids) {
        return true;
    }
    const txid = leadingTxid(inscriptionIdOrTxid);
    return (txid !== null && txids.has(txid)) || isHiddenInscription(config_1.default.HIDDEN.INSCRIPTIONS, inscriptionIdOrTxid);
}
exports.isHidden = isHidden;
