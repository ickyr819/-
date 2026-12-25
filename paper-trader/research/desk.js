import { lastSma, macdHistLast, rsiLast, smaSeries, techRead } from './indicators.js';

const UA = 'Mozilla/5.0 (compatible; PaperResearch/1.0)';
const FRAMES = {
  '5m': { interval: '5m', range: '5d' },
  '15m': { interval: '15m', range: '1mo' },
  '1d': { interval: '1d', range: '1y' },
  '1wk': { interval: '1wk', range: '5y' },
  '1mo': { interval: '1mo', range: 'max' },
};
const US_EXCHANGES = new Set(['NMS', 'NYQ', 'NGM', 'NCM', 'ASE', 'PCX', 'BTS']);
const ALIASES = [
  ['輝達', 'NVDA', 'NVIDIA'],
  ['英偉達', 'NVDA', 'NVIDIA'],
  ['蘋果', 'AAPL', 'Apple'],
  ['特斯拉', 'TSLA', 'Tesla'],
  ['微軟', 'MSFT', 'Microsoft'],
  ['谷歌', 'GOOGL', 'Alphabet'],
  ['亞馬遜', 'AMZN', 'Amazon'],
  ['臉書', 'META', 'Meta'],
  ['超微', 'AMD', 'AMD'],
  ['博通', 'AVGO', 'Broadcom'],
  ['美光', 'MU', 'Micron'],
  ['台積電', 'TSM', 'TSMC'],
];

const chartCache = new Map();
const newsCache = new Map();
const searchCache = new Map();
const analyzeHits = [];
const analyzeBySymbol = new Map();
let secTickers = null;
let otcCache = null;

export function normalizeSymbol(raw) {
  const text = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^\d{4,6}$/.test(text)) return `${text}.TW`;
  return text;
}

export function allowedSymbol(symbol) {
  return /^[A-Z0-9^.\-]{1,16}$/.test(symbol);
}

function num(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const parsed = Number(value.replace(/,/g, '').replace(/%/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

async function fetchJson(url, timeout = 12000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`上游資料 ${res.status}`);
  return res.json();
}

async function fetchText(url, accept, timeout = 8000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: accept },
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) return '';
  return res.text();
}

