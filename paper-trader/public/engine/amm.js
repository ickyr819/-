/**
 * Fill model: constant-product pool (x * y = k).
 *
 * Proceeds are bounded by what is actually in the pool, so a quoted price that
 * nobody could sell at never turns into paper profit.
 */

/** Usable depth in USD: the thinner side of the pool. */
export function depthUsd(quote) {
  if (!quote || !(quote.priceUsd > 0) || !(quote.priceNative > 0)) return 0;
  const quoteSide = quote.quoteReserve * (quote.priceUsd / quote.priceNative);
  const baseSide = quote.baseReserve * quote.priceUsd;
  const depth = Math.min(quoteSide, baseSide);
  return Number.isFinite(depth) && depth > 0 ? depth : 0;
}

/** Spend `usd` in total, fees included. */
export function simulateBuy(usd, quote, { poolFeePct, networkFeeUsd }) {
  const depth = depthUsd(quote);
  const net = usd - networkFeeUsd;
  if (depth <= 0 || net <= 0) return null;
  const poolFee = net * (poolFeePct / 100);
  const swapped = net - poolFee;
  const mid = swapped / quote.priceUsd;
  const tokens = mid * (depth / (depth + swapped));
  return {
    tokens,
    spentUsd: usd,
    feesUsd: poolFee + networkFeeUsd,
    slippageUsd: (mid - tokens) * quote.priceUsd,
    impactPct: (1 - tokens / mid) * 100,
    price: usd / tokens,
  };
}

export function simulateSell(tokens, quote, { poolFeePct, networkFeeUsd }) {
  const depth = depthUsd(quote);
  const mid = depth > 0 ? tokens * quote.priceUsd : 0;
  const gross = mid > 0 ? mid * (depth / (depth + mid)) : 0;
  const poolFee = gross * (poolFeePct / 100);
  const beforeNetwork = gross - poolFee;
  const networkFee = Math.min(networkFeeUsd, beforeNetwork);
  return {
    receivedUsd: beforeNetwork - networkFee,
    feesUsd: poolFee + networkFee,
    slippageUsd: mid - gross,
    impactPct: mid > 0 ? (1 - gross / mid) * 100 : 100,
  };
}
