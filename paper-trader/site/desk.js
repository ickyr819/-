const $ = (id) => document.getElementById(id);
const WATCH_KEY = 'paper.desk.watch.v1';
const PRESETS = {
  台股: [
    { symbol: '2330.TW', name: '台積電' },
    { symbol: '2317.TW', name: '鴻海' },
    { symbol: '2454.TW', name: '聯發科' },
    { symbol: '0050.TW', name: '元大台灣50' },
  ],
  美股: [
    { symbol: 'NVDA', name: '輝達' },
    { symbol: 'AAPL', name: '蘋果' },
    { symbol: 'MSFT', name: '微軟' },
    { symbol: 'TSM', name: '台積電 ADR' },
  ],
};

let market = '台股';
let symbol = '2330.TW';
let range = '1d';
let quote = null;
let loadSeq = 0;

function readWatch() {
  try {
    const saved = JSON.parse(localStorage.getItem(WATCH_KEY) || 'null');
    if (saved?.台股 && saved?.美股) return saved;
  } catch {
    // 自選清單壞掉時改用預設。
  }
  return { 台股: PRESETS.台股.slice(), 美股: PRESETS.美股.slice() };
}

function writeWatch(book) {
  localStorage.setItem(WATCH_KEY, JSON.stringify(book));
}

function fmt(value, digits = 2) {
  if (value == null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-Hant', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function pct(value) {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function tone(value) {
  if (value == null || Math.abs(value) < 0.005) return '';
  return value > 0 ? 'up' : 'down';
}

async function getJson(url) {
  const res = await fetch(url);
  return res.json();
}

function drawChart(series) {
  const canvas = $('desk-chart');
  const ctx = canvas.getContext('2d');
  const width = canvas.clientWidth || 640;
  const height = 280;
  canvas.width = width * devicePixelRatio;
  canvas.height = height * devicePixelRatio;
  ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!series?.length) return;
  const highs = series.map((bar) => bar.h);
  const lows = series.map((bar) => bar.l);
  const max = Math.max(...highs);
  const min = Math.min(...lows);
  const span = max - min || 1;
  const slot = width / series.length;
  const y = (value) => 12 + ((max - value) / span) * (height - 24);
  series.forEach((bar, index) => {
    const x = index * slot + slot / 2;
    const up = bar.c >= bar.o;
    ctx.strokeStyle = up ? '#1f9d6a' : '#d15b45';
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    ctx.moveTo(x, y(bar.h));
    ctx.lineTo(x, y(bar.l));
    ctx.stroke();
    const top = y(Math.max(bar.o, bar.c));
    const bottom = y(Math.min(bar.o, bar.c));
    ctx.fillRect(x - Math.max(1, slot * 0.28), top, Math.max(2, slot * 0.56), Math.max(1, bottom - top));
  });
  ctx.strokeStyle = '#6aa7ff';
  ctx.beginPath();
  series.forEach((bar, index) => {
    if (bar.sma20 == null) return;
    const x = index * slot + slot / 2;
    if (index === 0 || series[index - 1].sma20 == null) ctx.moveTo(x, y(bar.sma20));
    else ctx.lineTo(x, y(bar.sma20));
  });
  ctx.stroke();
}

function renderWatch() {
  const book = readWatch();
  const list = $('desk-watch');
  list.replaceChildren();
  for (const item of book[market]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = item.symbol === symbol ? 'desk-watch-item is-on' : 'desk-watch-item';
    button.textContent = `${item.name} ${item.symbol}`;
    button.addEventListener('click', () => openSymbol(item.symbol));
    list.append(button);
  }
}

