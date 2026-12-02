"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isInscriptionTypeStatistic = exports.isProtocolStatistic = exports.isInscriptionSizeStatistic = exports.isFeeStatistic = exports.isNewTokenStatistic = exports.isMintStatistic = exports.isAggregation = exports.isInterval = exports.AGGREGATIONS = exports.INTERVALS = void 0;
/** Every interval the statistics route serves; it answers 400 for any other. */
exports.INTERVALS = [
    '1h', '2h', '6h', '12h', '24h',
    '1d', '3d', '7d',
    '1w', '2w', '3w',
    '1m', '3m', '6m',
    '1y', '2y', '3y', '4y',
    'all', // Since the first inscription
];
/** Every aggregation the statistics route serves; it answers 400 for any other. */
exports.AGGREGATIONS = ['block', 'hour', 'day', 'week', 'month', 'year'];
function isInterval(value) {
    return exports.INTERVALS.includes(value);
}
exports.isInterval = isInterval;
function isAggregation(value) {
    return exports.AGGREGATIONS.includes(value);
}
exports.isAggregation = isAggregation;
function isMintStatistic(stat) {
    return 'cat21Mints' in stat;
}
exports.isMintStatistic = isMintStatistic;
function isNewTokenStatistic(stat) {
    return 'runeEtchings' in stat;
}
exports.isNewTokenStatistic = isNewTokenStatistic;
function isFeeStatistic(stat) {
    return 'feesRuneMints' in stat;
}
exports.isFeeStatistic = isFeeStatistic;
function isInscriptionSizeStatistic(stat) {
    return 'totalEnvelopeSize' in stat;
}
exports.isInscriptionSizeStatistic = isInscriptionSizeStatistic;
function isProtocolStatistic(stat) {
    return 'stamp' in stat || 'counterparty' in stat || 'src721' in stat || 'src101' in stat;
}
exports.isProtocolStatistic = isProtocolStatistic;
function isInscriptionTypeStatistic(stat) {
    return 'inscriptionImages' in stat || 'inscriptionTexts' in stat || 'inscriptionJsons' in stat;
}
exports.isInscriptionTypeStatistic = isInscriptionTypeStatistic;
