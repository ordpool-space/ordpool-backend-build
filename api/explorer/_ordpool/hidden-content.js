"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.checkHiddenList = exports.invalidHiddenEntries = exports.isHidden = exports.isHiddenInscription = void 0;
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
/**
 * Returns true if the inscription id / txid is on the server-configured
 * hidden list. The list lives only in the server's (gitignored)
 * mempool-config.json under HIDDEN.INSCRIPTIONS and is never committed.
 */
function isHidden(inscriptionIdOrTxid) {
    return isHiddenInscription(config_1.default.HIDDEN.INSCRIPTIONS, inscriptionIdOrTxid);
}
exports.isHidden = isHidden;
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
