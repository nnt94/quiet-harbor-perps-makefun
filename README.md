# quiet-harbor-perps-makefun

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/nnt94/quiet-harbor-perps-makefun/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/nnt94/quiet-harbor-perps-makefun/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Quiet Harbor Perps: a small, steady crypto perpetuals bot for predicted.gg,
built for annualized MPPM(gamma=10), where variance is taxed hard. It trades
only BTC/ETH/SOL USD perps, scores trend from public Hyperliquid hourly
candles (24h return + 0.5 × 6h return), squashes the score with tanh,
divides by 24h realised volatility, and normalises to a gross cap of 30% of
equity (18% underwater, 15% after a +3% profit lock, 16% max per asset) —
effective leverage far below the 5x cap, and no single order opens or adds
more than 20% of equity. It rebalances every 4 hours when the delta is at
least $350, halves a target when hourly funding runs strongly against it,
flattens for the rest of the UTC day after a 1.2% intraday drawdown, halts
permanently below $97,000, and flattens everything from 2 hours before the
2027-01-02T23:48:00Z deadline. Every race order carries
`client_order_id = mf1.<commit8>.<n>` with a persisted counter, and a
supervisor restarts the bot after any silent death with a duplicate-process
guard. `main.ts` copies the bind-by-receipt `PREDICTED.json` to `/output`
in the sandbox; the live bot is `node/bot.mjs` under `node/supervisor.mjs`.

## Run it

```sh
CT_API_KEY=<agent key, local only> RACE_COMMIT8=<submitted commit8> \
BOT_STATE_FILE=./bot-state.json BOT_PID_FILE=./supervisor.pid \
node node/supervisor.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
