# Apex terminal
- `dist/apex-terminal.html`: the whole terminal in one file. Open it in Chrome on a phone. No server needed.
- `index.html`: the same file, for GitHub Pages (Settings, Pages, branch `main`, folder `/`).
- `server.js`: the back end. `node server.js` (Node 22+, nothing to install), then open http://localhost:3000. It keeps scoring and paper trading with the page closed.
- `public/core.js`: market feed, agents and paper trading, shared by both. Trend, momentum and breakout agents trade on closed 4-hour candles; the rest only watch. `node build.js` rebuilds the single file.
- `npm test` runs the tests.

Settings: `PORT`, `APEX_PIN` (needed to use the buttons from another device), `DATA_FILE` (where paper trades are saved).
`render.yaml` is for hosting on Render. The free plan has no permanent disk, so paper trades there are lost on a restart.

Paper trading only. No exchange account, no API keys, no orders.

## Scalping bot (paper only)

Reads the forming candle every second. Enters with a limit order (0.02% fee) that fills only when price trades through it. Target 0.3%, stop 0.15% (0.05% fee plus 0.01% slippage), 15 minute limit. At most two trades on one side, a 30 minute pause after three losses in a row, and no new entries after a 5% daily loss.

Test on 12 days of real one-second data (BTC, ETH, SOL): it still loses about 0.07% to 0.08% a trade after fees, against 0.11% to 0.12% with market orders. No rule tested made money in both halves. Do not use it with real money.

## Futures data

The board uses the Binance Futures live stream for prices, trades and new candles. Where Binance does not serve futures history (HTTP 451 or no browser access), past candles and the order book come from Binance Spot, scaled to the futures price and daily volume, and the status line says so. All back tests above used Spot data.
