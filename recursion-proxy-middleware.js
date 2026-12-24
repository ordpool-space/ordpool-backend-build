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
exports.createRecursionProxyMiddleware = exports.visitorIpToForward = exports.isLoopbackAddress = exports.isRecursionPath = exports.DEFAULT_ORD_RECURSION_URL = void 0;
const http = __importStar(require("http"));
const net_1 = require("net");
const ordpool_parser_1 = require("ordpool-parser");
const logger_1 = __importDefault(require("./logger"));
const hidden_content_1 = require("./api/explorer/_ordpool/hidden-content");
const content_policy_1 = require("./api/_ordpool/content-policy");
const esplora_proxy_limits_1 = require("./api/_ordpool/esplora-proxy-limits");
const recursion_routes_1 = require("./api/_ordpool/recursion-routes");
const stream_from_upstream_1 = require("./api/_ordpool/stream-from-upstream");
// HACK --- Ordpool: answer the recursion endpoints from our ord instance.
//
// A recursive inscription previewed at api.ordpool.space/preview/<id> calls
// its relative `/r/*` (and the older `/blockheight`, `/blocktime`,
// `/blockhash[/<height>]`) on api.ordpool.space. It runs in a
// `sandbox="allow-scripts"` iframe, so every such fetch is a CORS request
// from `Origin: null`. A redirect to another host fails that request unless
// the redirect itself carries `Access-Control-Allow-Origin`, so these paths are
// answered here, from the ord instance on the same machine, with
// `Access-Control-Allow-Origin: *`: the bytes are public on-chain data, as on
// ord, and allowing only `null` would allow everyone anyway (any page can
// sandbox itself).
//
// The visitor's IP goes along as `cf-connecting-ip`, so the ord instance's
// per-client limit counts each visitor of a recursive inscription on their own
// instead of all of them as one client (this backend). It is passed on only
// when this backend got it from the Cloudflare tunnel itself: the socket peer
// is loopback (the backend listens on 127.0.0.1, reached by cloudflared) and
// the value is a plain IP address.
//
// Status, Content-Type and Cache-Control come from the ord instance. The
// request goes out with `Accept-Encoding: identity`, so the body arrives
// uncompressed and no Content-Encoding has to be relayed; the Cloudflare edge
// compresses toward the browser. The Content-Security-Policy is our own
// (`content-policy.ts`): `/r/undelegated-content/<id>` serves inscribed bytes.
// Which paths exist and which of them serve content is in
// `api/_ordpool/recursion-routes.ts`.
/** The ord instance on happysrv (INFRA.md, port 3838). */
exports.DEFAULT_ORD_RECURSION_URL = 'http://127.0.0.1:3838';
/** True for the recursion endpoints (docs.ordinals.com/inscriptions/recursion.html). */
function isRecursionPath(path) {
    return (path.startsWith('/r/') ||
        path === '/blockheight' ||
        path === '/blocktime' ||
        path === '/blockhash' ||
        path.startsWith('/blockhash/'));
}
exports.isRecursionPath = isRecursionPath;
/** True for an IPv4 or IPv6 loopback address, IPv4-mapped forms included. */
function isLoopbackAddress(address) {
    if (!address) {
        return false;
    }
    const v4 = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
    return address === '::1' || ((0, net_1.isIP)(v4) === 4 && v4.startsWith('127.'));
}
exports.isLoopbackAddress = isLoopbackAddress;
/**
 * The visitor IP to pass on to the ord instance, or null: the request's
 * `cf-connecting-ip` when the socket peer is loopback (the tunnel) and the
 * header holds exactly one IP address.
 */
