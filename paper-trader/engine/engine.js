import { AGENTS, exit, hype, risk, rug, scout, scoutIntake, whale } from './agents.js';
import { depthUsd, simulateBuy, simulateSell } from './amm.js';
import { DEFAULT_CONFIG, sanitizeConfig } from './config.js';

export const STATE_VERSION = 3;

const DISCOVER_MS = 60_000;
const EVALUATE_MS = 30_000;
const EQUITY_MS = 30_000;
const PAGES_PER_SCAN = 1;
const BATCH = 30;
const MAX_WATCH = 90;
const MAX_REPORTS_PER_ROUND = 4;
const REPORT_TTL_MS = 5 * 60_000;
const ORDER_TTL_MS = 60_000;
// Yahoo quotes can repeat until the next print, so an unchanged quote is a repeat until this has passed.
const QUOTE_CACHE_MS = 40_000;
const MAX_FILL_DRIFT = 0.03;
const GAP_MS = 120_000;
const WRITE_OFF_MS = 10 * 60_000;
const MAX_LOG = 300;
const MAX_TRADES = 1000;
const MAX_EQUITY_POINTS = 2000;
const MAX_SEEN = 6000;
const MAX_OPPORTUNITIES = 200;
const QUOTE_BATCH = 30;

const MISS_PREFIXES = ['持倉已滿', '今日已虧', '虧損後冷靜', '剩餘資金太少'];

const FUNNEL = ['scout', 'hype', 'rug', 'whale', 'risk'];

const quoteKey = (q) => `${q.priceUsd}|${q.volume ?? ''}|${q.quoteTime ?? ''}`;

const signed = (n) => `${n >= 0 ? '+' : '-'}$${Math.abs(n).toFixed(2)}`;

function describeFailure(err) {
  if (err?.status === 429) return '請求過多，稍後重試';
  if (err?.status) return `伺服器錯誤 ${err.status}，稍後重試`;
  return '連線失敗或請求過多，稍後重試';
}

export function freshState(config, now) {
  const zero = () => Object.fromEntries(AGENTS.map((a) => [a.id, 0]));
  return {
    version: STATE_VERSION,
    config,
    running: false,
    startedAt: now,
    lastStepAt: 0,
    lastDiscoverAt: 0,
    scanPage: 0,
    lastEvaluateAt: 0,
    startingCash: config.startingCashUsd,
    cash: config.startingCashUsd,
    equity: config.startingCashUsd,
    peakEquity: config.startingCashUsd,
    maxDrawdownPct: 0,
    equityCurve: [{ t: now, v: config.startingCashUsd }],
    day: { key: '', startEquity: config.startingCashUsd },
    lastLossAt: 0,
    order: null,
    positions: [],
    trades: [],
    traded: [],
    watch: {},
    seen: [],
    stats: { scanned: 0, watched: 0, passed: zero(), dropped: zero(), gaps: 0, feesUsd: 0, slippageUsd: 0 },
    notes: {},
    health: {},
    log: [],
    opportunities: [],
    lastScanOkAt: 0,
    runStartedAt: 0,
    session: { open: false, flatten: true, label: '休市' },
  };
}

/** Accepts only current US-stock saves. Older Solana records start fresh. */
export function migrateState(saved) {
  if (!saved || saved.version !== STATE_VERSION || !Array.isArray(saved.positions)) return null;
  return {
    ...saved,
    version: STATE_VERSION,
    config: sanitizeConfig(saved.config),
    opportunities: Array.isArray(saved.opportunities) ? saved.opportunities : [],
    lastScanOkAt: saved.lastScanOkAt || saved.lastEvaluateAt || 0,
    runStartedAt: saved.runStartedAt || (saved.running ? saved.startedAt : 0),
    seen: Array.isArray(saved.seen) ? saved.seen : [],
    session: saved.session ?? { open: false, flatten: true, label: '休市' },
  };
}

function isCapacityMiss(reason) {
  return MISS_PREFIXES.some((prefix) => String(reason ?? '').startsWith(prefix));
}

