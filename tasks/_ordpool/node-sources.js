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
exports.nodeSources = void 0;
const fs = __importStar(require("fs"));
const rbitcoin_readiness_1 = require("../../api/_ordpool/rbitcoin-readiness");
const bitcoin_api_factory_1 = __importDefault(require("../../api/bitcoin/bitcoin-api-factory"));
/** Only the backend service polls on a timer; without an answer the gate stays closed. */
async function waitForServer() {
    const gate = (0, rbitcoin_readiness_1.esploraReadiness)();
    await gate?.poll();
    if (gate && !gate.isReady()) {
        throw new Error(`the esplora server is not ready: ${gate.why()}`);
    }
}
/** What a program that compares or changes stored flags reads from the node and the machine it runs on. */
const nodeSources = () => ({
    readTransactions: async (txids) => { await waitForServer(); return bitcoin_api_factory_1.default.$getRawTransactions(txids); },
    readBlockTransactions: async (hash) => { await waitForServer(); return bitcoin_api_factory_1.default.$getTxsForBlock(hash); },
    freeBytes: async (place) => { const { bavail, bsize } = await fs.promises.statfs(place); return bavail * bsize; },
    now: () => new Date(),
});
exports.nodeSources = nodeSources;
