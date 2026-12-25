import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSETS } from './assets.js';
import { loadState, saveState } from './db.js';
import { createRunner } from './engine/runner.js';
import { analyzeStock, getBooks, getFlash, getFlow, getMovers, getNews, getQuote, searchSymbols } from './research/desk.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function findRoot() {
  for (const base of [HERE, process.cwd(), join(process.cwd(), 'paper-trader')]) {
    if (existsSync(join(base, 'site', 'index.html')) && existsSync(join(base, 'engine', 'runner.js'))) return base;
  }
  return HERE;
}

const ROOT = findRoot();
const SITE = join(ROOT, 'site');
const ENGINE = join(ROOT, 'engine');
const DATA_DIR = process.env.DATA_DIR || join(ROOT, 'data');
const STATE_FILE = join(DATA_DIR, 'state.json');
const PORT = Number(process.env.PORT) || 4178;
const published = Boolean(process.env.CURSOR_APP_ID) || process.env.NODE_ENV === 'production';
const HOST = process.env.HOST || (published ? '0.0.0.0' : '127.0.0.1');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function loadFileState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    console.error('本機紀錄檔無法讀取，改從資料庫或空白狀態開始。');
    return undefined;
  }
}

let saveChain = Promise.resolve();

function save(engine) {
  const payload = engine.serialize();
  saveChain = saveChain.then(() => saveState(payload)).catch((err) => {
    console.error(`紀錄寫入失敗：${String(err?.message ?? err).slice(0, 160)}`);
  });
  return saveChain;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 10_000) throw new Error('body too large');
  }
  return JSON.parse(raw);
}

function sendAsset(res, pathname, body) {
  res.writeHead(200, {
    'content-type': TYPES[extname(pathname === '/' ? 'index.html' : pathname)] ?? 'application/octet-stream',
    'cache-control': 'no-cache',
  });
  res.end(body);
}

async function serveFile(pathname, res) {
  if (ASSETS[pathname]) return sendAsset(res, pathname, ASSETS[pathname]);
  const engineRequest = pathname === '/engine' || pathname.startsWith('/engine/');
  const root = engineRequest ? ENGINE : SITE;
  const relative = engineRequest
    ? pathname.slice('/engine/'.length)
    : (pathname === '/' ? 'index.html' : pathname.replace(/^\//, ''));
  const path = normalize(join(root, relative));
  if (!path.startsWith(root + sep)) return sendJson(res, 404, { error: 'not found' });
  try {
    const body = await readFile(path);
    return sendAsset(res, path, body);
  } catch {
    return sendJson(res, 404, { error: 'not found' });
  }
}

const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const researchHits = [];

function allowResearch() {
  const now = Date.now();
  const fresh = researchHits.filter((time) => now - time < 60_000);
  researchHits.length = 0;
  researchHits.push(...fresh);
  if (researchHits.length >= 120) return false;
  researchHits.push(now);
  return true;
}

async function main() {
  let saved = await loadState();
  if (!saved) {
    saved = loadFileState();
    if (saved) await saveState(JSON.stringify(saved));
  }
  const runner = createRunner({ saved, onState: save });

  const server = createServer(async (req, res) => {
    // The Host check stops DNS rebinding; the JSON content type forces a CORS
    // preflight, so other sites open in the same browser cannot send commands.
    if (!published && !allowedHosts.has(req.headers.host)) return sendJson(res, 403, { error: 'forbidden' });
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch {
      return sendJson(res, 400, { error: 'bad request' });
    }
    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, runner.engine.snapshot());
    }
    if (pathname === '/api/yahoo' && req.method === 'GET') {
      const target = new URL(req.url, 'http://localhost').searchParams.get('url') ?? '';
      if (!target.startsWith('https://query1.finance.yahoo.com/')) {
        return sendJson(res, 400, { error: 'unsupported source' });
      }
      try {
        const upstream = await fetch(target, {
          headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(12000),
        });
        const body = await upstream.text();
        res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      } catch {
        return sendJson(res, 502, { error: 'yahoo unavailable' });
      }
    }
    if (pathname.startsWith('/api/research/')) {
      if (!allowResearch()) return sendJson(res, 429, { ok: false, error: '查詢太頻繁，請稍後再試' });
      const url = new URL(req.url, 'http://localhost');
      try {
        if (pathname === '/api/research/quote' && req.method === 'GET') {
          return sendJson(res, 200, await getQuote(url.searchParams.get('symbol'), url.searchParams.get('range')));
        }
        if (pathname === '/api/research/search' && req.method === 'GET') {
          return sendJson(res, 200, await searchSymbols(url.searchParams.get('q'), url.searchParams.get('market')));
        }
        if (pathname === '/api/research/news' && req.method === 'GET') {
          return sendJson(res, 200, await getNews(url.searchParams.get('symbol'), url.searchParams.get('name')));
        }
        if (pathname === '/api/research/flash' && req.method === 'GET') {
          return sendJson(res, 200, await getFlash(url.searchParams.get('market')));
        }
        if (pathname === '/api/research/movers' && req.method === 'GET') {
          return sendJson(res, 200, await getMovers(url.searchParams.get('market')));
        }
        if (pathname === '/api/research/flow' && req.method === 'GET') {
          return sendJson(res, 200, await getFlow());
        }
        if (pathname === '/api/research/books' && req.method === 'GET') {
          return sendJson(res, 200, await getBooks(url.searchParams.get('symbol')));
        }
        if (pathname === '/api/research/analyze' && req.method === 'POST') {
          if (!req.headers['content-type']?.startsWith('application/json')) {
            return sendJson(res, 415, { error: 'expected JSON' });
          }
          return sendJson(res, 200, await analyzeStock(await readBody(req)));
        }
        return sendJson(res, 404, { error: 'not found' });
      } catch {
        return sendJson(res, 502, { error: 'research unavailable' });
      }
    }
    if (pathname === '/api/command' && req.method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json')) {
        return sendJson(res, 415, { error: 'expected JSON' });
      }
      try {
        const ok = runner.command(await readBody(req));
        return ok ? sendJson(res, 200, runner.engine.snapshot()) : sendJson(res, 400, { error: 'unknown command' });
      } catch {
        return sendJson(res, 400, { error: 'bad request' });
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });
    return serveFile(pathname, res);
  });

  server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? `連接埠 ${PORT} 已被使用，請改用 PORT=4179 npm start` : err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    if (published || process.argv.includes('--start')) runner.command({ type: 'start' });
    else if (runner.engine.state.running) {
      console.log('上次仍在掃描，已自動繼續。');
    }
    console.log(`模擬交易已啟動：http://${HOST}:${PORT}`);
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      save(runner.engine).finally(() => process.exit(0));
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
