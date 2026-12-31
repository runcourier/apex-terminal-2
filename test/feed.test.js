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
test('blocked futures history falls back to spot; dead socket moves on', async () => {
  let r = setup('fapi.binance.com');
  await wait(() => r.socks.length === 1); assert.ok(r.socks[0].url.startsWith(SOURCES[1].ws)); r.f.stop();
  r = setup('nothing-is-bad'); await wait(() => r.socks.length === 1); r.socks[0].onclose();
  await wait(() => r.socks.length === 2); assert.ok(r.socks[1].url.startsWith(SOURCES[1].ws)); r.f.stop();
});
