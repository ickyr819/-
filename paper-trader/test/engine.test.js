import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hype, rug, scoutIntake } from '../public/engine/agents.js';
import { depthUsd, simulateBuy, simulateSell } from '../public/engine/amm.js';
import { DEFAULT_CONFIG, sanitizeConfig } from '../public/engine/config.js';
import { Engine, migrateState, STATE_VERSION } from '../public/engine/engine.js';
import { parseRugReport, SourceError } from '../public/engine/market.js';

const SOL = 'So11111111111111111111111111111111111111112';
const T0 = Date.UTC(2026, 0, 15, 4, 0, 0);
const cfg = DEFAULT_CONFIG;

const quoteAt = (price, liquidity = 40000, pool = 'POOL') => ({
  pool, priceUsd: price, priceNative: price / 100,
  baseReserve: liquidity / 2 / price, quoteReserve: liquidity / 2 / 100, liquidityUsd: liquidity,
});

const goodPool = (now, over = {}) => ({
  pool: 'POOL', mint: 'MINT', quoteMint: SOL, dex: 'pumpswap', symbol: 'TEST',
  createdAt: now - 10 * 60000, priceUsd: 1, liquidityUsd: 40000, volume5m: 9000,
  change5m: 12, change1h: 30, buys5m: 120, sells5m: 60, buyers5m: 80, sellers5m: 40, traders5m: 100, ...over,
});

const goodReport = {
  mintAuthority: false, freezeAuthority: false, transferFeePct: 0, restricted: false, rugged: false,
  lpLockedPct: 100, maxHolderPct: 3, top10Pct: 18, totalHolders: 500, insiders: 0,
};

function harness(over = {}) {
  const h = { now: T0, quote: quoteAt(1), pool: {}, report: goodReport, dexDown: false, cached: false, ticks: 0, ...over };
  const market = {
    newPools: async (page) => (page === 1 ? [goodPool(h.now, h.pool)] : []),
    pools: async () => [goodPool(h.now, h.pool)],
    quotes: async () => {
      if (h.dexDown) throw new SourceError('dex', 500);
      if (!h.quote) return [];
      if (!h.cached) h.ticks += 1;
      return [{ ...h.quote, baseReserve: h.quote.baseReserve * (1 + h.ticks * 1e-9) }];
    },
    rugReport: async () => h.report,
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
  assert.ok(Math.abs(s.startingCash + realized + open - s.cash) < 1e-9, 'cash must equal start + pnl');
};

test('a round trip at an unchanged price loses fees and slippage', () => {
  const q = quoteAt(1);
  const buy = simulateBuy(100, q, cfg);
  const sell = simulateSell(buy.tokens, q, cfg);
  assert.ok(sell.receivedUsd < 97.5 && sell.receivedUsd > 96);
});

test('proceeds never exceed what is in the pool', () => {
  const q = quoteAt(1000, 500);
  assert.ok(simulateSell(1e9, q, cfg).receivedUsd < 250);
  const drained = { ...quoteAt(1), quoteReserve: 0 };
  assert.equal(depthUsd(drained), 0);
  assert.equal(simulateSell(100, drained, cfg).receivedUsd, 0);
});

test('config input is clamped and unknown keys are dropped', () => {
  const c = sanitizeConfig({ positionPct: 999, stopLossPct: 'abc', evil: 1, startingCashUsd: '500' });
  assert.equal(c.positionPct, 100);
  assert.equal(c.stopLossPct, 15);
  assert.equal(c.startingCashUsd, 500);
  assert.equal('evil' in c, false);
  assert.equal(sanitizeConfig({ minLiquidityUsd: 5000 }).preset, 'custom');
  assert.equal(sanitizeConfig({}).preset, 'standard');
});

test('bot-washed volume and unsellable tokens do not pass hype', () => {
  assert.equal(hype(goodPool(T0), cfg).status, 'pass');
  assert.equal(hype(goodPool(T0, { buys5m: 335, sells5m: 350, traders5m: 30 }), cfg).status, 'wait');
  assert.equal(hype(goodPool(T0, { sellers5m: 0, sells5m: 0 }), cfg).status, 'wait');
});

test('dangerous contracts are rejected outright', () => {
  for (const bad of [{ mintAuthority: true }, { freezeAuthority: true }, { restricted: true },
    { transferFeePct: 5 }, { rugged: true }, { lpLockedPct: 0 }]) {
    assert.equal(rug({ ...goodReport, ...bad }, cfg).status, 'reject', JSON.stringify(bad));
  }
  assert.equal(scoutIntake(goodPool(T0, { dex: 'pump-fun' }), cfg).status, 'reject');
});

test('pool accounts are not counted as whales', () => {
  const report = parseRugReport({
    knownAccounts: { AMMOWNER: { type: 'AMM' } },
    topHolders: [{ owner: 'AMMOWNER', pct: 80 }, { owner: 'x', pct: 4 }, { owner: 'y', pct: 2 }],
    markets: [{ pubkey: 'other', lp: { lpLockedPct: 0 } }, { pubkey: 'POOL', lp: { lpLockedPct: 100 } }],
  }, 'POOL');
  assert.equal(report.maxHolderPct, 4);
  assert.equal(report.top10Pct, 6);
  assert.equal(report.lpLockedPct, 100);
});

test('a buy fills at the quote after the decision, not the decision price', async () => {
  const h = harness();
  let s = await h.step();
  assert.equal(s.positions.length, 0);
  assert.equal(s.order.decisionPrice, 1);
  h.quote = quoteAt(1.05);
  s = await h.step();
  assert.ok(s.positions[0].entryPrice > 1.05);
  assertBalanced(s);
});

test('a buy is cancelled when the price runs away before the fill', async () => {
  const h = harness();
  await h.step();
  h.quote = quoteAt(1.3);
  const s = await h.step();
  assert.equal(s.positions.length, 0);
  assert.equal(s.order, null);
  assert.equal(s.cash, 110);
});

test('no entry when the second source shows a drained pool', async () => {
  const h = harness({ quote: quoteAt(1, 100) });
  const s = await h.step(6);
  assert.equal(s.positions.length, 0);
  assert.equal(s.trades.length, 0);
});

test('stop loss fills at the worse next price', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(0.8);
  await h.step();
  h.quote = quoteAt(0.5);
  const s = await h.step();
  assert.equal(s.trades[0].kind, 'stop');
  assert.ok(s.trades[0].pnlPct < -45, 'the gap past the stop must be charged');
  assert.ok(s.lastLossAt > 0);
  assertBalanced(s);
});

