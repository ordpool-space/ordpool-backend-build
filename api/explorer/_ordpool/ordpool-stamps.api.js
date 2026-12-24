"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const ordpool_parser_1 = require("ordpool-parser");
const parsed_content_1 = require("../../_ordpool/parsed-content");
const ordpool_tx_fetch_helper_1 = require("./ordpool-tx-fetch.helper");
const STAMP = {
    kind: 'stamp',
    parse: (transaction) => {
        const parsed = ordpool_parser_1.StampParserService.parse(transaction);
        // StampParserService can also return ParsedSrc20/Src721/Src101 protocol
        // wrappers when the stamp's payload is one of those formats. Those don't
        // carry raw renderable bytes (their getDataRaw is the protocol payload,
        // not the underlying image), so we only accept ParsedStamp here.
        if (parsed?.type !== ordpool_parser_1.DigitalArtifactType.Stamp) {
            return undefined;
        }
        const stamp = parsed;
        return { contentType: (0, parsed_content_1.ownText)(stamp.contentType), data: Uint8Array.from(stamp.getDataRaw()) };
    },
    bytes: (stamp) => 500 + (stamp ? stamp.data.length + 2 * stamp.contentType.length : 0),
};
const THE_STAMP = { name: 'stamp', of: (stamp) => stamp, bytes: STAMP.bytes };
/**
 * Resolve a txid to its parsed stamp, if any.
 *
 * Stamps are tx-level (one stamp per tx), so the lookup is keyed by txid only —
 * no inscription-style index suffix. Returns undefined for txs that aren't
 * stamps and for txs that aren't on chain.
 *
 * No content-type filtering at this layer: the route serves whatever the stamp
 * carries (image/png, image/svg+xml, text/html, …). Same posture as
 * /content/<inscriptionId>: the consumer asked for this specific stamp, give
 * them the bytes.
 */
class OrdpoolStampsApi {
    $getStamp(txid) {
        return parsed_content_1.parsedContent.get({
            reading: STAMP, part: THE_STAMP, txid, fetchTx: ordpool_tx_fetch_helper_1.$fetchTxByTxid, usesPlace: false,
            use: ({ contentType, data }, settled) => ({ settled, contentType, getDataRaw: () => data }),
        });
    }
}
exports.default = new OrdpoolStampsApi();
