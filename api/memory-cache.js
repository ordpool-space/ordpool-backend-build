"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
class MemoryCache {
    cache = {};
    constructor() {
        setInterval(this.cleanup.bind(this), 1000);
    }
    set(type, id, data, secondsExpiry) {
        const expiry = new Date();
        expiry.setSeconds(expiry.getSeconds() + secondsExpiry);
        this.cache[this.getCacheKey(type, id)] = {
            type: type,
            id: id,
            data: data,
            expires: expiry,
        };
    }
    get(type, id) {
        const found = this.cache[this.getCacheKey(type, id)];
        if (found) {
            return found.data;
        }
        return null;
    }
    cleanup() {
        const keys = Object.keys(this.cache);
        for (const key of keys) {
            if (this.cache[key].expires <= (new Date())) {
                delete this.cache[key];
            }
        }
    }
    getCacheKey(type, id) {
        return `${type}:${id}`;
    }
}
exports.default = new MemoryCache();
