import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hype, rug, scoutIntake, whale } from '../public/engine/agents.js';
import { simulateBuy, simulateSell } from '../public/engine/amm.js';
import { DEFAULT_CONFIG, sanitizeConfig } from '../public/engine/config.js';
import { Engine, migrateState, STATE_VERSION } from '../public/engine/engine.js';
import { parseChartQuote, parseQuote, parseScreenerQuote, sessionFromClock, SourceError } from '../public/engine/market.js';

const T0 = Date.UTC(2026, 0, 15, 15, 0, 0); // 10:00 America/New_York
const cfg = DEFAULT_CONFIG;

const quoteAt = (price, liquidity = 30_000_000, pool = 'TEST') => ({
  pool, priceUsd: price, priceNative: price, liquidityUsd: liquidity,
  volume: liquidity / price, quoteTime: 1,
});

const goodStock = (now, over = {}) => ({
  pool: 'TEST', mint: 'TEST', symbol: 'TEST', name: 'Test Inc', dex: 'NMS', exchange: 'NMS',
  quoteType: 'EQUITY', createdAt: now, priceUsd: 20, liquidityUsd: 40_000_000, volume: 2_000_000,
  avgVolume: 800_000, relVol: 2.5, changePct: 6, change5m: 6, marketCapUsd: 5_000_000_000,
  dayHigh: 20.2, dayLow: 18.8, marketState: 'REGULAR', quoteTime: now, ...over,
});

function harness(over = {}) {
  const h = {
    now: T0, quote: quoteAt(20), pool: {}, dexDown: false, cached: false, ticks: 0,
    session: { open: true, flatten: false, label: '盤中' }, ...over,
  };
  const market = {
    newPools: async () => [goodStock(h.now, h.pool)],
    pools: async () => [goodStock(h.now, h.pool)],
    quotes: async () => {
      if (h.dexDown) throw new SourceError('yahoo', 500);
      if (!h.quote) return [];
      if (!h.cached) h.ticks += 1;
      return [{ ...h.quote, volume: h.quote.volume + h.ticks, quoteTime: h.quote.quoteTime + h.ticks }];
    },
    session: async () => h.session,
  };
  h.engine = new Engine({ market, clock: () => h.now });
  h.engine.start();
  h.step = async (n = 1, ms = 10000) => {
    for (let i = 0; i < n; i += 1) {
      await h.engine.step();
      h.now += ms;
    }
    return h.engine.state;
  };
  h.open = async () => {
    const s = await h.step(2);
    assert.equal(s.positions.length, 1);
    return s;
  };
  return h;
}

const assertBalanced = (s) => {
  const realized = s.trades.reduce((sum, t) => sum + t.pnlUsd, 0);
  const open = s.positions.reduce((sum, p) => sum + p.receivedUsd - p.spentUsd, 0);
  assert.ok(Math.abs(s.startingCash + realized + open - s.cash) < 1e-6, 'cash must equal start + pnl');
};

test('a round trip at an unchanged price loses slippage', () => {
  const q = quoteAt(20);
  const buy = simulateBuy(2000, q, cfg);
  const sell = simulateSell(buy.tokens, q, cfg);
  assert.ok(sell.receivedUsd < 2000);
  assert.ok(sell.receivedUsd > 1996);
});

test('config input is clamped and unknown keys are dropped', () => {
  const c = sanitizeConfig({ positionPct: 999, stopLossPct: 'abc', evil: 1, startingCashUsd: '5000' });
  assert.equal(c.positionPct, 100);
  assert.equal(c.stopLossPct, 2.5);
  assert.equal(c.startingCashUsd, 5000);
  assert.equal('evil' in c, false);
  assert.equal(sanitizeConfig({ minPriceUsd: 8 }).preset, 'custom');
  assert.equal(sanitizeConfig({}).preset, 'standard');
});

