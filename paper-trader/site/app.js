import { connect } from './client.js';
import { h, lineChart, renderInto } from './dom.js';
import { AGENTS } from './engine/agents.js';
import { DEFAULT_CONFIG, PRESETS, sanitizeConfig } from './engine/config.js';
import { FUNNEL } from './engine/engine.js';

const $ = (id) => document.getElementById(id);
const AGENT_NAMES = Object.fromEntries(AGENTS.map((a) => [a.id, a.name]));

let state = null;
let client = null;

// --- formatting ----------------------------------------------------------

const money = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signedMoney = (n) => `${n < 0 ? '-' : '+'}${money(Math.abs(n))}`;
const signedPct = (n) => `${n < 0 ? '-' : '+'}${Math.abs(n).toFixed(1)}%`;
const compact = (n) => `$${Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n)}`;
const price = (n) => `$${n >= 1 ? n.toFixed(3) : smallPrice(n)}`;
const tone = (n) => (Math.abs(n) < 0.005 ? '' : n > 0 ? 'up' : 'down');
const clockTime = (t) => new Date(t).toLocaleTimeString('zh-TW', { hour12: false });
const dayTime = (t) => new Date(t).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

function smallPrice(n) {
  if (n <= 0) return '0';
  const decimals = Math.min(14, Math.max(4, 3 - Math.floor(Math.log10(n))));
  return n.toFixed(decimals);
}

function duration(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 60) return `${min} 分`;
  return `${Math.floor(min / 60)} 時 ${min % 60} 分`;
}

