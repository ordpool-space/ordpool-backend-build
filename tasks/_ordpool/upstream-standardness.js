"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isNonStandardUpstream = exports.isDust = exports.endsAtScriptPath = void 0;
const common_1 = require("../../api/common");
const transaction_utils_1 = __importDefault(require("../../api/transaction-utils"));
const bitcoin_script_1 = require("../../utils/bitcoin-script");
/** A script path spend at which upstream's rule ends with "standard": no control block, another leaf version than Tapscript or a stack item above 80 bytes. */
function endsAtScriptPath({ prevout, witness }) {
    if (prevout?.scriptpubkey_type !== 'v1_p2tr' || !(witness?.length > 1)) {
        return false;
    }
    const controlBlock = witness[witness.length - 1];
    return !controlBlock.length
        || (parseInt(controlBlock.slice(0, 2), 16) & 0xfe) !== 0xc0
        || witness.slice(0, -2).some((item) => item.length > 160);
}
exports.endsAtScriptPath = endsAtScriptPath;
const hasAnnex = ({ prevout, witness }) => prevout?.scriptpubkey_type === 'v1_p2tr' && witness?.length > 1 && witness[witness.length - 1].startsWith('50');
function isNonStandardInput(vin, height) {
    if (vin.scriptsig.length / 2 > 1650 || (vin.scriptsig_asm ?? '').split(' ').some((op) => bitcoin_script_1.opcodes[op] > bitcoin_script_1.opcodes['OP_16'])) {
        return true;
    }
    switch (vin.prevout?.scriptpubkey_type) {
        case 'p2sh': return transaction_utils_1.default.countScriptSigops(vin.inner_redeemscript_asm) / 4 > 15;
        case 'unknown':
        case 'provably_unspendable':
        case 'empty': return true;
        case 'anchor': return common_1.Common.isNonStandardAnchor(vin, height);
        default: return hasAnnex(vin);
    }
}
function isNonStandardOutput({ scriptpubkey: script, scriptpubkey_type: type, scriptpubkey_asm: asm }) {
    switch (type) {
        case 'nonstandard':
        case 'provably_unspendable':
        case 'empty': return true;
        case 'unknown': return script.startsWith('00') || !common_1.Common.isWitnessProgram(script);
        case 'multisig': {
            const limits = (0, bitcoin_script_1.parseMultisigScript)(asm);
            return !limits || limits.n < 1 || limits.n > 3 || limits.m < 1 || limits.m > limits.n;
        }
        default: return false;
    }
}
function isDust({ scriptpubkey: script, scriptpubkey_type: type, value }) {
    const size = script.length / 2;
    return type !== 'op_return' && value < (size + (0, bitcoin_script_1.getVarIntLength)(size) + 8 + (common_1.Common.isWitnessProgram(script) ? 67 : 148)) * 3;
}
exports.isDust = isDust;
/**
 * The rule upstream mempool computes "non-standard" with (Common.isNonStandard in
 * mempool/mempool), as rows of the database were computed with it. It differs
 * from the rule of this backend in what it does not look at, and a program that
 * explains a stored flag needs to know what it says.
 */
function isNonStandardUpstream(tx, height) {
    if (tx.version > 0 && common_1.Common.isNonStandardVersion(tx, height)) {
        return true;
    }
    if (tx.weight > 400_000 || common_1.Common.getNonWitnessSize(tx) < 65 || (tx.sigops ?? 0) > 16_000 || common_1.Common.isNonStandardLegacySigops(tx, height)) {
        return true;
    }
    for (const vin of tx.vin) {
        if (vin.is_coinbase) {
            return false;
        }
        if (isNonStandardInput(vin, height)) {
            return true;
        }
        if (endsAtScriptPath(vin)) {
            return false;
        }
    }
    for (const vout of tx.vout) {
        if (isNonStandardOutput(vout)) {
            return true;
        }
        // The first dust output decides, whatever follows it.
        if (isDust(vout)) {
            return !common_1.Common.isStandardEphemeralDust(tx, height);
        }
    }
    const data = tx.vout.filter((vout) => vout.scriptpubkey_type === 'op_return');
    return data.length > 0 && !common_1.Common.isStandardOpReturn(data.reduce((bytes, vout) => bytes + vout.scriptpubkey.length / 2, 0), data.length, height);
}
exports.isNonStandardUpstream = isNonStandardUpstream;