test('weak momentum and thin dollar volume do not pass', () => {
  assert.equal(hype(goodStock(T0), cfg).status, 'pass');
  assert.equal(hype(goodStock(T0, { changePct: 1 }), cfg).status, 'wait');
  assert.equal(hype(goodStock(T0, { relVol: 1.1 }), cfg).status, 'wait');
  assert.equal(rug(goodStock(T0, { liquidityUsd: 1_000_000 }), cfg).status, 'wait');
  assert.equal(whale(goodStock(T0, { relVol: 15 }), cfg).status, 'wait');
});

test('penny stocks and OTC names are rejected', () => {
  assert.equal(scoutIntake(goodStock(T0, { priceUsd: 1 }), cfg).status, 'reject');
  assert.equal(scoutIntake(goodStock(T0, { exchange: 'PNK' }), cfg).status, 'reject');
  assert.equal(scoutIntake(goodStock(T0, { quoteType: 'ETF' }), cfg).status, 'reject');
});

test('screener quotes expose relative volume and dollar volume', () => {
  const row = parseScreenerQuote({
    symbol: 'abcd', shortName: 'Abcd', exchange: 'NMS', quoteType: 'EQUITY',
    regularMarketPrice: 10, regularMarketVolume: 3_000_000, averageDailyVolume3Month: 1_000_000,
    regularMarketChangePercent: 5.5, marketCap: 3_000_000_000, regularMarketDayHigh: 10.2,
    regularMarketTime: 1_700_000_000, marketState: 'REGULAR',
  });
  assert.equal(row.symbol, 'ABCD');
  assert.equal(row.relVol, 3);
  assert.equal(row.liquidityUsd, 30_000_000);
});

test('Christmas weekday with a stale SPY print is treated as closed', () => {
  const christmasMorning = Date.UTC(2026, 11, 25, 15, 0, 0);
  const lastTrade = Date.UTC(2026, 11, 24, 21, 0, 0);
  const session = sessionFromClock(christmasMorning, { lastTradeAt: lastTrade, marketState: 'CLOSED' });
  assert.equal(session.open, false);
  assert.equal(session.flatten, true);
  assert.equal(session.label, '休市');
});

test('pre-market, after-hours, and a live overnight session stay open', () => {
  const pre = sessionFromClock(Date.UTC(2026, 0, 15, 13, 0, 0), {
    marketState: 'PRE', lastTradeAt: Date.UTC(2026, 0, 15, 12, 50, 0),
  });
  assert.equal(pre.open, true);
  assert.equal(pre.flatten, false);
  assert.equal(pre.label, '盤前');

  const lateRegular = sessionFromClock(Date.UTC(2026, 0, 15, 20, 55, 0), {
    marketState: 'REGULAR', lastTradeAt: Date.UTC(2026, 0, 15, 20, 54, 0),
  });
  assert.equal(lateRegular.open, true);
  assert.equal(lateRegular.flatten, false);
  assert.equal(lateRegular.label, '盤中');

  const post = sessionFromClock(Date.UTC(2026, 0, 15, 22, 0, 0), {
    marketState: 'POST', lastTradeAt: Date.UTC(2026, 0, 15, 21, 50, 0),
  });
  assert.equal(post.open, true);
  assert.equal(post.flatten, false);
  assert.equal(post.label, '盤後');

  const overnight = sessionFromClock(Date.UTC(2026, 0, 14, 3, 0, 0), {
    marketState: 'OVERNIGHT', lastTradeAt: Date.UTC(2026, 0, 14, 2, 50, 0),
  });
  assert.equal(overnight.open, true);
  assert.equal(overnight.flatten, false);
  assert.equal(overnight.label, '隔夜');
});

test('closed overnight windows stay closed even when the clock is in range', () => {
  const fridayNight = sessionFromClock(Date.UTC(2026, 0, 17, 3, 0, 0), {
    marketState: 'OVERNIGHT', lastTradeAt: Date.UTC(2026, 0, 17, 2, 50, 0),
  });
  assert.equal(fridayNight.open, false);
  assert.equal(fridayNight.label, '休市');

  const tuesdayNightClosed = sessionFromClock(Date.UTC(2026, 0, 14, 3, 0, 0), {
    marketState: 'CLOSED', lastTradeAt: Date.UTC(2026, 0, 13, 21, 0, 0),
  });
  assert.equal(tuesdayNightClosed.open, false);

  const christmasOvernight = sessionFromClock(Date.UTC(2026, 11, 25, 3, 0, 0), {
    marketState: 'CLOSED', lastTradeAt: Date.UTC(2026, 11, 24, 22, 0, 0),
  });
  assert.equal(christmasOvernight.open, false);

  const saturday = sessionFromClock(Date.UTC(2026, 0, 17, 16, 0, 0), { marketState: 'REGULAR' });
  assert.equal(saturday.open, false);
});

