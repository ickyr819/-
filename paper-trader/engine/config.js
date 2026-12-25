export const PRESETS = {
  strict: {
    minPriceUsd: 10, minMarketCapUsd: 10_000_000_000, minDollarVolumeUsd: 50_000_000,
    minChangePct: 4, maxChangePct: 12, minRelVol: 2.5,
  },
  standard: {
    minPriceUsd: 5, minMarketCapUsd: 2_000_000_000, minDollarVolumeUsd: 20_000_000,
    minChangePct: 3, maxChangePct: 18, minRelVol: 1.8,
  },
  loose: {
    minPriceUsd: 2, minMarketCapUsd: 300_000_000, minDollarVolumeUsd: 5_000_000,
    minChangePct: 2, maxChangePct: 30, minRelVol: 1.3,
  },
};

export const DEFAULT_CONFIG = {
  preset: 'standard',
  ...PRESETS.standard,

  startingCashUsd: 10000,
  positionPct: 20,
  maxPositions: 1,
  maxDailyLossPct: 6,
  cooldownMin: 15,

  stopLossPct: 2.5,
  takeProfitPct: 4,
  trailingPct: 1.5,
  maxHoldMin: 90,

  poolFeePct: 0,
  networkFeeUsd: 0,
  slippagePct: 0.05,
};

const LIMITS = {
  minPriceUsd: [1, 1000], minMarketCapUsd: [1e7, 1e13], minDollarVolumeUsd: [1e5, 1e11],
  minChangePct: [0.5, 20], maxChangePct: [2, 80], minRelVol: [0.5, 20],
  startingCashUsd: [100, 1e7], positionPct: [1, 100], maxPositions: [1, 5],
  maxDailyLossPct: [1, 100], cooldownMin: [0, 1440],
  stopLossPct: [0.2, 20], takeProfitPct: [0.5, 50], trailingPct: [0.2, 20], maxHoldMin: [5, 390],
  poolFeePct: [0, 2], networkFeeUsd: [0, 20], slippagePct: [0, 1],
};

/** Merges untrusted input over `base`, dropping unknown keys and clamping numbers. */
export function sanitizeConfig(input, base = DEFAULT_CONFIG) {
  const out = { ...base };
  const src = input && typeof input === 'object' ? input : {};
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const raw = src[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const n = Number(raw);
    if (Number.isFinite(n)) out[key] = Math.min(max, Math.max(min, n));
  }
  out.maxPositions = Math.round(out.maxPositions);
  if (out.maxChangePct < out.minChangePct) out.maxChangePct = out.minChangePct;
  const match = Object.entries(PRESETS)
    .find(([, preset]) => Object.entries(preset).every(([k, v]) => out[k] === v));
  out.preset = match ? match[0] : 'custom';
  return out;
}
