"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.LockedRun = void 0;
const config_1 = __importDefault(require("../../config"));
const database_1 = __importDefault(require("../../database"));
/**
 * A run over stored blocks on one database connection that holds the lock of
 * the run: no second run starts beside it, the lock is gone when the process
 * is, and when the connection breaks, the open block is undone and the run ends.
 */
class LockedRun {
    commits;
    stop;
    say;
    locks;
    connection;
    constructor(
    /** false: every transaction is rolled back after its work is done. */
    commits, stop, say, 
    /** false: the run only reads, so it may go on beside one that writes. */
    locks = true) {
        this.commits = commits;
        this.stop = stop;
        this.say = say;
        this.locks = locks;
    }
    async run() {
        this.connection = await (await database_1.default.getPool()).getConnection();
        try {
            if (this.locks) {
                const [lock] = await this.query(`SELECT GET_LOCK(CONCAT(DATABASE(), '.ordpool_recalculation'), 0) AS got`);
                if (lock.got !== 1) {
                    throw new Error('another recalculation is running');
                }
            }
            return await this.runLocked();
        }
        finally {
            // Ends an open transaction and frees the lock, also where the server no longer answers.
            this.connection.destroy();
        }
    }
    query = async (sql, params) => (await this.connection.query({ sql, timeout: config_1.default.DATABASE.TIMEOUT }, params))[0];
    /**
     * One transaction on the connection of the run, at most three times when it
     * meets the backend in a deadlock or waits too long for a row. Any other
     * error ends the run, which closes the connection and thereby undoes it.
     */
    async transaction(work) {
        for (let attempt = 1;; attempt++) {
            try {
                await this.query('START TRANSACTION');
                const result = await work(this.query);
                await this.query(this.commits ? 'COMMIT' : 'ROLLBACK');
                return result;
            }
            catch (e) {
                const errno = e.errno;
                if ((errno !== 1213 && errno !== 1205) || attempt === 3) {
                    throw e;
                }
                await this.query('ROLLBACK');
                this.say(`the backend held a row, attempt ${attempt} of 3`);
            }
        }
    }
    /** Ends early when a signal comes. */
    pause(ms) {
        return new Promise((resolve) => {
            if (this.stop.aborted) {
                resolve();
                return;
            }
            const end = () => { clearTimeout(timer); this.stop.removeEventListener('abort', end); resolve(); };
            const timer = setTimeout(end, ms);
            this.stop.addEventListener('abort', end);
        });
    }
}
exports.LockedRun = LockedRun;