test('extended and overnight quotes use the live session price', () => {
  const pre = parseScreenerQuote({
    symbol: 'abcd', exchange: 'NMS', marketState: 'PRE',
    regularMarketPrice: 10, regularMarketChangePercent: 1, regularMarketTime: 100,
    preMarketPrice: 10.4, preMarketChangePercent: 4.2, preMarketTime: 200,
    regularMarketVolume: 3_000_000, averageDailyVolume3Month: 1_000_000,
  });
  assert.equal(pre.priceUsd, 10.4);
  assert.equal(pre.changePct, 4.2);
  assert.equal(pre.quoteTime, 200_000);

  const post = parseQuote({
    symbol: 'ABCD', marketState: 'POST',
    regularMarketPrice: 10, regularMarketTime: 100,
    postMarketPrice: 10.2, postMarketChangePercent: 2, postMarketTime: 300,
    regularMarketVolume: 1_000_000,
  });
  assert.equal(post.priceUsd, 10.2);
  assert.equal(post.quoteTime, 300_000);

  const overnight = parseQuote({
    symbol: 'ABCD', marketState: 'OVERNIGHT',
    regularMarketPrice: 10, regularMarketTime: 100,
    overnightMarketPrice: 10.1, overnightMarketChangePercent: 1.1, overnightMarketTime: 400,
    regularMarketVolume: 1_000_000,
  });
  assert.equal(overnight.priceUsd, 10.1);
  assert.equal(overnight.quoteTime, 400_000);

  const chart = parseChartQuote({
    meta: { symbol: 'ABCD', regularMarketPrice: 10, regularMarketTime: 100, regularMarketVolume: 1_000_000 },
    timestamp: [100, 200],
    indicators: { quote: [{ close: [10, 10.3] }] },
  });
  assert.equal(chart.priceUsd, 10.3);
  assert.equal(chart.quoteTime, 200_000);
});

test('a buy fills at the quote after the decision, not the decision price', async () => {
  const h = harness();
  let s = await h.step();
  assert.equal(s.positions.length, 0);
  assert.equal(s.order.decisionPrice, 20);
  h.quote = quoteAt(20.1);
  s = await h.step();
  assert.ok(s.positions[0].entryPrice > 20.1);
  assertBalanced(s);
});

test('a buy is cancelled when the price runs away before the fill', async () => {
  const h = harness();
  await h.step();
  h.quote = quoteAt(21);
  const s = await h.step();
  assert.equal(s.positions.length, 0);
  assert.equal(s.order, null);
  assert.equal(s.cash, 10000);
});

test('no entry when dollar volume is too thin', async () => {
  const h = harness({ quote: quoteAt(20, 1000) });
  const s = await h.step(6);
  assert.equal(s.positions.length, 0);
  assert.equal(s.trades.length, 0);
});

test('stop loss fills at the worse next price', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(19.4);
  await h.step();
  h.quote = quoteAt(18.8);
  const s = await h.step();
  assert.equal(s.trades[0].kind, 'stop');
  assert.ok(s.trades[0].pnlPct < -5, 'the gap past the stop must be charged');
  assert.ok(s.lastLossAt > 0);
  assertBalanced(s);
});

test('take profit sells half, then the trailing stop closes the rest', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(20.9);
  let s = await h.step(2);
  assert.equal(s.positions[0].tookProfit, true);
  h.quote = quoteAt(21.4);
  await h.step();
  h.quote = quoteAt(21.0);
  s = await h.step(2);
  assert.equal(s.trades[0].kind, 'trail');
  assert.ok(s.trades[0].pnlUsd > 0);
  assertBalanced(s);
});