test('take profit sells half, then the trailing stop closes the rest', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(2);
  let s = await h.step(2);
  assert.equal(s.positions[0].tookProfit, true);
  h.quote = quoteAt(3);
  await h.step();
  h.quote = quoteAt(2.2);
  s = await h.step(2);
  assert.equal(s.trades[0].kind, 'trail');
  assert.ok(s.trades[0].pnlUsd > 0);
  assertBalanced(s);
});

test('a rug pull loses nearly everything, whatever the quoted price says', async () => {
  const h = harness();
  await h.open();
  h.quote = { ...quoteAt(1.2, 0.5), baseReserve: 1e6 };
  const s = await h.step(2);
  assert.equal(s.trades[0].kind, 'drain');
  assert.ok(s.trades[0].pnlPct < -95);
  assertBalanced(s);
});

test('a single bad tick does not trigger take profit', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(500);
  await h.step();
  h.quote = quoteAt(1);
  const s = await h.step(2);
  assert.equal(s.trades.length, 0);
  assert.equal(s.positions[0].tookProfit, false);
  assert.ok(s.equity < 110);
});

test('an API outage never writes a position off, a vanished pair does', async () => {
  const h = harness();
  await h.open();
  h.dexDown = true;
  let s = await h.step(90);
  assert.equal(s.positions.length, 1);
  assert.equal(s.health.dex.ok, false);
  h.dexDown = false;
  h.quote = null;
  s = await h.step(80);
  assert.equal(s.positions.length, 0);
  assert.equal(s.trades[0].kind, 'writeoff');
  assert.ok(Math.abs(s.trades[0].pnlPct + 100) < 1e-9);
  assertBalanced(s);
});

test('pausing blocks entries but keeps protecting open positions', async () => {
  const h = harness();
  await h.open();
  h.engine.pause();
  h.quote = quoteAt(0.7);
  const s = await h.step(3);
  assert.equal(s.trades[0].kind, 'stop');
  assert.equal(h.engine.active, false);
});

test('the same token is never bought twice', async () => {
  const h = harness();
  await h.open();
  h.quote = quoteAt(0.7);
  await h.step(2);
  h.quote = quoteAt(1);
  const s = await h.step(120);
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
  h.quote = quoteAt(0.7);
  await h.engine.protect();
  await h.engine.protect();
  assert.equal(h.engine.state.trades[0].kind, 'stop');
});

