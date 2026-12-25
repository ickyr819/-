export function lastSma(values, period) {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}

export function smaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function rsiLast(values, period = 14) {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const delta = values[i] - values[i - 1];
    if (delta >= 0) gain += delta;
    else loss -= delta;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < values.length; i++) {
    const delta = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + (delta > 0 ? delta : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (delta < 0 ? -delta : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i] ?? 0;
  let prev = seed / period;
  for (let i = 0; i < values.length; i++) {
    if (i < period - 1) {
      out.push(Number.NaN);
      continue;
    }
    if (i === period - 1) {
      out.push(prev);
      continue;
    }
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function macdHistLast(values) {
  if (values.length < 35) return null;
  const fast = ema(values, 12);
  const slow = ema(values, 26);
  const macd = [];
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(fast[i]) || !Number.isFinite(slow[i])) continue;
    macd.push(fast[i] - slow[i]);
  }
  if (macd.length < 9) return null;
  const signal = ema(macd, 9);
  const last = signal.length - 1;
  if (!Number.isFinite(signal[last])) return null;
  return macd[last] - signal[last];
}

export function techRead(input) {
  let score = 0;
  if (input.sma20 != null && input.price > input.sma20) score += 1;
  if (input.sma20 != null && input.sma50 != null && input.sma20 > input.sma50) score += 1;
  if (input.rsi != null && input.rsi >= 40 && input.rsi <= 68) score += 1;
  if (input.macdHist != null && input.macdHist > 0) score += 1;
  if (input.week52High != null && input.week52Low != null && input.week52High > input.week52Low) {
    const mid = (input.week52High + input.week52Low) / 2;
    if (input.price >= mid) score += 1;
  }
  const label = score >= 4 ? '偏多' : score <= 1 ? '偏空' : '中性';
  return { score, label };
}
