"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.serveInscription = exports.keptInscriptionBytes = exports.keepInscription = void 0;
const ordpool_parser_1 = require("ordpool-parser");
const parsed_content_1 = require("../../_ordpool/parsed-content");
/** Memory of a `KeptInscription` besides its body and its two free texts: the object, the ids and the empty buffer. */
const KEPT_INSCRIPTION_BYTES = 500;
function keepInscription(inscription) {
    const contentEncoding = inscription.getContentEncoding();
    const delegate = inscription.getDelegate();
    return {
        inscriptionId: (0, parsed_content_1.ownText)(`${inscription.inscriptionId}`),
        contentType: inscription.contentType === undefined ? undefined : (0, parsed_content_1.ownText)(inscription.contentType),
        contentEncoding: contentEncoding === undefined ? undefined : (0, parsed_content_1.ownText)(contentEncoding),
        delegate: delegate ? (0, parsed_content_1.ownText)(delegate) : undefined,
        hasBody: inscription.hasBody,
        body: Uint8Array.from(inscription.getDataRaw()),
    };
}
exports.keepInscription = keepInscription;
function keptInscriptionBytes(kept) {
    return KEPT_INSCRIPTION_BYTES + kept.body.length + 2 * ((kept.contentType?.length ?? 0) + (kept.contentEncoding?.length ?? 0));
}
exports.keptInscriptionBytes = keptInscriptionBytes;
/** A kept inscription for one request. The decoded body lives as long as this object, never with the kept one. */
function serveInscription(kept, settled) {
    let decoded;
    const decode = () => decoded ??= (0, ordpool_parser_1.getDecodedContent)(kept.contentEncoding, kept.body);
    return {
        settled,
        inscriptionId: kept.inscriptionId,
        contentType: kept.contentType,
        hasBody: kept.hasBody,
        contentSize: kept.body.length,
        getContentEncoding: () => kept.contentEncoding,
        getDelegate: () => kept.delegate,
        getDataRaw: () => kept.body,
        getContent: async () => (0, ordpool_parser_1.bytesToUnicodeString)(await decode()),
        getDataUri: async () => (0, ordpool_parser_1.bytesToDataUri)(await decode(), kept.contentType),
    };
}
exports.serveInscription = serveInscription;
