const test = require('node:test'), assert = require('node:assert');
const { Engine, SOURCES, CFG, slowVotes, SCALP } = require('../public/core.js');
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

// 31 quiet one-minute candles, then the one still forming
const minutes = (e, k) => {
  const m = Math.floor(Date.now() / 60000) * 60000;
  e.onKlines('BTCUSDT', Array.from({ length: 31 }, (_, i) => [m - (31 - i) * 60000, 90000, 90010, 89990, 90000, 6, 0, 0, 0, 3]));
  e.onKline('BTCUSDT', { t: m, o: 90000, h: 90100, l: 89900, c: k.c, v: k.v, V: k.b });
  return m;
};
test('absorption: heavy buying with a falling price reads SHORT, and the reverse LONG', () => {
  for (const [b, price, want] of [[90, 89950, -1], [10, 90050, 1], [90, 90050, 0], [50, 89950, 0]]) {
    const e = fresh(), m = minutes(e, { c: price, v: 100, b }); trade(e, 1, price, 0.001, false);
    e.sym.BTCUSDT.secs = [];
    assert.equal(e.readInside('BTCUSDT', m + 30000).absorb, want);
    assert.equal(e.readInside('BTCUSDT', m + 10000).absorb, 0, 'too early in the candle');
  }
});
test('scalp: limit order fills only when price trades through, then target, stop and time limit', () => {
  const order = () => { const e = fresh(); minutes(e, { c: 90000, v: 1, b: 0.5 }); trade(e, 1, 90000, 10, false); e.tick(); return e; };
  let e = order(); assert.equal(e.scalp.orders.BTCUSDT.side, -1); assert.equal(e.scalp.orders.BTCUSDT.agent, 'Burst');
  trade(e, 2, 90000, 1, true); assert.equal(e.scalp.positions.BTCUSDT, undefined, 'touching is not a fill');
  e.scalp.orders.BTCUSDT.t -= SCALP.orderMs + 1; e.sym.BTCUSDT.secs = []; e.tick(); assert.equal(e.scalp.orders.BTCUSDT, undefined, 'expired');
  const go = () => { const x = order(); trade(x, 2, 90001, 0.001, false); return x; };
  e = go(); const p = e.scalp.positions.BTCUSDT; assert.equal(p.entry, 90000); assert.ok(Math.abs(p.qty * p.entry - 1000) < 1e-6);
  assert.equal(e.paper.positions.BTCUSDT, undefined, 'slow account untouched');
  trade(e, 3, 89000, 0.001, true);
  let j = e.scalp.journal[0]; assert.equal(j.why, 'take profit'); assert.ok(Math.abs(j.exit - 90000 * (1 - SCALP.target)) < 1e-6, 'no better than the target');
  assert.ok(Math.abs(j.pnl - (3 - 0.2 - 0.1994)) < 1e-6);
  const s = e.view('BTCUSDT').scalp.stats; assert.ok(Math.abs(s.gross - s.fees - s.closed) < 1e-9); assert.equal(s.wins, 1);
  e = go(); trade(e, 3, 90135.5, 0.001, true); j = e.scalp.journal[0]; assert.equal(j.why, 'stop loss'); assert.ok(j.exit > 90135.5, 'slippage');
  e = go(); e.scalp.positions.BTCUSDT.t -= SCALP.maxMs + 1; e.tick(); assert.equal(e.scalp.journal[0].why, 'time up');
  const e2 = new Engine(go().exportState()); e2.setSource(SOURCES[0]); assert.ok(e2.scalp.positions.BTCUSDT);
});
test('scalp risk: two trades a side, pause after three losses, daily limit', () => {
  const ready = () => { const e = fresh(); minutes(e, { c: 90000, v: 1, b: 0.5 }); trade(e, 1, 90000, 10, false); return e; };
  const held = (side) => ({ v: 2, side, entry: 100, qty: 1, last: 100, t: Date.now(), source: 'futures' });
  let e = ready(); e.scalp.positions = { ETHUSDT: held(-1), SOLUSDT: held(-1) }; e.tick(); assert.equal(e.scalp.orders.BTCUSDT, undefined);
  e = ready(); e.scalp.positions = { ETHUSDT: held(-1), SOLUSDT: held(1) }; e.tick(); assert.ok(e.scalp.orders.BTCUSDT);
  e = ready(); for (let i = 0; i < 3; i++) { e.scalp.positions.ETHUSDT = held(1); e.close('ETHUSDT', 99, 'stop loss', e.scalp); }
  e.tick(); assert.equal(e.scalp.orders.BTCUSDT, undefined); assert.equal(e.scalpBlock('BTCUSDT', Date.now()), 'losses in a row');
  e.scalp.pauseUntil = 0; e.tick(); assert.ok(e.scalp.orders.BTCUSDT);
  e = ready(); e.scalp.day.pnl = -600; e.tick(); assert.equal(e.scalp.orders.BTCUSDT, undefined);
});
test('support and resistance: touch and turn gives a trade, no turn gives none', () => {
  const m = Math.floor(Date.now() / 60000) * 60000;
  for (const [low, high, price, d, want] of [[89992, 90050, 90030, 5, 1], [89992, 90050, 90030, -5, 0], [90300, 90998, 90970, -5, -1], [90300, 90600, 90500, 5, 0]]) {
    const e = fresh();
    e.onKlines('BTCUSDT', Array.from({ length: 70 }, (_, i) => [m - (70 - i) * 60000, 90500, 91000, 90000, 90500, 600, 0, 0, 0, 300]));
    e.onKline('BTCUSDT', { t: m, o: price, h: high, l: low, c: price, v: 10, V: 5 });
    trade(e, 1, price, 0.001, false); e.sym.BTCUSDT.secs = [{ t: Math.floor((m + 30000) / 1000), v: 10, d }];
    const r = e.readInside('BTCUSDT', m + 30000);
    assert.equal(r.support, 90000); assert.equal(r.resist, 91000); assert.equal(r.level, want);
  }
});
test('funding: longs pay a positive rate once, shorts receive it, totals add up', () => {
  const e = fresh(), next = Date.now() - 1000, pos = (side) => ({ v: 2, side, entry: 100, qty: 10, last: 100, t: next - 5000, source: 'futures' });
  e.paper.positions.BTCUSDT = pos(1); e.scalp.positions.BTCUSDT = pos(-1);
  e.onFunding('BTCUSDT', 100, 0.001, next); assert.equal(e.paper.funding, 0);
  e.onFunding('BTCUSDT', 100, 0.002, next + 288e5); e.onFunding('BTCUSDT', 100, 0.002, next + 288e5);
  assert.ok(Math.abs(e.paper.funding + 1) < 1e-9); assert.ok(Math.abs(e.scalp.funding - 1) < 1e-9);
  const s = e.stats(Date.now()); assert.ok(Math.abs(s.closed + 1) < 1e-9); assert.ok(Math.abs(s.gross) < 1e-9);
});
