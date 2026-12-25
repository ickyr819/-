/**
 * Each agent is a pure rule set. A verdict is one of
 *   pass   - this agent is satisfied right now
 *   wait   - not yet; look again on the next refresh
 *   reject - permanent, the stock is dropped
 */
export const AGENTS = [
  { id: 'scout', name: '偵察', job: '找出價格與市值達標的美股' },
  { id: 'hype', name: '動能', job: '確認漲幅與相對成交量' },
  { id: 'rug', name: '流動', job: '確認成交金額夠大、賣得掉' },
  { id: 'whale', name: '追價', job: '避免已經暴漲或衝高回落' },
  { id: 'risk', name: '風控', job: '最後否決權與部位大小' },
  { id: 'exit', name: '離場', job: '停損、停利、沒有可交易時段時平倉' },
];

export const MAX_CANDIDATE_AGE_MIN = 240;

const OTC = new Set(['PNK', 'OTC', 'OQX', 'OEM', 'OQB']);

const pass = (reason) => ({ status: 'pass', reason });
const wait = (reason) => ({ status: 'wait', reason });
const reject = (reason) => ({ status: 'reject', reason });

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const pct = (n) => `${n.toFixed(n < 10 ? 1 : 0)}%`;

/** Cheap filter over the raw screener feed. */
export function scoutIntake(p, cfg) {
  if (!p.pool || !p.symbol) return reject('資料不完整');
  if (p.quoteType && p.quoteType !== 'EQUITY') return reject('不是普通股');
  if (OTC.has(p.exchange)) return reject('場外交易股票');
  if (!(p.priceUsd >= cfg.minPriceUsd * 0.8)) return reject('股價太低');
  if (p.marketCapUsd && p.marketCapUsd < cfg.minMarketCapUsd * 0.5) return reject('市值太低');
  return pass('進入觀察');
}

export function scout(p, cfg) {
  if (p.priceUsd < cfg.minPriceUsd) return wait(`股價 ${usd(p.priceUsd)}，低於門檻`);
  if (!p.marketCapUsd) return wait('尚無市值資料');
  if (p.marketCapUsd < cfg.minMarketCapUsd) return wait(`市值 ${usd(p.marketCapUsd)}，低於門檻`);
  return pass(`股價 ${usd(p.priceUsd)}，市值 ${usd(p.marketCapUsd)}`);
}

export function hype(p, cfg) {
  if (p.changePct < cfg.minChangePct) return wait(`今日漲跌 ${p.changePct.toFixed(1)}%，動能不足`);
  if (p.changePct > cfg.maxChangePct) return wait(`今日已漲 ${pct(p.changePct)}，不追高`);
  if (!(p.relVol >= cfg.minRelVol)) return wait(`相對成交量 ${p.relVol.toFixed(1)} 倍，量能不足`);
  return pass(`今日 +${pct(p.changePct)}，量能 ${p.relVol.toFixed(1)} 倍`);
}

export function rug(p, cfg) {
  const dollar = p.liquidityUsd || p.priceUsd * p.volume;
  if (!(dollar >= cfg.minDollarVolumeUsd)) {
    return wait(`成交金額 ${usd(dollar)}，低於門檻`);
  }
  if (p.dayHigh > 0 && p.priceUsd < p.dayHigh * 0.97 && p.changePct > cfg.minChangePct) {
    return wait('已從當日高點回落，先觀察');
  }
  return pass(`成交金額 ${usd(dollar)}`);
}

export function whale(p, cfg) {
  if (p.dayHigh > 0 && p.priceUsd >= p.dayHigh * 0.995 && p.changePct > cfg.maxChangePct * 0.85) {
    return wait('貼近當日高點且漲幅偏大');
  }
  if (p.relVol > 12) return wait(`相對成交量 ${p.relVol.toFixed(1)} 倍，異常放量`);
  return pass('漲幅與量能仍在可追範圍');
}

/**
 * @param ctx {{ openPositions:number, dayLossPct:number, cooldownLeftMin:number,
 *   alreadyTraded:boolean, impactPct:number, sizeUsd:number, marketOpen:boolean }}
 */
export function risk(ctx, cfg) {
  if (ctx.alreadyTraded) return reject('這檔股票今天已經交易過');
  if (!ctx.marketOpen) return wait('美股休市，暫不進場');
  if (ctx.dayLossPct >= cfg.maxDailyLossPct) return wait(`今日已虧 ${pct(ctx.dayLossPct)}，停止進場`);
  if (ctx.openPositions >= cfg.maxPositions) return wait('持倉已滿');
  if (ctx.cooldownLeftMin > 0) return wait(`虧損後冷靜 ${Math.ceil(ctx.cooldownLeftMin)} 分鐘`);
  if (ctx.sizeUsd < Math.max(50, (cfg.networkFeeUsd || 0) * 10)) return wait('剩餘資金太少，手續費不划算');
  if (ctx.impactPct > 1) return wait(`買入滑價 ${pct(ctx.impactPct)}，成本過高`);
  return pass(`核准 $${ctx.sizeUsd.toFixed(2)}`);
}

/** Returns `{ fraction, kind, reason }` when something should be sold, else null. */
export function exit(position, quote, cfg, now, session = {}) {
  const gainPct = (quote.priceUsd / position.entryPrice - 1) * 100;
  const heldMin = (now - position.openedAt) / 60000;
  if (session.flatten) {
    return { fraction: 1, kind: 'close', reason: '已無開著的交易時段，平倉' };
  }
  if (gainPct <= -cfg.stopLossPct) {
    return { fraction: 1, kind: 'stop', reason: `觸發停損（${gainPct.toFixed(1)}%）` };
  }
  if (!position.tookProfit && gainPct >= cfg.takeProfitPct) {
    return { fraction: 0.5, kind: 'profit', reason: `漲幅 +${gainPct.toFixed(1)}%，先賣一半` };
  }
  if (position.tookProfit && quote.priceUsd <= position.peakPrice * (1 - cfg.trailingPct / 100)) {
    return { fraction: 1, kind: 'trail', reason: `從高點回落 ${cfg.trailingPct}%，出清剩餘` };
  }
  if (!position.tookProfit && heldMin >= cfg.maxHoldMin) {
    return { fraction: 1, kind: 'time', reason: `持有 ${cfg.maxHoldMin} 分鐘未達停利` };
  }
  return null;
}
