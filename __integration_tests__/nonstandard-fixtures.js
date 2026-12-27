"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.anchorSpend = exports.ANCHOR_SPEND_HEIGHT = void 0;
/** Two transactions as rbitcoin answers them, read from api.ordpool.space on 2026-12-27. */
exports.ANCHOR_SPEND_HEIGHT = 981_800;
/** 53114761…7b1b of block 981800: spends an anchor output, whose type the server calls "unknown". */
function anchorSpend(changes = {}) {
    const script = changes.prevoutScript ?? '51024e73';
    return {
        txid: changes.txid ?? '5311476134fdc4d61a2103f9da3c6d7ed100853d44bcd2dbebe6a63220e77b1b', version: 2, locktime: 0,
        vin: [{
                txid: 'bc7cdedeab7d7814ebd07b82fcdd9371a4522e07f692f52012b3171fa40315dc', vout: 0,
                prevout: { scriptpubkey: script, scriptpubkey_asm: `OP_PUSHNUM_1 OP_PUSHBYTES_2 ${script.slice(4)}`, scriptpubkey_type: changes.prevoutType ?? 'unknown', scriptpubkey_address: 'bc1pfeessrawgf', value: 257 },
                scriptsig: '', scriptsig_asm: '', is_coinbase: false, sequence: 4294967293,
            }],
        vout: [
            { scriptpubkey: '51024e73', scriptpubkey_asm: 'OP_PUSHNUM_1 OP_PUSHBYTES_2 4e73', scriptpubkey_type: 'unknown', scriptpubkey_address: 'bc1pfeessrawgf', value: 256 },
            { scriptpubkey: '6a5d0414011400', scriptpubkey_asm: 'OP_RETURN OP_PUSHNUM_13 OP_PUSHBYTES_4 14011400', scriptpubkey_type: 'op_return', value: 0 },
        ],
        size: 80, weight: changes.weight ?? 320, sigops: 0, fee: 1,
        status: { confirmed: true, block_height: exports.ANCHOR_SPEND_HEIGHT },
    };
}
exports.anchorSpend = anchorSpend;
