# BTC Ledger — Trade 3 Assets, Keep the Most BTC

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Wibuhekeltzy/makefun-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Wibuhekeltzy/makefun-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

BTC cash is the default position: ETH, SOL and RAY must earn entry
through risk-adjusted momentum and trend filters, and because the
protocol gives no balance feedback, the bot simulates its own ledger
(cash, units, pending orders) to size every trade — a selective,
drawdown-aware defense of BTC, not an alt basket (119-window median
score 0.9929, below 1.0; it beats an equal-weight alt basket in 78%
of windows but holding BTC in only 12%).

Entry for the [make.fun bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
`u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4`
($50 pot: 1st $30, 2nd $14, 3rd $6; entries close 2026-12-11T12:00Z).
Paper trading only; no real-trading code, no credentials.

## Mechanics (kit protocol)

- 288 steps of 15-minute candles (3 days), recorded after entries close
  and replayed. Each step sends one JSON line per asset — ETH, SOL, RAY
  in that order — with prices in pBTC (10^-12 BTC) per whole unit.
  An asset with no candle at a step gets no line.
- Answer each line with exactly one JSON line: `{"action":"hold"}` or
  `{"action":"buy"|"sell","pct":N}`, N whole 20–100, percent of total
  holdings (BTC balance + positions at latest close).
- Orders fill at the asset's next candle open with a 0.3% fee; orders
  on the last step, or whose asset has no next candle, never fill.
  Buys are rejected if spend exceeds cash less pending buys; sells
  asking more than the position sell the whole position. Positions
  left at the end are sold at latest close with the fee.
- Score = final BTC × (1 − worst drawdown). No filled trade = ranks
  below every entry that traded, no prize. Runs twice, deterministic.

The bot gets no balance feedback, so `main.ts` simulates its own
ledger (cash, units, pending orders resolved at each asset's next
candle) to compute total holdings and position weights. See
[STRATEGY.md](STRATEGY.md) for the full decision logic.

## Strategy summary

BTC cash is the default; alts must earn entry via risk-adjusted
momentum (8/24/64-bar log-momentum ÷ volatility, score ≥ 1.25),
EMA(8) > EMA(24) trend, and 24-bar momentum > +2.5% (fee hurdle vs
the 0.6% round trip). Volatility-targeted sizing, 50% per-asset /
60% total exposure caps, 24-bar minimum between trades per asset,
25% rebalance band (initial entries exempt),
65-bar minimum history (full 64-bar horizon), −3.5% stop-loss, −5% trailing stop, drawdown
circuit-breaker (scale down past 2.5% DD, exit + cooldown past 5%),
no new entries after step 216, and a forced-trade fallback from
step 192 (hard deadline step 240) so the entry always has a filled
trade. Parameters are tuned for 15m bars over the 288-step
cold-start window; rationale in STRATEGY.md.

## Backtest (119 windows, not the practice window)

`backtest.ts` fetches ~360 days of Binance Vision public 15m klines
and prices ETH/SOL/RAY in BTC as altUSDT/BTCUSDT (the graded candles
are the same USD-ratio construction; Kraken lists no RAY/BTC). It
runs 119 non-overlapping 288-bar cold-start windows
(2025-12-14 → 2026-12-06) with next-bar-open fills, 0.3% fees and
end liquidation. Score = final BTC × (1 − max drawdown):

| params | median | mean | p90 | max | score>1 | beat equal-weight alt buy-and-hold* | worst DD |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1 (hurdle +1.5%, last entry 252) | 0.9838 | 0.9804 | 0.9982 | 1.0261 | 7% | 68% | 6.0% |
| v2 (hurdle +2.5%, last entry 216) | 0.9923 | 0.9893 | 1.0004 | 1.0356 | 11% | 77% | 6.0% |
| v3 (+ 65-bar min, initial-entry exception) | 0.9929 | 0.9909 | 1.0016 | — | 12% | 78% | 6.0% |
| buy-and-hold equal weight (ref) | 0.9574 | 0.9613 | 1.0160 | 1.1109 | 17% | — | — |

v2 was selected on the recent 180 days and confirmed on the prior
180 days untouched (mean score +0.89pp / +0.90pp vs v1 in the two
halves; paired wins 75/119). Looser entry, higher exposure caps and
larger sizing all tested worse on median/mean in both halves —
concentration only raised the single best window. Honest limits:
median score is below 1.0 because alts mostly fell vs BTC this
year; average exposure is ~5%, so in a strong alt rally
the equal-weight alt basket finishes far ahead. \*Comparator is an
equal-weight ETH/SOL/RAY basket, not holding BTC (which scores
1.0; beaten in only 11–12% of windows). Full method in STRATEGY.md.

## Run

Node 22.18+ (type stripping), standard library only, no dependencies.

```sh
node main.ts       # protocol lines on stdin -> decision lines on stdout
node backtest.ts   # 119 non-overlapping 288-bar windows (needs network)
```

## Files

- `main.ts` — bot: strategy core + self-simulated ledger + protocol adapter.
- `STRATEGY.md` — how the bot decides (required by the rules).
- `backtest.ts` — multi-window backtest vs v1 params and the equal-weight alt basket.
- `experiments.ts` — v3 structural variant experiments (paired, by half).
- `.makefun/owner.json` — entry owner wallet.
- `LICENSE` (MIT).