function decode(value) {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function tag(chunk, name) {
  const match = chunk.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return match ? decode(match[1]) : '';
}

export function parseRss(xml) {
  const items = [];
  for (const chunk of String(xml).match(/<item>[\s\S]*?<\/item>/g) ?? []) {
    let title = tag(chunk, 'title');
    let source = tag(chunk, 'source');
    if (!source && title.includes(' - ')) {
      const cut = title.lastIndexOf(' - ');
      source = title.slice(cut + 3).trim();
      title = title.slice(0, cut).trim();
    }
    const url = tag(chunk, 'link');
    const published = Date.parse(tag(chunk, 'pubDate'));
    if (!title || !url.startsWith('https://')) continue;
    items.push({
      title: title.slice(0, 140),
      source: (source || '新聞').slice(0, 32),
      url,
      published: Number.isFinite(published) ? published : null,
    });
    if (items.length >= 24) break;
  }
  return items;
}

async function rss(url) {
  try {
    return parseRss(await fetchText(url, 'application/rss+xml, application/xml, text/xml'));
  } catch {
    return [];
  }
}

async function loadChart(symbol, frame) {
  const query = FRAMES[frame] ?? FRAMES['1d'];
  const key = `${symbol}|${frame}`;
  const cached = chartCache.get(key);
  const freshFor = frame === '5m' || frame === '15m' ? 60_000 : 300_000;
  if (cached && Date.now() - cached.at < freshFor) return cached.chart;
  const payload = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${query.interval}&range=${query.range}&includePrePost=true`,
  );
  const result = payload.chart?.result?.[0];
  if (!result) throw new Error(payload.chart?.error?.description || '找不到這個代碼');
  const meta = result.meta ?? {};
  const timestamps = result.timestamp ?? [];
  const quote = result.indicators?.quote?.[0] ?? {};
  const bars = [];
  for (let i = 0; i < timestamps.length; i++) {
    const close = quote.close?.[i];
    const high = quote.high?.[i];
    const low = quote.low?.[i];
    if (close == null || high == null || low == null) continue;
    bars.push({
      t: timestamps[i],
      o: quote.open?.[i] ?? close,
      h: high,
      l: low,
      c: close,
      v: quote.volume?.[i] ?? 0,
    });
  }
  if (bars.length < 5) throw new Error('這檔的歷史價量不足');
  const closes = bars.map((bar) => bar.c);
  const sma20 = smaSeries(closes, 20);
  const sma50 = smaSeries(closes, 50);
  const series = bars.map((bar, index) => ({ ...bar, sma20: sma20[index], sma50: sma50[index] }));
  const chart = {
    symbol: meta.symbol || symbol,
    name: String(meta.longName || meta.shortName || symbol),
    exchange: String(meta.fullExchangeName || meta.exchangeName || ''),
    currency: String(meta.currency || ''),
    price: num(meta.regularMarketPrice) ?? closes.at(-1),
    previousClose: num(meta.regularMarketPreviousClose) ?? num(meta.previousClose),
    dayHigh: num(meta.regularMarketDayHigh),
    dayLow: num(meta.regularMarketDayLow),
    week52High: num(meta.fiftyTwoWeekHigh),
    week52Low: num(meta.fiftyTwoWeekLow),
    volume: num(meta.regularMarketVolume),
    series,
  };
  chartCache.set(key, { at: Date.now(), chart });
  return chart;
}

async function loadChartWithFallback(symbol, frame) {
  try {
    return await loadChart(symbol, frame);
  } catch (error) {
    if (/^\d{4,6}\.TW$/.test(symbol)) return loadChart(symbol.replace(/\.TW$/, '.TWO'), frame);
    throw error;
  }
}

async function twValuation(code) {
  try {
    const rows = await fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/BWIBBU_ALL');
    const row = Array.isArray(rows) ? rows.find((item) => String(item.Code) === code) : null;
    if (!row) return null;
    return {
      name: String(row.Name || '').trim() || null,
      pe: num(row.PEratio),
      pb: num(row.PBratio),
      dividendYield: num(row.DividendYield),
    };
  } catch {
    return null;
  }
}

async function usExtra(symbol) {
  try {
    const summary = (await fetchJson(`https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/summary?assetclass=stocks`)).data?.summaryData;
    const labeled = (key) => summary?.[key]?.value ?? null;
    return {
      sector: labeled('Sector'),
      industry: labeled('Industry'),
      marketCap: num(labeled('MarketCap')),
      dividendYield: num(labeled('Yield')),
      target: num(labeled('OneYrTarget')),
    };
  } catch {
    return null;
  }
}

export async function getQuote(rawSymbol, rawRange) {
  const symbol = normalizeSymbol(rawSymbol);
  const frame = FRAMES[rawRange] ? rawRange : '1d';
  if (!allowedSymbol(symbol)) return { ok: false, error: '代碼格式不正確' };
  try {
    const daily = await loadChartWithFallback(symbol, '1d');
    const chart = frame === '1d' ? daily : await loadChartWithFallback(daily.symbol, frame);
    const closes = daily.series.map((bar) => bar.c);
    const price = chart.price;
    const previous = daily.series.length >= 2 ? daily.series.at(-2).c : daily.previousClose;
    const change = previous ? price - previous : 0;
    const changePct = previous ? (change / previous) * 100 : 0;
    const tw = daily.symbol.endsWith('.TW') || daily.symbol.endsWith('.TWO');
    const code = daily.symbol.replace(/\.TW(O)?$/, '');
    const [twInfo, extra] = await Promise.all([
      tw ? twValuation(code) : Promise.resolve(null),
      tw ? Promise.resolve(null) : Promise.race([
        usExtra(daily.symbol),
        new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
      ]),
    ]);
    const rsi = rsiLast(closes);
    const sma20 = lastSma(closes, 20);
    const sma50 = lastSma(closes, 50);
    const macdHist = macdHistLast(closes);
    const tech = techRead({
      price,
      sma20,
      sma50,
      rsi,
      macdHist,
      week52High: daily.week52High,
      week52Low: daily.week52Low,
    });
    return {
      ok: true,
      quote: {
        symbol: daily.symbol,
        name: twInfo?.name || daily.name,
        exchange: daily.exchange,
        currency: daily.currency || (tw ? 'TWD' : 'USD'),
        sector: extra?.sector ?? null,
        industry: extra?.industry ?? null,
        price,
        change,
        changePct,
        volume: chart.volume ?? daily.volume,
        dayHigh: chart.dayHigh ?? daily.dayHigh,
        dayLow: chart.dayLow ?? daily.dayLow,
        week52High: daily.week52High,
        week52Low: daily.week52Low,
        pe: twInfo?.pe ?? null,
        pb: twInfo?.pb ?? null,
        dividendYield: twInfo?.dividendYield ?? extra?.dividendYield ?? null,
        marketCap: extra?.marketCap ?? null,
        target: extra?.target ?? null,
        rsi,
        sma20,
        sma50,
        macdHist,
        techScore: tech.score,
        techLabel: tech.label,
        frame,
        asOf: Date.now(),
        series: chart.series.slice(-180),
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : '查詢失敗';
    if (message.includes('找不到') || message.includes('不足')) return { ok: false, error: message };
    return { ok: false, error: '行情暫時取不到，請稍後再試' };
  }
}

async function otcRows() {
  if (otcCache && Date.now() - otcCache.at < 6 * 60 * 60_000) return otcCache.rows;
  try {
    const data = await fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes');
    const rows = [];
    if (Array.isArray(data)) {
      for (const row of data) {
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        const name = String(row.CompanyName ?? '').trim();
        if (/^\d{4,6}$/.test(code) && name) rows.push({ code, name });
      }
    }
    otcCache = { at: Date.now(), rows };
    return rows;
  } catch {
    return otcCache?.rows ?? [];
  }
}

export async function searchSymbols(rawQuery, market) {
  const query = String(rawQuery ?? '').trim().slice(0, 24).replace(/\.TW(O)?$/i, '');
  const side = market === '美股' ? '美股' : '台股';
  if (!query) return { ok: true, hits: [] };
  const key = `${side}:${query.toLowerCase()}`;
  const cached = searchCache.get(key);
  if (cached && Date.now() - cached.at < 120_000) return { ok: true, hits: cached.hits };
  const hits = [];
  if (side === '美股') {
    const needle = query.toLowerCase();
    for (const [name, symbol, nameEn] of ALIASES) {
      if (name.startsWith(query) || query.startsWith(name) || symbol.toLowerCase() === needle) {
        hits.push({ symbol, name, nameEn, market: '美股' });
      }
    }
    if (/[A-Za-z]/.test(query)) {
      try {
        const data = await fetchJson(
          `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=8&newsCount=0&listsCount=0`,
          4000,
        );
        for (const row of data.quotes ?? []) {
          if (row.quoteType !== 'EQUITY' && row.quoteType !== 'ETF') continue;
          const symbol = String(row.symbol ?? '').trim();
          if (!symbol || !US_EXCHANGES.has(row.exchange ?? '')) continue;
          hits.push({ symbol, name: row.shortname || row.longname || symbol, market: '美股' });
        }
      } catch {
        // 搜尋失敗時仍回傳別名結果。
      }
    }
  } else {
    try {
      const data = await fetchJson(`https://www.twse.com.tw/zh/api/codeQuery?query=${encodeURIComponent(query)}`, 4000);
      for (const line of data.suggestions ?? []) {
        const [code, name] = String(line).split('\t');
        if (!code || !name || !/^\d{4}$/.test(code)) continue;
        hits.push({ symbol: `${code}.TW`, name, market: '上市' });
        if (hits.length >= 8) break;
      }
    } catch {
      // 上市搜尋失敗時改查上櫃。
    }
    const otc = await otcRows();
    const isCode = /^\d{3,6}$/.test(query);
    for (const row of otc) {
      if (isCode ? row.code.startsWith(query) : row.name.includes(query)) {
        hits.push({ symbol: `${row.code}.TWO`, name: row.name, market: '上櫃' });
      }
    }
  }
  const seen = new Set();
  const ranked = hits.filter((hit) => {
    if (seen.has(hit.symbol)) return false;
    seen.add(hit.symbol);
    return true;
  }).slice(0, 8);
  searchCache.set(key, { at: Date.now(), hits: ranked });
  return { ok: true, hits: ranked };
}

