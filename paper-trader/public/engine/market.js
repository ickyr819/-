const YAHOO = 'https://query1.finance.yahoo.com';
const SCREENER = `${YAHOO}/v1/finance/screener/predefined/saved`;
const US_EXCHANGES = new Set(['NYQ', 'NMS', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS', 'NYS']);

export class SourceError extends Error {
  constructor(source, status, detail) {
    super(`${source}: ${status || detail || 'network error'}`);
    this.source = source;
    this.status = status;
  }
}

const inNode = typeof process !== 'undefined' && Boolean(process.versions?.node);

async function getJson(source, url) {
  const target = inNode ? url : `/api/yahoo?url=${encodeURIComponent(url)}`;
  let res;
  try {
    res = await fetch(target, {
      headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
    });
  } catch (err) {
    throw new SourceError(source, 0, err?.name);
  }
  if (!res.ok) throw new SourceError(source, res.status);
  try {
    return await res.json();
  } catch {
    throw new SourceError(source, 0, 'invalid JSON');
  }
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export function parseScreenerQuote(raw) {
  const price = num(raw.regularMarketPrice);
  const volume = num(raw.regularMarketVolume);
  const avg = num(raw.averageDailyVolume3Month) || num(raw.averageDailyVolume10Day);
  const symbol = String(raw.symbol ?? '').toUpperCase();
  return {
    pool: symbol,
    mint: symbol,
    symbol,
    name: String(raw.shortName || raw.longName || symbol).slice(0, 40),
    dex: raw.exchange ?? 'unknown',
    exchange: raw.exchange ?? 'unknown',
    quoteType: raw.quoteType ?? '',
    createdAt: (num(raw.regularMarketTime) || 0) * 1000,
    priceUsd: price,
    liquidityUsd: price * volume,
    volume,
    avgVolume: avg,
    relVol: avg > 0 ? volume / avg : 0,
    changePct: num(raw.regularMarketChangePercent),
    change5m: num(raw.regularMarketChangePercent),
    marketCapUsd: num(raw.marketCap),
    dayHigh: num(raw.regularMarketDayHigh),
    dayLow: num(raw.regularMarketDayLow),
    marketState: raw.marketState ?? '',
    quoteTime: (num(raw.regularMarketTime) || 0) * 1000,
  };
}

export function parseChartQuote(raw) {
  const meta = raw?.meta ?? {};
  const price = num(meta.regularMarketPrice);
  const volume = num(meta.regularMarketVolume);
  const symbol = String(meta.symbol ?? '').toUpperCase();
  return {
    pool: symbol,
    priceUsd: price,
    priceNative: price,
    liquidityUsd: price * volume,
    volume,
    quoteTime: (num(meta.regularMarketTime) || 0) * 1000,
    marketState: meta.marketState ?? '',
    dayHigh: num(meta.regularMarketDayHigh),
    dayLow: num(meta.regularMarketDayLow),
  };
}

export function nyMinutes(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  const weekday = parts.weekday;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return { weekday, minutes };
}

function nyDate(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(now));
}

export function sessionFromClock(now, { marketState = '', lastTradeAt = 0 } = {}) {
  const { weekday, minutes } = nyMinutes(now);
  const weekend = weekday === 'Sat' || weekday === 'Sun';
  const regular = !weekend && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
  const stale = lastTradeAt > 0 && nyDate(lastTradeAt) !== nyDate(now);
  const stateClosed = marketState && marketState !== 'REGULAR';
  const open = regular && !stateClosed && !stale;
  const flatten = !open || minutes >= 15 * 60 + 50;
  let label = '休市';
  if (open && flatten) label = '即將收盤';
  else if (open) label = '盤中';
  else if (!weekend && minutes >= 4 * 60 && minutes < 9 * 60 + 30) label = '盤前';
  else if (!weekend && minutes >= 16 * 60 && minutes < 20 * 60) label = '盤後';
  return { open, flatten, label, marketState: open ? 'REGULAR' : 'CLOSED' };
}

async function screener(id, count = 50) {
  const url = `${SCREENER}?formatted=false&lang=en-US&region=US&scrIds=${id}&count=${count}`;
  const body = await getJson('yahoo', url);
  return (body.finance?.result?.[0]?.quotes ?? []).map(parseScreenerQuote)
    .filter((q) => q.symbol && US_EXCHANGES.has(q.exchange));
}

async function chart(symbol) {
  const url = `${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=false`;
  const body = await getJson('yahoo', url);
  const result = body.chart?.result?.[0];
  if (!result) return null;
  return parseChartQuote(result);
}

export function createMarket() {
  return {
    async newPools() {
      const [gainers, actives] = await Promise.all([screener('day_gainers', 50), screener('most_actives', 25)]);
      const bySymbol = new Map();
      for (const row of [...gainers, ...actives]) bySymbol.set(row.symbol, row);
      return [...bySymbol.values()];
    },
    async pools(symbols) {
      const wanted = new Set(symbols);
      const rows = await this.newPools();
      return rows.filter((row) => wanted.has(row.symbol));
    },
    async quotes(symbols) {
      const out = [];
      for (const symbol of symbols) {
        const quote = await chart(symbol);
        if (quote) out.push(quote);
      }
      return out;
    },
    async session(now = Date.now()) {
      try {
        const spy = await chart('SPY');
        return sessionFromClock(now, { lastTradeAt: spy?.quoteTime || 0 });
      } catch {
        return sessionFromClock(now);
      }
    },
  };
}
