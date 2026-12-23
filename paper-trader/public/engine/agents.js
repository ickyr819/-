/**
 * Each agent is a pure rule set. A verdict is one of
 *   pass   - this agent is satisfied right now
 *   wait   - not yet; look again on the next refresh
 *   reject - permanent, the token is dropped
 */
export const AGENTS = [
  { id: 'scout', name: '偵察', job: '找出新開的池子' },
  { id: 'rug', name: '防跑路', job: '檢查合約權限與 LP 鎖定' },
  { id: 'whale', name: '大戶', job: '檢查籌碼集中度' },
  { id: 'hype', name: '熱度', job: '分辨真人與機器人刷量' },
  { id: 'risk', name: '風控', job: '最後否決權與部位大小' },
  { id: 'exit', name: '離場', job: '停損、停利、移動停利' },
];

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const QUOTES = new Set([SOL, USDC, USDT]);

const BONDING_CURVES = new Set([
  'pump-fun', 'meteora-dbc', 'raydium-launchlab', 'letsbonk-fun', 'moonshot', 'boop-fun',
]);

export const MAX_CANDIDATE_AGE_MIN = 60;

const pass = (reason) => ({ status: 'pass', reason });
const wait = (reason) => ({ status: 'wait', reason });
const reject = (reason) => ({ status: 'reject', reason });

const usd = (n) => `$${Math.round(n).toLocaleString('en-US')}`;
const pct = (n) => `${n.toFixed(n < 10 ? 1 : 0)}%`;

/** Cheap filter over the raw new-pool feed. */
export function scoutIntake(p, cfg) {
  if (!p.pool || !p.mint) return reject('資料不完整');
  if (QUOTES.has(p.mint) || !QUOTES.has(p.quoteMint)) return reject('不是以 SOL／USDC 計價');
  if (BONDING_CURVES.has(p.dex)) return reject('還在發射曲線，沒有真正的流動池');
  if (p.liquidityUsd < cfg.minLiquidityUsd * 0.5) return reject('流動性太低');
  return pass('進入觀察');
}

export function scout(p, cfg, now, peakLiquidityUsd = 0) {
  const age = (now - p.createdAt) / 60000;
  if (age > MAX_CANDIDATE_AGE_MIN) return reject(`觀察超過 ${MAX_CANDIDATE_AGE_MIN} 分鐘仍未達標`);
  if (p.liquidityUsd < peakLiquidityUsd * 0.35) return reject('流動性被抽走');
  if (p.liquidityUsd < cfg.minLiquidityUsd) return wait(`流動性 ${usd(p.liquidityUsd)}，低於門檻`);
  if (age < cfg.minAgeMin) return wait(`開池 ${Math.max(0, Math.floor(age))} 分鐘，太新`);
  return pass(`流動性 ${usd(p.liquidityUsd)}`);
}

export function hype(p, cfg) {
  const txns = p.buys5m + p.sells5m;
  if (p.traders5m < cfg.minTraders5m) return wait(`5 分鐘只有 ${p.traders5m} 個交易者`);
  if (txns / p.traders5m > 5) return wait(`每人平均 ${(txns / p.traders5m).toFixed(0)} 筆，疑似刷量`);
  if (p.volume5m > p.liquidityUsd * 8) return wait('成交量遠大於流動性，疑似刷量');
  if (p.sellers5m < 3) return wait('幾乎沒人賣出，無法確認賣得掉');
  if (p.buyers5m < p.sellers5m * 1.1) return wait('買盤沒有明顯多於賣盤');
  if (p.change5m < 2) return wait(`5 分鐘漲跌 ${p.change5m.toFixed(1)}%，沒有動能`);
  if (p.change5m > 60) return wait(`5 分鐘已漲 ${pct(p.change5m)}，不追高`);
  return pass(`${p.traders5m} 個交易者，5 分鐘 +${pct(p.change5m)}`);
}

export function rug(report, cfg) {
  if (report.rugged) return reject('已被標記為跑路');
  if (report.mintAuthority) return reject('可以無限增發');
  if (report.freezeAuthority) return reject('可以凍結你的代幣');
  if (report.restricted) return reject('合約帶有轉帳限制');
  if (report.transferFeePct > 0) return reject(`轉帳抽稅 ${pct(report.transferFeePct)}`);
  if (report.lpLockedPct === null) return wait('RugCheck 尚未收錄這個池子');
  if (report.lpLockedPct < cfg.minLpLockedPct) {
    return reject(`LP 只鎖了 ${pct(report.lpLockedPct)}，可隨時抽走`);
  }
  return pass(`LP 鎖定 ${pct(report.lpLockedPct)}`);
}

export function whale(report, cfg) {
  if (report.maxHolderPct > cfg.maxHolderPct) return wait(`最大持有者握有 ${pct(report.maxHolderPct)}`);
  if (report.top10Pct > cfg.maxTop10Pct) return wait(`前十大握有 ${pct(report.top10Pct)}`);
  if (report.totalHolders && report.insiders > report.totalHolders * 0.2) {
    return wait(`${report.insiders} 個疑似關聯錢包`);
  }
  return pass(`前十大 ${pct(report.top10Pct)}`);
}

/**
 * @param ctx {{ openPositions:number, dayLossPct:number, cooldownLeftMin:number,
 *   alreadyTraded:boolean, impactPct:number, sizeUsd:number }}
 */
export function risk(ctx, cfg) {
  if (ctx.alreadyTraded) return reject('這個幣已經交易過');
  if (ctx.dayLossPct >= cfg.maxDailyLossPct) return wait(`今日已虧 ${pct(ctx.dayLossPct)}，停止進場`);
  if (ctx.openPositions >= cfg.maxPositions) return wait('持倉已滿');
  if (ctx.cooldownLeftMin > 0) return wait(`虧損後冷靜 ${Math.ceil(ctx.cooldownLeftMin)} 分鐘`);
  if (ctx.sizeUsd < Math.max(2, cfg.networkFeeUsd * 10)) return wait('剩餘資金太少，手續費不划算');
  if (ctx.impactPct > 2) return wait(`買入會推高價格 ${pct(ctx.impactPct)}`);
  return pass(`核准 $${ctx.sizeUsd.toFixed(2)}`);
}

/** Returns `{ fraction, kind, reason }` when something should be sold, else null. */
export function exit(position, quote, cfg, now) {
  const gainPct = (quote.priceUsd / position.entryPrice - 1) * 100;
  const heldMin = (now - position.openedAt) / 60000;
  if (quote.liquidityUsd < position.entryLiquidityUsd * 0.4) {
    return { fraction: 1, kind: 'drain', reason: '流動性大幅流失，緊急出場' };
  }
  if (gainPct <= -cfg.stopLossPct) {
    return { fraction: 1, kind: 'stop', reason: `觸發停損（${gainPct.toFixed(1)}%）` };
  }
  if (!position.tookProfit && gainPct >= cfg.takeProfitPct) {
    return { fraction: 0.5, kind: 'profit', reason: `漲幅 +${gainPct.toFixed(0)}%，先賣一半` };
  }
  if (position.tookProfit && quote.priceUsd <= position.peakPrice * (1 - cfg.trailingPct / 100)) {
    return { fraction: 1, kind: 'trail', reason: `從高點回落 ${cfg.trailingPct}%，出清剩餘` };
  }
  if (!position.tookProfit && heldMin >= cfg.maxHoldMin) {
    return { fraction: 1, kind: 'time', reason: `持有 ${cfg.maxHoldMin} 分鐘未達停利` };
  }
  return null;
}