function renderQuote(next) {
  quote = next;
  $('desk-name').textContent = next.name;
  $('desk-symbol').textContent = `${next.symbol} · ${next.exchange || ''}`;
  $('desk-price').textContent = fmt(next.price, next.currency === 'TWD' && next.price >= 100 ? 1 : 2);
  $('desk-change').textContent = `${pct(next.changePct)} ${fmt(next.change)}`;
  $('desk-change').className = tone(next.changePct);
  $('desk-tech').textContent = `技術 ${next.techScore}/5 · ${next.techLabel}`;
  const stats = [
    ['RSI 14', next.rsi == null ? '—' : next.rsi.toFixed(1)],
    ['今日區間', next.dayLow == null ? '—' : `${fmt(next.dayLow)} – ${fmt(next.dayHigh)}`],
    ['本益比', next.pe == null ? '—' : fmt(next.pe)],
    ['殖利率', next.dividendYield == null ? '—' : `${fmt(next.dividendYield)}%`],
    ['成交量', next.volume == null ? '—' : Math.round(next.volume).toLocaleString('zh-Hant')],
    ['52 週', next.week52Low == null ? '—' : `${fmt(next.week52Low)} – ${fmt(next.week52High)}`],
    ['20 日均', next.sma20 == null ? '—' : fmt(next.sma20)],
    ['50 日均', next.sma50 == null ? '—' : fmt(next.sma50)],
  ];
  $('desk-stats').replaceChildren(...stats.map(([label, value]) => {
    const box = document.createElement('div');
    box.innerHTML = `<dt></dt><dd></dd>`;
    box.querySelector('dt').textContent = label;
    box.querySelector('dd').textContent = value;
    return box;
  }));
  drawChart(next.series);
}

async function loadSide(next) {
  const seq = loadSeq;
  const [news, books] = await Promise.all([
    getJson(`/api/research/news?symbol=${encodeURIComponent(next.symbol)}&name=${encodeURIComponent(next.name)}`),
    getJson(`/api/research/books?symbol=${encodeURIComponent(next.symbol)}`),
  ]);
  if (seq !== loadSeq) return;
  const newsList = $('desk-news');
  newsList.replaceChildren();
  for (const item of news.items ?? []) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = item.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = item.title;
    li.append(link);
    newsList.append(li);
  }
  if (!newsList.childElementCount) newsList.append(Object.assign(document.createElement('li'), { textContent: '目前沒有新聞' }));
  const bookList = $('desk-books');
  bookList.replaceChildren();
  for (const row of books.rows ?? []) {
    const li = document.createElement('li');
    const money = row.revenue == null ? '—' : Math.round(row.revenue).toLocaleString('zh-Hant');
    li.textContent = books.kind === 'month'
      ? `${row.label} 營收 ${money}${row.yoy == null ? '' : `，年增 ${row.yoy.toFixed(1)}%`}`
      : `${row.label} 營收 ${money}${row.netIncome == null ? '' : `，淨利 ${Math.round(row.netIncome).toLocaleString('zh-Hant')}`}`;
    bookList.append(li);
  }
  if (!bookList.childElementCount) bookList.append(Object.assign(document.createElement('li'), { textContent: books.error || '目前沒有財報數字' }));
}

async function openSymbol(nextSymbol) {
  const seq = ++loadSeq;
  symbol = nextSymbol;
  $('desk-error').hidden = true;
  $('desk-analysis').textContent = '';
  $('desk-name').textContent = '載入中';
  $('desk-symbol').textContent = nextSymbol;
  $('desk-price').textContent = '–';
  $('desk-change').textContent = '';
  renderWatch();
  const result = await getJson(`/api/research/quote?symbol=${encodeURIComponent(symbol)}&range=${encodeURIComponent(range)}`);
  if (seq !== loadSeq) return;
  if (!result.ok) {
    $('desk-error').hidden = false;
    $('desk-error').textContent = result.error || '查詢失敗';
    return;
  }
  market = result.quote.symbol.endsWith('.TW') || result.quote.symbol.endsWith('.TWO') ? '台股' : '美股';
  setMarketButtons();
  renderQuote(result.quote);
  renderWatch();
  await loadSide(result.quote);
}

function setMarketButtons() {
  for (const button of document.querySelectorAll('[data-market]')) {
    button.setAttribute('aria-pressed', button.dataset.market === market ? 'true' : 'false');
  }
}

