"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const ordpool_parser_1 = require("ordpool-parser");
const parsed_content_1 = require("../../_ordpool/parsed-content");
const ordpool_tx_fetch_helper_1 = require("./ordpool-tx-fetch.helper");
const FIRST_IMAGE_FILE = {
    kind: 'atomical',
    parse: (transaction) => {
        const file = ordpool_parser_1.AtomicalParserService.parse(transaction)?.getFiles().find((f) => (0, ordpool_parser_1.isImageContentType)(f.contentType));
        return file && { contentType: (0, parsed_content_1.ownText)(file.contentType), data: Uint8Array.from(file.data) };
    },
    bytes: (file) => 500 + (file ? file.data.length + 2 * file.contentType.length : 0),
};
const THE_FILE = { name: 'file', of: (file) => file, bytes: FIRST_IMAGE_FILE.bytes };
/**
 * Atomicals carry their CBOR-decoded files as a list. The atlas / preview
 * consumers need a single renderable image, so we expose a "first image" API
 * that mirrors $getFirstImageInscription on the inscriptions side.
 *
 * The list of files is set by the operation type (NFT/FT/DFT/DAT/etc.) — see
 * the Atomicals parser for the details. We don't filter on operation here;
 * any file with an image MIME counts.
 */
class OrdpoolAtomicalsApi {
    $getFirstAtomicalImage(txid) {
        return parsed_content_1.parsedContent.get({ reading: FIRST_IMAGE_FILE, part: THE_FILE, txid, fetchTx: ordpool_tx_fetch_helper_1.$fetchTxByTxid, use: (file, settled) => ({ ...file, settled }), usesPlace: false });
    }
}
exports.default = new OrdpoolAtomicalsApi();
