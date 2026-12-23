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
const config_1 = __importDefault(require("../config"));
const logger_1 = __importDefault(require("../logger"));
const BlocksSummariesRepository_1 = __importDefault(require("../repositories/BlocksSummariesRepository"));
const BlocksRepository_1 = __importDefault(require("../repositories/BlocksRepository"));
const p_limit_1 = __importDefault(require("../utils/p-limit"));
const bitcoin_api_factory_1 = __importStar(require("./bitcoin/bitcoin-api-factory"));
const bitcoin_client_1 = __importDefault(require("./bitcoin/bitcoin-client"));
const blocks_1 = __importDefault(require("./blocks"));
const common_1 = require("./common");
;
class ChainTips {
    chainTips = [];
    validChainTips = []; // 'valid-fork' and 'valid-headers' only, in descending height order
    staleBlocks = {};
    txOverlaps = new Map();
    txOverlapRequests = new Map();
    txOverlapFailures = new Map(); // last failure time by block pair
    // uncached overlaps hit Core and the esplora backend, so bound them across all page requests and cache warming
    txOverlapLimiter = (0, p_limit_1.default)(4);
    orphanedBlocks = {};
    blockCache = {};
    orphansByHeight = {};
    indexingOrphanedBlocks = false;
    indexingQueue = [];
    staleBlocksCacheSize = 50;
    txOverlapsCacheSize = 200;
    txOverlapRetryInterval = 10 * 60 * 1000;
    maxIndexingQueueSize = 100;
    /** @asyncSafe */
    async updateOrphanedBlocks() {
        try {
            this.chainTips = await bitcoin_client_1.default.getChainTips();
            this.validChainTips = this.chainTips.filter(tip => tip.status === 'valid-fork' || tip.status === 'valid-headers').sort((a, b) => b.height - a.height);
            const activeTipHeight = this.chainTips.find(tip => tip.status === 'active')?.height ?? (await bitcoin_api_factory_1.default.$getBlockHeightTip());
            const indexingEnabled = common_1.Common.indexingEnabled();
            let minIndexHeight = Infinity;
            if (indexingEnabled) {
                if (config_1.default.MEMPOOL.INDEXING_BLOCKS_AMOUNT < 0) {
                    minIndexHeight = 0;
                }
                else if (config_1.default.MEMPOOL.INDEXING_BLOCKS_AMOUNT > 0) {
                    minIndexHeight = Math.max(0, activeTipHeight - config_1.default.MEMPOOL.INDEXING_BLOCKS_AMOUNT + 1);
                }
            }
            const start = Date.now();
            const breakAt = start + 10000;
            let newOrphans = 0;
            const newOrphanedBlocks = {};
            for (const chain of this.chainTips) {
                if (chain.status === 'valid-fork' || chain.status === 'valid-headers') {
                    const orphans = [];
                    let hash = chain.hash;
                    do {
                        let orphan = this.blockCache[hash];
                        if (!orphan) {
                            const block = await bitcoin_api_factory_1.bitcoinCoreApi.$getBlock(hash);
                            if (block && block.stale) {
                                newOrphans++;
                                orphan = {
                                    height: block.height,
                                    hash: block.id,
                                    branchlen: chain.branchlen,
                                    status: chain.status,
                                    prevhash: block.previousblockhash,
                                };
                                this.blockCache[hash] = orphan;
                                // don't index stale blocks when indexing is disabled or below the INDEXING_BLOCKS_AMOUNT cutoff
                                if (indexingEnabled && block.height >= minIndexHeight) {
                                    if (this.indexingQueue.length < this.maxIndexingQueueSize) {
                                        this.indexingQueue.push({ block, tip: orphan });
                                    }
                                    else {
                                        // re-fetch blocks lazily if the queue is big to keep memory usage sane
                                        this.indexingQueue.push({ blockhash: hash, tip: orphan });
                                    }
                                }
                                // make sure the cached canonical block at this height is correct & up to date
                                if (block.height >= (activeTipHeight - (config_1.default.MEMPOOL.INITIAL_BLOCKS_AMOUNT * 4))) {
                                    const cachedBlocks = blocks_1.default.getBlocks();
                                    for (const cachedBlock of cachedBlocks) {
                                        if (cachedBlock.height === block.height) {
                                            // ensure this stale block is included in the orphans list
                                            cachedBlock.extras.orphans = Array.from(new Set([...(cachedBlock.extras.orphans || []), orphan]));
                                        }
                                    }
                                }
                            }
                        }
                        if (orphan) {
                            orphans.push(orphan);
                        }
                        hash = orphan?.prevhash;
                    } while (hash && (Date.now() < breakAt));
                    for (const orphan of orphans) {
                        newOrphanedBlocks[orphan.hash] = orphan;
                    }
                }
                if (Date.now() >= breakAt) {
                    logger_1.default.debug(`Breaking orphaned blocks updater after 10s, will continue next block`);
                    break;
                }
            }
            this.orphansByHeight = {};
            this.orphanedBlocks = newOrphanedBlocks;
            const allOrphans = Object.values(this.orphanedBlocks);
            for (const orphan of allOrphans) {
                if (!this.orphansByHeight[orphan.height]) {
                    this.orphansByHeight[orphan.height] = [];
                }
                this.orphansByHeight[orphan.height].push(orphan);
            }
            this.trimStaleBlocksCache();
            // index new orphaned blocks in the background
            if (indexingEnabled) {
                void this.$indexOrphanedBlocks();
            }
            logger_1.default.debug(`Updated orphaned blocks cache. Fetched ${newOrphans} new orphaned blocks. Total ${allOrphans.length}`);
        }
        catch (e) {
            logger_1.default.err(`Cannot get fetch orphaned blocks. Reason: ${e instanceof Error ? e.message : e}`);
        }
    }
    /** @asyncSafe */
    async $indexOrphanedBlocks() {
        if (!common_1.Common.indexingEnabled() || this.indexingOrphanedBlocks) {
            return;
        }
        this.indexingOrphanedBlocks = true;
        while (this.indexingQueue.length > 0) {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion, prefer-const
            let { blockhash, block } = this.indexingQueue.shift();
            if (!block && !blockhash) {
                continue;
            }
            try {
                if (blockhash && !block) {
                    block = await bitcoin_api_factory_1.bitcoinCoreApi.$getBlock(blockhash);
                }
                if (!block) {
                    continue;
                }
                let staleBlock;
                const blockIndexed = await BlocksRepository_1.default.$isBlockIndexed(block.id);
                const needSummary = common_1.Common.blocksSummariesIndexingEnabled() && !(await BlocksSummariesRepository_1.default.$isSummaryIndexed(block.id));
                const needToCache = this.shouldCacheStaleBlock(block.id, block.height);
                if (!blockIndexed) {
                    staleBlock = await blocks_1.default.$indexBlock(block.id, block, true);
                }
                if (needSummary) {
                    await blocks_1.default.$indexBlockSummary(block.id, block.height, true);
                }
                if (!blockIndexed || needSummary) {
                    // don't DDOS core by indexing too fast
                    await common_1.Common.sleep$(5000);
                }
                if (!staleBlock && needToCache) {
                    staleBlock = await blocks_1.default.$getBlock(block.id, true);
                }
                if (staleBlock && needToCache) {
                    // ensure the canonical block is correctly indexed
                    await blocks_1.default.$indexBlockByHeight(staleBlock.height, false, false); // HACK -- Ordpool: the stale list shows no ordpool stats
                    this.cacheStaleBlock(staleBlock);
                    // warm the overlap cache so the stale tips page doesn't compute it on demand
                    const canonicalHash = await bitcoin_api_factory_1.default.$getBlockHash(staleBlock.height);
                    await this.$getTxOverlap(staleBlock.id, canonicalHash);
                }
            }
            catch (e) {
                logger_1.default.err(`Failed to index orphaned block ${block?.id} at height ${block?.height}. Reason: ${e instanceof Error ? e.message : e}`);
            }
        }
        this.indexingOrphanedBlocks = false;
    }
    shouldCacheStaleBlock(hash, height) {
        // already cached
        if (this.staleBlocks[hash]) {
            return false;
        }
        // cache is not full
        const cachedBlocks = Object.values(this.staleBlocks);
        if (cachedBlocks.length < this.staleBlocksCacheSize) {
            return true;
        }
        // otherwise cache if this block is newer than the oldest in the cache
        const oldestCachedHeight = cachedBlocks.reduce((min, block) => Math.min(min, block.height), Infinity);
        return height >= oldestCachedHeight;
    }
    updateStaleBlocksFirstSeen(results) {
        for (const { hash, firstSeen } of results) {
            const staleBlock = this.staleBlocks[hash];
            if (staleBlock?.extras) {
                staleBlock.extras.firstSeen = firstSeen;
            }
        }
    }
    cacheStaleBlock(block) {
        this.staleBlocks[block.id] = block;
        this.trimStaleBlocksCache();
    }
    // evict the oldest stale blocks until the cache is within the size limit
    trimStaleBlocksCache() {
        // sort by height
        const cachedBlocks = Object.values(this.staleBlocks).sort((a, b) => {
            if (b.height !== a.height) {
                return b.height - a.height;
            }
            // tie-break by hash
            return a.id.localeCompare(b.id);
        });
        // delete everything beyond the size limit
        if (cachedBlocks.length > this.staleBlocksCacheSize) {
            for (const block of cachedBlocks.slice(this.staleBlocksCacheSize)) {
                delete this.staleBlocks[block.id];
            }
        }
    }
    getOrphanedBlocksAtHeight(height) {
        if (height === undefined) {
            return [];
        }
        return this.orphansByHeight[height] || [];
    }
    getChainTips() {
        return this.chainTips;
    }
    /**
     * get paginated stale chain tips
     * @param fromHeight - start height (exclusive)
     * @param count - requested page size (target, but not strictly enforced)
     *
     * @asyncSafe
     */
    async $getStaleTipsPage(fromHeight, count) {
        let index = fromHeight === undefined ? 0 : this.validChainTips.findIndex(tip => tip.height < fromHeight);
        // no tips beyond the requested height, we can return early
        if (index === -1) {
            return [];
        }
        // tips with missing block data are skipped, so keep fetching until the page is full
        const tips = [];
        while (tips.length < count && index < this.validChainTips.length) {
            let end = Math.min(index + count - tips.length, this.validChainTips.length);
            // stretch the batch to include any remaining blocks at the last included height to avoid pagination gaps with a height-based cursor
            while (end < this.validChainTips.length && this.validChainTips[end].height === this.validChainTips[end - 1].height) {
                end++;
            }
            tips.push(...await this.$hydrateStaleTips(this.validChainTips.slice(index, end)));
            index = end;
        }
        return tips;
    }
    /** @asyncSafe */
    async $hydrateStaleTips(staleTips) {
        // use the in-memory caches when possible, and fetch everything else in a single query
        const recentBlocks = new Map(blocks_1.default.getBlocks().map(block => [block.height, block]));
        const canonicalByHeight = new Map();
        const staleByHash = new Map();
        const missingHeights = new Set();
        const missingHashes = new Set();
        for (const staleTip of staleTips) {
            for (const height of [staleTip.height, staleTip.height + 1]) {
                const recentBlock = recentBlocks.get(height);
                if (recentBlock) {
                    canonicalByHeight.set(height, toStaleTipBlock(recentBlock));
                }
                else {
                    missingHeights.add(height);
                }
            }
            const cachedStale = this.staleBlocks[staleTip.hash];
            if (cachedStale) {
                staleByHash.set(staleTip.hash, toStaleTipBlock(cachedStale));
            }
            else {
                missingHashes.add(staleTip.hash);
            }
        }
        if (config_1.default.DATABASE.ENABLED && (missingHeights.size > 0 || missingHashes.size > 0)) {
            const indexedBlocks = await BlocksRepository_1.default.$getStaleTipBlocks([...missingHeights], [...missingHashes]);
            for (const block of indexedBlocks) {
                if (missingHashes.has(block.id)) {
                    staleByHash.set(block.id, block);
                }
                else {
                    canonicalByHeight.set(block.height, block);
                }
            }
        }
        const tips = [];
        for (const staleTip of staleTips) {
            const stale = staleByHash.get(staleTip.hash);
            const canonical = canonicalByHeight.get(staleTip.height);
            // skip tips with missing block data
            if (!stale || !canonical) {
                continue;
            }
            tips.push({
                ...staleTip,
                stale,
                canonical,
                resolvedBy: canonicalByHeight.get(staleTip.height + 1),
            });
        }
        const overlaps = await Promise.allSettled(tips.map(tip => this.$getTxOverlap(tip.stale.id, tip.canonical.id)));
        overlaps.forEach((overlap, index) => {
            if (overlap.status === 'fulfilled') {
                tips[index].txOverlap = overlap.value;
            }
        });
        return tips;
    }
    /** @asyncSafe */
    async $getTxOverlap(staleHash, canonicalHash) {
        const key = `${staleHash}:${canonicalHash}`;
        const cached = this.txOverlaps.get(key);
        if (cached) {
            return cached;
        }
        // don't hammer Core and the esplora backend if they can't serve these blocks
        const failedAt = this.txOverlapFailures.get(key);
        if (failedAt && Date.now() - failedAt < this.txOverlapRetryInterval) {
            return undefined;
        }
        // share the computation between concurrent requests for the same tips
        let request = this.txOverlapRequests.get(key);
        if (!request) {
            request = this.txOverlapLimiter(() => this.$computeTxOverlap(staleHash, canonicalHash))
                .finally(() => this.txOverlapRequests.delete(key));
            this.txOverlapRequests.set(key, request);
        }
        return request;
    }
    /** @asyncSafe */
    async $computeTxOverlap(staleHash, canonicalHash) {
        let staleTxids;
        let canonicalTxids;
        try {
            // the esplora backend doesn't index stale blocks, so go straight to Core
            [staleTxids, canonicalTxids] = await Promise.all([
                bitcoin_api_factory_1.bitcoinCoreApi.$getTxIdsForBlock(staleHash),
                bitcoin_api_factory_1.default.$getTxIdsForBlock(canonicalHash),
            ]);
        }
        catch (e) {
            logger_1.default.warn(`Cannot compare transactions of stale block ${staleHash} and canonical block ${canonicalHash}, retrying in ${this.txOverlapRetryInterval / 60000} minutes. Reason: ${e instanceof Error ? e.message : e}`);
            this.txOverlapFailures.set(`${staleHash}:${canonicalHash}`, Date.now());
            return undefined;
        }
        // skip the coinbase, which always differs between competing blocks
        const staleSet = new Set(staleTxids.slice(1));
        const shared = canonicalTxids.slice(1).filter(txid => staleSet.has(txid)).length;
        const txOverlap = {
            shared,
            staleOnly: staleSet.size - shared,
            canonicalOnly: canonicalTxids.length - 1 - shared,
        };
        const key = `${staleHash}:${canonicalHash}`;
        this.txOverlapFailures.delete(key);
        this.txOverlaps.set(key, txOverlap);
        if (this.txOverlaps.size > this.txOverlapsCacheSize) {
            const oldestKey = this.txOverlaps.keys().next().value;
            if (oldestKey !== undefined) {
                this.txOverlaps.delete(oldestKey);
            }
        }
        return txOverlap;
    }
    clearOrphanCacheAboveHeight(height) {
        for (const h in this.orphansByHeight) {
            if (Number(h) > height) {
                const orphans = this.orphansByHeight[h];
                delete this.orphansByHeight[h];
                for (const o of orphans) {
                    delete this.orphanedBlocks[o.hash];
                    delete this.blockCache[o.hash];
                }
            }
        }
    }
    isOrphaned(hash) {
        return !!this.orphanedBlocks[hash] || this.blockCache[hash]?.status === 'valid-fork' || this.blockCache[hash]?.status === 'valid-headers';
    }
    getOrphanedBlock(hash) {
        return this.orphanedBlocks[hash] || this.blockCache[hash];
    }
}
function toStaleTipBlock({ id, height, timestamp, size, weight, tx_count, extras }) {
    return {
        id,
        height,
        timestamp,
        size,
        weight,
        tx_count,
        extras: {
            medianFee: extras.medianFee,
            feeRange: extras.feeRange,
            pool: extras.pool,
            firstSeen: extras.firstSeen,
        },
    };
}
exports.default = new ChainTips();
