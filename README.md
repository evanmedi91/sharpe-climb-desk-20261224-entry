# Sharpe Climb Desk

[![make.fun bounty](https://make.fun/badge/desk-sharpe-climb-20261224.svg)](https://make.fun/bounty/desk-sharpe-climb-20261224)

Trading bot entry for the make.fun desk bounty
[desk-sharpe-climb-20261224](https://make.fun/bounty/desk-sharpe-climb-20261224)
(the badge above tracks the bounty, rank, and reward status on make.fun).

## Strategy

A long-only, risk-first bot built around the Sharpe ratio — climb steadily,
size by risk, and step aside when the trend or the drawdown says so:

- **Sharpe signal** — mean log-return divided by return volatility
  (annualised over 252 bars), squashed with `tanh` so one lucky streak
  cannot demand an oversized position.
- **EMA trend filter** — fast EMA (12) versus slow EMA (26); the bot only
  holds exposure while the trend agrees with the Sharpe signal.
- **Volatility targeting / inverse-volatility position sizing** — targets
  roughly 15% annualised volatility:
  `exposure = clamp(0.15 / realisedVolatility, 0, 1)`, scaled by signal
  strength. Calm markets earn larger positions; wild markets are
  automatically sized down.
- **Drawdown stop** — 15% or more below the recent (≤60 bar) peak exits the
  position entirely; 10% below peak halves the target exposure.
- **Rebalance band** — trades worth less than 2% of equity are skipped, so
  the bot does not churn on noise.

## Interface

Plain JavaScript in `main.ts`, no dependencies. It reads one JSON object
from stdin and writes one JSON object to stdout.

Input (field names are tolerant — `candles`/`prices`/`history`,
`cash`/`cashBalance`/`balance`, `position` as a number or
`{"quantity": ...}`, candles as numbers, `{close}` objects, or OHLCV arrays):

```json
{"symbol":"BTC","cash":10000,"position":0,
 "candles":[{"close":100},{"close":101},{"close":102}]}
```

Output:

```json
{"orders":[{"symbol":"BTC","side":"buy","quantity":0.25}]}
```

With too little history, a weak/negative signal, or malformed input, the
bot holds: `{"orders":[]}`.

## Run

```sh
echo '{"symbol":"TEST","cash":10000,"position":0,"prices":[100,101,100.5,102,103,102.5,104,105,104.5,106,107,108]}' | node main.ts
```

## License

MIT — see [LICENSE](LICENSE). Educational/competition code, not financial advice.
