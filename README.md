# Apex terminal
- `dist/apex-terminal.html`: the whole terminal in one file. Open it in Chrome on a phone. No server needed.
- `index.html`: the same file, for GitHub Pages (Settings, Pages, branch `main`, folder `/`).
- `server.js`: the back end. `node server.js` (Node 22+, nothing to install), then open http://localhost:3000. It keeps scoring and paper trading with the page closed.
- `public/core.js`: market feed, agents and paper trading, shared by both. Trend, momentum and breakout agents trade on closed 4-hour candles; the rest only watch. `node build.js` rebuilds the single file.
- `npm test` runs the tests.

Settings: `PORT`, `APEX_PIN` (needed to use the buttons from another device), `DATA_FILE` (where paper trades are saved).
`render.yaml` is for hosting on Render. The free plan has no permanent disk, so paper trades there are lost on a restart.

Paper trading only. No exchange account, no API keys, no orders.
