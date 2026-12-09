"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.scan = exports.findInscriptions = void 0;
/**
 * ONE-OFF DETECTION SCAN -- read-only, writes NOTHING, wired into no task.
 *
 * Mapping X-15 (ord-envelope): ord indexes no inscription below its chain's
 * `first_inscription_height`, 767430 on mainnet (ordinals/ord 0.27.0,
 * src/chain.rs:46-54; src/index/updater.rs:434-435). ordpool's parser checks no
 * height, so a valid envelope in a block between Taproot activation (709632)
 * and 767429 would get an inscription flag, a viewer and `/content` here while
 * ord knows no such inscription. Whether any exists on mainnet is unknown; this
 * scan answers it, and the maintainer decides what follows.
 *
 * It fetches each block over Bitcoin RPC (verbosity 2, the shape the indexer
 * reads) and runs every transaction through InscriptionParserService.parse.
 * Running it against production RPC competes with the live indexer, so where
 * and when it runs is the maintainer's call. Check it first on 767430, the
 * positive control (ord's first inscriptions are there), then run the range:
 *   START=767430 END=767430 node dist/tasks/_ordpool/detect-pre-first-inscription-height.js
 *   START=709632 END=767429 node dist/tasks/_ordpool/detect-pre-first-inscription-height.js
 * START and END are required, never defaulted.
 */
const ordpool_parser_1 = require("ordpool-parser");
const bitcoin_client_1 = __importDefault(require("../../api/bitcoin/bitcoin-client"));
const logger_1 = __importDefault(require("../../logger"));
const height_range_cli_1 = require("./height-range-cli");
/** Every inscription the parser finds in a block's transactions. */
function findInscriptions(height, transactions) {
    const found = [];
    for (const tx of transactions) {
        if (!tx.vin?.some((vin) => vin.witness?.length))
            continue;
        for (const inscription of ordpool_parser_1.InscriptionParserService.parse(tx)) {
            found.push({ height, inscriptionId: inscription.inscriptionId, contentType: inscription.contentType });
        }
    }
    return found;
}
exports.findInscriptions = findInscriptions;
async function scan(startHeight, endHeight) {
    const all = [];
    const t0 = Date.now();
    for (let height = startHeight; height <= endHeight; height++) {
        const hash = await bitcoin_client_1.default.getBlockHash(height);
        const block = await bitcoin_client_1.default.getBlock(hash, 2);
        const found = findInscriptions(height, (0, ordpool_parser_1.convertVerboseBlockToSimplePlus)(block));
        for (const f of found) {
            logger_1.default.info(`x15-scan: #${f.height} ${f.inscriptionId} ${f.contentType ?? '(no content type)'}`, 'Ordpool');
        }
        all.push(...found);
        const scanned = height - startHeight + 1;
        if (scanned % 500 === 0) {
            const perBlockMs = (Date.now() - t0) / scanned;
            logger_1.default.info(`x15-scan: scanned ${scanned}, found ${all.length}, ${perBlockMs.toFixed(1)}ms/block, ~${(perBlockMs * (endHeight - height) / 60000).toFixed(0)}min left`, 'Ordpool');
        }
    }
    logger_1.default.info(`x15-scan: DONE ${startHeight}..${endHeight}: ${all.length} inscriptions in ${new Set(all.map((f) => f.height)).size} blocks, ${((Date.now() - t0) / 60000).toFixed(1)}min`, 'Ordpool');
    return all;
}
exports.scan = scan;
if (require.main === module) {
    (0, height_range_cli_1.runHeightRangeScan)('x15-scan', 'START=<height> END=<height> node detect-pre-first-inscription-height.js', scan);
}
