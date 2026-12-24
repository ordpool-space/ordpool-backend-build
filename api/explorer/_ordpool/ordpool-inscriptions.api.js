"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const ordpool_parser_1 = require("ordpool-parser");
const parsed_content_1 = require("../../_ordpool/parsed-content");
const hidden_content_1 = require("./hidden-content");
const ordpool_tx_fetch_helper_1 = require("./ordpool-tx-fetch.helper");
const served_inscription_1 = require("./served-inscription");
const INSCRIPTIONS = {
    kind: 'inscriptions',
    parse: (transaction) => ordpool_parser_1.InscriptionParserService.parse(transaction).map(served_inscription_1.keepInscription),
    bytes: (all) => all.reduce((sum, one) => sum + (0, served_inscription_1.keptInscriptionBytes)(one), 0),
};
const inscriptionAt = (index) => ({ name: `${index}`, of: (all) => all[index], bytes: served_inscription_1.keptInscriptionBytes });
const FIRST_IMAGE = { name: 'image', of: (all) => all.find((i) => (0, ordpool_parser_1.isImageContentType)(i.contentType)), bytes: served_inscription_1.keptInscriptionBytes };
/**
 * What the first step to an inscription leaves behind: the id of its delegate and
 * whether the delegating transaction is settled, nothing else, because the request may wait for the place to read that one;
 * or what `use` made of the inscription itself.
 *
 * ord reads only the FIRST delegate field; a malformed one means no
 * delegate, and a later field is never read (getDelegate(), mapping FLD-08).
 */
async function delegateOr(inscription, use) {
    const delegate = inscription.getDelegate();
    return delegate ? { delegate, settled: inscription.settled } : { served: await use(inscription) };
}
/** The delegate's content is settled only when the transaction that names it is, too. */
const namedBy = (named) => (inscription) => ({ ...inscription, settled: inscription.settled && named.settled });
const itself = (inscription) => inscription;
class OrdpoolInscriptionsApi {
    async $getInscriptionOrDelegeate(inscriptionId, use) {
        // HACK -- Ordpool: a non-hidden inscription can delegate to a hidden
        // target. The route gates only the requested id, so gate every resolved
        // id here (the requested one and the delegate hop) before decoding its
        // witness.
        if ((0, hidden_content_1.isHidden)(inscriptionId)) {
            return undefined;
        }
        const first = await this.$getInscriptionById(inscriptionId, (inscription) => delegateOr(inscription, use ?? itself), use !== undefined);
        // Asked again after every reading: it takes time and may have been started
        // by another request.
        if (!first || (0, hidden_content_1.isHidden)(inscriptionId)) {
            return undefined;
        }
        if (first.delegate === undefined) {
            return first.served;
        }
        if ((0, hidden_content_1.isHidden)(first.delegate)) {
            return undefined;
        }
        const served = await this.$getInscriptionById(first.delegate, (inscription) => (use ?? itself)(namedBy(first)(inscription)), use !== undefined);
        return (0, hidden_content_1.isHidden)(first.delegate) ? undefined : served;
    }
    async $getInscriptionById(inscriptionId, use, usesPlace) {
        if (!(0, ordpool_parser_1.isValidInscriptionId)(inscriptionId)) {
            throw new Error('Invalid inscription ID!');
        }
        const splitted = inscriptionId.split('i');
        const txId = splitted[0];
        const inscriptionIndex = parseInt(splitted[1]);
        return this.$read(txId, inscriptionAt(inscriptionIndex), use, usesPlace);
    }
    // Find the first image-bearing inscription in a tx. Used by the block-overview
    // atlas: the parser sets ordpool_inscription_image when ANY inscription in the tx
    // is an image, so a flat `<txid>i0` lookup hits the wrong index whenever the image
    // sits behind a JSON or text inscription in a batch reveal.
    async $getFirstImageInscription(txid) {
        const first = await this.$read(txid, FIRST_IMAGE, (image) => delegateOr(image, itself), false);
        if (!first) {
            return undefined;
        }
        if (first.delegate !== undefined) {
            // delegate ids are inscription-shaped (txid + iN); resolve via the same
            // one-hop path as direct content lookups
            const served = await this.$getInscriptionOrDelegeate(first.delegate);
            return served && namedBy(first)(served);
        }
        return first.served;
    }
    $read(txid, part, use, usesPlace) {
        return parsed_content_1.parsedContent.get({ reading: INSCRIPTIONS, part, txid, fetchTx: ordpool_tx_fetch_helper_1.$fetchTxByTxid, use: (kept, settled) => use((0, served_inscription_1.serveInscription)(kept, settled)), usesPlace });
    }
}
exports.default = new OrdpoolInscriptionsApi();