test('positions flatten when the session is closing', async () => {
  const h = harness();
  await h.open();
  h.session = { open: false, flatten: true, label: '休市' };
  const s = await h.step(2);
  assert.equal(s.trades[0].kind, 'close');
  assertBalanced(s);
});

test('positions stay open when after-hours is still tradable', async () => {
  const h = harness();
  await h.open();
  h.session = { open: true, flatten: false, label: '盤後' };
  const s = await h.step(2);
  assert.equal(s.positions.length, 1);
  assert.equal(s.trades.length, 0);
});

test('a single bad tick does not trigger take profit', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(80);
  await h.step();
  h.quote = quoteAt(20);
  const s = await h.step(2);
  assert.equal(s.trades.length, 0);
  assert.equal(s.positions[0].tookProfit, false);
});

test('an API outage never writes a position off, a vanished quote uses the last price', async () => {
  const h = harness();
  await h.open();
  h.dexDown = true;
  let s = await h.step(90);
  assert.equal(s.positions.length, 1);
  assert.equal(s.health.yahoo.ok, false);
  h.dexDown = false;
  h.quote = null;
  s = await h.step(80);
  assert.equal(s.positions.length, 0);
  assert.equal(s.trades[0].kind, 'writeoff');
  assertBalanced(s);
});

test('pausing blocks entries but keeps protecting open positions', async () => {
  const h = harness();
  await h.open();
  h.engine.pause();
  h.quote = quoteAt(19.2);
  const s = await h.step(3);
  assert.equal(s.trades[0].kind, 'stop');
  assert.equal(h.engine.active, false);
});

test('the same stock is never bought twice on the same day', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(19.2);
  await h.step(2);
  h.quote = quoteAt(20);
  const s = await h.step(20);
  assert.equal(s.trades.length, 1);
  assert.equal(s.positions.length, 0);
});

test('state survives a restart and reports the gap', async () => {
  const h = harness();
  await h.open();
  const saved = JSON.parse(h.engine.serialize());
  h.now += 60 * 60000;
  const revived = new Engine({ market: h.engine.market, saved, clock: () => h.now });
  assert.equal(revived.state.positions.length, 1);
  await revived.step();
  assert.equal(revived.state.stats.gaps, 1);
});

test('a hanging scan does not delay the stop loss', async () => {
  const h = harness();
  await h.open();
  h.engine.market.newPools = () => new Promise(() => {});
  h.now += 60000;
  h.engine.scan();
  h.quote = quoteAt(19.2);
  await h.engine.protect();
  await h.engine.protect();
  assert.equal(h.engine.state.trades[0].kind, 'stop');
});

test('an order placed while quotes are in flight waits for the next quote', async () => {
  const h = harness();
  await h.open();
  h.engine.state.config.maxPositions = 2;
  const { quotes } = h.engine.market;
  const order = {
    pool: 'BBB', mint: 'BBB', symbol: 'BBB', dex: 'NMS',
    sizeUsd: 2000, decisionPrice: 20, quoteKey: '', at: h.now,
  };
  h.engine.market.quotes = async (pools) => {
    h.engine.state.order = order;
    return quotes(pools);
  };
  await h.engine.protect();
  assert.equal(h.engine.state.order, order);
});

test('a repeated cached quote does not fill an order until the cache has expired', async () => {
  const h = harness();
  await h.open();
  h.cached = true;
  h.quote = quoteAt(19.4);
  let s = await h.step(3);
  assert.equal(s.trades.length, 0);
  assert.equal(s.positions[0].pending.kind, 'stop');
  h.quote = quoteAt(18.8);
  s = await h.step();
  assert.ok(s.trades[0].pnlPct < -5);

  const quiet = harness();
  await quiet.open();
  quiet.cached = true;
  quiet.quote = quoteAt(19.4);
  s = await quiet.step(6);
  assert.equal(s.trades.length, 1);
});