export async function getNews(rawSymbol, rawName) {
  const symbol = normalizeSymbol(rawSymbol);
  if (!allowedSymbol(symbol)) return { ok: false, error: '代碼不正確' };
  const name = String(rawName ?? '').trim().slice(0, 40);
  const key = `${symbol}|${name}`;
  const cached = newsCache.get(key);
  if (cached && Date.now() - cached.at < 180_000) return { ok: true, items: cached.items };
  const tw = symbol.endsWith('.TW') || symbol.endsWith('.TWO');
  const code = symbol.replace(/\.TW(O)?$/, '');
  const label = name && name !== symbol ? name : code;
  const yahoo = tw
    ? `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=TW&lang=zh-Hant-TW`
    : `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`;
  const google = `https://news.google.com/rss/search?q=${encodeURIComponent(`${label} ${tw ? code : symbol} when:3d`)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`;
  const seen = new Set();
  const items = [...await rss(yahoo), ...await rss(google)]
    .sort((a, b) => (b.published ?? 0) - (a.published ?? 0))
    .filter((item) => {
      const key = item.title.replace(/\s+/g, '');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8);
  newsCache.set(key, { at: Date.now(), items });
  return { ok: true, items };
}

export async function getFlash(market) {
  const side = market === '美股' ? '美股' : '台股';
  const topic = side === '美股' ? '美股 那斯達克 OR 標普 when:1d' : '台股 加權 OR 櫃買 when:1d';
  const items = (await rss(`https://news.google.com/rss/search?q=${encodeURIComponent(topic)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`)).slice(0, 8);
  return { ok: true, items };
}

export async function getMovers(market) {
  const side = market === '美股' ? '美股' : '台股';
  try {
    if (side === '美股') {
      const payload = await fetchJson('https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=day_gainers&count=12');
      const rows = [];
      for (const row of payload?.finance?.result?.[0]?.quotes ?? []) {
        const symbol = String(row.symbol ?? '');
        const price = num(row.regularMarketPrice);
        const changePct = num(row.regularMarketChangePercent);
        if (!/^[A-Z.]{1,8}$/.test(symbol) || price == null || changePct == null) continue;
        rows.push({ symbol, name: row.shortName || symbol, price, changePct });
      }
      return { ok: true, rows: rows.slice(0, 12) };
    }
    const [listed, otc] = await Promise.all([
      fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL').catch(() => []),
      fetchJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes').catch(() => []),
    ]);
    const rows = [];
    if (Array.isArray(listed)) {
      for (const row of listed) {
        const code = String(row.Code ?? '').trim();
        const name = String(row.Name ?? '').trim();
        const price = num(row.ClosingPrice);
        const change = num(row.Change);
        if (!/^\d{4}$/.test(code) || !name || price == null || change == null || price === change) continue;
        rows.push({ symbol: `${code}.TW`, name, price, changePct: (change / (price - change)) * 100 });
      }
    }
    if (Array.isArray(otc)) {
      for (const row of otc) {
        const code = String(row.SecuritiesCompanyCode ?? '').trim();
        const name = String(row.CompanyName ?? '').trim();
        const price = num(row.Close ?? row.ClosingPrice);
        const changePct = num(row.ChangePercent ?? row.ChangePer);
        if (!/^\d{4,6}$/.test(code) || !name || price == null || changePct == null) continue;
        rows.push({ symbol: `${code}.TWO`, name, price, changePct });
      }
    }
    rows.sort((a, b) => b.changePct - a.changePct);
    return { ok: true, rows: rows.slice(0, 12) };
  } catch {
    return { ok: false, error: '漲幅榜暫時取不到' };
  }
}

export async function getFlow() {
  try {
    const listed = await fetchJson('https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL');
    const codes = (Array.isArray(listed) ? listed : [])
      .filter((row) => /^\d{4}$/.test(String(row.Code ?? '')) && !String(row.Code).startsWith('00'))
      .map((row) => ({ code: String(row.Code), name: String(row.Name ?? ''), value: Number(row.TradeValue) || 0 }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 24);
    if (codes.length === 0) return { ok: false, error: '市場資金暫時取不到' };
    const channels = codes.map((row) => `tse_${row.code}.tw`).join('|');
    const payload = await fetchJson(`https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${channels}&json=1&delay=0`);
    const byCode = new Map(codes.map((row) => [row.code, row]));
    const rows = [];
    for (const row of payload.msgArray ?? []) {
      const code = String(row.c ?? '');
      const known = byCode.get(code);
      if (!known) continue;
      const bid = String(row.g ?? '').split('_').reduce((sum, part) => sum + (Number(part) || 0), 0);
      const ask = String(row.f ?? '').split('_').reduce((sum, part) => sum + (Number(part) || 0), 0);
      const price = num(row.z) ?? num(row.y);
      const prev = num(row.y);
      rows.push({
        symbol: `${code}.TW`,
        name: known.name || row.n || code,
        price,
        changePct: price != null && prev ? ((price - prev) / prev) * 100 : null,
        bid,
        ask,
        imbalance: bid - ask,
      });
    }
    rows.sort((a, b) => b.imbalance - a.imbalance);
    return { ok: true, asOf: new Date().toISOString(), rows: rows.slice(0, 8) };
  } catch {
    return { ok: false, error: '市場資金暫時取不到' };
  }
}

async function secMap() {
  if (secTickers && Date.now() - secTickers.at < 86_400_000) return secTickers.map;
  const res = await fetch('https://www.sec.gov/files/company_tickers.json', {
    headers: { 'User-Agent': 'PaperResearch/1.0 (stock research; contact@example.com)', Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) throw new Error('SEC');
  const data = await res.json();
  const map = new Map();
  for (const row of Object.values(data)) {
    if (!row?.ticker || row.cik_str == null) continue;
    map.set(String(row.ticker).toUpperCase(), String(row.cik_str).padStart(10, '0'));
  }
  secTickers = { at: Date.now(), map };
  return map;
}

async function secConcept(cik, tag) {
  const res = await fetch(`https://data.sec.gov/api/xbrl/companyconcept/CIK${cik}/us-gaap/${tag}.json`, {
    headers: { 'User-Agent': 'PaperResearch/1.0 (stock research; contact@example.com)', Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) return [];
  const payload = await res.json();
  const units = payload?.units?.USD ?? [];
  const byEnd = new Map();
  for (const row of units) {
    if (row.form !== '10-Q' && row.form !== '10-K') continue;
    const start = Date.parse(row.start ?? '');
    const end = Date.parse(row.end ?? '');
    const days = (end - start) / 86_400_000;
    if (!Number.isFinite(days) || days < 70 || days > 120 || typeof row.val !== 'number') continue;
    byEnd.set(row.end, row.val);
  }
  return [...byEnd.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-6);
}

export async function getBooks(rawSymbol) {
  const symbol = normalizeSymbol(rawSymbol);
  if (!allowedSymbol(symbol)) return { ok: false, error: '代碼不正確' };
  try {
    if (symbol.endsWith('.TW') || symbol.endsWith('.TWO')) {
      const code = symbol.replace(/\.TW(O)?$/, '');
      const rows = await fetchJson('https://openapi.twse.com.tw/v1/opendata/t187ap05_L');
      const mine = (Array.isArray(rows) ? rows : [])
        .filter((row) => String(row['公司代號'] ?? row.Code ?? '') === code)
        .slice(-6)
        .map((row) => ({
          label: String(row['資料年月'] ?? ''),
          revenue: num(row['營業收入-當月營收']),
          yoy: num(row['營業收入-去年同月增減(%)']),
        }));
      return { ok: true, kind: 'month', rows: mine };
    }
    const cik = (await secMap()).get(symbol);
    if (!cik) return { ok: true, kind: 'quarter', rows: [] };
    const [contract, reported, income] = await Promise.all([
      secConcept(cik, 'RevenueFromContractWithCustomerExcludingAssessedTax'),
      secConcept(cik, 'Revenues'),
      secConcept(cik, 'NetIncomeLoss'),
    ]);
    const revenue = (reported.at(-1)?.[0] ?? '') >= (contract.at(-1)?.[0] ?? '') ? reported : contract;
    const incomeByEnd = new Map(income);
    const rows = revenue.map(([end, value]) => ({
      label: end,
      revenue: value,
      netIncome: incomeByEnd.get(end) ?? null,
    }));
    return { ok: true, kind: 'quarter', rows };
  } catch {
    return { ok: false, error: '財報暫時取不到' };
  }
}

function allowAnalyze(symbol) {
  const now = Date.now();
  const prev = analyzeBySymbol.get(symbol) ?? 0;
  if (now - prev < 20_000) return '這檔剛分析過，請約 20 秒後再產生一次';
  const fresh = analyzeHits.filter((time) => now - time < 60_000);
  analyzeHits.length = 0;
  analyzeHits.push(...fresh);
  if (analyzeHits.length >= 8) return '分析次數太多，請稍後再試';
  analyzeBySymbol.set(symbol, now);
  analyzeHits.push(now);
  return null;
}

export async function analyzeStock(input) {
  const symbol = normalizeSymbol(input?.symbol);
  if (!allowedSymbol(symbol)) return { ok: false, error: '代碼不正確' };
  const blocked = allowAnalyze(symbol);
  if (blocked) return { ok: false, error: blocked };
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: '尚未設定研究金鑰，價量與新聞仍可查看' };
  const quote = await getQuote(symbol, '1d');
  if (!quote.ok) return quote;
  const news = await getNews(symbol, quote.quote.name);
  const prompt = [
    `代碼 ${quote.quote.symbol}，名稱 ${quote.quote.name}`,
    `價格 ${quote.quote.price}，漲跌 ${quote.quote.changePct?.toFixed?.(2)}%`,
    `RSI ${quote.quote.rsi ?? '無'}，20 日均 ${quote.quote.sma20 ?? '無'}，50 日均 ${quote.quote.sma50 ?? '無'}`,
    `技術分數 ${quote.quote.techScore}/5，${quote.quote.techLabel}`,
    `新聞：${(news.items ?? []).map((item) => item.title).join('；') || '無'}`,
    '只回傳 JSON，欄位為 stance、headline、technical、fundamental、news、risks、watch。stance 只能是偏多、中性或偏空。不要喊單。',
  ].join('\n');
  try {
    const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        model: 'deepseek-chat',
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '你是繁體中文股票研究助理。只能使用使用者提供的數字與新聞標題。這不是投資建議。' },
          { role: 'user', content: prompt },
        ],
      }),
    });
    if (!res.ok) return { ok: false, error: '研究備註目前無法產生' };
    const payload = await res.json();
    const text = String(payload?.choices?.[0]?.message?.content ?? '');
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false, error: '研究備註格式不正確' };
    const raw = JSON.parse(text.slice(start, end + 1));
    const stance = ['偏多', '中性', '偏空'].includes(raw.stance) ? raw.stance : '中性';
    return {
      ok: true,
      analysis: {
        stance,
        headline: String(raw.headline ?? '').slice(0, 42),
        technical: String(raw.technical ?? '').slice(0, 180),
        fundamental: String(raw.fundamental ?? '').slice(0, 180),
        news: String(raw.news ?? '').slice(0, 180),
        risks: Array.isArray(raw.risks) ? raw.risks.map((item) => String(item).slice(0, 80)).slice(0, 4) : [],
        watch: Array.isArray(raw.watch) ? raw.watch.map((item) => String(item).slice(0, 80)).slice(0, 4) : [],
      },
    };
  } catch {
    return { ok: false, error: '研究備註目前無法產生' };
  }
}
