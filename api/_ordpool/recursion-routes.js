"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isOwnSpelling = exports.readRecursionPath = exports.RECURSION_ROUTES = void 0;
const ordpool_parser_1 = require("ordpool-parser");
exports.RECURSION_ROUTES = {
    '/blockhash': 'open',
    '/blockhash/{height}': 'open',
    '/blockheight': 'open',
    '/blocktime': 'open',
    '/r/block/{query}': 'open',
    '/r/blockhash': 'open',
    '/r/blockhash/{height}': 'open',
    '/r/blockheight': 'open',
    '/r/blockinfo/{query}': 'open',
    '/r/blocktime': 'open',
    '/r/children/{inscription_id}': 'open',
    '/r/children/{inscription_id}/inscriptions': 'open',
    '/r/children/{inscription_id}/inscriptions/{page}': 'open',
    '/r/children/{inscription_id}/{page}': 'open',
    '/r/inscription/{inscription_id}': 'open',
    '/r/metadata/{inscription_id}': 'open',
    '/r/parents/{inscription_id}': 'open',
    '/r/parents/{inscription_id}/inscriptions': 'open',
    '/r/parents/{inscription_id}/inscriptions/{page}': 'open',
    '/r/parents/{inscription_id}/{page}': 'open',
    '/r/sat/{sat_number}': 'open',
    '/r/sat/{sat_number}/at/{index}': 'open',
    '/r/sat/{sat_number}/at/{index}/content': 'content of sat',
    '/r/sat/{sat_number}/{page}': 'open',
    '/r/tx/{txid}': 'open',
    '/r/undelegated-content/{inscription_id}': 'content',
    '/r/utxo/{outpoint}': 'open',
};
const ROUTES = Object.entries(exports.RECURSION_ROUTES).map(([route, answer]) => ({ answer, segments: route.split('/') }));
const isParameter = (segment) => segment.startsWith('{');
/**
 * What a path asks for: undefined when it is no recursion endpoint, 'malformed'
 * when it cannot be read, holds a separator or a control character inside a
 * segment, or names content by something that is no inscription id.
 *
 * Read as ord reads it: split first, then every segment decoded once.
 */
function readRecursionPath(pathname) {
    let segments;
    try {
        segments = pathname.split('/').map(decodeURIComponent);
    }
    catch {
        return 'malformed';
    }
    // No id, number, sat or outpoint has one of these, and nobody behind us shall read a second path out of a parameter.
    // eslint-disable-next-line no-control-regex
    if (segments.some((s) => /[/\\\x00-\x1f\x7f]/.test(s))) {
        return 'malformed';
    }
    const route = ROUTES.find((r) => r.segments.length === segments.length
        && r.segments.every((s, i) => isParameter(s) ? segments[i] !== '' : s === segments[i]));
    if (!route) {
        return undefined;
    }
    if (route.answer === 'open') {
        return { answer: 'open' };
    }
    if (route.answer === 'content of sat') {
        return { answer: route.answer, path: segments.slice(0, -1).map(encodeURIComponent).join('/') };
    }
    const n = route.segments.findIndex(isParameter);
    const id = segments[n].toLowerCase();
    if (!(0, ordpool_parser_1.isValidInscriptionId)(id)) {
        return 'malformed';
    }
    return { answer: route.answer, id, path: route.segments.map((s, i) => i === n ? id : s).join('/') };
}
exports.readRecursionPath = readRecursionPath;
/**
 * Whether a content address is written the one way our own pages write it. The
 * same content answers to other spellings (upper case, percent signs, a sat);
 * those are not kept anywhere, so clearing a content clears its address.
 */
function isOwnSpelling(originalUrl) {
    return /^\/(content|preview|stamp-content|atomical-content|r\/undelegated-content)\/[0-9a-f]{64}(i(0|[1-9]\d*))?$/.test(originalUrl.split('?')[0]);
}
exports.isOwnSpelling = isOwnSpelling;