test('a pending buy is not replaced by a later candidate', async () => {
  const h = harness();
  h.engine.state.config.maxPositions = 3;
  h.engine.market.newPools = async () => ['AAA', 'BBB'].map((id) => goodStock(h.now, { pool: id, mint: id, symbol: id }));
  h.engine.market.pools = h.engine.market.newPools;
  h.engine.market.quotes = async (pools) => pools.map((pool) => quoteAt(20, 40_000_000 + (h.now - T0), pool));
  let s = await h.step();
  const first = s.order.pool;
  assert.equal(s.log.filter((l) => l.text.startsWith('核准買入')).length, 1);
  s = await h.step();
  assert.deepEqual(s.positions.map((p) => p.pool), [first]);
  s = await h.step(10);
  assert.deepEqual(s.positions.map((p) => p.pool).sort(), ['AAA', 'BBB']);
  assertBalanced(s);
});

test('a full book records a later passer as missed and does not buy it', async () => {
  const h = harness();
  await h.open();
  h.engine.market.newPools = async () => [goodStock(h.now, { pool: 'TWO', mint: 'TWO', symbol: 'TWO' })];
  h.engine.market.pools = async () => [
    goodStock(h.now, h.pool),
    goodStock(h.now, { pool: 'TWO', mint: 'TWO', symbol: 'TWO' }),
  ];
  h.engine.market.quotes = async (pools) => pools.map((pool) => quoteAt(20, 40_000_000 + (h.now - T0), pool));
  const s = await h.step(8);
  assert.equal(s.positions.length, 1);
  assert.equal(s.positions[0].mint, 'TEST');
  const missed = s.opportunities.find((o) => o.mint === 'TWO');
  assert.ok(missed);
  assert.equal(missed.outcome, 'missed');
  assert.match(missed.missReason, /持倉已滿/);
  assert.equal(s.order, null);
});

test('opportunity follow-up uses later quotes for high, low and fee-aware pnl', async () => {
  const h = harness();
  await h.open();
  const first = h.engine.state.opportunities[0];
  assert.equal(first.outcome, 'bought');
  h.quote = quoteAt(22);
  await h.step(2);
  h.quote = quoteAt(19);
  const s = await h.step(2);
  const follow = s.opportunities[0].follow;
  assert.ok(follow.highPrice >= 22);
  assert.ok(follow.lowPrice <= 19);
  assert.ok(follow.tokens > 0);
  assert.ok(follow.pnlUsd < 0, 'selling after the drop must lose slippage and the price decline');
});

test('an old Solana save is discarded instead of mixed into US stock state', () => {
  const legacy = {
    version: 2,
    config: DEFAULT_CONFIG,
    running: true,
    startedAt: T0,
    cash: 88,
    equity: 88,
    positions: [],
    trades: [{ symbol: 'OLD', pnlUsd: -2 }],
    seen: ['abc'],
  };
  assert.equal(migrateState(legacy), null);
  const engine = new Engine({ market: {}, saved: legacy, clock: () => T0 });
  assert.equal(engine.state.version, STATE_VERSION);
  assert.equal(engine.state.cash, DEFAULT_CONFIG.startingCashUsd);
  assert.equal(engine.state.trades.length, 0);
});

test('a Yahoo failure without a status backs off like a rate limit', async () => {
  const h = harness();
  let calls = 0;
  const fail = async () => {
    calls += 1;
    throw new SourceError('yahoo', 0, 'TypeError');
  };
  await h.engine.request('yahoo', fail);
  h.now += 20000;
  await h.engine.request('yahoo', fail);
  assert.equal(calls, 1);
  assert.match(h.engine.state.health.yahoo.error, /請求過多/);
  h.now += 11000;
  await h.engine.request('yahoo', fail);
  assert.equal(calls, 2);
});

test('closed market does not open a new paper position', async () => {
  const h = harness({ session: { open: false, flatten: true, label: '休市' } });
  const s = await h.step(6);
  assert.equal(s.positions.length, 0);
  assert.equal(s.order, null);
});

test('an open overnight session can open a paper position', async () => {
  const h = harness({ session: { open: true, flatten: false, label: '隔夜' } });
  const s = await h.step(2);
  assert.equal(s.positions.length, 1);
});
