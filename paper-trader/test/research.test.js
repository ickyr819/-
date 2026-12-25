import test from 'node:test';
import assert from 'node:assert/strict';
import { allowedSymbol, normalizeSymbol, parseRss } from '../research/desk.js';
import { lastSma, rsiLast, techRead } from '../research/indicators.js';

test('台股純數字代碼會補上上市後綴', () => {
  assert.equal(normalizeSymbol('2330'), '2330.TW');
  assert.equal(normalizeSymbol(' nvda '), 'NVDA');
  assert.equal(allowedSymbol('2330.TW'), true);
  assert.equal(allowedSymbol('../etc'), false);
});

test('均線與 RSI 用收盤價計算', () => {
  const closes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
  assert.equal(lastSma(closes, 5), 14);
  assert.equal(rsiLast(closes), 100);
  assert.equal(techRead({ price: 16, sma20: 10, sma50: 9, rsi: 55, macdHist: 1, week52High: 16, week52Low: 8 }).label, '偏多');
});

test('新聞 RSS 只留下 https 標題', () => {
  const items = parseRss(`<rss><channel>
    <item><title>台積電法說</title><link>https://example.com/a</link><pubDate>Fri, 25 Dec 2026 01:00:00 GMT</pubDate></item>
    <item><title>壞連結</title><link>javascript:alert(1)</link></item>
  </channel></rss>`);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, '台積電法說');
});
