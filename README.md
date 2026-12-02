[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mift2609/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mift2609/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Trend rotation bot for tokenized stocks

A make.fun entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400): a Node 22 bot (`main.ts`) that trades NVDAX, QQQX, SPYX and TSLAX minute by minute on 1-minute bars, starting from $1,000 of paper USDC.

## Strategy

One-minute bars of single stocks are mostly noise, and a full round trip costs
about 42 bps in fees, slippage and pool impact, so the bot trades rarely and
only into confirmed multi-hour trends:

- **Trend rank:** each symbol's trailing 120-bar return. Enter when it tops
  0.8%, the trailing 30-bar return is positive (> 0.4%), and the close sits
  above its 240-bar EMA.
- **Scale in:** entries are split into four 25% tranches over consecutive bars
  while the trend stays intact (trailing 120-bar return > 0.2%, close above
  the EMA).
- **Scale out:** partial take-profits sell a quarter of the position at +1.5%,
  +3% and +4.5% from the fill; the rest exits at +6%, at a −2% hard stop, at a
  2% trailing stop from the peak close, or when the trailing 120-bar return
  turns negative.
- **Cooldown:** 90 bars after a full exit before the same symbol can re-enter,
  so the bot never re-buys the top it just sold.
- **Rebalance:** with two positions held, every 60 bars it shifts half the
  value gap to the lighter one when the gap tops 5% of equity.
- At most 2 positions, each at most 50% of equity; orders cap slippage at
  200 bps (far above any 1-minute gap in the data).

## Local dev grade

```
net PnL   8.990959 USDC  (return 0.009, 90% interval -4.28 .. 22.26 USDC)
trading   26 trades over 3 symbols, win rate 0.50, max drawdown 0.0082
fees      4.105021 USDC; at 2x fees net PnL 4.890272 USDC
guardrails met (trades ok, symbols ok, drawdown ok)
L1 regrade reproduced byte for byte
```

Graded with the kit's own command (process driver; Docker is unavailable here):

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` protocol shim.

Deterministic: no network, no wall clock, no files outside the repo, no
randomness — the same bars always produce the same orders.
