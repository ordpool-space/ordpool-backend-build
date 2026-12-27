"use strict";
/* eslint-disable no-console */
Object.defineProperty(exports, "__esModule", { value: true });
exports.startManually = exports.runManually = exports.isPaused = void 0;
/** A pause whose end is the earlier time of day goes past midnight. */
function isPaused({ from, to }, now) {
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    return from < to ? time >= from && time < to : time >= from || time < to;
}
exports.isPaused = isPaused;
/** The exit code: 0 complete, 1 stopped by an error, 2 wrong usage, 3 stopped by a signal. */
async function runManually({ name, usage, prepare, run }) {
    let options;
    try {
        options = await prepare();
    }
    catch (e) {
        console.error(`${e instanceof Error ? e.message : e}\nUsage: ${usage}`);
        return 2;
    }
    const log = (line) => console.log(`${name}: ${line}`);
    const stop = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.on(signal, () => {
            log(`${signal}, stopping after the current block`);
            stop.abort();
        });
    }
    try {
        return await run(options, stop.signal, log) === 'complete' ? 0 : 3;
    }
    catch (e) {
        console.error(`${name}: HALTED: ${e instanceof Error ? e.message : e}`);
        return 1;
    }
}
exports.runManually = runManually;
/** Ends the process itself: the pool may hold a connection that no longer answers. */
function startManually(program) {
    runManually(program).then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}
exports.startManually = startManually;
