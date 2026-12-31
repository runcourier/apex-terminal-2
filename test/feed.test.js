const test = require('node:test'), assert = require('node:assert');
const { Engine, startFeed, SOURCES } = require('../public/core.js');
const wait = async (f) => { for (let i = 0; i < 60; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail('timed out: ' + f); };
const setup = (badRest) => {
  const socks = [];
  class WS { constructor(u) { this.url = u; socks.push(this); } close() {} say(a) { this.onmessage({ data: JSON.stringify({ data: { e: 'aggTrade', s: 'BTCUSDT', a, p: '90000', q: '1', m: false, T: Date.now() } }) }); } }
  const fetch = async (u) => ({ ok: !u.includes(badRest), status: 451, headers: new Map(), json: async () => (u.includes('depth') ? { bids: [['89999', '1']], asks: [['90001', '1']] } : [[Math.floor(Date.now() / 6e4) * 6e4, '1', '1', '1', '1', '1', 0, 0, 0, '1']]) });
  const e = new Engine(), f = startFeed(e, { WebSocket: WS, fetch });
  return { e, f, socks };
};
test('dropped connection goes offline, then reconnects to the same source without double counting', async () => {
  const { e, f, socks } = setup('nothing-is-bad');
  await wait(() => socks.length === 1); socks[0].say(1); assert.equal(e.status, 'live'); assert.equal(e.source, 'futures');
  socks[0].onclose(); assert.equal(e.status, 'offline');
  await wait(() => socks.length === 2); socks[1].say(1); socks[1].say(2);
  assert.equal(e.status, 'live'); assert.equal(e.source, 'futures');
  assert.equal(Object.values(e.view('BTCUSDT').cells).flat().reduce((t, r) => t + r[2], 0), 2);
  f.stop();
});
test('blocked futures history: live futures stays, spot fills the past scaled to futures', async () => {
  const socks = [], m0 = Math.floor(Date.now() / 6e4) * 6e4;
  class WS { constructor(u) { this.url = u; socks.push(this); } close() {} say(d) { this.onmessage({ data: JSON.stringify({ data: d }) }); } }
  const fetch = async (u) => ({
    ok: !u.includes('fapi.binance.com'), status: 451, headers: new Map(), json: async () => {
      if (u.includes('ticker')) return { lastPrice: '100', volume: '10' };
      if (u.includes('depth')) return { bids: [['99', '1']], asks: [['101', '1']] };
      return [2, 1, 0].map((n) => [m0 - n * (u.includes('4h') ? 144e5 : 6e4), '100', '110', '90', '100', '2', 0, 0, 0, '1']);
    },
  });
  const e = new Engine(), f = startFeed(e, { WebSocket: WS, fetch });
  await wait(() => socks.length === 1); assert.ok(socks[0].url.startsWith(SOURCES[0].ws)); assert.ok(socks[0].url.includes('@miniTicker'));
  socks[0].say({ e: '24hrMiniTicker', s: 'BTCUSDT', c: '101', v: '100' });
  socks[0].say({ e: 'aggTrade', s: 'BTCUSDT', a: 1, p: '101', q: '1', m: false, T: Date.now() });
  socks[0].say({ e: 'kline', s: 'BTCUSDT', k: { t: m0, o: '101', h: '102', l: '100', c: '101', v: '7', V: '3' } });
  await wait(() => e.sym.BTCUSDT.candles.length === 3 && e.sym.BTCUSDT.slow.length);
  const c = e.sym.BTCUSDT.candles;
  assert.equal(e.source, 'futures'); assert.equal(e.view('BTCUSDT').filled, true);
  assert.ok(Math.abs(c[0].h - 111.1) < 1e-9); assert.equal(c[0].v, 20); assert.equal(c[0].b, 10);
  assert.equal(c[2].v, 7, 'live futures candle kept'); assert.ok(Math.abs(e.sym.BTCUSDT.slow[0][3] - 101) < 1e-9);
  await wait(() => socks.length === 2); assert.ok(socks[1].url.includes('/public/') && socks[1].url.includes('btcusdt@depth'));
  const side = (from, d) => Array.from({ length: 12 }, (_, n) => [String(from + d * n * 0.01), '1']);
  socks[1].say({ e: 'depthUpdate', s: 'BTCUSDT', b: side(100.99, -1), a: side(101.01, 1) });
  socks[1].say({ e: 'depthUpdate', s: 'BTCUSDT', b: [['100.99', '0'], ['100.98', '5']], a: [['50', '1'], ['101.5', '2']] });
  assert.equal(e.buildBook('BTCUSDT'), false, 'too early'); e.sym.BTCUSDT.lv.since -= 6000; assert.equal(e.buildBook('BTCUSDT'), true);
  assert.equal(e.sym.BTCUSDT.lv.b.has(100.99), false); assert.equal(e.sym.BTCUSDT.lv.b.get(100.98), 5); assert.ok(e.sym.BTCUSDT.book.asks.every((w) => w.price > 100), 'far levels left out');
  f.focus('ETHUSDT'); await wait(() => socks.length === 3); assert.ok(socks[2].url.includes('ethusdt@depth') && !socks[2].url.includes('btcusdt'));
  f.stop();
});
test('a dead futures stream moves on to spot', async () => {
  const r = setup('nothing-is-bad'); await wait(() => r.socks.length === 1); r.socks[0].onclose();
  await wait(() => r.socks.length === 2); assert.ok(r.socks[1].url.startsWith(SOURCES[1].ws)); r.f.stop();
});
