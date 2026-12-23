"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const rust_gbt_1 = require("rust-gbt");
const logger_1 = __importDefault(require("../logger"));
const common_1 = require("./common");
const config_1 = __importDefault(require("../config"));
const worker_threads_1 = require("worker_threads");
const path_1 = __importDefault(require("path"));
const mempool_1 = __importDefault(require("./mempool"));
const PoolsRepository_1 = __importDefault(require("../repositories/PoolsRepository"));
const template_order_1 = require("./_ordpool/template-order"); // HACK -- Ordpool block layout
const MAX_UINT32 = Math.pow(2, 32) - 1;
class MempoolBlocks {
    mempoolBlocks = [];
    mempoolBlockDeltas = [];
    txSelectionWorker = null;
    txSelectionWorkerInitialized = false;
    rustInitialized = false;
    rustGbtGenerator = new rust_gbt_1.GbtGenerator(config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS, config_1.default.MEMPOOL.MEMPOOL_BLOCKS_AMOUNT);
    nextUid = 1;
    uidMap = new Map(); // map short numerical uids to full txids
    txidMap = new Map(); // map full txids back to short numerical uids
    pools = {};
    getMempoolBlocks() {
        return this.mempoolBlocks.map((block) => {
            return {
                blockSize: block.blockSize,
                blockVSize: block.blockVSize,
                nTx: block.nTx,
                totalFees: block.totalFees,
                medianFee: block.medianFee,
                feeRange: block.feeRange,
            };
        });
    }
    getMempoolBlocksWithTransactions() {
        return this.mempoolBlocks;
    }
    getMempoolBlockDeltas() {
        return this.mempoolBlockDeltas;
    }
    /** @asyncUnsafe */
    async updatePools$() {
        if (['mainnet', 'testnet', 'signet', 'testnet4', 'regtest'].includes(config_1.default.MEMPOOL.NETWORK) === false) {
            this.pools = {};
            return;
        }
        const allPools = await PoolsRepository_1.default.$getPools();
        this.pools = {};
        for (const pool of allPools) {
            this.pools[pool.uniqueId] = pool;
        }
    }
    calculateMempoolDeltas(prevBlocks, mempoolBlocks) {
        const mempoolBlockDeltas = [];
        for (let i = 0; i < Math.max(mempoolBlocks.length, prevBlocks.length); i++) {
            let added = [];
            let removed = [];
            const changed = [];
            if (mempoolBlocks[i] && !prevBlocks[i]) {
                added = mempoolBlocks[i].transactions;
            }
            else if (!mempoolBlocks[i] && prevBlocks[i]) {
                removed = prevBlocks[i].transactions.map(tx => tx.txid);
            }
            else if (mempoolBlocks[i] && prevBlocks[i]) {
                const prevIds = {};
                const newIds = {};
                prevBlocks[i].transactions.forEach(tx => {
                    prevIds[tx.txid] = tx;
                });
                mempoolBlocks[i].transactions.forEach(tx => {
                    newIds[tx.txid] = true;
                });
                prevBlocks[i].transactions.forEach(tx => {
                    if (!newIds[tx.txid]) {
                        removed.push(tx.txid);
                    }
                });
                mempoolBlocks[i].transactions.forEach(tx => {
                    if (!prevIds[tx.txid]) {
                        added.push(tx);
                    }
                    else if (tx.rate !== prevIds[tx.txid].rate || tx.acc !== prevIds[tx.txid].acc) {
                        changed.push(tx);
                    }
                });
            }
            // HACK -- Ordpool block layout: the template order, so a receiver keeps the block in it
            const ordpoolOrder = mempoolBlocks[i] && prevBlocks[i]
                ? (0, template_order_1.templateOrderRuns)(prevBlocks[i].transactions.map(tx => tx.txid), mempoolBlocks[i].transactions.map(tx => tx.txid), added.map(tx => tx.txid))
                : undefined;
            mempoolBlockDeltas.push({
                added: added.map(this.compressTx),
                removed,
                changed: changed.map(this.compressDeltaChange),
                ...(ordpoolOrder ? { ordpoolOrder } : {}), // HACK -- Ordpool block layout
            });
        }
        return mempoolBlockDeltas;
    }
    /** @asyncSafe */
    async $makeBlockTemplates(transactions, newMempool, candidates, saveResults = false, useAccelerations = false, accelerationPool) {
        const start = Date.now();
        // reset mempool short ids
        if (saveResults) {
            this.resetUids();
        }
        const uidMap = saveResults ? this.uidMap : new Map();
        const txidMap = saveResults ? this.txidMap : new Map();
        // set missing short ids
        for (const txid of transactions) {
            if (saveResults) {
                this.setUid(newMempool[txid]);
            }
            else {
                this.setTempUid(txid, uidMap, txidMap);
            }
        }
        const accelerations = useAccelerations ? mempool_1.default.getAccelerations() : {};
        // prepare a stripped down version of the mempool with only the minimum necessary data
        // to reduce the overhead of passing this data to the worker thread
        const strippedMempool = new Map();
        for (const txid of transactions) {
            const entry = newMempool[txid];
            const uid = txidMap.get(txid);
            if (uid !== undefined) {
                const stripped = {
                    uid,
                    fee: entry.fee + (useAccelerations && (!accelerationPool || accelerations[entry.txid]?.pools?.includes(accelerationPool)) ? (accelerations[entry.txid]?.feeDelta || 0) : 0),
                    weight: (entry.adjustedVsize * 4),
                    sigops: entry.sigops,
                    feePerVsize: entry.adjustedFeePerVsize || entry.feePerVsize,
                    effectiveFeePerVsize: entry.effectiveFeePerVsize || entry.adjustedFeePerVsize || entry.feePerVsize,
                    inputs: entry.vin.map(v => txidMap.get(v.txid)).filter(uid => uid !== undefined),
                };
                strippedMempool.set(uid, stripped);
            }
        }
        // (re)initialize tx selection worker thread
        if (!this.txSelectionWorker) {
            this.txSelectionWorker = new worker_threads_1.Worker(path_1.default.resolve(__dirname, './tx-selection-worker.js'));
            // if the thread throws an unexpected error, or exits for any other reason,
            // reset worker state so that it will be re-initialized on the next run
            this.txSelectionWorker.once('error', () => {
                this.txSelectionWorker = null;
            });
            this.txSelectionWorker.once('exit', () => {
                this.txSelectionWorker = null;
            });
        }
        // run the block construction algorithm in a separate thread, and wait for a result
        let threadErrorListener;
        try {
            const workerResultPromise = new Promise((resolve, reject) => {
                threadErrorListener = reject;
                this.txSelectionWorker?.once('message', (result) => {
                    resolve(result);
                });
                this.txSelectionWorker?.once('error', reject);
            });
            this.txSelectionWorkerInitialized = saveResults;
            this.txSelectionWorker.postMessage({ type: 'set', mempool: strippedMempool });
            const { blocks, rates, clusters } = this.convertResultTxids(await workerResultPromise, uidMap);
            // clean up thread error listener
            this.txSelectionWorker?.removeListener('error', threadErrorListener);
            const processed = await this.processBlockTemplates(newMempool, blocks, null, Object.entries(rates), Object.values(clusters), candidates, accelerations, accelerationPool, saveResults);
            logger_1.default.debug(`makeBlockTemplates completed in ${(Date.now() - start) / 1000} seconds`);
            return processed;
        }
        catch (e) {
            logger_1.default.err('makeBlockTemplates failed. ' + (e instanceof Error ? e.message : e));
        }
        return this.mempoolBlocks;
    }
    /** @asyncSafe */
    async $updateBlockTemplates(transactions, newMempool, added, removed, candidates, accelerationDelta = [], saveResults = false, useAccelerations = false) {
        if (!this.txSelectionWorker || !this.txSelectionWorkerInitialized) {
            // need to reset the worker
            await this.$makeBlockTemplates(transactions, newMempool, candidates, saveResults, useAccelerations);
            return;
        }
        const start = Date.now();
        const accelerations = useAccelerations ? mempool_1.default.getAccelerations() : {};
        const addedAndChanged = useAccelerations ? accelerationDelta.map(txid => newMempool[txid]).filter(tx => tx != null).concat(added) : added;
        for (const tx of addedAndChanged) {
            this.setUid(tx, false);
        }
        const removedTxs = removed.filter(tx => tx.uid != null);
        // prepare a stripped down version of the mempool with only the minimum necessary data
        // to reduce the overhead of passing this data to the worker thread
        const addedStripped = addedAndChanged.filter(entry => entry.uid != null).map(entry => {
            return {
                uid: entry.uid || 0,
                fee: entry.fee + (useAccelerations ? (accelerations[entry.txid]?.feeDelta || 0) : 0),
                weight: (entry.adjustedVsize * 4),
                sigops: entry.sigops,
                feePerVsize: entry.adjustedFeePerVsize || entry.feePerVsize,
                effectiveFeePerVsize: entry.effectiveFeePerVsize || entry.adjustedFeePerVsize || entry.feePerVsize,
                inputs: entry.vin.map(v => this.getUid(newMempool[v.txid])).filter(uid => (uid !== null && uid !== undefined)),
            };
        });
        // run the block construction algorithm in a separate thread, and wait for a result
        let threadErrorListener;
        try {
            const workerResultPromise = new Promise((resolve, reject) => {
                threadErrorListener = reject;
                this.txSelectionWorker?.once('message', (result) => {
                    resolve(result);
                });
                this.txSelectionWorker?.once('error', reject);
            });
            this.txSelectionWorker.postMessage({ type: 'update', added: addedStripped, removed: removedTxs.map(tx => tx.uid) });
            const { blocks, rates, clusters } = this.convertResultTxids(await workerResultPromise);
            this.removeUids(removedTxs);
            // clean up thread error listener
            this.txSelectionWorker?.removeListener('error', threadErrorListener);
            await this.processBlockTemplates(newMempool, blocks, null, Object.entries(rates), Object.values(clusters), candidates, accelerations, null, saveResults);
            logger_1.default.debug(`updateBlockTemplates completed in ${(Date.now() - start) / 1000} seconds`);
        }
        catch (e) {
            logger_1.default.err('updateBlockTemplates failed. ' + (e instanceof Error ? e.message : e));
        }
    }
    /** @asyncSafe */
    resetRustGbt() {
        this.rustInitialized = false;
        this.rustGbtGenerator = new rust_gbt_1.GbtGenerator(config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS, config_1.default.MEMPOOL.MEMPOOL_BLOCKS_AMOUNT);
    }
    /** @asyncSafe */
    async $rustMakeBlockTemplates(txids, newMempool, candidates, saveResults = false, useAccelerations = false, accelerationPool, dryRun = false) {
        const start = Date.now();
        // reset mempool short ids
        if (saveResults) {
            this.resetUids();
        }
        const transactions = txids.map(txid => newMempool[txid]).filter(tx => tx != null);
        const uidMap = saveResults ? this.uidMap : new Map();
        const txidMap = saveResults ? this.txidMap : new Map();
        // set missing short ids
        for (const tx of transactions) {
            if (saveResults) {
                this.setUid(tx, true);
            }
            else {
                this.setTempUid(tx.txid, uidMap, txidMap);
            }
        }
        // set short ids for transaction inputs
        const rustTransactions = transactions.map(tx => {
            const inputs = tx.vin.map(v => txidMap.get(v.txid)).filter(uid => uid !== undefined);
            if (saveResults) {
                tx.inputs = inputs;
                return tx;
            }
            return {
                uid: txidMap.get(tx.txid),
                order: tx.order,
                fee: tx.fee,
                weight: tx.weight,
                sigops: tx.sigops,
                effectiveFeePerVsize: tx.effectiveFeePerVsize,
                inputs,
            };
        });
        const accelerations = useAccelerations ? mempool_1.default.getAccelerations() : {};
        const acceleratedList = accelerationPool ? Object.values(accelerations).filter(acc => newMempool[acc.txid] && acc.pools.includes(accelerationPool)) : Object.values(accelerations).filter(acc => newMempool[acc.txid]);
        const convertedAccelerations = acceleratedList.map(acc => {
            return {
                uid: saveResults ? this.setUid(newMempool[acc.txid], true) : this.setTempUid(acc.txid, uidMap, txidMap),
                delta: acc.feeDelta,
            };
        });
        // run the block construction algorithm in a separate thread, and wait for a result
        const rustGbt = saveResults ? this.rustGbtGenerator : new rust_gbt_1.GbtGenerator(config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS, config_1.default.MEMPOOL.MEMPOOL_BLOCKS_AMOUNT);
        try {
            const { blocks, blockWeights, rates, clusters, overflow } = this.convertNapiResultTxids(await rustGbt.make(rustTransactions, convertedAccelerations, saveResults ? this.nextUid : uidMap.size + 1), uidMap);
            if (saveResults) {
                this.rustInitialized = true;
            }
            const expectedSize = transactions.length;
            const resultMempoolSize = blocks.reduce((total, block) => total + block.length, 0) + overflow.length;
            logger_1.default.debug(`RUST updateBlockTemplates returned ${resultMempoolSize} txs out of ${expectedSize} in the mempool, ${overflow.length} were unmineable`);
            const processed = await this.processBlockTemplates(newMempool, blocks, blockWeights, rates, clusters, candidates, accelerations, accelerationPool, saveResults, dryRun);
            logger_1.default.debug(`RUST makeBlockTemplates completed in ${(Date.now() - start) / 1000} seconds`);
            return processed;
        }
        catch (e) {
            logger_1.default.err('RUST makeBlockTemplates failed. ' + (e instanceof Error ? e.message : e));
            if (saveResults) {
                this.resetRustGbt();
            }
        }
        return this.mempoolBlocks;
    }
    /** @asyncSafe */
    async $rustUpdateBlockTemplates(transactions, newMempool, added, removed, candidates, useAccelerations, accelerationPool, dryRun = false) {
        // GBT optimization requires that uids never get too sparse
        // as a sanity check, we should also explicitly prevent uint32 uid overflow
        if (this.nextUid + added.length >= Math.min(Math.max(262144, 2 * transactions.length), MAX_UINT32)) {
            this.resetRustGbt();
        }
        if (!this.rustInitialized || dryRun) {
            return this.$rustMakeBlockTemplates(transactions, newMempool, candidates, !dryRun, useAccelerations, accelerationPool, dryRun);
        }
        const start = Date.now();
        // set missing short ids
        for (const tx of added) {
            this.setUid(tx, false);
        }
        // set short ids for transaction inputs
        for (const tx of added) {
            tx.inputs = tx.vin.map(v => this.getUid(newMempool[v.txid])).filter(uid => (uid !== null && uid !== undefined));
        }
        const removedTxs = removed.filter(tx => tx.uid != null);
        const accelerations = useAccelerations ? mempool_1.default.getAccelerations() : {};
        const acceleratedList = accelerationPool ? Object.values(accelerations).filter(acc => newMempool[acc.txid] && acc.pools.includes(accelerationPool)) : Object.values(accelerations).filter(acc => newMempool[acc.txid]);
        const convertedAccelerations = acceleratedList.map(acc => {
            this.setUid(newMempool[acc.txid], true);
            return {
                uid: this.getUid(newMempool[acc.txid]),
                delta: acc.feeDelta,
            };
        });
        // run the block construction algorithm in a separate thread, and wait for a result
        try {
            const { blocks, blockWeights, rates, clusters, overflow } = this.convertNapiResultTxids(await this.rustGbtGenerator.update(added, removedTxs.map(tx => tx.uid), convertedAccelerations, this.nextUid));
            const resultMempoolSize = blocks.reduce((total, block) => total + block.length, 0) + overflow.length;
            logger_1.default.debug(`RUST updateBlockTemplates returned ${resultMempoolSize} txs out of ${transactions.length} candidates, ${overflow.length} were unmineable`);
            if (transactions.length !== resultMempoolSize) {
                throw new Error(`GBT returned wrong number of transactions ${transactions.length} vs ${resultMempoolSize}, cache is probably out of sync`);
            }
            else {
                const processed = await this.processBlockTemplates(newMempool, blocks, blockWeights, rates, clusters, candidates, accelerations, accelerationPool, !dryRun, dryRun);
                this.removeUids(removedTxs);
                logger_1.default.debug(`RUST updateBlockTemplates completed in ${(Date.now() - start) / 1000} seconds`);
                return processed;
            }
        }
        catch (e) {
            logger_1.default.err('RUST updateBlockTemplates failed. ' + (e instanceof Error ? e.message : e));
            this.resetRustGbt();
            return this.mempoolBlocks;
        }
    }
    // HACK -- Ordpool: async (dataToMempoolBlocks awaits parser)
    async processBlockTemplates(mempool, blocks, blockWeights, rates, clusters, candidates, accelerations, accelerationPool, saveResults, dryRun = false) {
        if (!dryRun) {
            for (const txid of Object.keys(candidates?.txs ?? mempool)) {
                if (txid in mempool) {
                    mempool[txid].cpfpDirty = false;
                    mempool[txid].ancestors = [];
                    mempool[txid].descendants = [];
                    mempool[txid].bestDescendant = null;
                }
            }
            for (const [txid, rate] of rates) {
                if (txid in mempool) {
                    mempool[txid].cpfpDirty = (rate !== mempool[txid].effectiveFeePerVsize);
                    mempool[txid].effectiveFeePerVsize = rate;
                    mempool[txid].cpfpChecked = true;
                }
            }
        }
        const lastBlockIndex = blocks.length - 1;
        let hasBlockStack = blocks.length >= 8;
        let stackWeight;
        let feeStatsCalculator = null;
        if (hasBlockStack) {
            if (blockWeights && blockWeights[7] !== null) {
                stackWeight = blockWeights[7];
            }
            else {
                stackWeight = blocks[lastBlockIndex].reduce((total, tx) => total + (mempool[tx]?.weight || 0), 0);
            }
            hasBlockStack = stackWeight > config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS;
            feeStatsCalculator = new common_1.OnlineFeeStatsCalculator(stackWeight, 0.5, [10, 20, 30, 40, 50, 60, 70, 80, 90]);
        }
        if (!dryRun) {
            const ancestors = [];
            const descendants = [];
            let ancestor;
            for (const cluster of clusters) {
                for (const memberTxid of cluster) {
                    const mempoolTx = mempool[memberTxid];
                    if (mempoolTx) {
                        // ugly micro-optimization to avoid allocating new arrays
                        ancestors.length = 0;
                        descendants.length = 0;
                        let matched = false;
                        cluster.forEach(txid => {
                            ancestor = mempool[txid];
                            if (txid === memberTxid) {
                                matched = true;
                            }
                            else {
                                if (!ancestor) {
                                    logger_1.default.warn(`txid missing from mempool! ${txid} ${candidates?.txs[txid]}`);
                                    return;
                                }
                                const relative = {
                                    txid: txid,
                                    fee: ancestor.fee,
                                    weight: (ancestor.adjustedVsize * 4),
                                };
                                if (matched) {
                                    descendants.push(relative);
                                    if (!mempoolTx.lastBoosted || (ancestor.firstSeen && ancestor.firstSeen > mempoolTx.lastBoosted)) {
                                        mempoolTx.lastBoosted = ancestor.firstSeen;
                                    }
                                }
                                else {
                                    ancestors.push(relative);
                                }
                            }
                        });
                        if (mempoolTx.ancestors?.length !== ancestors.length || mempoolTx.descendants?.length !== descendants.length) {
                            mempoolTx.cpfpDirty = true;
                        }
                        // ugly micro-optimization to avoid allocating new arrays or objects
                        if (mempoolTx.ancestors) {
                            mempoolTx.ancestors.length = 0;
                        }
                        else {
                            mempoolTx.ancestors = [];
                        }
                        if (mempoolTx.descendants) {
                            mempoolTx.descendants.length = 0;
                        }
                        else {
                            mempoolTx.descendants = [];
                        }
                        mempoolTx.ancestors.push(...ancestors);
                        mempoolTx.descendants.push(...descendants);
                        mempoolTx.cpfpChecked = true;
                    }
                }
            }
        }
        const isAcceleratedBy = {};
        const sizeLimit = (config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS / 4) * 1.2;
        // update this thread's mempool with the results
        let mempoolTx;
        let acceleration;
        const mempoolBlocks = [];
        for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
            const block = blocks[blockIndex];
            let totalSize = 0;
            let totalVsize = 0;
            let totalWeight = 0;
            let totalFees = 0;
            const transactions = [];
            // backfill purged transactions
            if (candidates?.txs && blockIndex === blocks.length - 1) {
                for (const txid of Object.keys(mempool)) {
                    if (!candidates.txs[txid]) {
                        block.push(txid);
                    }
                }
            }
            for (let i = 0; i < block.length; i++) {
                const txid = block[i];
                if (txid in mempool) {
                    mempoolTx = mempool[txid];
                    if (!dryRun) {
                        // save position in projected blocks
                        mempoolTx.position = {
                            block: blockIndex,
                            vsize: totalVsize + (mempoolTx.vsize / 2),
                        };
                        if (txid in accelerations) {
                            acceleration = accelerations[txid];
                            if (isAcceleratedBy[txid] || (acceleration && (!accelerationPool || acceleration.pools.includes(accelerationPool)))) {
                                if (!mempoolTx.acceleration) {
                                    mempoolTx.cpfpDirty = true;
                                }
                                mempoolTx.acceleration = true;
                                mempoolTx.acceleratedBy = isAcceleratedBy[txid] || acceleration?.pools;
                                mempoolTx.acceleratedAt = acceleration?.added;
                                mempoolTx.feeDelta = acceleration?.feeDelta;
                                for (const ancestor of mempoolTx.ancestors || []) {
                                    if (!(ancestor.txid in mempool)) {
                                        continue;
                                    }
                                    if (!mempool[ancestor.txid].acceleration) {
                                        mempool[ancestor.txid].cpfpDirty = true;
                                    }
                                    mempool[ancestor.txid].acceleration = true;
                                    mempool[ancestor.txid].acceleratedBy = mempoolTx.acceleratedBy;
                                    mempool[ancestor.txid].acceleratedAt = mempoolTx.acceleratedAt;
                                    mempool[ancestor.txid].feeDelta = mempoolTx.feeDelta;
                                    isAcceleratedBy[ancestor.txid] = mempoolTx.acceleratedBy;
                                }
                            }
                            else {
                                if (mempoolTx.acceleration) {
                                    mempoolTx.cpfpDirty = true;
                                    delete mempoolTx.acceleration;
                                }
                            }
                        }
                        else {
                            if (mempoolTx.acceleration) {
                                mempoolTx.cpfpDirty = true;
                                delete mempoolTx.acceleration;
                            }
                        }
                    }
                    // online calculation of stack-of-blocks fee stats
                    if (hasBlockStack && blockIndex === lastBlockIndex && feeStatsCalculator) {
                        feeStatsCalculator.processNext(mempoolTx);
                    }
                    totalSize += mempoolTx.size;
                    totalVsize += mempoolTx.vsize;
                    totalWeight += mempoolTx.weight;
                    totalFees += mempoolTx.fee;
                    if (totalVsize <= sizeLimit) {
                        transactions.push(mempoolTx);
                    }
                }
            }
            // HACK -- Ordpool: async
            mempoolBlocks[blockIndex] = await this.dataToMempoolBlocks(block, transactions, totalSize, totalWeight, totalFees, (hasBlockStack && blockIndex === lastBlockIndex && feeStatsCalculator) ? feeStatsCalculator.getRawFeeStats() : undefined);
        }
        ;
        if (saveResults) {
            const deltas = this.calculateMempoolDeltas(this.mempoolBlocks, mempoolBlocks);
            this.mempoolBlocks = mempoolBlocks;
            this.mempoolBlockDeltas = deltas;
            this.updateAccelerationPositions(mempool, accelerations, mempoolBlocks);
        }
        return mempoolBlocks;
    }
    // HACK -- Ordpool: async
    async processClusterMempoolBlocks(projectedBlocks, newMempool, accelerations, saveResults = true, accelerationPool) {
        const lastBlockIndex = projectedBlocks.length - 1;
        let hasBlockStack = projectedBlocks.length >= 8;
        let stackWeight = 0;
        let feeStatsCalculator = null;
        if (hasBlockStack) {
            stackWeight = projectedBlocks[lastBlockIndex].weight;
            hasBlockStack = stackWeight > config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS;
            feeStatsCalculator = new common_1.OnlineFeeStatsCalculator(stackWeight, 0.5, [10, 20, 30, 40, 50, 60, 70, 80, 90]);
        }
        const isAcceleratedBy = {};
        const sizeLimit = (config_1.default.MEMPOOL.BLOCK_WEIGHT_UNITS / 4) * 1.2;
        let mempoolTx;
        let acceleration;
        const mempoolBlocks = [];
        for (let blockIndex = 0; blockIndex < projectedBlocks.length; blockIndex++) {
            const projected = projectedBlocks[blockIndex];
            let totalSize = 0;
            let totalVsize = 0;
            let totalWeight = 0;
            let totalFees = 0;
            const transactions = [];
            const validTxids = [];
            for (const txid of projected.txids) {
                if (txid in newMempool) {
                    mempoolTx = newMempool[txid];
                    validTxids.push(txid);
                    // save position in projected blocks
                    mempoolTx.position = {
                        block: blockIndex,
                        vsize: totalVsize + (mempoolTx.vsize / 2),
                    };
                    if (txid in accelerations) {
                        acceleration = accelerations[txid];
                        if (isAcceleratedBy[txid] || (acceleration && (!accelerationPool || acceleration.pools.includes(accelerationPool)))) {
                            if (!mempoolTx.acceleration) {
                                mempoolTx.cpfpDirty = true;
                            }
                            mempoolTx.acceleration = true;
                            mempoolTx.acceleratedBy = isAcceleratedBy[txid] || acceleration?.pools;
                            mempoolTx.acceleratedAt = acceleration?.added;
                            mempoolTx.feeDelta = acceleration?.feeDelta;
                            for (const ancestor of mempoolTx.ancestors || []) {
                                if (!(ancestor.txid in newMempool)) {
                                    continue;
                                }
                                if (!newMempool[ancestor.txid].acceleration) {
                                    newMempool[ancestor.txid].cpfpDirty = true;
                                }
                                newMempool[ancestor.txid].acceleration = true;
                                newMempool[ancestor.txid].acceleratedBy = mempoolTx.acceleratedBy;
                                newMempool[ancestor.txid].acceleratedAt = mempoolTx.acceleratedAt;
                                newMempool[ancestor.txid].feeDelta = mempoolTx.feeDelta;
                                isAcceleratedBy[ancestor.txid] = mempoolTx.acceleratedBy;
                            }
                        }
                        else {
                            if (mempoolTx.acceleration) {
                                mempoolTx.cpfpDirty = true;
                                delete mempoolTx.acceleration;
                            }
                        }
                    }
                    else {
                        if (mempoolTx.acceleration) {
                            mempoolTx.cpfpDirty = true;
                            delete mempoolTx.acceleration;
                        }
                    }
                    if (hasBlockStack && blockIndex === lastBlockIndex && feeStatsCalculator) {
                        feeStatsCalculator.processNext(mempoolTx);
                    }
                    totalSize += mempoolTx.size;
                    totalVsize += mempoolTx.vsize;
                    totalWeight += mempoolTx.weight;
                    totalFees += mempoolTx.fee;
                    if (totalVsize <= sizeLimit) {
                        transactions.push(mempoolTx);
                    }
                }
            }
            // HACK -- Ordpool: async
            mempoolBlocks[blockIndex] = await this.dataToMempoolBlocks(validTxids, transactions, totalSize, totalWeight, totalFees, (hasBlockStack && blockIndex === lastBlockIndex && feeStatsCalculator) ? feeStatsCalculator.getRawFeeStats() : undefined);
        }
        if (saveResults) {
            const deltas = this.calculateMempoolDeltas(this.mempoolBlocks, mempoolBlocks);
            this.mempoolBlocks = mempoolBlocks;
            this.mempoolBlockDeltas = deltas;
            this.updateAccelerationPositions(newMempool, accelerations, mempoolBlocks);
        }
        return mempoolBlocks;
    }
    // HACK -- Ordpool: async
    async dataToMempoolBlocks(transactionIds, transactions, totalSize, totalWeight, totalFees, feeStats) {
        if (!feeStats) {
            feeStats = common_1.Common.calcEffectiveFeeStatistics(transactions);
        }
        return {
            blockSize: totalSize,
            blockVSize: (totalWeight / 4),
            nTx: transactionIds.length,
            totalFees: totalFees,
            medianFee: feeStats.medianFee,
            feeRange: feeStats.feeRange,
            transactionIds: transactionIds,
            // HACK -- Ordpool: async classify
            transactions: await Promise.all(transactions.map((tx) => common_1.Common.classifyTransaction(tx))),
        };
    }
    resetUids() {
        this.uidMap.clear();
        this.txidMap.clear();
        this.nextUid = 1;
    }
    setUid(tx, skipSet = false) {
        if (!this.txidMap.has(tx.txid) || !skipSet) {
            const uid = this.nextUid;
            this.nextUid++;
            this.uidMap.set(uid, tx.txid);
            this.txidMap.set(tx.txid, uid);
            tx.uid = uid;
            return uid;
        }
        else {
            tx.uid = this.txidMap.get(tx.txid);
            return tx.uid;
        }
    }
    setTempUid(txid, uidMap, txidMap) {
        let uid = txidMap.get(txid);
        if (uid === undefined) {
            uid = uidMap.size + 1;
            uidMap.set(uid, txid);
            txidMap.set(txid, uid);
        }
        return uid;
    }
    getUid(tx) {
        if (tx) {
            return this.txidMap.get(tx.txid);
        }
    }
    removeUids(txs) {
        for (const tx of txs) {
            const uid = this.txidMap.get(tx.txid);
            if (uid != null) {
                this.uidMap.delete(uid);
                this.txidMap.delete(tx.txid);
            }
            tx.uid = undefined;
        }
    }
    convertResultTxids({ blocks, rates, clusters }, uidMap = this.uidMap) {
        const convertedBlocks = blocks.map(block => block.map(uid => {
            return uidMap.get(uid) || '';
        }));
        const convertedRates = {};
        for (const rateUid of rates.keys()) {
            const rateTxid = uidMap.get(rateUid);
            if (rateTxid) {
                convertedRates[rateTxid] = rates.get(rateUid);
            }
        }
        const convertedClusters = {};
        for (const rootUid of clusters.keys()) {
            const rootTxid = uidMap.get(rootUid);
            if (rootTxid) {
                const members = clusters.get(rootUid)?.map(uid => {
                    return uidMap.get(uid);
                });
                convertedClusters[rootTxid] = members;
            }
        }
        return { blocks: convertedBlocks, rates: convertedRates, clusters: convertedClusters };
    }
    convertNapiResultTxids({ blocks, blockWeights, rates, clusters, overflow }, uidMap = this.uidMap) {
        const convertedBlocks = blocks.map(block => block.map(uid => {
            const txid = uidMap.get(uid);
            if (txid !== undefined) {
                return txid;
            }
            else {
                throw new Error('GBT returned a block containing a transaction with unknown uid');
            }
        }));
        const convertedRates = [];
        for (const [rateUid, rate] of rates) {
            const rateTxid = uidMap.get(rateUid);
            convertedRates.push([rateTxid, rate]);
        }
        const convertedClusters = [];
        for (const cluster of clusters) {
            convertedClusters.push(cluster.map(uid => uidMap.get(uid)));
        }
        const convertedOverflow = overflow.map(uid => {
            const txid = uidMap.get(uid);
            if (txid !== undefined) {
                return txid;
            }
            else {
                throw new Error('GBT returned an unmineable transaction with unknown uid');
            }
        });
        return { blocks: convertedBlocks, blockWeights, rates: convertedRates, clusters: convertedClusters, overflow: convertedOverflow };
    }
    compressTx(tx) {
        if (tx.acc) {
            return [
                tx.txid,
                tx.fee,
                tx.vsize,
                tx.value,
                Math.round((tx.rate || (tx.fee / tx.vsize)) * 100) / 100,
                tx.flags,
                tx.time || 0,
                1,
            ];
        }
        else {
            return [
                tx.txid,
                tx.fee,
                tx.vsize,
                tx.value,
                Math.round((tx.rate || (tx.fee / tx.vsize)) * 100) / 100,
                tx.flags,
                tx.time || 0,
            ];
        }
    }
    compressDeltaChange(tx) {
        return [
            tx.txid,
            Math.round((tx.rate || (tx.fee / tx.vsize)) * 100) / 100,
            tx.flags,
            tx.acc ? 1 : 0,
        ];
    }
    // estimates and saves positions of accelerations in mining partner mempools
    updateAccelerationPositions(mempoolCache, accelerations, mempoolBlocks) {
        const accelerationPositions = {};
        // keep track of simulated mempool blocks for each active pool
        const pools = {};
        // prepare a list of accelerations in ascending order (we'll pop items off the end of the list)
        const accQueue = Object.values(accelerations).filter(acc => acc.txid in mempoolCache).map(acc => {
            let vsize = mempoolCache[acc.txid].vsize;
            for (const ancestor of mempoolCache[acc.txid].ancestors || []) {
                vsize += (ancestor.weight / 4);
            }
            return {
                acceleration: acc,
                rate: mempoolCache[acc.txid].effectiveFeePerVsize,
                vsize
            };
        }).sort((a, b) => a.rate - b.rate);
        // initialize the pool tracker
        for (const { acceleration } of accQueue) {
            accelerationPositions[acceleration.txid] = [];
            for (const pool of acceleration.pools) {
                if (!pools[pool]) {
                    pools[pool] = {
                        name: this.pools[pool]?.name || 'unknown',
                        block: 0,
                        vsize: 0,
                        accelerations: [],
                        complete: false,
                    };
                }
                pools[pool].accelerations.push(acceleration.txid);
            }
            for (const ancestor of mempoolCache[acceleration.txid].ancestors || []) {
                accelerationPositions[ancestor.txid] = [];
            }
        }
        for (const pool of Object.keys(pools)) {
            // if any pools accepted *every* acceleration, we can just use the GBT result positions directly
            if (pools[pool].accelerations.length === Object.keys(accelerations).length) {
                pools[pool].complete = true;
            }
        }
        let block = 0;
        let index = 0;
        let next = accQueue.pop();
        // build simulated blocks for each pool by taking the best option from
        // either the mempool or the list of accelerations.
        while (next && block < mempoolBlocks.length) {
            while (next && index < mempoolBlocks[block].transactions.length) {
                const nextTx = mempoolBlocks[block].transactions[index];
                if (next.rate >= (nextTx.rate || (nextTx.fee / nextTx.vsize))) {
                    for (const pool of next.acceleration.pools) {
                        if (pools[pool].vsize + next.vsize <= 999_000) {
                            pools[pool].vsize += next.vsize;
                        }
                        else {
                            pools[pool].block++;
                            pools[pool].vsize = next.vsize;
                        }
                        // insert the acceleration into matching pool's blocks
                        if (pools[pool].complete && mempoolCache[next.acceleration.txid]?.position !== undefined) {
                            accelerationPositions[next.acceleration.txid].push({
                                ...mempoolCache[next.acceleration.txid].position,
                                poolId: pool,
                                pool: pools[pool].name
                            });
                        }
                        else {
                            accelerationPositions[next.acceleration.txid].push({
                                poolId: pool,
                                pool: pools[pool].name,
                                block: pools[pool].block,
                                vsize: pools[pool].vsize - (next.vsize / 2),
                            });
                        }
                        // and any accelerated ancestors
                        for (const ancestor of mempoolCache[next.acceleration.txid].ancestors || []) {
                            if (pools[pool].complete && mempoolCache[ancestor.txid]?.position !== undefined) {
                                accelerationPositions[ancestor.txid].push({
                                    ...mempoolCache[ancestor.txid].position,
                                    poolId: pool,
                                    pool: pools[pool].name,
                                });
                            }
                            else {
                                accelerationPositions[ancestor.txid].push({
                                    poolId: pool,
                                    pool: pools[pool].name,
                                    block: pools[pool].block,
                                    vsize: pools[pool].vsize - (next.vsize / 2),
                                });
                            }
                        }
                    }
                    next = accQueue.pop();
                }
                else {
                    // skip accelerated transactions and their CPFP ancestors
                    if (accelerationPositions[nextTx.txid] == null) {
                        // insert into all pools' blocks
                        for (const pool of Object.keys(pools)) {
                            if (pools[pool].vsize + nextTx.vsize <= 999_000) {
                                pools[pool].vsize += nextTx.vsize;
                            }
                            else {
                                pools[pool].block++;
                                pools[pool].vsize = nextTx.vsize;
                            }
                        }
                    }
                    index++;
                }
            }
            block++;
            index = 0;
        }
        mempool_1.default.setAccelerationPositions(accelerationPositions);
    }
}
exports.default = new MempoolBlocks();