export class Engine {
  constructor({ market, saved, config, clock = Date.now }) {
    this.market = market;
    this.clock = clock;
    const migrated = migrateState(saved);
    this.state = migrated ?? freshState(sanitizeConfig(config, DEFAULT_CONFIG), clock());
    this.seen = new Set(this.state.seen);
  }

  start() {
    if (this.state.running) return;
    this.state.running = true;
    this.state.runStartedAt = this.clock();
    this.log('risk', 'info', '開始掃描');
  }

  /** Stops new entries. Open positions stay managed so their stops keep working. */
  pause() {
    if (!this.state.running) return;
    this.state.running = false;
    if (this.state.order) this.cancelOrder('已暫停');
    this.state.runStartedAt = 0;
    this.log('risk', 'info', this.state.positions.length ? '停止進場，持倉仍會照規則出場' : '已暫停');
  }

  configure(input) {
    this.state.config = sanitizeConfig(input, this.state.config);
    this.log('risk', 'info', '設定已更新');
  }

  /** Plain JSON for the UI; the seen-list is internal and only needed on disk. */
  snapshot() {
    const { seen, ...rest } = this.state;
    return rest;
  }

  serialize() {
    return JSON.stringify(this.state);
  }

  get tracking() {
    return this.state.opportunities.some((o) => !o.follow?.done);
  }

  get active() {
    return this.state.running || this.state.positions.length > 0;
  }

  async step() {
    await this.protect();
    await this.scan();
  }

  /**
   * Fills orders and runs exits. Kept apart from scan() so that slow or
   * rate-limited discovery requests cannot delay a stop.
   */
  async protect() {
    const s = this.state;
    if (!this.active && !this.tracking) return;
    const now = this.clock();
    if (s.lastStepAt && now - s.lastStepAt > GAP_MS && s.positions.length) {
      s.stats.gaps += 1;
      this.log('exit', 'warn', `程式中斷了 ${Math.round((now - s.lastStepAt) / 60000)} 分鐘，期間沒有執行停損`);
    }
    this.rollDay(now);
    await this.refreshSession();
    await this.managePositions();
    this.markEquity();
    s.lastStepAt = this.clock();
  }

  async refreshSession() {
    const session = this.market.session
      ? await this.request('yahoo', () => this.market.session(this.clock()))
      : { open: true, flatten: false, label: '盤中' };
    if (session) {
      this.state.session = session;
      this.state.lastScanOkAt = this.clock();
    }
    return this.state.session;
  }

  async scan() {
    const s = this.state;
    if (!s.running) return;
    const now = this.clock();
    const session = await this.refreshSession();
    if (!session?.open) {
      this.note('scout', `美股${session?.label ?? '休市'}，等待下一個可交易時段再掃描`);
      return;
    }
    if (now - s.lastDiscoverAt >= DISCOVER_MS) {
      s.lastDiscoverAt = now;
      s.scanPage = 1;
    }
    if (s.scanPage > 0) await this.discover();
    if (s.running && now - s.lastEvaluateAt >= EVALUATE_MS) {
      s.lastEvaluateAt = now;
      await this.evaluate();
    }
  }

  // --- market data -------------------------------------------------------

  /** Runs one request; returns undefined when the source is down or backing off. */
  async request(source, fn) {
    const health = (this.state.health[source] ??= { ok: true, fails: 0, retryAt: 0, lastOkAt: 0, error: '' });
    if (this.clock() < health.retryAt) return undefined;
    try {
      const result = await fn();
      Object.assign(health, { ok: true, fails: 0, retryAt: 0, lastOkAt: this.clock(), error: '' });
      return result;
    } catch (err) {
      health.ok = false;
      health.fails += 1;
      health.error = describeFailure(err);
      const throttled = err?.status === 429 || (source === 'yahoo' && !err?.status);
      const backoff = throttled ? 30_000 * Math.min(2, health.fails) : Math.min(60_000, 5_000 * 2 ** (health.fails - 1));
      health.retryAt = this.clock() + backoff;
      return undefined;
    }
  }

