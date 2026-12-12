"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.storeVariableFlags = exports.lookupVariableFlags = void 0;
const ordpool_ots_flag_1 = require("./ordpool-ots-flag");
const memo = new WeakMap();
/** The memoised result for these exact inputs, or undefined. */
function lookupVariableFlags(tx) {
    if (!tx.flags) {
        return undefined;
    }
    const entry = memo.get(tx);
    if (entry === undefined
        || entry.flags !== tx.flags
        || entry.cpfpChild !== !!tx.ancestors?.length
        || entry.cpfpParent !== !!tx.descendants?.length
        || entry.replacement !== !!tx.replacement
        || entry.ots !== ((0, ordpool_ots_flag_1.getOtsFlag)(tx.txid) !== 0n)) {
        return undefined;
    }
    return entry.result;
}
exports.lookupVariableFlags = lookupVariableFlags;
/** Remembers the result `getTransactionFlags` returned on its early-return path for the tx's current inputs. */
function storeVariableFlags(tx, result) {
    if (!tx.flags) {
        return;
    }
    memo.set(tx, {
        flags: tx.flags,
        cpfpChild: !!tx.ancestors?.length,
        cpfpParent: !!tx.descendants?.length,
        replacement: !!tx.replacement,
        ots: (0, ordpool_ots_flag_1.getOtsFlag)(tx.txid) !== 0n,
        result,
    });
}
exports.storeVariableFlags = storeVariableFlags;
