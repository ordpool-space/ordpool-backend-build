"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleRequest = void 0;
/**
 * Worker thread that owns the ClusterMempool and its block projection, so that
 * relinearization and block assembly do not block the main thread's event loop.
 *
 * The worker holds a copy of the mempool with only the fields ClusterMempool reads
 * (txid, inputs, output count, fee, weight, sigops, order) and runs the unchanged
 * ClusterMempool code on it. What ClusterMempool writes back onto a transaction
 * (effectiveFeePerVsize, clusterId, chunkIndex, ancestors, descendants) is recorded
 * in write order and sent to the main thread, which applies it to the real mempool
 * objects exactly as ClusterMempool.writeBackTx does (ordpool-cluster-mempool-client.ts).
 *
 * Protocol: one request at a time, one reply per request.
 *   { type: 'build', txs, accelerations, blocksAmount }
 *   { type: 'apply', added, removed, accelerations, blocksAmount }
 * Reply: { writes, clusters, removedClusterIds, blocks, clusterCount, txCount }
 * or { error } when the request threw.
 */
const worker_threads_1 = require("worker_threads");
const cluster_mempool_1 = require("./cluster-mempool");
const linearize_1 = require("./linearize");
function toMempoolTx(tx) {
    return {
        txid: tx.txid,
        fee: tx.fee,
        weight: tx.weight,
        sigops: tx.sigops,
        order: tx.order,
        vin: tx.vin,
        vout: { length: tx.voutCount },
    };
}
let mempool = {};
let mirrorTxCount = 0;
const idxOf = new Map();
let clusterMempool = null;
// Recording hooks. They wrap the private write-back methods of ClusterMempool in this
// worker's module instance only; the main thread's ClusterMempool is untouched.
let writes = [];
let writtenClusters = new Set();
const proto = cluster_mempool_1.ClusterMempool.prototype;
const writeBackTx = proto.writeBackTx;
proto.writeBackTx = function (cluster, clusterTx, chunkIdx, chunkFeerate, chunkSet) {
    writeBackTx.call(this, cluster, clusterTx, chunkIdx, chunkFeerate, chunkSet);
    const tx = mempool[clusterTx.txid];
    if (tx) {
        writes.push({
            txid: clusterTx.txid,
            effectiveFeePerVsize: tx.effectiveFeePerVsize,
            clusterId: tx.clusterId,
            chunkIndex: tx.chunkIndex,
            ancestors: tx.ancestors,
            descendants: tx.descendants,
        });
    }
};
const writeBackCluster = proto.writeBackCluster;
proto.writeBackCluster = function (cluster) {
    writtenClusters.add(cluster.id);
    writeBackCluster.call(this, cluster);
};
function clusterIds() {
    return new Set(clusterMempool ? clusterMempool.clusters.keys() : []);
}
function reply(before, blocksAmount) {
    const cm = clusterMempool;
    const after = clusterIds();
    const removedClusterIds = [];
    for (const id of before) {
        if (!after.has(id)) {
            removedClusterIds.push(id);
        }
    }
    const clusters = [];
    for (const id of writtenClusters) {
        if (after.has(id)) {
            clusters.push([id, cm.getCluster(id)]);
        }
    }
    const blocks = cm.getBlocks(blocksAmount).map(block => {
        const txs = new Int32Array(block.txids.length);
        for (let i = 0; i < block.txids.length; i++) {
            txs[i] = idxOf.get(block.txids[i]);
        }
        return { txs, weight: block.weight, sigops: block.sigops };
    });
    const result = {
        writes,
        clusters,
        removedClusterIds,
        blocks,
        clusterCount: cm.getClusterCount(),
        txCount: cm.getTxCount(),
        mirrorTxCount,
    };
    writes = [];
    writtenClusters = new Set();
    return result;
}
function handleRequest(params) {
    writes = [];
    writtenClusters = new Set();
    if (params.type === 'build') {
        // a seed (tests only) makes the linearization's tie-breaks the same sequence as in the
        // main thread; without one they draw from Math.random
        (0, linearize_1.setLinearizeRandom)(typeof params.seed === 'number' ? (0, linearize_1.seededRandom)(params.seed) : Math.random);
        mempool = {};
        mirrorTxCount = 0;
        idxOf.clear();
        for (const tx of params.txs) {
            mempool[tx.txid] = toMempoolTx(tx);
            idxOf.set(tx.txid, tx.idx);
            mirrorTxCount++;
        }
        const before = new Set();
        clusterMempool = new cluster_mempool_1.ClusterMempool(mempool, params.accelerations);
        return reply(before, params.blocksAmount);
    }
    if (params.type === 'apply') {
        if (!clusterMempool) {
            throw new Error('apply before build');
        }
        const before = clusterIds();
        // the main thread has already applied these to its mempool when it sends the diff
        const removed = [];
        for (const txid of params.removed) {
            const tx = mempool[txid];
            if (tx) {
                removed.push(tx);
                delete mempool[txid];
                idxOf.delete(txid);
                mirrorTxCount--;
            }
            else {
                // a removed tx the mirror never held (e.g. a block tx that never was in the mempool)
                removed.push({ txid, fee: 0, weight: 0, vin: [], vout: { length: 0 } });
            }
        }
        const added = [];
        for (const tx of params.added) {
            const liteTx = toMempoolTx(tx);
            if (!mempool[tx.txid]) {
                mirrorTxCount++;
            }
            mempool[tx.txid] = liteTx;
            idxOf.set(tx.txid, tx.idx);
            added.push(liteTx);
        }
        clusterMempool.applyMempoolChange({ added: added, removed: removed, accelerations: params.accelerations });
        return reply(before, params.blocksAmount);
    }
    throw new Error(`unknown request type ${params?.type}`);
}
exports.handleRequest = handleRequest;
if (worker_threads_1.parentPort) {
    worker_threads_1.parentPort.on('message', (params) => {
        let result;
        try {
            result = handleRequest(params);
        }
        catch (e) {
            worker_threads_1.parentPort?.postMessage({ error: e instanceof Error ? (e.stack || e.message) : String(e) });
            return;
        }
        worker_threads_1.parentPort?.postMessage(result, result.blocks.map(b => b.txs.buffer));
    });
}
