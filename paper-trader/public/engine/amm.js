/**
 * Stock fill model: pay the last price plus a fixed slippage, and a commission.
 * There is no pool inventory, so proceeds are shares times the slipped price.
 */

export function depthUsd(quote) {
  const depth = Number(quote?.liquidityUsd);
  return Number.isFinite(depth) && depth > 0 ? depth : 0;
}

function slipRate(cfg) {
  return Math.max(0, Number(cfg.slippagePct) || 0) / 100;
}

/** Spend `usd` in total, fees included. */
export function simulateBuy(usd, quote, cfg) {
  if (!quote || !(quote.priceUsd > 0)) return null;
  const commission = usd * ((cfg.poolFeePct || 0) / 100) + (cfg.networkFeeUsd || 0);
  const net = usd - commission;
  if (net <= 0) return null;
  const slip = slipRate(cfg);
  const price = quote.priceUsd * (1 + slip);
  const tokens = net / price;
  return {
    tokens,
    spentUsd: usd,
    feesUsd: commission,
    slippageUsd: tokens * quote.priceUsd * slip,
    impactPct: slip * 100,
    price: usd / tokens,
  };
}

export function simulateSell(tokens, quote, cfg) {
  if (!quote || !(quote.priceUsd > 0) || !(tokens > 0)) {
    return { receivedUsd: 0, feesUsd: 0, slippageUsd: 0, impactPct: 100 };
  }
  const slip = slipRate(cfg);
  const mid = tokens * quote.priceUsd;
  const slipped = mid * (1 - slip);
  const commission = slipped * ((cfg.poolFeePct || 0) / 100) + (cfg.networkFeeUsd || 0);
  const fee = Math.min(commission, slipped);
  return {
    receivedUsd: slipped - fee,
    feesUsd: fee,
    slippageUsd: mid - slipped,
    impactPct: slip * 100,
  };
}
