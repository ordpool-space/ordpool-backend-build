"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const logger_1 = __importDefault(require("../../logger"));
class MiningStatsCache {
    name;
    $build;
    resyncMs;
    snapshot = null;
    rebuild = null;
    generation = 0;
    syncedGeneration = -1;
    constructor(name, $build, resyncMs) {
        this.name = name;
        this.$build = $build;
        this.resyncMs = resyncMs;
    }
    /** @asyncUnsafe */
    async $get(key) {
        const snapshot = this.snapshot;
        if (snapshot) {
            // reads never react to invalidations, only to the snapshot ageing out: rebuilding is
            // driven by events so that request volume cannot pull heavy work onto the read path
            if (Date.now() - snapshot.syncedAt >= this.resyncMs) {
                void this.$refreshQuietly();
            }
            return snapshot.byKey[key];
        }
        return (await this.$refresh())[key];
    }
    /**
     * Record that the underlying data changed without starting a rebuild, for callers that defer
     * the rebuild to a scheduled task. If a rebuild is already in flight its result predates this
     * change, so the mark is what makes another one follow it; and if the deferred task is dropped
     * the mark survives for the next invalidation or the periodic resync to pick up.
     */
    markDirty() {
        this.generation++;
    }
    /** @asyncSafe */
    $invalidate() {
        this.markDirty();
        return this.$refreshQuietly();
    }
    /** @asyncSafe */
    async $refreshQuietly() {
        try {
            await this.$refresh();
        }
        catch (e) {
            logger_1.default.err(`Failed to refresh ${this.name} cache. Reason: ` + (e instanceof Error ? e.message : e), logger_1.default.tags.mining);
        }
    }
    $refresh() {
        if (this.rebuild) {
            return this.rebuild;
        }
        const generation = this.generation;
        const rebuild = this.$build().then((byKey) => {
            this.snapshot = { syncedAt: Date.now(), byKey };
            this.syncedGeneration = generation;
            return byKey;
        });
        this.rebuild = rebuild;
        const clearRebuild = () => {
            if (this.rebuild === rebuild) {
                this.rebuild = null;
            }
        };
        rebuild.then(() => {
            clearRebuild();
            if (this.isDirty()) {
                void this.$refreshQuietly();
            }
        }, clearRebuild);
        return rebuild;
    }
    isDirty() {
        return this.syncedGeneration !== this.generation;
    }
}
exports.default = MiningStatsCache;
