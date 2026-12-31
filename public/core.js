// Apex engine. The same file runs in the browser (phone, no server) and in Node (server.js).
// Market data: Binance public feeds, no API key. Trades: paper only. There is no order code here.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Apex = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT'];
  const SOURCES = [
    { id: 'futures', name: 'Binance Futures', ws: 'wss://fstream.binance.com/market/stream?streams=', rest: 'https://fapi.binance.com/fapi/v1', fill: 'spot', book: 'wss://fstream.binance.com/public/stream?streams=' },
    { id: 'spot', name: 'Binance Spot', ws: 'wss://data-stream.binance.vision/stream?streams=', rest: 'https://data-api.binance.vision/api/v3' },
  ];
  const CFG = {
    whaleUsd: 50000, keep: 120, show: 60, startBalance: 10000, fee: 0.0005,
    share: 0.2, dayLossPct: 0.05, staleMs: 20000, firstDataMs: 10000, depthMs: 10000,
    slowMs: 4 * 3600e3, emaFast: 60, emaSlow: 180, momentum: 180, breakout: 120, // 4-hour candles: 10, 30, 30 and 20 days
  };
  // Scalping: 10% of balance a trade, target 0.3%, stop 0.15%, out after 15 minutes. Same rule as the 12-day test.
  // Enters with a resting limit order (0.02% fee) that only fills when the price trades through it. Stops pay 0.05% plus slippage.
  const SCALP = {
    share: 0.1, target: 0.003, stop: 0.0015, maxMs: 15 * 60e3, maker: 0.0002, slip: 0.0001, orderMs: 30e3,
    sameSide: 2, lossesInRow: 3, pauseMs: 30 * 60e3,
  };
  const today = (t) => new Date(t).toDateString();
  function account(s) {
    s = s && typeof s === 'object' ? s : {};
    const j = Array.isArray(s.journal) ? s.journal : [], key = today(Date.now());
    return {
      balance: Number.isFinite(s.balance) ? s.balance : CFG.startBalance, positions: s.positions || {}, journal: j,
      wins: s.wins ?? j.filter((x) => x.pnl > 0).length, losses: s.losses ?? j.filter((x) => x.pnl <= 0).length, fees: s.fees || 0, funding: s.funding || 0,
      orders: {}, streak: s.streak || 0, pauseUntil: s.pauseUntil || 0,
      day: s.day || { key, pnl: j.reduce((t, x) => (today(x.t) === key ? t + x.pnl : t), 0) },
    };
  }
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const niceStep = (x) => {
    const p = Math.pow(10, Math.floor(Math.log10(x)));
    const m = x / p;
    return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
  };
  // The three agents that trade. c = closed 4-hour candles [time, high, low, close], oldest first.
  // Same rule as the four-year test: at least two of the three must agree.
  function slowVotes(c) {
    if (c.length < CFG.emaSlow * 3) return null;
    let fast = c[0][3], slow = c[0][3], brk = 0;
    for (let i = 0; i < c.length; i++) {
      const x = c[i][3];
      fast += (x - fast) * (2 / (CFG.emaFast + 1));
      slow += (x - slow) * (2 / (CFG.emaSlow + 1));
      if (i >= CFG.breakout) {
        let hi = -Infinity, lo = Infinity;
        for (let k = i - CFG.breakout; k < i; k++) { if (c[k][1] > hi) hi = c[k][1]; if (c[k][2] < lo) lo = c[k][2]; }
        if (x > hi) brk = 1; else if (x < lo) brk = -1;
      }
    }
    const last = c[c.length - 1][3], then = c[c.length - 1 - CFG.momentum][3];
    const trend = Math.sign(fast - slow), momentum = Math.sign(last / then - 1);
    return { t: c[c.length - 1][0], trend, momentum, breakout: brk, side: Math.sign(trend + momentum + brk), gap: fast / slow - 1, change: last / then - 1 };
  }


  class Engine {
    constructor(saved, onSave) {
      this.onSave = onSave || (() => {});
      const s = saved && typeof saved === 'object' ? saved : {};
      this.paper = Object.assign(account(s), { auto: s.auto !== false });
      this.scalp = account(s.scalp);
      this.source = null;
      this.status = 'connecting';
      this.lastMsg = 0;
      this.logs = [];
      this.trades = 0; // market trades read since start: proof that the feed moves
      this.sym = {};
      for (const x of SYMBOLS) this.sym[x] = this.blank();
    }
    blank() { return { candles: [], cells: new Map(), step: 0, price: 0, tradeAt: 0, lastId: 0, whales: [], book: null, depthError: null, slow: [], votes: null, secs: [], inside: null, fund: null, lv: null }; }
    save() { this.onSave(this.exportState()); }
    exportState() { return JSON.parse(JSON.stringify(Object.assign({}, this.paper, { scalp: this.scalp }))); }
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
        if (p && !p.v) this.close(x, p.last, 'bot updated');
        else if (p && p.source !== src.id) this.close(x, p.last, 'feed changed');
        delete this.scalp.orders[x];
        const q = this.scalp.positions[x];
        if (q && q.source !== src.id) this.close(x, q.last, 'feed changed', this.scalp);
      }
    }

    // filled = past candles borrowed from spot: they never replace a real futures candle.
    onKlines(symbol, rows, filled) {
      const s = this.sym[symbol];
      if (filled) {
        const first = Math.min(...s.candles.filter((c) => !c.f).map((c) => c.t));
        s.candles = [...rows.filter((r) => r[0] < first).map((r) => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], b: +r[9], f: 1 })), ...s.candles.filter((c) => !c.f)].slice(-CFG.keep);
        return;
      }
      const m = new Map(s.candles.map((c) => [c.t, c]));
      for (const r of rows) m.set(r[0], { t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], b: +r[9] });
      s.candles = [...m.values()].sort((a, b) => a.t - b.t).slice(-CFG.keep);
    }
    onSlow(symbol, rows, now) {
      const s = this.sym[symbol], m = new Map(s.slow.map((c) => [c[0], c]));
      for (const r of rows) if (r[0] + CFG.slowMs <= now) m.set(r[0], [r[0], +r[2], +r[3], +r[4]]); // closed candles only
      s.slow = [...m.values()].sort((a, b) => a[0] - b[0]).slice(-1000);
      s.votes = slowVotes(s.slow);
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
      const pos = this.paper.positions[symbol];
      if (pos && pos.source === this.source) pos.last = price;
      const sec = Math.floor(d.T / 1000);
      let b = s.secs[s.secs.length - 1];
      if (!b || b.t < sec) { b = { t: sec, v: 0, d: 0 }; s.secs.push(b); if (s.secs.length > 20) s.secs.shift(); }
      b.v += qty; b.d += d.m ? -qty : qty;
      const o = this.scalp.orders[symbol];
      if (o && o.side * (price - o.price) < 0) { delete this.scalp.orders[symbol]; this.open(symbol, o.side, this.scalp, o.agent, o.price); }
      const q = this.scalp.positions[symbol];
      if (q && q.source === this.source) {
        q.last = price;
        const move = q.side * (price / q.entry - 1);
        if (move <= -SCALP.stop) this.close(symbol, price * (1 - q.side * SCALP.slip), 'stop loss', this.scalp);
        else if (move > SCALP.target) this.close(symbol, q.entry * (1 + q.side * SCALP.target), 'take profit', this.scalp, SCALP.maker);
      }
    }
    // Futures holders pay each other every few hours. A positive rate: longs pay shorts.
    onFunding(symbol, price, rate, next) {
      const s = this.sym[symbol], was = s.fund;
      if (!(next > 0) || !Number.isFinite(rate)) return;
      s.fund = { rate, next };
      if (!was || next <= was.next || Date.now() < was.next) return;
      for (const a of [this.paper, this.scalp]) {
        const p = a.positions[symbol];
        if (!p || p.t >= was.next) continue;
        const got = -p.side * was.rate * p.qty * price;
        a.balance += got; a.funding += got;
        a.day = { key: today(Date.now()), pnl: this.dayPnl(a, Date.now()) + got };
        this.log(`${symbol} funding ${got >= 0 ? 'received' : 'paid'}: $${Math.abs(got).toFixed(2)}`, got >= 0 ? 'buy' : 'sell');
        this.save();
      }
    }
    // Live changes to the order book. Every message carries the new full size of each price it names.
    onBookChange(symbol, bids, asks) {
      const s = this.sym[symbol], v = s.lv || (s.lv = { since: Date.now(), b: new Map(), a: new Map() });
      for (const [m, rows] of [[v.b, bids], [v.a, asks]]) for (const [p, q] of rows) if (+q) m.set(+p, +q); else m.delete(+p);
    }
    buildBook(symbol) {
      const s = this.sym[symbol], v = s.lv;
      if (!v || !s.price || Date.now() - v.since < 5000) return false;
      const near = (m, d) => [...m].filter(([p]) => Math.abs(p / s.price - 1) < 0.01).sort((x, y) => d * (x[0] - y[0]));
      const bids = near(v.b, -1), asks = near(v.a, 1);
      if (bids.length < 10 || asks.length < 10) return false;
      this.onDepth(symbol, bids, asks);
      s.book.since = v.since;
      return true;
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
      const whale = big * 100;

      const ema = (n) => c.reduce((e, x, i) => (i ? e + (x.c - e) * (2 / (n + 1)) : x.c), 0);
      const atr = this.atr(symbol) || s.price * 1e-4;
      let pv = 0, vv = 0;
      for (const x of c) { pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; }
      const vwap = clamp(((s.price - (vv ? pv / vv : s.price)) / atr) * 20, -100, 100);
      const structure = clamp(((ema(9) - ema(21)) / atr) * 60, -100, 100);

      return { flow, whale, structure, vwap };
    }
    // What is happening inside the candle that is still forming.
    readInside(symbol, now) {
      const s = this.sym[symbol], c = s.candles, k = c[c.length - 1];
      if (c.length < 31 || !s.price || now - k.t > 61e3 + 5000) return null;
      const sec = clamp((now - k.t) / 1000, 1, 60);
      const avg = c.slice(-31, -1).reduce((t, x) => t + x.v, 0) / 1800; // normal volume per second, last 30 minutes
      if (!(avg > 0)) return null;
      const from = Math.floor(now / 1000) - 10, ten = s.secs.filter((x) => x.t > from);
      const v10 = ten.reduce((t, x) => t + x.v, 0), d10 = ten.reduce((t, x) => t + x.d, 0);
      const ratio = k.v ? (2 * k.b - k.v) / k.v : 0, pace = k.v / (avg * sec), r10 = v10 ? d10 / v10 : 0, burst = v10 / (avg * 10);
      const move = Math.sign(s.price - k.o), x = s.price;
      // Support and resistance: lowest and highest price of the last hour, leaving out the last 3 minutes.
      const hour = c.length >= 64 ? c.slice(-64, -4) : null;
      const support = hour && Math.min(...hour.map((m) => m.l)), resist = hour && Math.max(...hour.map((m) => m.h));
      let level = 0;
      if (hour && k.l <= support * 1.0003 && x > support && x < support * 1.001 && r10 > 0.3) level = 1;
      else if (hour && k.h >= resist * 0.9997 && x < resist && x > resist * 0.999 && r10 < -0.3) level = -1;
      return {
        sec, ratio, pace, r10, burst, change: s.price / k.o - 1, support, resist,
        level, // price touched the level and turned back with the last 10 seconds of trading
        // Heavy buying that cannot lift the price: sellers are absorbing it, so go against it. Same the other way round.
        absorb: sec >= 15 && Math.abs(ratio) > 0.4 && pace > 1.5 && move && move === -Math.sign(ratio) ? move : 0,
        // A sudden one-sided rush in the last 10 seconds tends to give a little back.
        fade: burst > 5 && Math.abs(r10) > 0.6 ? -Math.sign(r10) : 0,
      };
    }
    scalpBlock(symbol, now) {
      const s = this.sym[symbol];
      if (this.status !== 'live' || now - s.tradeAt > 15e3) return 'no fresh data';
      if (!s.inside) return 'loading';
      if (now < this.scalp.pauseUntil) return 'losses in a row';
      if (this.dayPnl(this.scalp, now) < -CFG.dayLossPct * CFG.startBalance) return 'daily loss limit';
      return null;
    }
    dayPnl(a, now) { return a.day.key === today(now) ? a.day.pnl : 0; }
    // The risk agent: reasons not to open a new trade.
    block(symbol, now) {
      const s = this.sym[symbol];
      if (!s.votes) return 'loading';
      if (this.status !== 'live' || now - s.tradeAt > 60e3) return 'no fresh data';
      if (now - s.votes.t > 2 * CFG.slowMs + 15 * 60e3) return 'candles are late';
      if (this.dayPnl(this.paper, now) < -CFG.dayLossPct * CFG.startBalance) return 'daily loss limit';
      return null;
    }

    tick() {
      const now = Date.now();
      if (this.status === 'live' && now - this.lastMsg > CFG.staleMs) this.setStatus('stale', 'Feed went quiet. New paper trades are paused.');
      for (const x of SYMBOLS) {
        const s = this.sym[x];
        s.inside = this.readInside(x, now);
        const no = this.scalpBlock(x, now), q = this.scalp.positions[x];
        if (q && no !== 'no fresh data' && now - q.t > SCALP.maxMs) this.close(x, s.price * (1 - q.side * SCALP.slip), 'time up', this.scalp);
        const o = this.scalp.orders[x];
        if (o && (no || !this.paper.auto || now - o.t > SCALP.orderMs)) delete this.scalp.orders[x];
        else if (!q && !o && !no && this.paper.auto) {
          const i = s.inside, go = i.absorb || i.fade || i.level;
          const same = [...Object.values(this.scalp.positions), ...Object.values(this.scalp.orders)].filter((p) => p.side === go).length;
          if (go && same < SCALP.sameSide) this.scalp.orders[x] = { side: go, price: s.price, t: now, agent: i.absorb ? 'Absorption' : i.fade ? 'Burst' : 'Support/Resistance' };
        }
      }
      for (const x of SYMBOLS) {
        const why = this.block(x, now), p = this.paper.positions[x];
        if (why && why !== 'daily loss limit') continue;
        const side = this.sym[x].votes.side;
        if (p && p.side !== side) this.close(x, this.sym[x].price, 'agents changed');
        if (!this.paper.positions[x] && side && this.paper.auto && !why) this.open(x, side);
      }
    }
    equity(a) { return Object.values(a.positions).reduce((t, p) => t + this.pnl(p, p.last), a.balance); }
    open(symbol, side, a, agent, at) {
      a = a || this.paper;
      const price = at || this.sym[symbol].price, notional = this.equity(a) * (a === this.scalp ? SCALP.share : CFG.share); // all coins together never pass the balance
      if (!(notional > 0)) return;
      a.positions[symbol] = { v: 2, side, entry: price, qty: notional / price, t: Date.now(), last: price, source: this.source, agent, feeIn: at ? SCALP.maker : CFG.fee };
      this.log(`${a === this.scalp ? 'Scalp' : 'Slow'} ${side > 0 ? 'LONG' : 'SHORT'} ${symbol} opened${agent ? ', ' + agent : ''}`, side > 0 ? 'buy' : 'sell');
      this.save();
    }
    fees(p, price, out) { return (p.entry * (p.feeIn ?? CFG.fee) + price * (out ?? CFG.fee)) * p.qty; }
    pnl(p, price, out) { return p.side * (price - p.entry) * p.qty - this.fees(p, price, out); }
    close(symbol, price, why, a, out) {
      a = a || this.paper;
      const p = a.positions[symbol], now = Date.now();
      if (!p) return;
      delete a.positions[symbol];
      const pnl = this.pnl(p, price, out);
      a.balance += pnl;
      a.fees += this.fees(p, price, out);
      a.streak = pnl > 0 ? 0 : a.streak + 1;
      if (a === this.scalp && a.streak >= SCALP.lossesInRow) { a.streak = 0; a.pauseUntil = now + SCALP.pauseMs; }
      if (pnl > 0) a.wins++; else a.losses++;
      a.day = { key: today(now), pnl: this.dayPnl(a, now) + pnl };
      a.journal.unshift({ t: now, symbol, side: p.side, entry: p.entry, exit: price, pnl, why, secs: Math.round((now - p.t) / 1000), agent: p.agent });
      if (a.journal.length > 200) a.journal.length = 200;
      this.log(`${a === this.scalp ? 'Scalp' : 'Slow'} ${symbol} closed, ${why}: ${pnl >= 0 ? '+' : '−'}$${Math.abs(pnl).toFixed(2)}`, pnl >= 0 ? 'buy' : 'sell');
      this.save();
    }
    setAuto(on) { this.paper.auto = !!on; this.log(`Paper auto-trade ${on ? 'on' : 'paused'}`); this.save(); }
    reset() {
      const auto = this.paper.auto;
      this.paper = Object.assign(account(), { auto });
      this.scalp = account();
      this.log('Paper account reset');
      this.save();
    }

    stats(now, a) {
      a = a || this.paper;
      const open = Object.values(a.positions).reduce((t, p) => t + this.pnl(p, p.last), 0), closed = a.balance - CFG.startBalance;
      return { start: CFG.startBalance, open, closed, total: closed + open, today: this.dayPnl(a, now), wins: a.wins, losses: a.losses, fees: a.fees, gross: closed + a.fees - a.funding, funding: a.funding };
    }
    positions(a) { return Object.entries(a.positions).map(([x, p]) => ({ symbol: x, side: p.side, entry: p.entry, qty: p.qty, last: p.last, t: p.t, agent: p.agent, pnl: this.pnl(p, p.last) })); }
    signals(now) {
      return SYMBOLS.map((x) => {
        const p = this.paper.positions[x];
        return { symbol: x, fund: this.sym[x].fund, votes: this.sym[x].votes, block: this.block(x, now), side: p ? p.side : 0, pnl: p ? this.pnl(p, p.last) : 0 };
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
        symbol, now, status: this.status, source: this.source, sourceName: this.sourceName || '', filled: !!this.filled, age: this.lastMsg ? now - this.lastMsg : null,
        trades: this.trades, stats: this.stats(now), signals: this.signals(now),
        price: s.price, prices, step: s.step, poc, pocMinutes: s.cells.size, candles: s.candles.slice(-CFG.show),
        cells: Object.fromEntries(keepT.map((t) => [t, cells[t]])),
        book: s.book, depthError: s.depthError, whales: s.whales.slice(0, 12), score: this.score(symbol, now), nextSlow: (Math.floor(now / CFG.slowMs) + 1) * CFG.slowMs,
        paper: {
          auto: this.paper.auto, balance: this.paper.balance, journal: this.paper.journal.slice(0, 30),
          positions: this.positions(this.paper),
        },
        scalp: {
          stats: this.stats(now, this.scalp), positions: this.positions(this.scalp), journal: this.scalp.journal.slice(0, 30), pauseUntil: this.scalp.pauseUntil,
          signals: SYMBOLS.map((x) => { const p = this.scalp.positions[x]; return { symbol: x, order: this.scalp.orders[x] || null, inside: this.sym[x].inside, block: this.scalpBlock(x, now), side: p ? p.side : 0, pnl: p ? this.pnl(p, p.last) : 0 }; }),
        },
        logs: this.logs.slice(0, 20),
      };
    }
  }

  // Connects an engine to Binance. Tries futures first, then spot when futures sends nothing.
  // Some places get the live futures stream but not futures history or order book. Then only the past candles come
  // from spot, scaled to futures price and volume; the order book is built from the futures stream of changes.
  function startFeed(engine, opts) {
    opts = opts || {};
    const sources = opts.sources || SOURCES;
    const WS = opts.WebSocket || WebSocket;
    const get = opts.fetch || ((u) => fetch(u, { signal: AbortSignal.timeout(8000) }));
    let bookWs = null, focus = opts.symbols || SYMBOLS;
    let fill = null, day = {}, conv = {};
    let i = 0, fails = 0, ws = null, gen = 0, depthPauseUntil = 0, stopped = false, retry = null, first = null;

    const json = async (u) => {
      const r = await get(u);
      if (!r.ok) {
        if (r.status === 429 || r.status === 418) depthPauseUntil = Date.now() + 1000 * (Number(r.headers.get('retry-after')) || 120);
        throw new Error('HTTP ' + r.status);
      }
      return r.json();
    };
    // How much higher the futures price is, and how much more it trades in a day, than spot.
    async function scale(x, g) {
      for (let n = 0; n < 40 && g === gen && !(day[x] && day[x].v > 0); n++) await new Promise((r) => setTimeout(r, 250));
      if (g !== gen || !day[x]) throw new Error('no futures price yet');
      const d = await json(`${fill.rest}/ticker/24hr?symbol=${x}&type=MINI`);
      const k = { p: (engine.sym[x].price || day[x].c) / d.lastPrice, v: day[x].v / d.volume };
      if (!(Math.abs(k.p - 1) < 0.05) || !(k.v > 0)) throw new Error('spot and futures do not match');
      return (conv[x] = k);
    }
    const convert = (rows, k) => rows.map((r) => [r[0], r[1] * k.p, r[2] * k.p, r[3] * k.p, r[4] * k.p, r[5] * k.v, 0, 0, 0, r[9] * k.v]);
    async function history(src, g) {
      await Promise.all(SYMBOLS.map(async (x) => {
        try {
          if (fill) {
            const k = await scale(x, g), old = await json(`${fill.rest}/klines?symbol=${x}&interval=1m&limit=${CFG.keep}`);
            if (g === gen) engine.onKlines(x, convert(old, k), true);
            return;
          }
          const rows = await json(`${src.rest}/klines?symbol=${x}&interval=1m&limit=${CFG.keep}`);
          if (g !== gen) return;
          // The live stream may already hold a newer copy of the last candle: keep that one.
          const live = engine.sym[x].candles.slice();
          engine.onKlines(x, rows);
          for (const c of live) if (c.t >= rows[rows.length - 1][0]) engine.onKline(x, { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v, V: c.b });
        } catch (e) { if (g === gen) engine.log(`${x}: candle history did not load (${e.message}). It will build up live.`, 'warn'); }
      }));
    }
    let slowAt = 0, slowBusy = false;
    async function slow() {
      const g = gen, src = sources[i], now = Date.now();
      if (engine.status !== 'live' || slowBusy || now < slowAt) return;
      slowBusy = true;
      let ok = true;
      await Promise.all(SYMBOLS.map(async (x) => {
        try {
          const k = fill && await scale(x, g);
          let rows = await json(`${(fill || src).rest}/klines?symbol=${x}&interval=4h&limit=${!fill && engine.sym[x].slow.length ? 10 : 1000}`);
          if (k) rows = convert(rows, k);
          if (g === gen) engine.onSlow(x, rows, Date.now()); else ok = false;
        } catch (e) { ok = false; }
      }));
      slowBusy = false;
      // Next look: 5 seconds after the next 4-hour close, or in 15 seconds when something failed.
      slowAt = ok ? Math.min((Math.floor(now / CFG.slowMs) + 1) * CFG.slowMs + 5000, now + 30 * 60e3) : Date.now() + 15000;
    }
    async function depth() {
      const g = gen, src = sources[i];
      if (engine.status !== 'live' || Date.now() < depthPauseUntil) return;
      await Promise.all((fill ? focus : SYMBOLS).map(async (x) => {
        try {
          if (fill && (!conv[x] || engine.sym[x].lv)) return; // the live futures book is there
          const d = await json(`${(fill || src).rest}/depth?symbol=${x}&limit=1000`), k = fill ? engine.sym[x].price / ((+d.bids[0][0] + +d.asks[0][0]) / 2) : 1;
          const move = (rows) => (fill ? rows.map(([p, q]) => [p * k, q]) : rows);
          if (g === gen) engine.onDepth(x, move(d.bids), move(d.asks));
        } catch (e) { if (g === gen) engine.sym[x].depthError = e.message; }
      }));
    }
    // The futures book as a live stream, for the coins on screen, where the full book cannot be asked for.
    function book() {
      const old = bookWs; bookWs = null;
      if (old) { old.onmessage = old.onclose = null; try { old.close(); } catch (e) { /* already closed */ } }
      for (const x of SYMBOLS) engine.sym[x].lv = null;
      if (stopped || !fill || !sources[i].book || engine.status === 'offline') return;
      let w;
      try { w = new WS(sources[i].book + focus.map((x) => `${x.toLowerCase()}@depth@500ms`).join('/')); } catch (e) { return; }
      bookWs = w;
      w.onmessage = (ev) => {
        let d; try { d = JSON.parse(ev.data).data; } catch (e) { return; }
        if (d && d.e === 'depthUpdate' && engine.sym[d.s]) engine.onBookChange(d.s, d.b, d.a);
      };
      w.onerror = () => {};
      w.onclose = () => { if (bookWs === w) { bookWs = null; for (const x of SYMBOLS) engine.sym[x].lv = null; setTimeout(() => { if (!bookWs) book(); }, 5000); } };
    }
    function fail(reason, had) {
      if (stopped) return;
      gen++;
      clearTimeout(first);
      const old = ws; ws = null;
      if (old) { old.onopen = old.onmessage = old.onclose = old.onerror = null; try { old.close(); } catch (e) { /* already closed */ } }
      fails = had ? 0 : fails + 1;
      const from = sources[i].name;
      if (!had) i = (i + 1) % sources.length;
      engine.setStatus('offline');
      book();
      engine.log(`${from}: ${reason}. Trying ${sources[i].name}.`, 'warn');
      clearTimeout(retry);
      retry = setTimeout(connect, Math.min(1000 * Math.pow(2, Math.max(0, fails - 1)), 30000));
    }
    async function connect() {
      const g = ++gen;
      let borrow = null;
      if (sources[i].fill) {
        try { await json(`${sources[i].rest}/klines?symbol=${SYMBOLS[0]}&interval=1m&limit=1`); }
        catch (e) {
          if (g !== gen) return;
          borrow = sources.find((x) => x.id === sources[i].fill) || null;
          engine.log(`${sources[i].name}: past candles not available here (${e.message}). Live data is futures, past candles come from ${borrow ? borrow.name : 'nowhere'}.`, 'warn');
        }
        if (g !== gen) return;
      }
      fill = borrow; day = {}; conv = {};
      engine.filled = !!fill;
      const src = sources[i];
      let had = false;
      const streams = SYMBOLS.map((x) => `${x.toLowerCase()}@aggTrade/${x.toLowerCase()}@kline_1m${sources[i].fill ? `/${x.toLowerCase()}@markPrice` : ''}${fill ? `/${x.toLowerCase()}@miniTicker` : ''}`).join('/');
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
          slowAt = 0;
          slow();
          depth();
          book();
        }
        engine.lastMsg = Date.now();
        if (engine.status === 'stale') engine.setStatus('live', 'Feed is back');
        if (d.e === 'aggTrade') engine.onTrade(d.s, d);
        else if (d.e === 'kline') engine.onKline(d.s, d.k);
        else if (d.e === 'markPriceUpdate') engine.onFunding(d.s, +d.p, +d.r, d.T);
        else if (d.e === '24hrMiniTicker') day[d.s] = { c: +d.c, v: +d.v };
      };
      ws.onerror = () => {};
      ws.onclose = () => { if (g === gen) fail(had ? 'connection dropped' : 'could not connect', had); };
    }
    connect();
    const timers = [
      setInterval(depth, CFG.depthMs),
      setInterval(slow, 2000),
      setInterval(() => { for (const x of focus) engine.buildBook(x); }, 2000),
      setInterval(() => {
        engine.tick();
        if (ws && engine.status === 'stale' && Date.now() - engine.lastMsg > 2 * CFG.staleMs) fail('connection went silent', true);
      }, 1000),
    ];
    return { focus(x) { if (focus[0] === x && focus.length === 1) return; focus = [x]; if (fill && engine.status === 'live') { book(); depth(); } }, stop() { stopped = true; book(); gen++; timers.forEach(clearInterval); clearTimeout(retry); clearTimeout(first); if (ws) { ws.onclose = null; ws.close(); } } };
  }

  return { Engine, startFeed, slowVotes, SCALP, SYMBOLS, SOURCES, CFG, niceStep };
});