test('an order placed while quotes are in flight waits for the next quote', async () => {
  const h = harness();
  await h.open();
  h.engine.state.config.maxPositions = 2;
  const { quotes } = h.engine.market;
  const order = { pool: 'P2', mint: 'M2', symbol: 'B', dex: 'pumpswap', sizeUsd: 20, decisionPrice: 1, quoteKey: '', at: h.now };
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
  h.quote = quoteAt(0.8);
  let s = await h.step(3);
  assert.equal(s.trades.length, 0);
  assert.equal(s.positions[0].pending.kind, 'stop');
  h.quote = quoteAt(0.6);
  s = await h.step();
  assert.ok(s.trades[0].pnlPct < -38);

  const quiet = harness();
  await quiet.open();
  quiet.cached = true;
  quiet.quote = quoteAt(0.8);
  s = await quiet.step(6);
  assert.equal(s.trades.length, 1);
});

test('a pending buy is not replaced by a later candidate', async () => {
  const h = harness();
  h.engine.state.config.maxPositions = 3;
  h.engine.market.newPools = async () => ['A', 'B'].map((id) => goodPool(h.now, { pool: id, mint: `M${id}`, symbol: id }));
  h.engine.market.pools = h.engine.market.newPools;
  h.engine.market.quotes = async (pools) => pools.map((pool) => quoteAt(1, 40000 + (h.now - T0) / 1000, pool));
  let s = await h.step();
  const first = s.order.pool;
  assert.equal(s.log.filter((l) => l.text.startsWith('核准買入')).length, 1);
  s = await h.step();
  assert.deepEqual(s.positions.map((p) => p.pool), [first]);
  s = await h.step(10);
  assert.deepEqual(s.positions.map((p) => p.pool).sort(), ['A', 'B']);
  assertBalanced(s);
});

test('a full book records a later passer as missed and does not buy it', async () => {
  const h = harness();
  await h.open();
  h.engine.market.newPools = async () => [goodPool(h.now, { pool: 'P2', mint: 'M2', symbol: 'TWO' })];
  h.engine.market.pools = async () => [
    goodPool(h.now, h.pool),
    goodPool(h.now, { pool: 'P2', mint: 'M2', symbol: 'TWO' }),
  ];
  h.engine.market.quotes = async (pools) => pools.map((pool) => ({
    ...quoteAt(1, 40000, pool),
    baseReserve: quoteAt(1, 40000, pool).baseReserve * (1 + (h.now - T0) / 1e9),
  }));
  const s = await h.step(8);
  assert.equal(s.positions.length, 1);
  assert.equal(s.positions[0].mint, 'MINT');
  const missed = s.opportunities.find((o) => o.mint === 'M2');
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
  h.quote = quoteAt(1.4);
  await h.step(2);
  h.quote = quoteAt(0.9);
  const s = await h.step(2);
  const follow = s.opportunities[0].follow;
  assert.ok(follow.highPrice >= 1.4);
  assert.ok(follow.lowPrice <= 0.9);
  assert.ok(follow.tokens > 0);
  assert.ok(follow.pnlUsd < 0, 'selling after the drop must lose fees and the price decline');
});

test('a version-1 save keeps trades and gains an empty opportunity list', () => {
  const legacy = {
    version: 1,
    config: DEFAULT_CONFIG,
    running: true,
    startedAt: T0,
    lastEvaluateAt: T0 + 1000,
    cash: 88,
    equity: 88,
    positions: [],
    trades: [{ symbol: 'OLD', pnlUsd: -2 }],
    seen: ['abc'],
  };
  const migrated = migrateState(legacy);
  assert.equal(migrated.version, STATE_VERSION);
  assert.equal(migrated.cash, 88);
  assert.equal(migrated.trades[0].symbol, 'OLD');
  assert.deepEqual(migrated.opportunities, []);
  const engine = new Engine({ market: {}, saved: legacy, clock: () => T0 });
  assert.equal(engine.state.version, STATE_VERSION);
  assert.equal(engine.state.trades.length, 1);
  assert.equal(engine.state.running, true);
  assert.deepEqual(engine.snapshot().opportunities, []);
});

test('a GeckoTerminal failure without a status backs off like a rate limit', async () => {
  const h = harness();
  let calls = 0;
  const fail = async () => {
    calls += 1;
    throw new SourceError('gecko', 0, 'TypeError');
  };
  await h.engine.request('gecko', fail);
  h.now += 20000;
  await h.engine.request('gecko', fail);
  assert.equal(calls, 1);
  assert.match(h.engine.state.health.gecko.error, /請求過多/);
  h.now += 11000;
  await h.engine.request('gecko', fail);
  assert.equal(calls, 2);
});
