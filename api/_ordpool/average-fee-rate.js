"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.averageFeeRate = void 0;
/**
 * The average fee rate of a block in sat/vB, with its decimals: all fees over
 * the block's own virtual size, both of which every row of `blocks` carries.
 * Bitcoin Core's `getblockstats` answers `avgfeerate` in whole sat/vB, so a
 * block that pays 0.2 sat/vB reads as 0 there.
 */
function averageFeeRate(totalFees, weight) {
    return weight > 0 ? totalFees / (weight / 4) : 0;
}
exports.averageFeeRate = averageFeeRate;
