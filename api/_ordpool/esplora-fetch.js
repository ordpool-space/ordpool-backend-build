"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.esploraFetch = exports.makeEsploraFetch = exports.esploraTarget = void 0;
const http = __importStar(require("http"));
const config_1 = __importDefault(require("../../config"));
const visitor_work_1 = require("./visitor-work");
const rbitcoin_readiness_1 = require("./rbitcoin-readiness");
function esploraTarget() {
    return {
        baseUrl: (config_1.default.ESPLORA.REST_API_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
        socketPath: config_1.default.ESPLORA.UNIX_SOCKET_PATH || null,
    };
}
exports.esploraTarget = esploraTarget;
function toHeaderRecord(headers) {
    const out = {};
    new Headers(headers).forEach((value, key) => { out[key] = value; });
    return out;
}
/**
 * A `fetch` that sends a request to the Esplora base URL over the unix socket
 * when one is configured, and every other request to the global `fetch`.
 * Calendar servers and other outside hosts keep going over the network, so a
 * caller that fetches both can use this one function for both.
 *
 * Over the socket the request path is the part of the URL after the base URL,
 * as electrs and rbitcoin route it. The abort signal is honoured. While the
 * socket server is not ready (`rbitcoin-readiness.ts`) such a request rejects
 * with `EsploraNotReadyError` and is not sent. A request that finds no server
 * on the socket closes the gate (`closeOnSocketGone`) and rejects the same way.
 */
function makeEsploraFetch(target, globalFetch = fetch, isReady = rbitcoin_readiness_1.esploraIsReady, closeOnSocketGone = rbitcoin_readiness_1.closeEsploraGateOnSocketGone) {
    const { baseUrl, socketPath } = target;
    return (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (!socketPath || !(url === baseUrl || url.startsWith(baseUrl + '/'))) {
            return globalFetch(input, init);
        }
        if (!isReady()) {
            return Promise.reject(new rbitcoin_readiness_1.EsploraNotReadyError());
        }
        const path = url.slice(baseUrl.length) || '/';
        return new Promise((resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted) {
                reject(signal.reason ?? new Error('aborted'));
                return;
            }
            const req = http.request({
                socketPath,
                path,
                method: init?.method || 'GET',
                headers: { host: 'localhost', ...toHeaderRecord(init?.headers) },
            }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    const headers = new Headers();
                    for (const [key, value] of Object.entries(res.headers)) {
                        if (Array.isArray(value)) {
                            value.forEach((v) => headers.append(key, v));
                        }
                        else if (value !== undefined) {
                            headers.set(key, value);
                        }
                    }
                    const status = res.statusCode || 502;
                    // A Response with a null-body status (204, 304) must not carry a body.
                    const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
                    resolve(new Response(body, { status, headers }));
                });
                res.on('error', reject);
            });
            const onAbort = () => req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
            signal?.addEventListener('abort', onAbort, { once: true });
            req.on('close', () => signal?.removeEventListener('abort', onAbort));
            req.on('error', (e) => reject(closeOnSocketGone(e) ? new rbitcoin_readiness_1.EsploraNotReadyError() : e));
            if (init?.body !== undefined && init.body !== null) {
                req.write(typeof init.body === 'string' ? init.body : Buffer.from(init.body));
            }
            req.end();
        });
    };
}
exports.makeEsploraFetch = makeEsploraFetch;
/** The production instance: the configured Esplora target, the global `fetch` for everything else, with a deadline for a visitor. */
function esploraFetch(input, init) {
    return (0, visitor_work_1.fetchForCaller)((signal) => makeEsploraFetch(esploraTarget())(input, signal ? { ...init, signal: (0, visitor_work_1.firstOf)(init?.signal, signal) } : init));
}
exports.esploraFetch = esploraFetch;
