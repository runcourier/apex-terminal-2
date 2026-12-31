const test = require('node:test'), assert = require('node:assert');
const { Engine, SOURCES, CFG } = require('../public/core.js');
const fresh = (saved) => { const e = new Engine(saved); e.setSource(SOURCES[0]); e.status = 'live'; e.lastMsg = Date.now(); return e; };
const trade = (e, a, p, q, m) => e.onTrade('BTCUSDT', { a, p: String(p), q: String(q), m, T: Date.now() });
const candles = (e, dir) => { const now = Math.floor(Date.now() / 60000) * 60000; e.onKlines('BTCUSDT', Array.from({ length: 60 }, (_, i) => { const p = 90000 + dir * i * 10; return [now - (59 - i) * 60000, p, p + 12, p - 12, p + dir * 5, 10, 0, 0, 0, dir > 0 ? 7 : 3]; })); };
test('buyer-maker trades are sells; duplicates ignored', () => {
  const e = fresh(); trade(e, 1, 90000, 1, true); trade(e, 2, 90000, 2, false); trade(e, 2, 90000, 9, false);
  assert.deepEqual(Object.values(e.view('BTCUSDT').cells)[0][0].slice(1), [1, 2]);
  assert.equal(e.sym.BTCUSDT.whales[0].side, 'BUY');
});
test('POC is the busiest price', () => {
  const e = fresh(); trade(e, 1, 90000, 1, true); trade(e, 2, 90105, 5, true);
  assert.equal(e.view('BTCUSDT').poc, 90105);
});
test('opens long in an uptrend, short in a downtrend', () => {
  for (const d of [1, -1]) { const e = fresh(); candles(e, d); trade(e, 1, 90000 + d * 600, 1, d < 0); e.tick(); assert.equal(e.paper.positions.BTCUSDT.side, d); }
});
test('take profit and stop loss book the right sign, fees included, weights move', () => {
  for (const win of [true, false]) {
    const e = fresh(); candles(e, 1); trade(e, 1, 90600, 1, false); e.tick();
    const p = e.paper.positions.BTCUSDT; trade(e, 2, win ? p.tp + 1 : p.sl - 1, 0.1, false);
    const j = e.paper.journal[0]; assert.equal(j.pnl > 0, win); assert.equal(e.paper.balance, CFG.startBalance + j.pnl);
    assert.equal(e.paper.weights.flow, win ? 1.05 : 0.95);
    e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined, 'cooldown');
  }
});
test('no entries when paused, stale or after the daily loss limit', () => {
  let e = fresh(); candles(e, 1); trade(e, 1, 90600, 1, false); e.setAuto(false); e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined);
  e = fresh(); candles(e, 1); trade(e, 1, 90600, 1, false); e.lastMsg -= 60000; e.tick(); assert.equal(e.status, 'stale'); assert.equal(e.paper.positions.BTCUSDT, undefined);
  e = fresh({ journal: [{ t: Date.now(), pnl: -500 }] }); candles(e, 1); trade(e, 1, 90600, 1, false); e.tick(); assert.equal(e.paper.positions.BTCUSDT, undefined);
});
test('state survives a restart; feed change closes at last price', () => {
  const e = fresh(); candles(e, 1); trade(e, 1, 90600, 1, false); e.tick(); trade(e, 2, 90610, 1, false);
  const e2 = new Engine(e.exportState()); e2.setSource(SOURCES[0]); assert.ok(e2.paper.positions.BTCUSDT);
  e2.setSource(SOURCES[1]); assert.equal(e2.paper.journal[0].exit, 90610); assert.equal(e2.paper.journal[0].why, 'feed changed');
});
test('book walls and imbalance', () => {
  const e = fresh(); e.onDepth('BTCUSDT', [['90000', '1'], ['89980', '9']], [['90001', '1'], ['90021', '1']]);
  const b = e.sym.BTCUSDT.book; assert.equal(b.bids[0].price, 89980); assert.ok(b.imbalance > 0.5);
});
test('stats: total is closed plus open, wins and losses counted', () => {
  const e = fresh(); candles(e, 1); trade(e, 1, 90600, 1, false); e.tick();
  trade(e, 2, e.paper.positions.BTCUSDT.tp + 1, 0.1, false);
  const s = e.view('BTCUSDT').stats;
  assert.equal(s.wins, 1); assert.equal(s.losses, 0); assert.ok(s.total > 0); assert.equal(s.total, s.closed);
  assert.ok(Math.abs(s.today - s.closed) < 1e-6); assert.equal(e.view('BTCUSDT').signals.length, 5);
});
