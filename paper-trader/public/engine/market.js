const YAHOO = 'https://query1.finance.yahoo.com';
const SCREENER = `${YAHOO}/v1/finance/screener/predefined/saved`;
const US_EXCHANGES = new Set(['NYQ', 'NMS', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS', 'NYS']);
const OPEN_STATES = new Set(['PRE', 'REGULAR', 'POST', 'PREPRE', 'POSTPOST', 'OVERNIGHT']);
const OVERNIGHT_STATES = new Set(['OVERNIGHT', 'PREPRE', 'POSTPOST']);

const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19',
  '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18',
  '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04',
  '2028-09-04', '2028-11-23', '2028-12-25',
]);

const EARLY_CLOSE = new Set([
  '2026-11-27', '2026-12-24',
  '2027-11-26',
  '2028-07-03', '2028-11-24',
]);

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

export function nyMinutes(now) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(now)).map((p) => [p.type, p.value]));
  return { weekday: parts.weekday, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function nyDate(now) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(now));
}

function addNyDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return nyDate(Date.UTC(y, m - 1, d + days, 17, 0, 0));
}

function weekdayOf(dateStr) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' })
    .format(new Date(`${dateStr}T17:00:00Z`));
}

export function isTradingDay(dateStr) {
  const wd = weekdayOf(dateStr);
  return wd !== 'Sat' && wd !== 'Sun' && !HOLIDAYS.has(dateStr);
}

function overnightStartDate(now) {
  const { minutes } = nyMinutes(now);
  const today = nyDate(now);
  if (minutes >= 20 * 60) return today;
  if (minutes < 4 * 60) return addNyDays(today, -1);
  return null;
}

/** Overnight runs Sunday-Thursday evening into the next morning, and not into a holiday. */
export function overnightScheduled(now) {
  const start = overnightStartDate(now);
  if (!start) return false;
  const startWd = weekdayOf(start);
  if (!['Sun', 'Mon', 'Tue', 'Wed', 'Thu'].includes(startWd)) return false;
  if (HOLIDAYS.has(start)) return false;
  return isTradingDay(addNyDays(start, 1));
}

export function clockWindow(now) {
  const { minutes } = nyMinutes(now);
  const today = nyDate(now);
  if (overnightScheduled(now)) return 'overnight';
  if (!isTradingDay(today)) return 'closed';
  const early = EARLY_CLOSE.has(today);
  const regularEnd = early ? 13 * 60 : 16 * 60;
  const postEnd = early ? 17 * 60 : 20 * 60;
  if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) return 'pre';
  if (minutes >= 9 * 60 + 30 && minutes < regularEnd) return 'regular';
  if (minutes >= regularEnd && minutes < postEnd) return 'post';
  return 'closed';
}

function labelFor(kind, open) {
  if (!open) return '休市';
  return { pre: '盤前', regular: '盤中', post: '盤後', overnight: '隔夜' }[kind] ?? '休市';
}

function stateMatches(kind, marketState) {
  if (!marketState) return true;
  if (marketState === 'CLOSED') return false;
  if (kind === 'pre') return marketState === 'PRE';
  if (kind === 'regular') return marketState === 'REGULAR';
  if (kind === 'post') return marketState === 'POST';
  if (kind === 'overnight') return OVERNIGHT_STATES.has(marketState);
  return OPEN_STATES.has(marketState);
}

function tradeIsFresh(kind, now, lastTradeAt) {
  if (!(lastTradeAt > 0)) return kind !== 'overnight';
  if (kind === 'overnight') return now - lastTradeAt < 45 * 60_000;
  return nyDate(lastTradeAt) === nyDate(now);
}

/**
 * A session is tradable only when the clock is inside a scheduled window and
 * the live quote is not reporting CLOSED. Overnight also needs live proof,
 * so a Friday night or holiday night stays closed even if the clock looks right.
 */
export function sessionFromClock(now, { marketState = '', lastTradeAt = 0 } = {}) {
  const kind = clockWindow(now);
  const liveClosed = marketState === 'CLOSED';
  const overnightLive = kind !== 'overnight' || OVERNIGHT_STATES.has(marketState) || (
    !marketState && lastTradeAt > 0 && now - lastTradeAt < 30 * 60_000
  );
  const stale = lastTradeAt > 0 && !tradeIsFresh(kind, now, lastTradeAt);
  const open = kind !== 'closed' && !liveClosed && stateMatches(kind, marketState) && overnightLive && !stale;
  return {
    open,
    flatten: !open,
    label: labelFor(kind, open),
    kind,
    marketState: marketState || (open ? kind.toUpperCase() : 'CLOSED'),
  };
}

function activeQuote(raw) {
  const state = raw.marketState ?? '';
  const overnightPrice = num(raw.overnightMarketPrice);
  const prePrice = num(raw.preMarketPrice);
  const postPrice = num(raw.postMarketPrice);
  if (OVERNIGHT_STATES.has(state) && overnightPrice > 0) {
    return {
      price: overnightPrice,
      changePct: num(raw.overnightMarketChangePercent),
      quoteTime: num(raw.overnightMarketTime) * 1000,
    };
  }
  if (OVERNIGHT_STATES.has(state) && postPrice > 0) {
    return {
      price: postPrice,
      changePct: num(raw.postMarketChangePercent),
      quoteTime: num(raw.postMarketTime) * 1000,
    };
  }
  if (state === 'PRE' && prePrice > 0) {
    return {
      price: prePrice,
      changePct: num(raw.preMarketChangePercent),
      quoteTime: num(raw.preMarketTime) * 1000,
    };
  }
  if (state === 'POST' && postPrice > 0) {
    return {
      price: postPrice,
      changePct: num(raw.postMarketChangePercent),
      quoteTime: num(raw.postMarketTime) * 1000,
    };
  }
  return {
    price: num(raw.regularMarketPrice),
    changePct: num(raw.regularMarketChangePercent),
    quoteTime: num(raw.regularMarketTime) * 1000,
  };
}

