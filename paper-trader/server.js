import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunner } from './public/engine/runner.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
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

function load() {
  let raw;
  try {
    raw = readFileSync(STATE_FILE, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch {
    const backup = `${STATE_FILE}.broken-${Date.now()}`;
    renameSync(STATE_FILE, backup);
    console.error(`紀錄檔損壞，已改名為 ${backup}，從頭開始。`);
    return undefined;
  }
}

function save(engine) {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  writeFileSync(tmp, engine.serialize());
  renameSync(tmp, STATE_FILE);
}

const runner = createRunner({ saved: load(), onState: save });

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

async function serveFile(pathname, res) {
  const path = normalize(join(PUBLIC, pathname === '/' ? 'index.html' : pathname));
  if (!path.startsWith(PUBLIC + sep)) return sendJson(res, 404, { error: 'not found' });
  try {
    const body = await readFile(path);
    res.writeHead(200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    return res.end(body);
  } catch {
    return sendJson(res, 404, { error: 'not found' });
  }
}

const allowedHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);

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
    save(runner.engine);
    process.exit(0);
  });
}