  /** Reads one feed page per call; bursts of requests get rate-limited. */
  async discover() {
    const s = this.state;
    const page = s.scanPage;
    s.scanPage = page < PAGES_PER_SCAN ? page + 1 : 0;
    const pools = await this.request('yahoo', () => this.market.newPools(page));
    if (!pools) {
      s.scanPage = 0;
      return;
    }
    s.lastScanOkAt = this.clock();
    let scanned = 0;
    let added = 0;
    for (const p of pools) {
      const isNew = this.markSeen(p.mint);
      if (isNew) {
        scanned += 1;
        s.stats.scanned += 1;
      }
      if (s.watch[p.pool] || s.traded.includes(p.mint)) continue;
      const verdict = scoutIntake(p, s.config);
      if (verdict.status === 'reject') {
        if (isNew) s.stats.dropped.scout += 1;
        continue;
      }
      this.addToWatch(p);
      added += 1;
    }
    this.note('scout', `新掃描 ${scanned} 檔股票，${added} 檔進入觀察`);
  }

  markSeen(mint) {
    const key = String(mint);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.state.seen.push(key);
    if (this.state.seen.length > MAX_SEEN) this.seen.delete(this.state.seen.shift());
    return true;
  }

  addToWatch(p) {
    const s = this.state;
    s.stats.watched += 1;
    s.watch[p.pool] = {
      ...p, peakLiquidityUsd: p.liquidityUsd, updatedAt: this.clock(),
      verdicts: {}, passed: [], report: null, reportAt: 0,
    };
    const all = Object.values(s.watch);
    if (all.length > MAX_WATCH) {
      const oldest = all.reduce((a, b) => (a.createdAt < b.createdAt ? a : b));
      this.drop(oldest, 'scout');
    }
  }

  drop(c, agent, reason = '') {
    this.state.stats.dropped[agent] += 1;
    delete this.state.watch[c.pool];
    this.settlePending(c, reason || '已從觀察名單移除');
  }

  // --- decisions ---------------------------------------------------------

  async evaluate() {
    const s = this.state;
    const addresses = Object.keys(s.watch);
    for (let i = 0; i < addresses.length; i += BATCH) {
      const pools = await this.request('yahoo', () => this.market.pools(addresses.slice(i, i + BATCH)));
      if (!pools) break;
      s.lastScanOkAt = this.clock();
      for (const p of pools) {
        const c = s.watch[p.pool];
        if (!c) continue;
        Object.assign(c, p, {
          updatedAt: this.clock(),
          peakLiquidityUsd: Math.max(c.peakLiquidityUsd, p.liquidityUsd),
        });
      }
    }

    const budget = { reports: MAX_REPORTS_PER_ROUND };
    const ready = [];
    const byLiquidity = Object.values(s.watch).sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    for (const c of byLiquidity) {
      if (this.clock() - c.updatedAt > REPORT_TTL_MS) {
        this.drop(c, 'scout', '報價過期，移出觀察');
        continue;
      }
      if (await this.review(c, budget)) ready.push(c);
    }
    for (const c of ready) await this.approve(c);
  }

  /** Runs every agent before risk; true when they all pass. */
  async review(c, budget) {
    const cfg = this.state.config;
    c.verdicts = {};
    if (!this.judge(c, 'scout', scout(c, cfg))) return false;
    if (!this.judge(c, 'hype', hype(c, cfg))) return false;
    if (!this.judge(c, 'rug', rug(c, cfg))) return false;
    if (!this.judge(c, 'whale', whale(c, cfg))) return false;
    this.recordOpportunity(c);
    return true;
  }