async function loadBoards() {
  for (const id of ['desk-flash', 'desk-movers', 'desk-flow']) {
    $(id).replaceChildren(Object.assign(document.createElement('li'), { textContent: '載入中' }));
  }
  const [flash, movers, flow] = await Promise.all([
    getJson(`/api/research/flash?market=${encodeURIComponent(market)}`),
    getJson(`/api/research/movers?market=${encodeURIComponent(market)}`),
    market === '台股' ? getJson('/api/research/flow') : Promise.resolve({ ok: true, rows: [] }),
  ]);
  const fill = (id, rows, text) => {
    const list = $(id);
    list.replaceChildren();
    for (const row of rows) {
      const li = document.createElement('li');
      if (row.symbol) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text(row);
        button.addEventListener('click', () => openSymbol(row.symbol));
        li.append(button);
      } else {
        const link = document.createElement('a');
        link.href = row.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = row.title;
        li.append(link);
      }
      list.append(li);
    }
    if (!list.childElementCount) list.append(Object.assign(document.createElement('li'), { textContent: '目前沒有資料' }));
  };
  fill('desk-flash', flash.items ?? [], (row) => row.title);
  fill('desk-movers', movers.rows ?? [], (row) => `${row.name} ${pct(row.changePct)}`);
  fill('desk-flow', flow.rows ?? [], (row) => `${row.name} 委買減委賣 ${Math.round(row.imbalance).toLocaleString('zh-Hant')}`);
  $('desk-flow-panel').hidden = market !== '台股';
}

function showView(view) {
  const desk = view === 'desk';
  $('scan-view').hidden = desk;
  $('desk-view').hidden = !desk;
  $('view-scan').setAttribute('aria-pressed', desk ? 'false' : 'true');
  $('view-desk').setAttribute('aria-pressed', desk ? 'true' : 'false');
  if (desk) {
    renderWatch();
    openSymbol(symbol);
    loadBoards();
  }
}

window.openResearch = (nextSymbol) => {
  symbol = nextSymbol;
  market = nextSymbol.endsWith('.TW') || nextSymbol.endsWith('.TWO') ? '台股' : '美股';
  showView('desk');
};

$('view-scan').addEventListener('click', () => showView('scan'));
$('view-desk').addEventListener('click', () => showView('desk'));
for (const button of document.querySelectorAll('[data-market]')) {
  button.addEventListener('click', () => {
    market = button.dataset.market;
    symbol = readWatch()[market][0]?.symbol || (market === '台股' ? '2330.TW' : 'NVDA');
    setMarketButtons();
    renderWatch();
    openSymbol(symbol);
    loadBoards();
  });
}
for (const button of document.querySelectorAll('[data-range]')) {
  button.addEventListener('click', () => {
    range = button.dataset.range;
    for (const item of document.querySelectorAll('[data-range]')) {
      item.setAttribute('aria-pressed', item.dataset.range === range ? 'true' : 'false');
    }
    openSymbol(symbol);
  });
}
$('desk-search').addEventListener('submit', async (event) => {
  event.preventDefault();
  const query = $('desk-query').value.trim();
  if (!query) return;
  const result = await getJson(`/api/research/search?q=${encodeURIComponent(query)}&market=${encodeURIComponent(market)}`);
  const hit = result.hits?.[0];
  openSymbol(hit?.symbol || query);
});
$('desk-save').addEventListener('click', () => {
  if (!quote) return;
  const book = readWatch();
  if (!book[market].some((item) => item.symbol === quote.symbol)) {
    book[market].unshift({ symbol: quote.symbol, name: quote.name });
    book[market] = book[market].slice(0, 12);
    writeWatch(book);
  }
  renderWatch();
});
$('desk-analyze').addEventListener('click', async () => {
  $('desk-analysis').textContent = '正在整理研究備註…';
  const res = await fetch('/api/research/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ symbol }),
  });
  const result = await res.json();
  if (!result.ok) {
    $('desk-analysis').textContent = result.error || '研究備註目前無法產生';
    return;
  }
  const note = result.analysis;
  $('desk-analysis').textContent = `${note.stance} · ${note.headline}。${note.technical} ${note.news}`;
});

window.addEventListener('resize', () => {
  if (quote) drawChart(quote.series);
});
