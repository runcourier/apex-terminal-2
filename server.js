// Apex back end: node server.js   (Node 22 or newer, nothing to install)
// Keeps the Binance feed, scores and paper trades running even while the phone is locked.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Engine, startFeed, SYMBOLS, SOURCES } = require('./public/core.js');

const PORT = Number(process.env.PORT) || 3000;
const PIN = process.env.APEX_PIN || '';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data', 'paper.json');
const sources = process.env.APEX_SOURCES ? JSON.parse(process.env.APEX_SOURCES) : SOURCES; // tests only

let saved = null;
try { saved = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch (e) {
  if (e.code !== 'ENOENT') { console.error(`Cannot read ${DATA}: ${e.message}. Fix or remove it first.`); process.exit(1); }
}
const save = (state) => {
  try {
    fs.mkdirSync(path.dirname(DATA), { recursive: true });
    fs.writeFileSync(DATA + '.tmp', JSON.stringify(state));
    fs.renameSync(DATA + '.tmp', DATA);
  } catch (e) { console.error('Could not save paper trades:', e.message); }
};
const engine = new Engine(saved, save);
const feed = startFeed(engine, { sources });
setInterval(() => { if (Object.keys(engine.paper.positions).length || Object.keys(engine.scalp.positions).length) engine.save(); }, 10000);

const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/core.js': ['core.js', 'text/javascript; charset=utf-8'] };
const clients = new Set();
setInterval(() => {
  const cache = {};
  for (const c of clients) {
    if (c.res.writableNeedDrain) continue; // slow phone: skip a frame, do not queue
    cache[c.symbol] = cache[c.symbol] || `data: ${JSON.stringify(engine.view(c.symbol))}\n\n`;
    c.res.write(cache[c.symbol]);
  }
}, 1000);

const same = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());
let badPins = 0;
setInterval(() => { badPins = 0; }, 60000);
// With no PIN set, only this same machine may press the buttons. Everyone else can only watch.
function allowed(req) {
  const given = req.headers['x-apex-pin'];
  if (given === undefined) return false; // custom header: other websites cannot send it
  if (!PIN) return /^(::1|127\.|::ffff:127\.)/.test(req.socket.remoteAddress || '') && !req.headers['x-forwarded-for'];
  if (badPins >= 10) return false;
  if (same(String(given), PIN)) return true;
  badPins++;
  return false;
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && FILES[url.pathname]) {
    const [f, type] = FILES[url.pathname];
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', f)));
  }
  if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { app: 'apex', status: engine.status, source: engine.source });
  if (req.method === 'GET' && url.pathname === '/api/stream') {
    if (clients.size >= 50) return send(res, 503, { error: 'too many viewers' });
    const symbol = SYMBOLS.includes(url.searchParams.get('symbol')) ? url.searchParams.get('symbol') : SYMBOLS[0];
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    res.write(`data: ${JSON.stringify(engine.view(symbol))}\n\n`);
    const c = { res, symbol };
    clients.add(c);
    res.on('close', () => clients.delete(c));
    return;
  }
  if (req.method === 'POST' && ['/api/auto/on', '/api/auto/off', '/api/reset'].includes(url.pathname)) {
    if (!allowed(req)) return send(res, 403, { error: PIN ? 'Wrong PIN' : 'Set APEX_PIN on the server to use the buttons from another device' });
    if (url.pathname === '/api/reset') engine.reset(); else engine.setAuto(url.pathname.endsWith('/on'));
    return send(res, 200, { ok: true });
  }
  send(res, 404, { error: 'not found' });
});
server.listen(PORT, () => console.log(`Apex is on http://localhost:${PORT}${PIN ? '' : ' (no APEX_PIN: buttons work on this machine only)'}`));
const quit = () => { engine.save(); feed.stop(); process.exit(0); };
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