  judge(c, agent, verdict) {
    c.verdicts[agent] = verdict;
    const s = this.state;
    if (verdict.status === 'pass') {
      if (!c.passed.includes(agent)) {
        c.passed.push(agent);
        s.stats.passed[agent] += 1;
        if (agent !== 'scout') this.note(agent, `${c.symbol} 通過：${verdict.reason}`);
      }
      return true;
    }
    if (verdict.status === 'reject') {
      this.log(agent, 'reject', `淘汰 ${c.symbol}：${verdict.reason}`, c.pool);
      this.drop(c, agent, verdict.reason);
    } else if (agent !== 'scout') {
      this.note(agent, `${c.symbol}：${verdict.reason}`);
    }
    return false;
  }

  async approve(c) {
    const s = this.state;
    if (!s.running) return;
    if (s.order) {
      this.judge(c, 'risk', { status: 'wait', reason: '等待另一筆買單成交' });
      return;
    }
    const now = this.clock();
    const cooldownLeftMin = s.lastLossAt ? s.config.cooldownMin - (now - s.lastLossAt) / 60000 : 0;
    const ctx = {
      alreadyTraded: s.traded.includes(c.mint),
      openPositions: s.positions.length,
      dayLossPct: Math.max(0, (1 - s.equity / s.day.startEquity) * 100),
      cooldownLeftMin,
      sizeUsd: Math.min(s.cash, s.equity * (s.config.positionPct / 100)),
      impactPct: 0,
      marketOpen: Boolean(s.session?.open) && !s.session?.flatten,
    };
    const early = risk(ctx, s.config);
    if (early.status !== 'pass') {
      this.judge(c, 'risk', early);
      this.markMissed(c, early.reason);
      return;
    }

    const quotes = await this.request('yahoo', () => this.market.quotes([c.pool]));
    if (!s.running) return;
    const quote = quotes?.find((q) => q.pool === c.pool);
    const problem = this.quoteProblem(quote, c.priceUsd);
    if (problem) {
      this.judge(c, 'risk', { status: 'wait', reason: problem });
      return;
    }
    ctx.impactPct = simulateBuy(ctx.sizeUsd, quote, s.config)?.impactPct ?? 100;
    const late = risk(ctx, s.config);
    if (!this.judge(c, 'risk', late)) {
      this.markMissed(c, late.reason);
      return;
    }

    s.order = {
      pool: c.pool, mint: c.mint, symbol: c.symbol, dex: c.dex,
      sizeUsd: ctx.sizeUsd, decisionPrice: quote.priceUsd, quoteKey: quoteKey(quote), at: this.clock(),
    };
    this.markBought(c);
    this.log('risk', 'info', `核准買入 ${c.symbol}，等待下一筆報價成交`, c.pool);
  }

  quoteProblem(quote, referencePrice) {
    if (!quote) return '還沒有這檔股票的報價';
    if (depthUsd(quote) < this.state.config.minDollarVolumeUsd * 0.5) return '成交金額不足，暫不成交';
    if (Math.abs(quote.priceUsd / referencePrice - 1) > MAX_FILL_DRIFT) return '價格變動太快';
    return null;
  }

  // --- execution ---------------------------------------------------------

  /**
   * Orders fill at the first new quote after the decision, never at the price
   * that triggered them. That lag is what a live bot would also suffer.
   */
  async managePositions() {
    const s = this.state;
    // scan() may place an order while the request is in flight; that one waits for the next quote.
    const { order } = s;
    const followPools = s.opportunities.filter((o) => !o.follow?.done).map((o) => o.pool);
    const pools = [...new Set([...s.positions.map((p) => p.pool), ...(order ? [order.pool] : []), ...followPools])];
    if (!pools.length) return;
    const quotes = await this.fetchQuotes(pools);
    if (!quotes) {
      if (order && s.order === order && this.clock() - order.at > ORDER_TTL_MS) this.cancelOrder('等不到報價');
      return;
    }
    const byPool = new Map(quotes.map((q) => [q.pool, q]));
    for (const p of [...s.positions]) this.managePosition(p, byPool.get(p.pool));
    if (order && s.order === order) this.fillBuy(byPool.get(order.pool));
    this.followOpportunities(byPool);
  }

