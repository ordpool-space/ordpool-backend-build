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
exports.OrdpoolClusterMempoolClient = void 0;
const path = __importStar(require("path"));
const worker_threads_1 = require("worker_threads");
const logger_1 = __importDefault(require("../logger"));
/**
 * Main-thread side of the cluster mempool worker (ordpool-cluster-mempool-worker.ts).
 *
 * Holds the same answers ClusterMempool gives on the main thread, computed in the
 * worker: the projected blocks of the last change, the cluster of every tx for
 * /api/v1/cpfp and the websocket, and the write-back onto the real mempool objects.
 *
 * Differences to ClusterMempool, all on purpose:
 *   - applyMempoolChange and $ready are async; callers await them before they read
 *     getBlocks, so getBlocks always describes the state after the last change.
 *   - getBlocks(n) answers only n === blocksAmount, the amount every caller uses;
 *     the worker computes it once per change.
 *
 * Transactions travel to the worker as numeric indexes (reused after removal), so the
 * projected blocks come back as Int32Arrays and no txid string is serialised per poll.
 */
class OrdpoolClusterMempoolClient {
    mempool;
    accelerations;
    blocksAmount;
    static worker = null;
    /**
     * Old-generation limit of the worker's own heap. Without it the process-wide
     * --max-old-space-size applies to the worker as well, and a runaway worker plus the main heap
     * can reach the unit's memory limit, where the OOM kill takes the whole backend down. At the
     * limit the worker ends with ERR_WORKER_OUT_OF_MEMORY, the change fails and the next attempt
     * rebuilds the worker from the mempool.
     */
    static maxOldGenerationSizeMb = 1024;
    /**
     * Seed of the linearization's tie-breaks, sent with every build (tests only, to compare the
     * worker with an in-thread ClusterMempool seeded alike). null: Math.random, as in production.
     */
    static linearizeSeed = null;
    static workerLimitMb = new WeakMap();
    /** Serialises requests on the shared worker: one request in flight at a time. */
    static queue = Promise.resolve();
    /** The client whose build the worker currently holds. */
    static owner = null;
    idxToTxid = [];
    txidToIdx = new Map();
    freeIdx = [];
    blocks = [];
    clusterData = new Map();
    txCluster = new Map();
    clusterCount = 0;
    txCount = 0;
    mirrorTxCount = 0;
    broken = false;
    /** The worker instance this client's state lives in; a new worker starts empty. */
    builtOn = null;
    readyPromise;
    constructor(mempool, accelerations = {}, blocksAmount) {
        this.mempool = mempool;
        this.accelerations = accelerations;
        this.blocksAmount = blocksAmount;
        this.readyPromise = this.enqueue(() => this.$build());
    }
    /** Resolves when the initial build (ClusterMempool's constructor) has been written back. */
    $ready() {
        return this.readyPromise;
    }
    /**
     * ClusterMempool.applyMempoolChange in the worker. `diff.added` must already be in the
     * mempool object; `diff.removed` may still be in it (the callers delete them after this
     * call resolves, see mempool.ts and blocks.ts).
     *
     * A worker that fails is rebuilt from the mempool and the change applied once more, so a
     * poll does not fail because of the worker; a second failure rejects.
     */
    applyMempoolChange(diff) {
        const accelerations = this.feeDeltas(diff.accelerations);
        const removed = diff.removed.map(tx => tx.txid);
        const added = diff.added;
        return this.enqueue(async () => {
            for (let attempt = 1;; attempt++) {
                try {
                    await this.applyOnce(added, removed, accelerations);
                    return;
                }
                catch (e) {
                    if (attempt >= 2) {
                        throw e;
                    }
                }
            }
        });
    }
    async applyOnce(added, removed, accelerations) {
        let addedTxs = added;
        if (this.broken || OrdpoolClusterMempoolClient.owner !== this || OrdpoolClusterMempoolClient.worker !== this.builtOn) {
            // the worker failed, was replaced or holds another client's build: start over from the mempool
            // as it is now, which already holds the added txs and may still hold the removed ones
            this.accelerations = accelerations;
            await this.$build();
            addedTxs = [];
        }
        for (const txid of removed) {
            const idx = this.txidToIdx.get(txid);
            if (idx !== undefined) {
                this.txidToIdx.delete(txid);
                this.freeIdx.push(idx);
            }
        }
        const addedLite = addedTxs.map(tx => this.toLite(tx));
        this.accelerations = accelerations;
        const result = await this.request({ type: 'apply', added: addedLite, removed, accelerations, blocksAmount: this.blocksAmount });
        // the removed txs are still in the mempool object until this resolves, so getClusterForApi
        // keeps answering for them with the cluster they were in
        for (const txid of removed) {
            this.txCluster.delete(txid);
        }
        this.applyResult(result);
    }
    getBlocks(n) {
        if (n !== this.blocksAmount) {
            throw new Error(`OrdpoolClusterMempoolClient.getBlocks(${n}): only ${this.blocksAmount} blocks are projected`);
        }
        return this.blocks;
    }
    /** Same answer as ClusterMempool.getClusterForApi. */
    getClusterForApi(txid) {
        const info = this.txCluster.get(txid);
        if (!info) {
            return null;
        }
        const cluster = this.clusterData.get(info.clusterId);
        if (!cluster || cluster.txs.length <= 1) {
            return null;
        }
        return { ...cluster, chunkIndex: info.chunkIndex };
    }
    getClusterCount() {
        return this.clusterCount;
    }
    getTxCount() {
        return this.txCount;
    }
    /** Transactions in the worker's copy of the mempool. */
    getMirrorTxCount() {
        return this.mirrorTxCount;
    }
    async $build() {
        this.idxToTxid = [];
        this.txidToIdx.clear();
        this.freeIdx = [];
        this.clusterData.clear();
        this.txCluster.clear();
        const txs = [];
        for (const txid in this.mempool) {
            txs.push(this.toLite(this.mempool[txid]));
        }
        const worker = OrdpoolClusterMempoolClient.getWorker();
        OrdpoolClusterMempoolClient.owner = this;
        const seed = OrdpoolClusterMempoolClient.linearizeSeed;
        const result = await this.request({ type: 'build', txs, accelerations: this.feeDeltas(this.accelerations), blocksAmount: this.blocksAmount, ...(seed === null ? {} : { seed }) });
        this.broken = false;
        this.builtOn = worker;
        this.applyResult(result);
    }
    toLite(tx) {
        let idx = this.txidToIdx.get(tx.txid);
        if (idx === undefined) {
            idx = this.freeIdx.length ? this.freeIdx.pop() : this.idxToTxid.length;
            this.idxToTxid[idx] = tx.txid;
            this.txidToIdx.set(tx.txid, idx);
        }
        return {
            idx,
            txid: tx.txid,
            fee: tx.fee,
            weight: tx.weight,
            sigops: tx.sigops,
            order: tx.order,
            voutCount: tx.vout.length,
            vin: tx.vin.map(vin => ({ txid: vin.txid, vout: vin.vout, is_coinbase: vin.is_coinbase })),
        };
    }
    feeDeltas(accelerations) {
        const result = {};
        for (const txid in accelerations) {
            result[txid] = { feeDelta: accelerations[txid]?.feeDelta };
        }
        return result;
    }
    /** Applies the worker's write-back to the real mempool objects, as ClusterMempool.writeBackTx does. */
    applyResult(result) {
        for (const write of result.writes) {
            const tx = this.mempool[write.txid];
            if (tx) {
                if (tx.effectiveFeePerVsize !== write.effectiveFeePerVsize || tx.clusterId !== write.clusterId) {
                    tx.cpfpDirty = true;
                }
                tx.effectiveFeePerVsize = write.effectiveFeePerVsize;
                tx.clusterId = write.clusterId;
                tx.chunkIndex = write.chunkIndex;
                tx.cpfpChecked = true;
                tx.ancestors = write.ancestors;
                tx.descendants = write.descendants;
            }
            this.txCluster.set(write.txid, { clusterId: write.clusterId, chunkIndex: write.chunkIndex });
        }
        for (const id of result.removedClusterIds) {
            this.clusterData.delete(id);
        }
        for (const [id, data] of result.clusters) {
            if (data) {
                this.clusterData.set(id, data);
            }
            else {
                this.clusterData.delete(id);
            }
        }
        this.blocks = result.blocks.map(block => {
            const txids = new Array(block.txs.length);
            for (let i = 0; i < block.txs.length; i++) {
                txids[i] = this.idxToTxid[block.txs[i]];
            }
            return { txids, weight: block.weight, sigops: block.sigops };
        });
        this.clusterCount = result.clusterCount;
        this.txCount = result.txCount;
        this.mirrorTxCount = result.mirrorTxCount;
    }
    enqueue(task) {
        const run = OrdpoolClusterMempoolClient.queue.then(task, task);
        OrdpoolClusterMempoolClient.queue = run.catch(() => undefined);
        return run;
    }
    request(message) {
        const worker = OrdpoolClusterMempoolClient.getWorker();
        const limitMb = OrdpoolClusterMempoolClient.workerLimitMb.get(worker);
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                worker.off('message', onMessage);
                worker.off('error', onError);
                worker.off('exit', onExit);
            };
            const fail = (error) => {
                cleanup();
                this.broken = true;
                if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') {
                    logger_1.default.err(`cluster mempool worker ran out of memory at its limit of maxOldGenerationSizeMb ${limitMb}, the next attempt rebuilds it from the mempool: ${error.message}`);
                }
                else {
                    logger_1.default.err(`cluster mempool worker failed, the next change rebuilds it from the mempool: ${error.message}`);
                }
                reject(error);
            };
            const onMessage = (reply) => {
                if (reply.error) {
                    fail(new Error(reply.error));
                    return;
                }
                cleanup();
                resolve(reply);
            };
            const onError = (error) => fail(error);
            const onExit = (code) => fail(new Error(`worker exited with code ${code}`));
            worker.on('message', onMessage);
            worker.on('error', onError);
            worker.on('exit', onExit);
            worker.postMessage(message);
        });
    }
    static getWorker() {
        if (!OrdpoolClusterMempoolClient.worker) {
            // compiled: the .js next to this file; under ts-node or ts-jest: the .ts, compiled by ts-node in the worker
            const isTs = __filename.endsWith('.ts');
            const file = path.resolve(__dirname, isTs ? './ordpool-cluster-mempool-worker.ts' : './ordpool-cluster-mempool-worker.js');
            // env: this module's view of process.env (the same object outside a test runner's sandbox)
            const maxOldGenerationSizeMb = OrdpoolClusterMempoolClient.maxOldGenerationSizeMb;
            const worker = new worker_threads_1.Worker(file, {
                env: { ...process.env },
                resourceLimits: { maxOldGenerationSizeMb },
                ...(isTs ? { execArgv: ['-r', 'ts-node/register/transpile-only'] } : {}),
            });
            OrdpoolClusterMempoolClient.workerLimitMb.set(worker, maxOldGenerationSizeMb);
            worker.once('online', () => logger_1.default.info(`cluster mempool worker started (maxOldGenerationSizeMb ${maxOldGenerationSizeMb})`));
            worker.unref();
            // A failed worker reports 'error' and later 'exit', and by then a replacement may already
            // be serving requests: only the worker that failed is dropped.
            const drop = () => {
                if (OrdpoolClusterMempoolClient.worker === worker) {
                    OrdpoolClusterMempoolClient.worker = null;
                }
            };
            worker.once('error', drop);
            worker.once('exit', drop);
            OrdpoolClusterMempoolClient.worker = worker;
        }
        return OrdpoolClusterMempoolClient.worker;
    }
    /** Stops the shared worker (tests and shutdown). */
    static async $terminate() {
        const worker = OrdpoolClusterMempoolClient.worker;
        OrdpoolClusterMempoolClient.worker = null;
        if (worker) {
            await worker.terminate();
        }
    }
}
exports.OrdpoolClusterMempoolClient = OrdpoolClusterMempoolClient;