function visitorIpToForward(remoteAddress, header) {
    if (!isLoopbackAddress(remoteAddress) || typeof header !== 'string') {
        return null;
    }
    const ip = header.trim();
    return (0, net_1.isIP)(ip) === 0 ? null : ip;
}
exports.visitorIpToForward = visitorIpToForward;
/** How long the ord instance may take to say which inscription is on a sat, answer included. */
const SAT_LOOKUP_MS = 10_000;
/** Content the ord instance answers stays a day in the browser, as from our own content routes; every other answer about it is not kept. */
const CONTENT_FROM_ORD_CACHE_CONTROL = 'public, max-age=86400, no-transform';
function refuse(res, status, text) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).type('text/plain').send(text);
}
/** The response headers relayed from the ord instance. */
const RELAYED_HEADERS = ['content-type', 'cache-control'];
function createRecursionProxyMiddleware(ordBaseUrl = exports.DEFAULT_ORD_RECURSION_URL, streaming = new stream_from_upstream_1.StreamingProxy(), satLookupMs = SAT_LOOKUP_MS) {
    const ord = new URL(ordBaseUrl);
    /**
     * The inscription on a sat; undefined when there is none. An answer that is
     * neither is an error. A sat can get another inscription, so what this says
     * is used for this one request.
     */
    async function inscriptionOnSat(path, visitorIp, signal) {
        const answer = await fetch(new URL(path, ord), {
            headers: { 'accept': 'application/json', ...(visitorIp !== null ? { 'cf-connecting-ip': visitorIp } : {}) },
            redirect: 'error',
            signal,
        });
        if (answer.status === 400 || answer.status === 404) {
            await answer.body?.cancel();
            return undefined;
        }
        if (!answer.ok) {
            throw new Error(`status ${answer.status}`);
        }
        const { id } = await answer.json();
        if (id === null) {
            return undefined;
        }
        if (typeof id !== 'string' || !(0, ordpool_parser_1.isValidInscriptionId)(id)) {
            throw new Error('no inscription id');
        }
        return id;
    }
    /** Continues as a request for `/content/<id>`, which knows what is hidden, a delegate's target included. */
    async function answerContentOfSat(path, req, res, next) {
        const ticket = streaming.limiter.acquire('recursion', (0, esplora_proxy_limits_1.clientKey)(req.headers['cf-connecting-ip'], req.socket.remoteAddress));
        const left = new AbortController();
        const leave = () => { left.abort(); ticket.cancel(); };
        res.on('close', leave);
        let timer;
        let id;
        try {
            if (!await ticket.granted) {
                if (!res.destroyed) {
                    res.setHeader('Access-Control-Allow-Origin', '*');
                    res.setHeader('Cache-Control', 'no-store');
                    (0, esplora_proxy_limits_1.sendBusy)(res, stream_from_upstream_1.STREAMING_PROXY_LIMITS.retryAfterS);
                }
                return;
            }
            timer = setTimeout(() => left.abort(new Error('no answer in time')), satLookupMs);
            id = await inscriptionOnSat(path, visitorIpToForward(req.socket.remoteAddress, req.headers['cf-connecting-ip']), left.signal);
        }
        catch (e) {
            if (res.destroyed) {
                return;
            }
            logger_1.default.warn(`recursion upstream error for ${req.method} ${req.originalUrl}: ${e instanceof Error ? e.message : e}`);
            refuse(res, 502, 'recursion upstream error');
            return;
        }
        finally {
            clearTimeout(timer);
            res.off('close', leave);
            ticket.cancel();
        }
        if (id === undefined) {
            refuse(res, 404, 'Inscription not found.');
            return;
        }
        req.url = `/content/${id}`;
        next();
    }
    return (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }
        // Decide on the normalized path and forward exactly that path, so
        // `/r/../status` cannot pass the check here and reach a non-recursion
        // endpoint of the ord instance.
        let target;
        try {
            target = new URL(req.url, ord);
        }
        catch {
            return next();
        }
        if (!isRecursionPath(target.pathname)) {
            return next();
        }
        if ((0, content_policy_1.refusedAsServiceWorker)(req, res)) {
            return;
        }
        (0, content_policy_1.setContentPolicy)(res);
        const asked = (0, recursion_routes_1.readRecursionPath)(target.pathname);
        if (asked === undefined) {
            refuse(res, 404, 'Not found.');
            return;
        }
        if (asked === 'malformed') {
            refuse(res, 400, 'Invalid path.');
            return;
        }
        if (asked.answer === 'content of sat') {
            void answerContentOfSat(asked.path, req, res, next);
            return;
        }
        if (asked.answer === 'content') {
            if (!(0, hidden_content_1.isHiddenListKnown)()) {
                refuse(res, 503, 'Content is not available right now.');
                return;
            }
            if ((0, hidden_content_1.isHidden)(asked.id)) {
                refuse(res, 451, 'This content is unavailable.');
                return;
            }
        }
        const path = asked.answer === 'content' ? asked.path : target.pathname + target.search;
        const headers = {
            'accept': req.headers.accept || '*/*',
            'accept-encoding': 'identity',
        };
        const visitorIp = visitorIpToForward(req.socket.remoteAddress, req.headers['cf-connecting-ip']);
        if (visitorIp !== null) {
            headers['cf-connecting-ip'] = visitorIp;
        }
        streaming.stream('recursion', req, res, {
            label: 'recursion upstream',
            ownHeaders: { 'Access-Control-Allow-Origin': '*' },
            open: () => http.request({
                host: ord.hostname,
                port: Number(ord.port || 80),
                path,
                method: req.method,
                headers,
            }),
            responseHeaders: (ordRes) => {
                const relayed = { 'access-control-allow-origin': '*' };
                for (const name of RELAYED_HEADERS) {
                    const value = ordRes.headers[name];
                    if (value !== undefined) {
                        relayed[name] = value;
                    }
                }
                if (asked.answer === 'content') {
                    relayed['cache-control'] = ordRes.statusCode === 200 && (0, recursion_routes_1.isOwnSpelling)(req.originalUrl) ? CONTENT_FROM_ORD_CACHE_CONTROL : 'no-store';
                }
                return relayed;
            },
        });
    };
}
exports.createRecursionProxyMiddleware = createRecursionProxyMiddleware;
