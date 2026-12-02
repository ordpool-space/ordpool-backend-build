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
const logger_1 = __importDefault(require("./logger"));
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
// compresses toward the browser.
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
/** The response headers relayed from the ord instance. */
const RELAYED_HEADERS = ['content-type', 'cache-control'];
function createRecursionProxyMiddleware(ordBaseUrl = exports.DEFAULT_ORD_RECURSION_URL) {
    const ord = new URL(ordBaseUrl);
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
        const headers = {
            'accept': req.headers.accept || '*/*',
            'accept-encoding': 'identity',
        };
        const visitorIp = visitorIpToForward(req.socket.remoteAddress, req.headers['cf-connecting-ip']);
        if (visitorIp !== null) {
            headers['cf-connecting-ip'] = visitorIp;
        }
        const proxyReq = http.request({
            host: ord.hostname,
            port: Number(ord.port || 80),
            path: target.pathname + target.search,
            method: req.method,
            headers,
        }, (ordRes) => {
            const headers = { 'access-control-allow-origin': '*' };
            for (const name of RELAYED_HEADERS) {
                const value = ordRes.headers[name];
                if (value !== undefined) {
                    headers[name] = value;
                }
            }
            res.writeHead(ordRes.statusCode || 502, headers);
            ordRes.on('error', (err) => {
                logger_1.default.warn(`recursion proxy stream error for ${req.method} ${target.pathname}: ${err.message}`);
                res.destroy(err);
            });
            ordRes.pipe(res);
        });
        proxyReq.on('error', (err) => {
            logger_1.default.warn(`recursion proxy error for ${req.method} ${target.pathname}: ${err.message}`);
            if (!res.headersSent) {
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.status(502).send('recursion upstream error');
            }
        });
        proxyReq.end();
    };
}
exports.createRecursionProxyMiddleware = createRecursionProxyMiddleware;
