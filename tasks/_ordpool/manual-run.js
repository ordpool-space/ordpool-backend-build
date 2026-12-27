"use strict";
/* eslint-disable no-console */
Object.defineProperty(exports, "__esModule", { value: true });
exports.startManually = exports.runManually = exports.readDailyPause = exports.readWhole = exports.isPaused = void 0;
/** A pause whose end is the earlier time of day goes past midnight. */
function isPaused({ from, to }, now) {
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    return from < to ? time >= from && time < to : time >= from || time < to;
}
exports.isPaused = isPaused;
/** A setting that is a whole number. None is defaulted. */
function readWhole(env, name) {
    const text = env[name];
    if (!text || !/^\d+$/.test(text)) {
        throw new Error(`${name} is not a whole number: ${text}`);
    }
    return Number(text);
}
exports.readWhole = readWhole;
/** PAUSE_FROM and PAUSE_TO. */
function readDailyPause(env) {
    const time = (name) => {
        const text = env[name];
        if (!text || !/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) {
            throw new Error(`${name} is not a time of day like 07:05: ${text}`);
        }
        return text;
    };
    const pause = { from: time('PAUSE_FROM'), to: time('PAUSE_TO') };
    if (pause.from === pause.to) {
        throw new Error(`PAUSE_FROM and PAUSE_TO are both ${pause.from}`);
    }
    return pause;
}
exports.readDailyPause = readDailyPause;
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
