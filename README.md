# stocks-race-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ayubzoel/stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ayubzoel/stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Dip Rider Stocks — a dip-buying bot for the make.fun tokenized-stocks race. Long only, no leverage, $1,000 paper, four xStocks on Raydium CLMM quoted in USDC: NVDAX, QQQX, SPYX, TSLAX. One-minute bars, protocol agent-fun/bars-replay/v1.

- **Entry (per asset):** RSI(14) below 35 and rising, with RSI below 30 at least once in the last 5 bars; close within 5 bps of the 20-bar low; Bollinger %B below 0.1; pullback of at least 30 bps from the session high; at least 60 bars of history. First slice 25% of equity, second slice 25% when the dip makes a fresh 20-bar low.
- **Exit (per position):** half sells at +80 bps, the rest on a 100 bps trailing stop from the position's peak value. After a full exit the asset is disarmed until its RSI rises above 45.
- **Dev result (official grader, frozen 24h window):** net PnL **+$3.90** (dev gate: PnL > $0 — pass), 20 trades over 4 symbols, win rate 0.50, max drawdown 1.36%, 0 rejected, deterministic byte-identical regrade.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=v916a3tf&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