  /** Keep quote batches small so a long watchlist cannot stall a stop. */
  async fetchQuotes(pools) {
    const quotes = [];
    for (let i = 0; i < pools.length; i += QUOTE_BATCH) {
      const batch = await this.request('yahoo', () => this.market.quotes(pools.slice(i, i + QUOTE_BATCH)));
      if (!batch) return null;
      quotes.push(...batch);
    }
    return quotes;
  }

  isRepeat(quote, order) {
    return quoteKey(quote) === order.quoteKey && this.clock() - order.at < QUOTE_CACHE_MS;
  }

  cancelOrder(reason) {
    const { order } = this.state;
    this.log('risk', 'info', `取消買入 ${order.symbol}：${reason}`, order.pool);
    const opp = this.state.opportunities.find((o) => o.mint === order.mint);
    if (opp && opp.outcome === 'bought' && !this.state.positions.some((p) => p.mint === order.mint)) {
      opp.outcome = 'missed';
      opp.missReason = reason;
    }
    this.state.order = null;
  }

  fillBuy(quote) {
    const s = this.state;
    const { order } = s;
    if (quote && this.isRepeat(quote, order)) return;
    const problem = this.quoteProblem(quote, order.decisionPrice);
    if (problem) {
      this.cancelOrder(problem);
      return;
    }
    const size = Math.min(order.sizeUsd, s.cash);
    const fill = simulateBuy(size, quote, s.config);
    if (!fill) {
      this.cancelOrder('資金不足以支付手續費');
      return;
    }
    const now = this.clock();
    s.cash -= size;
    s.stats.feesUsd += fill.feesUsd;
    s.stats.slippageUsd += fill.slippageUsd;
    s.traded.push(order.mint);
    if (s.traded.length > MAX_TRADES) s.traded.shift();
    s.positions.push({
      pool: order.pool, mint: order.mint, symbol: order.symbol, dex: order.dex,
      openedAt: now, tokens: fill.tokens, entryPrice: fill.price, spentUsd: size, receivedUsd: 0,
      feesUsd: fill.feesUsd, entryLiquidityUsd: quote.liquidityUsd, peakPrice: quote.priceUsd,
      quote, valueUsd: simulateSell(fill.tokens, quote, s.config).receivedUsd,
      tookProfit: false, pending: null, suspectPrice: 0, missingSince: 0, prices: [{ t: now, v: quote.priceUsd }],
    });
    s.order = null;
    delete s.watch[order.pool];
    this.log('risk', 'buy', `買入 ${order.symbol} $${size.toFixed(2)}，滑價 ${fill.impactPct.toFixed(2)}%`, order.pool);
  }

  managePosition(p, quote) {
    const s = this.state;
    const now = this.clock();
    if (!quote || !(quote.priceUsd > 0)) {
      p.missingSince ||= now;
      if (now - p.missingSince >= WRITE_OFF_MS) {
        if (p.quote?.priceUsd > 0) {
          this.fillSell(p, { fraction: 1, kind: 'writeoff', reason: '報價消失超過 10 分鐘，以最後可得價格平倉' }, p.quote);
        } else {
          this.closePosition(p, 'writeoff', '報價消失超過 10 分鐘，以歸零計算');
        }
      }
      return;
    }
    p.missingSince = 0;

    // A lone spike is usually a bad tick; act on it only once a second quote agrees.
    const last = p.quote.priceUsd;
    if (quote.priceUsd > last * 3) {
      const confirmed = p.suspectPrice && Math.abs(quote.priceUsd / p.suspectPrice - 1) < 0.5;
      if (!confirmed) {
        p.suspectPrice = quote.priceUsd;
        return;
      }
    }
    p.suspectPrice = 0;
    p.quote = quote;
    p.peakPrice = Math.max(p.peakPrice, quote.priceUsd);
    p.prices.push({ t: now, v: quote.priceUsd });
    if (p.prices.length > 500) p.prices = p.prices.filter((_, i) => i % 2 === 0 || i === p.prices.length - 1);

    if (p.pending) {
      if (this.isRepeat(quote, p.pending)) return;
      this.fillSell(p, p.pending, quote);
      if (!s.positions.includes(p)) return;
    }
    p.valueUsd = simulateSell(p.tokens, quote, s.config).receivedUsd;

    const signal = exit(p, quote, s.config, now, s.session);
    if (signal) {
      p.pending = { ...signal, quoteKey: quoteKey(quote), at: now };
      this.note('exit', `${p.symbol}：${signal.reason}`);
    } else {
      this.note('exit', `${p.symbol} 目前 ${((quote.priceUsd / p.entryPrice - 1) * 100).toFixed(1)}%`);
    }
  }

