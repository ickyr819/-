export const PRESETS = {
  strict: {
    minLiquidityUsd: 30000, minAgeMin: 10, minTraders5m: 50,
    minLpLockedPct: 95, maxTop10Pct: 25, maxHolderPct: 8,
  },
  standard: {
    minLiquidityUsd: 12000, minAgeMin: 5, minTraders5m: 30,
    minLpLockedPct: 90, maxTop10Pct: 35, maxHolderPct: 10,
  },
  loose: {
    minLiquidityUsd: 8000, minAgeMin: 3, minTraders5m: 15,
    minLpLockedPct: 0, maxTop10Pct: 50, maxHolderPct: 20,
  },
};

export const DEFAULT_CONFIG = {
  preset: 'standard',
  ...PRESETS.standard,

  startingCashUsd: 110,
  positionPct: 20,
  maxPositions: 1,
  maxDailyLossPct: 30,
  cooldownMin: 10,

  stopLossPct: 15,
  takeProfitPct: 80,
  trailingPct: 25,
  maxHoldMin: 60,

  poolFeePct: 1.2,
  networkFeeUsd: 0.15,
};

const LIMITS = {
  minLiquidityUsd: [1000, 1e7], minAgeMin: [0, 55], minTraders5m: [0, 5000],
  minLpLockedPct: [0, 100], maxTop10Pct: [1, 100], maxHolderPct: [1, 100],
  startingCashUsd: [10, 1e6], positionPct: [1, 100], maxPositions: [1, 5],
  maxDailyLossPct: [1, 100], cooldownMin: [0, 1440],
  stopLossPct: [1, 95], takeProfitPct: [5, 10000], trailingPct: [1, 95], maxHoldMin: [1, 1440],
  poolFeePct: [0, 10], networkFeeUsd: [0, 50],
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
  const match = Object.entries(PRESETS)
    .find(([, preset]) => Object.entries(preset).every(([k, v]) => out[k] === v));
  out.preset = match ? match[0] : 'custom';
  return out;
}
