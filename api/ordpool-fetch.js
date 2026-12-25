"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchWithTimeout = void 0;
/**
 * Asks another server and returns its complete answer: status, headers and a
 * body that has already been read, so `json()`, `text()` and `arrayBuffer()` on
 * the result wait for nothing. The time runs until the last byte has arrived
 * and the size counts what comes out of decompression, which a
 * `Content-Length` does not state. Beyond either limit the request is aborted
 * and the call rejects.
 *
 * A redirect rejects as well: only the address a caller names is asked.
 * `fetchImpl` is injectable so that tests can answer in place of a server.
 */
async function fetchWithTimeout(url, init, { timeoutMs, maxBytes }, fetchImpl = fetch) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`no complete answer within ${timeoutMs} ms`)), timeoutMs);
    try {
        const res = await fetchImpl(url, { redirect: 'error', ...init, signal: ctrl.signal });
        const body = await readBody(res, maxBytes);
        const headers = new Headers(res.headers);
        // They describe the bytes on the wire, not the ones read here.
        headers.delete('content-encoding');
        headers.delete('content-length');
        return new Response(body, { status: res.status, statusText: res.statusText, headers });
    }
    catch (e) {
        ctrl.abort();
        throw e;
    }
    finally {
        clearTimeout(timer);
    }
}
exports.fetchWithTimeout = fetchWithTimeout;
/** The body up to `maxBytes`; null when the answer has none. */
async function readBody(res, maxBytes) {
    if (!res.body) {
        return null;
    }
    const chunks = [];
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return Buffer.concat(chunks);
        }
        size += value.byteLength;
        if (size > maxBytes) {
            throw new Error(`the answer is larger than ${maxBytes} bytes`);
        }
        chunks.push(value);
    }
}