  fillSell(p, signal, quote) {
    const s = this.state;
    const tokens = p.tokens * signal.fraction;
    const fill = simulateSell(tokens, quote, s.config);
    p.pending = null;
    p.tokens -= tokens;
    p.receivedUsd += fill.receivedUsd;
    p.feesUsd += fill.feesUsd;
    s.cash += fill.receivedUsd;
    s.stats.feesUsd += fill.feesUsd;
    s.stats.slippageUsd += fill.slippageUsd;
    if (signal.fraction < 1) {
      p.tookProfit = true;
      p.peakPrice = quote.priceUsd;
      this.log('exit', 'sell', `賣出一半 ${p.symbol}，收回 $${fill.receivedUsd.toFixed(2)}`, p.pool);
      return;
    }
    this.closePosition(p, signal.kind, signal.reason);
  }

  closePosition(p, kind, reason) {
    const s = this.state;
    const now = this.clock();
    const pnlUsd = p.receivedUsd - p.spentUsd;
    s.positions = s.positions.filter((x) => x !== p);
    s.trades.push({
      pool: p.pool, mint: p.mint, symbol: p.symbol, openedAt: p.openedAt, closedAt: now,
      spentUsd: p.spentUsd, receivedUsd: p.receivedUsd, feesUsd: p.feesUsd,
      pnlUsd, pnlPct: (pnlUsd / p.spentUsd) * 100, kind, reason,
    });
    if (s.trades.length > MAX_TRADES) s.trades.shift();
    if (pnlUsd < 0) s.lastLossAt = now;
    this.log('exit', pnlUsd >= 0 ? 'win' : 'loss', `平倉 ${p.symbol} ${signed(pnlUsd)}：${reason}`, p.pool);
  }

  // --- bookkeeping -------------------------------------------------------

  /** Open positions are valued at what selling right now would return. */
  markEquity() {
    const s = this.state;
    const now = this.clock();
    s.equity = s.cash + s.positions.reduce((sum, p) => sum + p.valueUsd, 0);
    s.peakEquity = Math.max(s.peakEquity, s.equity);
    s.maxDrawdownPct = Math.max(s.maxDrawdownPct, (1 - s.equity / s.peakEquity) * 100);
    const curve = s.equityCurve;
    if (now - curve[curve.length - 1].t >= EQUITY_MS) {
      curve.push({ t: now, v: s.equity });
      if (curve.length > MAX_EQUITY_POINTS) {
        s.equityCurve = curve.filter((_, i) => i % 2 === 0 || i === curve.length - 1);
      }
    }
  }

