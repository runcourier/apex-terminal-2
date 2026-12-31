// Apex engine. The same file runs in the browser (phone, no server) and in Node (server.js).
// Market data: Binance public feeds, no API key. Trades: paper only. There is no order code here.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Apex = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];
  const SOURCES = [
    { id: 'futures', name: 'Binance Futures', ws: 'wss://fstream.binance.com/market/stream?streams=', rest: 'https://fapi.binance.com/fapi/v1' },
    { id: 'spot', name: 'Binance Spot', ws: 'wss://data-stream.binance.vision/stream?streams=', rest: 'https://data-api.binance.vision/api/v3' },
  ];
  const CFG = {
    whaleUsd: 50000, keep: 120, show: 60, startBalance: 10000, fee: 0.0005,
    enter: 35, riskPct: 0.005, maxShare: 0.2, atrMult: 2, minStop: 0.003, reward: 2,
    cooldownMs: 5 * 60e3, dayLossPct: 0.02, staleMs: 20000, firstDataMs: 10000, depthMs: 10000,
  };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const niceStep = (x) => {
    const p = Math.pow(10, Math.floor(Math.log10(x)));
    const m = x / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  };
  const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

  class Engine {
    constructor(saved, onSave) {
      this.onSave = onSave || (() => {});
      const s = saved && typeof saved === 'object' ? saved : {};
      this.paper = {
        auto: s.auto !== false,
        balance: Number.isFinite(s.balance) ? s.balance : CFG.startBalance,
        weights: Object.assign({ flow: 1, whale: 1, structure: 1 }, s.weights),
        positions: s.positions || {},
        journal: Array.isArray(s.journal) ? s.journal : [],
        cooldown: s.cooldown || {},
      };
      this.source = null;
      this.status = 'connecting';
      this.lastMsg = 0;
      this.logs = [];
      this.trades = 0; // market trades read since start: proof that the feed moves
      this.sym = {};
      for (const x of SYMBOLS) this.sym[x] = this.blank();
    }
    blank() { return { candles: [], cells: new Map(), step: 0, price: 0, tradeAt: 0, lastId: 0, whales: [], book: null, depthError: null }; }
    save() { this.onSave(this.exportState()); }
    exportState() { return JSON.parse(JSON.stringify(this.paper)); }
    log(text, kind) {
      this.logs.unshift({ t: Date.now(), text, kind: kind || 'info' });
      if (this.logs.length > 40) this.logs.length = 40;
    }
    setStatus(st, text) { if (st !== this.status) { this.status = st; if (text) this.log(text, st === 'live' ? 'info' : 'warn'); } }

    // A futures price must never be compared with a spot entry, so a feed change closes what is open.
    setSource(src) {
      if (this.source === src.id) return;
      this.source = src.id;
      this.sourceName = src.name;
      for (const x of SYMBOLS) {
        this.sym[x] = this.blank();
        const p = this.paper.positions[x];
        if (p && p.source !== src.id) this.close(x, p.last, 'feed changed');
      }
    }

    onKlines(symbol, rows) {
      const s = this.sym[symbol];
      const m = new Map(s.candles.map((c) => [c.t, c]));
      for (const r of rows) m.set(r[0], { t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], b: +r[9] });
      s.candles = [...m.values()].sort((a, b) => a.t - b.t).slice(-CFG.keep);
    }
    onKline(symbol, k) {
      const s = this.sym[symbol];
      const c = { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, b: +k.V };
      const n = s.candles.length;
      if (n && s.candles[n - 1].t === c.t) s.candles[n - 1] = c;
      else if (!n || s.candles[n - 1].t < c.t) s.candles.push(c);
      if (s.candles.length > CFG.keep) s.candles.shift();
    }
    onTrade(symbol, d) {
      const s = this.sym[symbol];
      if (d.a <= s.lastId) return;
      s.lastId = d.a;
      const price = +d.p, qty = +d.q, usd = price * qty;
      if (!(price > 0) || !(qty > 0)) return;
      this.trades++;
      s.price = price;
      s.tradeAt = Date.now();
      if (!s.step) s.step = niceStep(price * 0.0001);
      const minute = Math.floor(d.T / 60000) * 60000;
      let cell = s.cells.get(minute);
      if (!cell) {
        cell = new Map();
        s.cells.set(minute, cell);
        while (s.cells.size > CFG.keep) s.cells.delete(s.cells.keys().next().value);
      }
      const row = Math.floor(price / s.step + 1e-9);
      const pair = cell.get(row) || [0, 0];
      pair[d.m ? 0 : 1] += qty; // m = true: buyer was the maker, so a seller hit the bid
      cell.set(row, pair);
      if (usd >= CFG.whaleUsd) {
        s.whales.unshift({ t: d.T, side: d.m ? 'SELL' : 'BUY', price, qty, usd });
        if (s.whales.length > 300) s.whales.length = 300;
      }
      this.checkExit(symbol, price);
    }
    onDepth(symbol, bids, asks) {
      const s = this.sym[symbol];
      if (!bids.length || !asks.length) return;
      const mid = (+bids[0][0] + +asks[0][0]) / 2;
      const step = niceStep(mid * 0.0002);
      const side = (rows, isBid) => {
        const m = new Map();
        let total = 0;
        for (const [p, q] of rows) {
          const usd = p * q, k = isBid ? Math.floor(p / step + 1e-9) : Math.ceil(p / step - 1e-9);
          total += usd;
          m.set(k, (m.get(k) || 0) + usd);
        }
        const walls = [...m].map(([k, usd]) => ({ price: k * step, usd, dist: (k * step - mid) / mid }));
        return { total, walls: walls.sort((a, b) => b.usd - a.usd).slice(0, 5) };
      };
      const b = side(bids, true), a = side(asks, false);
      // Compare the same distance on both sides, or the deeper list wins by length alone.
      const reach = Math.min(mid - bids[bids.length - 1][0], asks[asks.length - 1][0] - mid);
      const sum = (rows) => rows.reduce((t, [p, q]) => (Math.abs(p - mid) <= reach ? t + p * q : t), 0);
      const bs = sum(bids), as = sum(asks);
      s.book = { t: Date.now(), step, bids: b.walls, asks: a.walls, imbalance: bs + as ? (bs - as) / (bs + as) : 0, reach: reach / mid };
      s.depthError = null;
    }

    atr(symbol) {
      const c = this.sym[symbol].candles.slice(-15);
      let t = 0;
      for (let i = 1; i < c.length; i++) t += Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
      return c.length > 1 ? t / (c.length - 1) : 0;
    }
    score(symbol, now) {
      now = now || Date.now();
      const s = this.sym[symbol], c = s.candles;
      if (c.length < 30 || !s.price) return null;
      const last = c.slice(-5), vol = last.reduce((t, x) => t + x.v, 0);
      const ratio = vol ? last.reduce((t, x) => t + 2 * x.b - x.v, 0) / vol : 0;
      const flow = clamp(ratio * 300, -100, 100);

      let buy = 0, sell = 0;
      for (const w of s.whales) if (now - w.t < 300e3) { if (w.side === 'BUY') buy += w.usd; else sell += w.usd; }
      const big = buy + sell ? (buy - sell) / (buy + sell) : 0;
      const imb = s.book && now - s.book.t < 60e3 ? s.book.imbalance : 0;
      const whale = clamp(big * 50 + imb * 100, -100, 100);

      const ema = (n) => c.reduce((e, x, i) => (i ? e + (x.c - e) * (2 / (n + 1)) : x.c), 0);
      const atr = this.atr(symbol) || s.price * 1e-4;
      let pv = 0, vv = 0;
      for (const x of c) { pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; }
      const vwap = vv ? pv / vv : s.price;
      const structure = clamp(((ema(9) - ema(21)) / atr) * 60 + ((s.price - vwap) / atr) * 10, -100, 100);

      const w = this.paper.weights;
      const total = (flow * w.flow + whale * w.whale + structure * w.structure) / (w.flow + w.whale + w.structure);
      return { total, flow, whale, structure, block: this.block(symbol, now), stopPct: Math.max(CFG.atrMult * atr / s.price, CFG.minStop) };
    }
    block(symbol, now) {
      const s = this.sym[symbol];
      if (this.status !== 'live' || now - s.tradeAt > 15000) return 'no fresh data';
      if (now - s.candles[s.candles.length - 1].t > 130e3) return 'candles are late';
      if (now < (this.paper.cooldown[symbol] || 0)) return 'cooling down';
      const today = dayKey(now);
      const lost = this.paper.journal.reduce((t, j) => (dayKey(j.t) === today ? t + j.pnl : t), 0);
      if (lost < -CFG.dayLossPct * CFG.startBalance) return 'daily loss limit';
      return null;
    }

    tick() {
      const now = Date.now();
      if (this.status === 'live' && now - this.lastMsg > CFG.staleMs) this.setStatus('stale', 'Feed went quiet. New paper trades are paused.');
      if (!this.paper.auto) return;
      for (const x of SYMBOLS) {
        if (this.paper.positions[x]) continue;
        const sc = this.score(x, now);
        if (sc && !sc.block && Math.abs(sc.total) >= CFG.enter) this.open(x, sc);
      }
    }
    open(symbol, sc) {
      const price = this.sym[symbol].price, side = sc.total > 0 ? 1 : -1;
      const stop = price * sc.stopPct;
      const notional = Math.min(this.paper.balance * CFG.riskPct / (sc.stopPct + 2 * CFG.fee), this.paper.balance * CFG.maxShare);
      if (!(notional > 0)) return;
      this.paper.positions[symbol] = {
        side, entry: price, qty: notional / price, sl: price - side * stop, tp: price + side * stop * CFG.reward,
        t: Date.now(), last: price, source: this.source, score: Math.round(sc.total),
        votes: { flow: sc.flow, whale: sc.whale, structure: sc.structure },
      };
      this.log(`Paper ${side > 0 ? 'LONG' : 'SHORT'} ${symbol} opened, score ${Math.round(sc.total)}`, side > 0 ? 'buy' : 'sell');
      this.save();
    }
    pnl(p, price) { return p.side * (price - p.entry) * p.qty - (p.entry + price) * p.qty * CFG.fee; }
    checkExit(symbol, price) {
      const p = this.paper.positions[symbol];
      if (!p || p.source !== this.source) return;
      p.last = price;
      if (p.side * (price - p.sl) <= 0) this.close(symbol, price, 'stop loss');
      else if (p.side * (price - p.tp) >= 0) this.close(symbol, price, 'take profit');
    }
    close(symbol, price, why) {
      const p = this.paper.positions[symbol];
      if (!p) return;
      delete this.paper.positions[symbol];
      const pnl = this.pnl(p, price), w = this.paper.weights, learned = {};
      if (why === 'stop loss' || why === 'take profit') {
        for (const k of Object.keys(w)) {
          const v = p.votes[k];
          if (Math.abs(v) < 10) continue;
          const right = (Math.sign(v) === p.side) === (pnl > 0);
          w[k] = clamp(w[k] * (right ? 1.05 : 0.95), 0.5, 2);
          learned[k] = right ? 5 : -5;
        }
      }
      this.paper.balance += pnl;
      this.paper.cooldown[symbol] = Date.now() + CFG.cooldownMs;
      this.paper.journal.unshift({ t: Date.now(), symbol, side: p.side, entry: p.entry, exit: price, pnl, why, learned });
      if (this.paper.journal.length > 200) this.paper.journal.length = 200;
      this.log(`Paper ${symbol} closed by ${why}: ${pnl >= 0 ? '+' : '−'}$${Math.abs(pnl).toFixed(2)}`, pnl >= 0 ? 'buy' : 'sell');
      this.save();
    }
    setAuto(on) { this.paper.auto = !!on; this.log(`Paper auto-trade ${on ? 'on' : 'paused'}`); this.save(); }
    reset() {
      const auto = this.paper.auto;
      this.paper = { auto, balance: CFG.startBalance, weights: { flow: 1, whale: 1, structure: 1 }, positions: {}, journal: [], cooldown: {} };
      this.log('Paper account reset');
      this.save();
    }

    stats(now) {
      const j = this.paper.journal, today = new Date(now).toDateString();
      const open = Object.values(this.paper.positions).reduce((t, p) => t + this.pnl(p, p.last), 0);
      const closed = this.paper.balance - CFG.startBalance;
      return {
        start: CFG.startBalance, open, closed, total: closed + open,
        today: j.reduce((t, x) => (new Date(x.t).toDateString() === today ? t + x.pnl : t), 0),
        wins: j.filter((x) => x.pnl > 0).length, losses: j.filter((x) => x.pnl <= 0).length,
      };
    }
    signals(now) {
      return SYMBOLS.map((x) => {
        const sc = this.score(x, now), p = this.paper.positions[x];
        return { symbol: x, total: sc && sc.total, block: sc && sc.block, side: p ? p.side : 0, pnl: p ? this.pnl(p, p.last) : 0 };
      });
    }

    view(symbol) {
      if (!SYMBOLS.includes(symbol)) symbol = SYMBOLS[0];
      const s = this.sym[symbol], now = Date.now();
      const profile = new Map();
      const cells = {};
      for (const [t, m] of s.cells) {
        cells[t] = [...m].map(([k, [sell, buy]]) => [k, sell, buy]);
        for (const [k, [a, b]] of m) profile.set(k, (profile.get(k) || 0) + a + b);
      }
      let poc = null, best = 0;
      for (const [k, v] of profile) if (v > best) { best = v; poc = (k + 0.5) * s.step; }
      const keepT = Object.keys(cells).slice(-15);
      const prices = {};
      for (const x of SYMBOLS) prices[x] = this.sym[x].price;
      return {
        symbol, now, status: this.status, source: this.source, sourceName: this.sourceName || '', age: this.lastMsg ? now - this.lastMsg : null,
        trades: this.trades, stats: this.stats(now), signals: this.signals(now),
        price: s.price, prices, step: s.step, poc, pocMinutes: s.cells.size, candles: s.candles.slice(-CFG.show),
        cells: Object.fromEntries(keepT.map((t) => [t, cells[t]])),
        book: s.book, depthError: s.depthError, whales: s.whales.slice(0, 12), score: this.score(symbol, now), enter: CFG.enter,
        paper: {
          auto: this.paper.auto, balance: this.paper.balance, weights: this.paper.weights, journal: this.paper.journal.slice(0, 30),
          positions: Object.entries(this.paper.positions).map(([x, p]) => ({ symbol: x, side: p.side, entry: p.entry, qty: p.qty, sl: p.sl, tp: p.tp, last: p.last, pnl: this.pnl(p, p.last) })),
        },
        logs: this.logs.slice(0, 20),
      };
    }
  }

  // Connects an engine to Binance. Tries futures first, then spot when futures sends nothing.
  function startFeed(engine, opts) {
    opts = opts || {};
    const sources = opts.sources || SOURCES;
    const WS = opts.WebSocket || WebSocket;
    const get = opts.fetch || ((u) => fetch(u, { signal: AbortSignal.timeout(8000) }));
    let i = 0, fails = 0, ws = null, gen = 0, depthPauseUntil = 0, stopped = false, retry = null, first = null;
    let bad = sources.map(() => false);

    const json = async (u) => {
      const r = await get(u);
      if (!r.ok) {
        if (r.status === 429 || r.status === 418) depthPauseUntil = Date.now() + 1000 * (Number(r.headers.get('retry-after')) || 120);
        throw new Error('HTTP ' + r.status);
      }
      return r.json();
    };
    async function history(src, g) {
      await Promise.all(SYMBOLS.map(async (x) => {
        try {
          const rows = await json(`${src.rest}/klines?symbol=${x}&interval=1m&limit=${CFG.keep}`);
          if (g !== gen) return;
          // The live stream may already hold a newer copy of the last candle: keep that one.
          const live = engine.sym[x].candles.slice();
          engine.onKlines(x, rows);
          for (const c of live) if (c.t >= rows[rows.length - 1][0]) engine.onKline(x, { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v, V: c.b });
        } catch (e) { if (g === gen) engine.log(`${x}: candle history did not load (${e.message}). It will build up live.`, 'warn'); }
      }));
    }
    async function depth() {
      const g = gen, src = sources[i];
      if (engine.status !== 'live' || Date.now() < depthPauseUntil) return;
      await Promise.all(SYMBOLS.map(async (x) => {
        try {
          const d = await json(`${src.rest}/depth?symbol=${x}&limit=1000`);
          if (g === gen) engine.onDepth(x, d.bids, d.asks);
        } catch (e) { if (g === gen) engine.sym[x].depthError = e.message; }
      }));
    }
    function fail(reason, had) {
      if (stopped) return;
      gen++;
      clearTimeout(first);
      const old = ws; ws = null;
      if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; try { old.close(); } catch (e) { /* already closed */ } }
      fails = had ? 0 : fails + 1;
      const from = sources[i].name;
      if (bad.every(Boolean)) bad = sources.map(() => false);
      if (!had) do { i = (i + 1) % sources.length; } while (bad[i]);
      engine.setStatus('offline');
      engine.log(`${from}: ${reason}. Trying ${sources[i].name}.`, 'warn');
      clearTimeout(retry);
      retry = setTimeout(connect, Math.min(1000 * Math.pow(2, Math.max(0, fails - 1)), 30000));
    }
    async function connect() {
      const g = ++gen;
      // Some regions get the futures stream but not futures history or order book. Then spot is the fuller feed.
      if (!bad[i]) {
        try { await json(`${sources[i].rest}/klines?symbol=${SYMBOLS[0]}&interval=1m&limit=1`); }
        catch (e) {
          if (g !== gen) return;
          bad[i] = true;
          engine.log(`${sources[i].name}: history not available here (${e.message}).`, 'warn');
          const other = sources.findIndex((x, k) => !bad[k]);
          if (other >= 0) { i = other; connect(); return; }
        }
        if (g !== gen) return;
      }
      const src = sources[i];
      let had = false;
      const streams = SYMBOLS.map((x) => `${x.toLowerCase()}@aggTrade/${x.toLowerCase()}@kline_1m`).join('/');
      try { ws = new WS(src.ws + streams); } catch (e) { fail('could not connect', false); return; }
      first = setTimeout(() => { if (g === gen && !had) fail('no data', false); }, CFG.firstDataMs);
      ws.onmessage = (ev) => {
        if (g !== gen) return;
        let d;
        try { d = JSON.parse(ev.data).data; } catch (e) { return; }
        if (!d || !engine.sym[d.s]) return;
        if (!had) {
          had = true; fails = 0;
          engine.setSource(src);
          history(src, g);
          engine.lastMsg = Date.now();
          engine.setStatus('live', `Live data from ${src.name}`);
          depth();
        }
        engine.lastMsg = Date.now();
        if (engine.status === 'stale') engine.setStatus('live', 'Feed is back');
        if (d.e === 'aggTrade') engine.onTrade(d.s, d);
        else if (d.e === 'kline') engine.onKline(d.s, d.k);
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (g === gen) fail(had ? 'connection dropped' : 'could not connect', had); };
    }
    connect();
    const timers = [
      setInterval(depth, CFG.depthMs),
      setInterval(() => {
        engine.tick();
        if (ws && engine.status === 'stale' && Date.now() - engine.lastMsg > 2 * CFG.staleMs) fail('connection went silent', true);
      }, 1000),
    ];
    return { stop() { stopped = true; gen++; timers.forEach(clearInterval); clearTimeout(retry); clearTimeout(first); if (ws) { ws.onclose = null; ws.close(); } } };
  }

  return { Engine, startFeed, SYMBOLS, SOURCES, CFG, niceStep };
});