function tokenLink(item) {
  const symbol = item.symbol || item.pool;
  const label = h('span', { class: 'sym', title: item.name || symbol }, symbol);
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol)) return label;
  return h('span', { class: 'sym-links' },
    h('a', { href: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`, target: '_blank', rel: 'noopener noreferrer' }, label),
    h('button', { type: 'button', class: 'linkish', onclick: () => window.openResearch?.(symbol) }, '研究'));
}

// --- sections ------------------------------------------------------------

function sourceSummary(s) {
  const names = { yahoo: 'Yahoo Finance' };
  const bad = Object.entries(names).filter(([id]) => s.health[id] && !s.health[id].ok).map(([, name]) => name);
  return bad.length ? `資料來源異常：${bad.join('、')}` : '資料來源正常';
}

function renderHeader(s) {
  const holding = s.positions.length > 0;
  const button = $('toggle');
  button.disabled = false;
  button.textContent = s.running ? '停止進場' : '開始';
  const status = $('status');
  status.classList.toggle('live', s.running || holding);
  const where = client?.mode === 'browser' ? '，請保持分頁開啟' : '';
  status.textContent = s.running ? `掃描中${where}` : holding ? `只管理持倉${where}` : '未執行';

  const now = s.lastStepAt || Date.now();
  const parts = [];
  if (s.running && s.runStartedAt) parts.push(`已連續執行 ${duration(now - s.runStartedAt)}`);
  parts.push(s.lastScanOkAt ? `上次成功掃描 ${clockTime(s.lastScanOkAt)}` : '尚未完成掃描');
  parts.push(s.session?.label ? `美股${s.session.label}` : '美股時段未知');
  parts.push(sourceSummary(s));
  $('run-meta').textContent = parts.join('　');
}

function renderEquity(s) {
  const pnl = s.equity - s.startingCash;
  $('equity').textContent = money(s.equity);
  const delta = $('pnl');
  delta.className = `delta ${tone(pnl)}`;
  delta.textContent = `${signedMoney(pnl)}（${signedPct((pnl / s.startingCash) * 100)}）`;
  const idle = `起始 ${money(s.startingCash)}，${dayTime(s.startedAt)} 開始`;
  const readout = $('chart-readout');
  const points = [...s.equityCurve, { t: Math.max(s.lastStepAt, s.startedAt), v: s.equity }];
  renderInto($('equity-chart'), points, () => {
    readout.textContent = idle;
    return lineChart(points, {
      base: s.startingCash,
      format: money,
      onHover: (p) => { readout.textContent = p ? `${dayTime(p.t)}　${money(p.v)}` : idle; },
    });
  });
}

function renderStats(s) {
  const wins = s.trades.filter((t) => t.pnlUsd > 0);
  const losses = s.trades.filter((t) => t.pnlUsd <= 0);
  const sum = (list) => list.reduce((a, t) => a + t.pnlUsd, 0);
  const average = (list) => (list.length ? signedMoney(sum(list) / list.length) : '–');
  const today = new Date(s.lastStepAt || Date.now()).toDateString();
  const opportunities = s.opportunities ?? [];
  const todayOps = opportunities.filter((o) => new Date(o.foundAt).toDateString() === today);
  const missed = todayOps.filter((o) => o.outcome === 'missed');
  const bought = opportunities.filter((o) => o.outcome === 'bought' && o.follow?.pnlUsd != null);
  const boughtPnl = bought.reduce((sum, o) => sum + o.follow.pnlUsd, 0);
  const rows = [
    ['可用現金', money(s.cash)],
    ['完成交易', `${s.trades.length} 筆`],
    ['勝率', s.trades.length ? `${Math.round((wins.length / s.trades.length) * 100)}%` : '–'],
    ['平均獲利', average(wins), 'up'],
    ['平均虧損', average(losses), 'down'],
    ['最大回落', `${s.maxDrawdownPct.toFixed(1)}%`],
    ['手續費', money(s.stats.feesUsd)],
    ['滑價成本', money(s.stats.slippageUsd)],
    ['今日機會', `${todayOps.length} 筆`],
    ['今日錯過', `${missed.length} 筆`],
    ['已買入追蹤損益', bought.length ? signedMoney(boughtPnl) : '–', bought.length ? tone(boughtPnl) : ''],
  ];
  renderInto($('stats'), rows, () => rows.map(([label, value, cls]) => (
    h('div', {}, h('dt', {}, label), h('dd', { class: value === '–' ? '' : cls }, value))
  )));
}

function renderAgents(s) {
  $('scanned').textContent = `已掃描 ${s.stats.scanned.toLocaleString()} 檔股票`;
  const bought = s.positions.length + s.trades.length;
  const order = [...FUNNEL, 'exit'];
  const data = order.map((id) => ({
    ...AGENTS.find((a) => a.id === id),
    count: id === 'exit' ? s.trades.length : s.stats.passed[id],
    unit: id === 'exit' ? '筆平倉' : '個通過',
    total: id === 'exit' ? bought : s.stats.watched,
    note: s.notes[id]?.text ?? '尚無動作',
  }));
  renderInto($('agents'), data, () => data.map((a) => {
    const width = a.total ? Math.min(100, (a.count / a.total) * 100) : 0;
    return h('li', { class: 'agent' },
      h('span', { class: 'name' }, a.name),
      h('span', { class: 'job' }, a.job),
      h('span', { class: 'count' }, a.count.toLocaleString(), ' ', h('small', {}, a.unit)),
      h('span', { class: 'bar' }, h('i', { style: `width:${width}%` })),
      h('span', { class: 'note' }, a.note));
  }));
}

function renderPositions(s) {
  const data = s.positions.length ? s.positions : [s.order, s.running, s.stats.scanned > 0];
  renderInto($('positions'), data, () => {
    if (!s.positions.length) {
      const text = s.order ? `已核准買入 ${s.order.symbol}，等待下一筆報價成交。`
        : s.running ? '目前空手。沒有可交易時段時不會進場；時段開著時要等漲幅與成交量同時達標。'
          : '按「開始」後，系統會掃描美股漲幅與成交量，通過所有關卡才會用虛擬資金買入。';
      return h('p', { class: 'empty' }, text);
    }
    return s.positions.map((p) => holding(p, s.config));
  });
}

function holding(p, cfg) {
  const pnl = p.receivedUsd + p.valueUsd - p.spentUsd;
  const current = p.quote.priceUsd;
  const trail = p.peakPrice * (1 - cfg.trailingPct / 100);
  const levels = [
    ['成本價', price(p.entryPrice)],
    ['現價', price(current)],
    p.tookProfit ? ['移動停利', price(trail)] : ['停損價', price(p.entryPrice * (1 - cfg.stopLossPct / 100))],
    p.tookProfit ? ['已收回', money(p.receivedUsd)] : ['停利價', price(p.entryPrice * (1 + cfg.takeProfitPct / 100))],
    ['投入', money(p.spentUsd)],
    ['現在可賣', money(p.valueUsd)],
    ['成交金額', compact(p.quote.liquidityUsd)],
    ['已持有', duration((state?.lastStepAt ?? p.openedAt) - p.openedAt)],
  ];
  return h('div', { class: 'holding' },
    h('div', { class: 'holding-head' },
      h('strong', {}, tokenLink(p)),
      h('strong', { class: tone(pnl) }, `${signedMoney(pnl)}（${signedPct((pnl / p.spentUsd) * 100)}）`)),
    h('div', { class: 'chart small' }, lineChart(p.prices, { base: p.entryPrice, format: price })),
    p.missingSince ? h('p', { class: 'down' }, '暫時查不到這檔股票的報價') : null,
    h('dl', { class: 'levels' }, levels.map(([k, v]) => h('div', {}, h('dt', {}, k), h('dd', {}, v)))));
}

function renderWatch(s) {
  const rows = Object.values(s.watch).map((c) => {
    const stuck = FUNNEL.find((id) => c.verdicts[id] && c.verdicts[id].status !== 'pass');
    return {
      pool: c.pool, symbol: c.symbol, name: c.name, liquidity: c.liquidityUsd, change: c.changePct ?? c.change5m,
      relVol: c.relVol ?? 0,
      gates: FUNNEL.map((id) => c.verdicts[id]?.status ?? ''),
      stuck: stuck ? `${AGENT_NAMES[stuck]}：${c.verdicts[stuck].reason}` : '等待檢查',
    };
  }).sort((a, b) => b.gates.filter((g) => g === 'pass').length - a.gates.filter((g) => g === 'pass').length
    || b.liquidity - a.liquidity);
  $('watch-count').textContent = rows.length ? `${rows.length} 個` : '';
  renderInto($('watch'), rows, () => (rows.length ? rows.map((r) => h('tr', {},
    h('td', {}, tokenLink(r)),
    h('td', { class: 'n' }, compact(r.liquidity)),
    h('td', { class: `n ${tone(r.change)}` }, signedPct(r.change)),
    h('td', { class: 'n' }, `${(r.relVol || 0).toFixed(1)}x`),
    h('td', {}, h('span', { class: 'gates', role: 'img', 'aria-label': `通過 ${r.gates.filter((g) => g === 'pass').length} 關，共 5 關` },
      r.gates.map((g, i) => h('i', { class: g, title: AGENT_NAMES[FUNNEL[i]] })))),
    h('td', { class: 'wrap muted' }, r.stuck)))
    : h('tr', {}, h('td', { colspan: 6, class: 'wrap' }, h('p', { class: 'empty' }, s.running ? '正在等第一批符合條件的股票。沒有可交易時段時名單會是空的。' : '開始後會列出值得觀察的美股。')))));
}

function outcomeLabel(outcome) {
  if (outcome === 'bought') return '已模擬買入';
  if (outcome === 'missed') return '錯過';
  return '等待風控';
}

function renderOpportunities(s) {
  const rows = [...(s.opportunities ?? [])].reverse().slice(0, 200);
  $('opportunity-count').textContent = rows.length ? `${rows.length} 筆` : '';
  renderInto($('opportunities'), rows, () => (rows.length ? rows.map((o) => {
    const pnl = o.follow?.pnlUsd;
    const pnlText = pnl == null ? (o.follow?.note ?? '追蹤中') : `${signedMoney(pnl)}（${signedPct(o.follow.pnlPct)}）`;
    const reason = o.outcome === 'missed' ? (o.missReason || '未進場')
      : o.outcome === 'bought' ? (o.reasons?.whale || '通過關卡')
        : '等待風控決定';
    return h('tr', {},
      h('td', {}, dayTime(o.foundAt)),
      h('td', {}, tokenLink(o)),
      h('td', {}, outcomeLabel(o.outcome)),
      h('td', { class: 'wrap muted' }, reason),
      h('td', { class: `n ${pnl == null ? 'muted' : tone(pnl)}` }, pnlText));
  }) : h('tr', {}, h('td', { colspan: 5, class: 'wrap' }, h('p', { class: 'empty' }, s.running ? '通過前四關的股票會記在這裡，並追蹤後續走勢。' : '開始後會把找到的機會記在這裡。')))));
}

function renderTrades(s) {
  const rows = [...s.trades].reverse().slice(0, 200);
  renderInto($('trades'), rows, () => (rows.length ? rows.map((t) => h('tr', {},
    h('td', {}, tokenLink(t)),
    h('td', {}, dayTime(t.closedAt)),
    h('td', { class: 'n' }, duration(t.closedAt - t.openedAt)),
    h('td', { class: `n ${tone(t.pnlUsd)}` }, `${signedMoney(t.pnlUsd)}（${signedPct(t.pnlPct)}）`),
    h('td', { class: 'wrap muted' }, t.reason)))
    : h('tr', {}, h('td', { colspan: 5, class: 'wrap' }, h('p', { class: 'empty' }, '還沒有完成的交易。')))));
}

function renderLog(s) {
  const rows = [...s.log].reverse().slice(0, 120);
  renderInto($('log'), rows, () => (rows.length ? rows.map((l) => h('li', { class: l.level },
    h('time', {}, clockTime(l.t)),
    h('span', { class: 'who' }, AGENT_NAMES[l.agent] ?? ''),
    h('span', { class: 'txt' }, l.text)))
    : h('li', {}, h('p', { class: 'empty' }, '每次淘汰、買入、賣出都會記在這裡。'))));
}

function renderSources(s) {
  const names = { yahoo: 'Yahoo Finance' };
  const parts = Object.entries(names).map(([id, name]) => {
    const source = s.health[id];
    const text = !source ? '尚未使用' : source.ok ? '正常' : `異常（${source.error}）`;
    return { name, text, bad: Boolean(source && !source.ok) };
  });
  renderInto($('sources'), parts, () => ['資料來源　', ...parts.flatMap((p, i) => [
    i ? '、' : '', `${p.name} `, h('b', { class: p.bad ? 'down' : '' }, p.text)])]);
}

function render(next) {
  state = next;
  renderHeader(next);
  renderEquity(next);
  renderStats(next);
  renderAgents(next);
  renderPositions(next);
  renderWatch(next);
  renderOpportunities(next);
  renderTrades(next);
  renderLog(next);
  renderSources(next);
}

// --- settings ------------------------------------------------------------

const PRESET_LABELS = {
  strict: ['嚴格', '只看大型股、漲幅與量能都明顯放大的標的，交易次數會很少。'],
  standard: ['標準', '股價 5 美元以上、市值 20 億美元以上，並要求漲幅與相對成交量同時達標。'],
  loose: ['寬鬆', '門檻較低，機會較多，也比較容易追到一日行情的尾段。'],
};

const FIELD_GROUPS = [
  ['資金', [
    ['startingCashUsd', '起始資金（清除紀錄後生效）', 'USD'], ['positionPct', '每筆投入', '%'],
    ['maxPositions', '同時持倉上限', '個'], ['maxDailyLossPct', '單日虧損上限', '%'],
    ['cooldownMin', '虧損後暫停', '分'],
  ]],
  ['出場', [
    ['stopLossPct', '停損', '%'], ['takeProfitPct', '漲多少先賣一半', '%'],
    ['trailingPct', '剩餘部位回落多少出清', '%'], ['maxHoldMin', '最長持有', '分'],
  ]],
  ['篩選', [
    ['minPriceUsd', '最低股價', 'USD'], ['minMarketCapUsd', '最低市值', 'USD'],
    ['minDollarVolumeUsd', '最低成交金額', 'USD'], ['minChangePct', '最低漲幅', '%'],
    ['maxChangePct', '最高漲幅', '%'], ['minRelVol', '最低相對成交量', '倍'],
  ]],
  ['成本', [
    ['slippagePct', '每次滑價', '%'], ['poolFeePct', '佣金比例', '%'], ['networkFeeUsd', '每筆固定費用', 'USD'],
  ]],
];

const dialog = $('settings');
const inputs = {};

$('fields').append(...FIELD_GROUPS.map(([title, fields]) => h('fieldset', {},
  h('legend', {}, title),
  h('div', { class: 'grid' }, fields.map(([key, label, unit]) => {
    inputs[key] = h('input', { type: 'number', step: 'any', min: 0, required: true, name: key, oninput: showPreset });
    return h('label', { class: 'field' }, h('span', {}, label), h('span', { class: 'input' }, inputs[key], unit));
  })))));

$('presets').append(...Object.entries(PRESET_LABELS).map(([id, [label]]) => h('button', {
  type: 'button', 'data-preset': id,
  onclick: () => {
    fillInputs(PRESETS[id]);
    showPreset();
  },
}, label)));

function fillInputs(values) {
  for (const [key, value] of Object.entries(values)) if (inputs[key]) inputs[key].value = value;
}

const readInputs = () => Object.fromEntries(Object.entries(inputs).map(([key, el]) => [key, el.value]));

function showPreset() {
  const { preset } = sanitizeConfig(readInputs(), state?.config ?? DEFAULT_CONFIG);
  for (const b of $('presets').children) b.setAttribute('aria-pressed', String(b.dataset.preset === preset));
  $('preset-help').textContent = PRESET_LABELS[preset]?.[1] ?? '使用自訂的篩選條件。';
}

$('settings-open').addEventListener('click', () => {
  fillInputs(state?.config ?? DEFAULT_CONFIG);
  showPreset();
  dialog.showModal();
});
$('settings-cancel').addEventListener('click', () => dialog.close());
$('settings-form').addEventListener('submit', () => client?.command({ type: 'config', config: readInputs() }));
$('reset').addEventListener('click', async () => {
  if (!$('settings-form').reportValidity()) return;
  if (!window.confirm('要清除所有交易紀錄，用目前的設定重新開始嗎？')) return;
  await client?.command({ type: 'config', config: readInputs() });
  await client?.command({ type: 'reset' });
  dialog.close();
});
$('toggle').addEventListener('click', () => client?.command({ type: state?.running ? 'pause' : 'start' }));

// --- start ---------------------------------------------------------------

function problem(text) {
  $('banner').hidden = !text;
  $('banner').textContent = text;
}

client = await connect({ onState: render, onProblem: problem });
if (client.mode === 'blocked') {
  $('toggle').textContent = '已在別處執行';
  $('settings-open').disabled = true;
} else if (state) {
  renderHeader(state);
}
