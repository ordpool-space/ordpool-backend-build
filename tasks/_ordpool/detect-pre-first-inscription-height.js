"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.scan = exports.findInscriptions = exports.rpcFromEnv = void 0;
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
 * It fetches each block over Bitcoin RPC (getblockhash, then getblock
 * verbosity 2, the shape the indexer reads) and runs every transaction
 * through InscriptionParserService.parse. It reads only: no database, no
 * file, no write of any kind. It loads none of the backend's configuration
 * (no mempool-config.json, no logger): the RPC connection comes from its own
 * environment, so it can run under an RPC user restricted to those two calls
 * (`rpcwhitelist=<user>:getblockhash,getblock`):
 *   X15_RPC_HOST, X15_RPC_PORT, and either X15_RPC_USER with X15_RPC_PASSWORD
 *   or X15_RPC_COOKIE (path of a cookie file).
 * Progress goes to stderr every 500 blocks; the result is ONE line on stdout,
 * `x15-scan-result ` followed by JSON ({ start, end, scanned, found: [...] }).
 * DELAY_MS pauses between blocks so the scan yields to the live indexer.
 *
 * Running it against production RPC is the maintainer's call. Check it first
 * on 767430, the positive control (ord's first inscriptions are there), then
 * the range. On happysrv the build is the app root (/srv/ordpool-backend/app,
 * no dist/ folder); in a local checkout it is backend/dist after the build:
 *   START=767430 END=767430 DELAY_MS=0 X15_RPC_HOST=... node tasks/_ordpool/detect-pre-first-inscription-height.js
 *   START=709632 END=767429 DELAY_MS=200 X15_RPC_HOST=... node tasks/_ordpool/detect-pre-first-inscription-height.js
 * START, END, DELAY_MS and the RPC variables are required, never defaulted.
 */
const ordpool_parser_1 = require("ordpool-parser");
const height_range_cli_1 = require("./height-range-cli");
// The config-free JSON-RPC client the backend's bitcoin-client wraps.
const bitcoin = require('../../rpc-api/index');
/**
 * RPC credentials from the scan's own environment, or an error naming what is
 * missing. Host and port are required, and either user and password or a
 * cookie file.
 */
function rpcFromEnv(env) {
    const host = env.X15_RPC_HOST;
    const port = Number(env.X15_RPC_PORT);
    if (!host || !Number.isInteger(port) || port <= 0) {
        throw new Error('X15_RPC_HOST and X15_RPC_PORT are required');
    }
    if (env.X15_RPC_COOKIE) {
        return { host, port, cookie: env.X15_RPC_COOKIE, timeout: 60000 };
    }
    if (env.X15_RPC_USER && env.X15_RPC_PASSWORD) {
        return { host, port, user: env.X15_RPC_USER, pass: env.X15_RPC_PASSWORD, timeout: 60000 };
    }
    throw new Error('either X15_RPC_USER with X15_RPC_PASSWORD or X15_RPC_COOKIE is required');
}
exports.rpcFromEnv = rpcFromEnv;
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
async function scan(rpc, startHeight, endHeight, delayMs) {
    const all = [];
    const t0 = Date.now();
    for (let height = startHeight; height <= endHeight; height++) {
        if (delayMs > 0 && height > startHeight) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        const hash = await rpc.getBlockHash(height);
        const block = await rpc.getBlock(hash, 2);
        const found = findInscriptions(height, (0, ordpool_parser_1.convertVerboseBlockToSimplePlus)(block));
        for (const f of found) {
            // eslint-disable-next-line no-console
            console.error(`x15-scan: #${f.height} ${f.inscriptionId} ${f.contentType ?? '(no content type)'}`);
        }
        all.push(...found);
        const scanned = height - startHeight + 1;
        if (scanned % 500 === 0) {
            const perBlockMs = (Date.now() - t0) / scanned;
            // eslint-disable-next-line no-console
            console.error(`x15-scan: scanned ${scanned}, found ${all.length}, ${perBlockMs.toFixed(1)}ms/block, ~${(perBlockMs * (endHeight - height) / 60000).toFixed(0)}min left`);
        }
    }
    // eslint-disable-next-line no-console
    console.error(`x15-scan: DONE ${startHeight}..${endHeight}: ${all.length} inscriptions in ${new Set(all.map((f) => f.height)).size} blocks, ${((Date.now() - t0) / 60000).toFixed(1)}min`);
    // eslint-disable-next-line no-console
    console.log('x15-scan-result ' + JSON.stringify({ start: startHeight, end: endHeight, scanned: endHeight - startHeight + 1, found: all }));
    return all;
}
exports.scan = scan;
if (require.main === module) {
    const delayMs = Number(process.env.DELAY_MS);
    if (process.env.DELAY_MS === undefined || !Number.isInteger(delayMs) || delayMs < 0) {
        // eslint-disable-next-line no-console
        console.error('Usage: START=<height> END=<height> DELAY_MS=<ms between blocks> X15_RPC_HOST=.. X15_RPC_PORT=.. (X15_RPC_USER=.. X15_RPC_PASSWORD=.. | X15_RPC_COOKIE=..) node detect-pre-first-inscription-height.js');
        process.exit(1);
    }
    let rpc;
    try {
        rpc = new bitcoin.Client(rpcFromEnv(process.env));
    }
    catch (e) {
        // eslint-disable-next-line no-console
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    }
    (0, height_range_cli_1.runHeightRangeScan)('x15-scan', 'START=<height> END=<height> DELAY_MS=<ms> X15_RPC_* node detect-pre-first-inscription-height.js', (start, end) => scan(rpc, start, end, delayMs));
}
