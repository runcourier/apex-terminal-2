const test = require('node:test'), assert = require('node:assert');
const { Engine, SOURCES, CFG, slowVotes } = require('../public/core.js');
const fixture = require('./fixture.json');
const trade = (e, a, p, q, m) => e.onTrade('BTCUSDT', { a, p: String(p), q: String(q), m, T: Date.now() });
// 900 closed 4-hour candles moving steadily up (dir 1) or down (dir -1)
const slow = (e, dir) => {
  const now = Date.now(), first = Math.floor(now / CFG.slowMs) * CFG.slowMs - 900 * CFG.slowMs;
  e.onSlow('BTCUSDT', Array.from({ length: 901 }, (_, i) => { const p = 90000 + dir * (i - 900) * 50; return [first + i * CFG.slowMs, p, p + 10, p - 10, p + dir * 5]; }), now);
};
const fresh = (saved) => { const e = new Engine(saved); e.setSource(SOURCES[0]); e.status = 'live'; e.lastMsg = Date.now(); return e; };
const running = (dir) => { const e = fresh(); slow(e, dir); trade(e, 1, 90000, 1, false); e.tick(); return e; };

test('buyer-maker trades are sells; duplicates ignored; POC is the busiest price', () => {
  const e = fresh(); trade(e, 1, 90000, 1, true); trade(e, 2, 90000, 2, false); trade(e, 2, 90000, 9, false);
  assert.deepEqual(Object.values(e.view('BTCUSDT').cells)[0][0].slice(1), [1, 2]);
  assert.equal(e.sym.BTCUSDT.whales[0].side, 'BUY');
  trade(e, 3, 90105, 5, true); assert.equal(e.view('BTCUSDT').poc, 90105);
});
test('agents give the same side as the four-year Python test, candle by candle', () => {
  for (const { c, side } of Object.values(fixture)) {
    for (let i = 0; i < 300; i++) assert.equal(slowVotes(c.slice(0, 601 + i)).side, side[i], 'candle ' + i);
  }
});
test('the candle still forming is ignored', () => {
  const e = fresh(); slow(e, 1);
  assert.equal(e.sym.BTCUSDT.slow.length, 900); assert.ok(e.sym.BTCUSDT.votes.t + CFG.slowMs <= Date.now());
});
test('opens with the agents, 20% of balance, and only once', () => {
  for (const d of [1, -1]) {
    const e = running(d), p = e.paper.positions.BTCUSDT;
    assert.equal(p.side, d); assert.ok(Math.abs(p.qty * p.entry - 2000) < 1e-6);
    e.tick(); e.tick(); assert.equal(e.paper.journal.length, 0);
  }
});
test('closes and turns around when the agents change side; pause still allows the close', () => {
  let e = running(1); slow(e, -1); trade(e, 2, 91000, 1, false); e.tick();
  const j = e.paper.journal[0];
  assert.equal(j.why, 'agents changed'); assert.ok(Math.abs(j.pnl - (2000 / 90 - (2000 + 2000 * 91 / 90) * CFG.fee)) < 1e-6);
  assert.equal(e.paper.positions.BTCUSDT.side, -1); assert.equal(e.paper.balance, CFG.startBalance + j.pnl);
  e = running(1); e.setAuto(false); slow(e, -1); e.tick();
  assert.equal(e.paper.journal.length, 1); assert.equal(e.paper.positions.BTCUSDT, undefined);
});
test('no entry when paused, not loaded, stale, or after the daily loss limit', () => {
  let e = fresh(); e.setAuto(false); slow(e, 1); trade(e, 1, 90000, 1, false); e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined);
  e = fresh(); trade(e, 1, 90000, 1, false); e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined);
  e = fresh(); slow(e, 1); trade(e, 1, 90000, 1, false); e.lastMsg -= 60000; e.tick(); assert.equal(e.status, 'stale'); assert.equal(e.paper.positions.BTCUSDT, undefined);
  e = fresh({ journal: [{ t: Date.now(), pnl: -600 }] }); slow(e, 1); trade(e, 1, 90000, 1, false); e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined);
});
test('state survives a restart; feed change and old-bot positions close at the last price', () => {
  const e = running(1); trade(e, 2, 90010, 1, false);
  const e2 = new Engine(e.exportState()); e2.setSource(SOURCES[0]); assert.ok(e2.paper.positions.BTCUSDT);
  e2.setSource(SOURCES[1]); assert.equal(e2.paper.journal[0].exit, 90010); assert.equal(e2.paper.journal[0].why, 'feed changed');
  const old = new Engine({ balance: 10000, weights: {}, cooldown: {}, positions: { ETHUSDT: { side: 1, entry: 100, qty: 1, sl: 90, tp: 120, last: 101, source: 'futures' } } });
  old.setSource(SOURCES[0]); assert.equal(old.paper.journal[0].why, 'bot updated'); assert.ok(old.view('BTCUSDT'));
});
test('stats: total is closed plus open', () => {
  const e = running(1); slow(e, -1); trade(e, 2, 95000, 0.1, false); e.tick();
  const s = e.view('BTCUSDT').stats;
  assert.equal(s.wins, 1); assert.equal(s.losses, 0); assert.ok(Math.abs(s.total - s.closed - s.open) < 1e-9); assert.ok(Math.abs(s.today - s.closed) < 1e-6);
});
test('book walls and imbalance', () => {
  const e = fresh(); e.onDepth('BTCUSDT', [['90000', '1'], ['89980', '9']], [['90001', '1'], ['90021', '1']]);
  const b = e.sym.BTCUSDT.book; assert.equal(b.bids[0].price, 89980); assert.ok(b.imbalance > 0.5);
});