  rollDay(now) {
    const key = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(now));
    if (this.state.day.key !== key) {
      this.state.day = { key, startEquity: this.state.equity };
      this.state.traded = [];
    }
  }

  note(agent, text) {
    this.state.notes[agent] = { t: this.clock(), text };
  }

  log(agent, level, text, pool = '') {
    this.state.log.push({ t: this.clock(), agent, level, text, pool });
    if (this.state.log.length > MAX_LOG) this.state.log.shift();
    this.note(agent, text);
  }

  // --- opportunities -----------------------------------------------------

  findOpportunity(mint) {
    return this.state.opportunities.find((o) => o.mint === mint);
  }

  recordOpportunity(c) {
    const s = this.state;
    if (this.findOpportunity(c.mint)) return;
    const now = this.clock();
    const sizeUsd = Math.min(s.cash, s.equity * (s.config.positionPct / 100));
    s.opportunities.push({
      mint: c.mint, pool: c.pool, symbol: c.symbol, dex: c.dex,
      foundAt: now, liquidityUsd: c.liquidityUsd, priceUsd: c.priceUsd, sizeUsd,
      reasons: {
        scout: c.verdicts.scout?.reason ?? '',
        hype: c.verdicts.hype?.reason ?? '',
        rug: c.verdicts.rug?.reason ?? '',
        whale: c.verdicts.whale?.reason ?? '',
      },
      outcome: 'pending',
      missReason: '',
      follow: {
        until: now + s.config.maxHoldMin * 60_000,
        highPrice: c.priceUsd, lowPrice: c.priceUsd, lastPrice: c.priceUsd,
        missingSince: 0, done: false, tokens: 0, spentUsd: 0, entryPrice: 0,
        pnlUsd: null, pnlPct: null, note: '追蹤中',
      },
    });
    if (s.opportunities.length > MAX_OPPORTUNITIES) s.opportunities.shift();
    this.log('risk', 'info', `發現機會 ${c.symbol}`, c.pool);
  }

  markBought(c) {
    const opp = this.findOpportunity(c.mint);
    if (!opp) return;
    opp.outcome = 'bought';
    opp.missReason = '';
  }

  markMissed(c, reason) {
    if (!isCapacityMiss(reason)) return;
    const opp = this.findOpportunity(c.mint);
    if (!opp || opp.outcome === 'bought') return;
    opp.outcome = 'missed';
    opp.missReason = reason;
  }

  settlePending(c, reason) {
    const opp = this.findOpportunity(c.mint);
    if (!opp || opp.outcome !== 'pending') return;
    opp.outcome = 'missed';
    opp.missReason = reason;
  }

  followOpportunities(byPool) {
    for (const opp of this.state.opportunities) {
      if (!opp.follow || opp.follow.done) continue;
      this.followOpportunity(opp, byPool.get(opp.pool));
    }
  }

  followOpportunity(opp, quote) {
    const follow = opp.follow;
    const now = this.clock();
    const cfg = this.state.config;
    if (!quote || !(quote.priceUsd > 0)) {
      follow.missingSince ||= now;
      if (now - follow.missingSince >= WRITE_OFF_MS) this.closeFollow(opp, true);
      return;
    }
    follow.missingSince = 0;
    follow.lastPrice = quote.priceUsd;
    follow.highPrice = Math.max(follow.highPrice, quote.priceUsd);
    follow.lowPrice = Math.min(follow.lowPrice || quote.priceUsd, quote.priceUsd);

    if (!(follow.tokens > 0)) {
      const fill = simulateBuy(opp.sizeUsd, quote, cfg);
      if (fill) {
        follow.tokens = fill.tokens;
        follow.spentUsd = opp.sizeUsd;
        follow.entryPrice = fill.price;
      }
    }
    this.markFollowPnl(opp, quote);
    if (now >= follow.until) this.closeFollow(opp, false);
  }

  markFollowPnl(opp, quote) {
    const follow = opp.follow;
    if (!(follow.tokens > 0) || !(follow.spentUsd > 0)) return;
    const sold = simulateSell(follow.tokens, quote, this.state.config);
    follow.pnlUsd = sold.receivedUsd - follow.spentUsd;
    follow.pnlPct = (follow.pnlUsd / follow.spentUsd) * 100;
  }

  closeFollow(opp, writeOff) {
    const follow = opp.follow;
    follow.done = true;
    if (writeOff) {
      const spent = follow.spentUsd || opp.sizeUsd;
      follow.spentUsd = spent;
      follow.pnlUsd = -spent;
      follow.pnlPct = -100;
      follow.note = '報價消失超過 10 分鐘，以歸零計算';
      return;
    }
    follow.note = '追蹤結束';
  }
}

export { FUNNEL };