export function parseScreenerQuote(raw) {
  const live = activeQuote(raw);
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
    createdAt: live.quoteTime,
    priceUsd: live.price,
    liquidityUsd: live.price * volume,
    volume,
    avgVolume: avg,
    relVol: avg > 0 ? volume / avg : 0,
    changePct: live.changePct,
    change5m: live.changePct,
    marketCapUsd: num(raw.marketCap),
    dayHigh: num(raw.regularMarketDayHigh),
    dayLow: num(raw.regularMarketDayLow),
    marketState: raw.marketState ?? '',
    quoteTime: live.quoteTime,
  };
}

export function parseQuote(raw) {
  const live = activeQuote(raw);
  const volume = num(raw.regularMarketVolume);
  const symbol = String(raw.symbol ?? '').toUpperCase();
  return {
    pool: symbol,
    priceUsd: live.price,
    priceNative: live.price,
    liquidityUsd: live.price * volume,
    volume,
    quoteTime: live.quoteTime,
    marketState: raw.marketState ?? '',
    dayHigh: num(raw.regularMarketDayHigh),
    dayLow: num(raw.regularMarketDayLow),
  };
}

export function parseChartQuote(raw) {
  const meta = raw?.meta ?? {};
  const stamps = raw?.timestamp ?? [];
  const closes = raw?.indicators?.quote?.[0]?.close ?? [];
  let lastPrice = 0;
  let lastTime = 0;
  for (let i = stamps.length - 1; i >= 0; i -= 1) {
    if (closes[i] > 0) {
      lastPrice = num(closes[i]);
      lastTime = num(stamps[i]) * 1000;
      break;
    }
  }
  const price = lastPrice || num(meta.regularMarketPrice);
  const volume = num(meta.regularMarketVolume);
  const symbol = String(meta.symbol ?? '').toUpperCase();
  return {
    pool: symbol,
    priceUsd: price,
    priceNative: price,
    liquidityUsd: price * volume,
    volume,
    quoteTime: lastTime || num(meta.regularMarketTime) * 1000,
    marketState: meta.marketState ?? '',
    dayHigh: num(meta.regularMarketDayHigh),
    dayLow: num(meta.regularMarketDayLow),
  };
}

async function screener(id, count = 50) {
  const url = `${SCREENER}?formatted=false&lang=en-US&region=US&scrIds=${id}&count=${count}`;
  const body = await getJson('yahoo', url);
  return (body.finance?.result?.[0]?.quotes ?? []).map(parseScreenerQuote)
    .filter((q) => q.symbol && US_EXCHANGES.has(q.exchange));
}

function cookieHeader(res) {
  const parts = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  if (parts.length) return parts.map((part) => part.split(';')[0]).join('; ');
  const raw = res.headers.get('set-cookie');
  return raw ? raw.split(/,(?=[^;]+?=)/).map((part) => part.split(';')[0].trim()).join('; ') : '';
}

let crumbCache = { crumb: '', cookie: '', at: 0 };

async function yahooCrumb() {
  if (crumbCache.crumb && Date.now() - crumbCache.at < 30 * 60_000) return crumbCache;
  const seed = await fetch('https://fc.yahoo.com', {
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(12000),
  });
  const cookie = cookieHeader(seed);
  const crumbRes = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { accept: 'text/plain', 'user-agent': 'Mozilla/5.0', cookie },
    signal: AbortSignal.timeout(12000),
  });
  if (!crumbRes.ok) throw new SourceError('yahoo', crumbRes.status);
  crumbCache = { crumb: (await crumbRes.text()).trim(), cookie, at: Date.now() };
  return crumbCache;
}

async function chartQuote(symbol) {
  const url = `${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=true`;
  const body = await getJson('yahoo', url);
  const result = body.chart?.result?.[0];
  if (!result) return null;
  return parseChartQuote(result);
}

async function quoteBatch(symbols) {
  if (!symbols.length) return [];
  if (inNode) {
    try {
      const { crumb, cookie } = await yahooCrumb();
      const url = `${YAHOO}/v7/finance/quote?symbols=${symbols.map(encodeURIComponent).join(',')}&overnightPrice=true&crumb=${encodeURIComponent(crumb)}`;
      const res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0', cookie },
        signal: AbortSignal.timeout(12000),
      });
      if (res.status === 401) {
        crumbCache = { crumb: '', cookie: '', at: 0 };
        throw new SourceError('yahoo', 401);
      }
      if (!res.ok) throw new SourceError('yahoo', res.status);
      const body = await res.json();
      const rows = (body.quoteResponse?.result ?? []).map(parseQuote).filter((q) => q.pool && q.priceUsd > 0);
      if (rows.length) return rows;
    } catch {
      // Chart quotes still include pre-market and after-hours bars.
    }
  }
  const out = [];
  for (const symbol of symbols) {
    const chart = await chartQuote(symbol);
    if (chart) out.push(chart);
  }
  return out;
}

async function liveMarketState() {
  try {
    const rows = await screener('most_actives', 1);
    return rows[0]?.marketState || '';
  } catch {
    return '';
  }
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
      return quoteBatch(symbols);
    },
    async session(now = Date.now()) {
      try {
        const [spy] = await quoteBatch(['SPY']);
        const marketState = spy?.marketState || await liveMarketState();
        return sessionFromClock(now, {
          marketState,
          lastTradeAt: spy?.quoteTime || 0,
        });
      } catch {
        return sessionFromClock(now);
      }
    },
  };
}
