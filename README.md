# BTC Ledger — Trade 3 Assets, Keep the Most BTC

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Wibuhekeltzy/makefun-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Wibuhekeltzy/makefun-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for the [make.fun bounty](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

Entry for the make.fun bounty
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
EMA(8) > EMA(24) trend, and 24-bar momentum > +1.5% (fee hurdle vs
the 0.6% round trip). Volatility-targeted sizing, 50% per-asset /
60% total exposure caps, 24-bar minimum between trades per asset,
25% rebalance band, −3.5% stop-loss, −5% trailing stop, drawdown
circuit-breaker (scale down past 2.5% DD, exit + cooldown past 5%),
no new entries after step 252, and a forced-trade fallback from
step 192 (hard deadline step 240) so the entry always has a filled
trade. Parameters are tuned for 15m bars over the 288-step
cold-start window; rationale in STRATEGY.md.

## Backtest sanity (Kraken, not the practice window)

`backtest.ts` fetches Kraken public 15m OHLC for ETH/BTC, SOL/BTC,
XRP/BTC (liquid BTC-quoted stand-ins; the graded assets are
ETH/SOL/RAY) and runs rolling 288-bar cold-start windows with 0.3%
fees, next-bar fills, and end liquidation. 2026-11-30 → 2026-12-08:

| 288-bar window | Bot final | Max DD | Trades | Fees | Buy-hold final/DD | Naive momentum final/DD |
|---|---:|---:|---:|---:|---|---|
| A | 1.0108 | 0.7% | 4 | 0.0047 | 1.0497 / 1.6% | 0.9750 / 2.9% |
| B | 1.0422 | 1.3% | 10 | 0.0106 | 1.0860 / 3.6% | 1.0254 / 2.4% |
| C (latest) | 0.9789 | 2.2% | 8 | 0.0086 | 0.9875 / 5.1% | 0.9824 / 4.1% |

A parameter sweep over these windows showed loose entry (score 0.85)
churns fees badly at 15m (19 trades, 5.2% DD in window C); the shipped
strict entry (1.25) + 24-bar trade spacing was near the top on average
score final×(1−DD) without being the single best cell. Honest limits:
three overlapping windows from one week is a sanity check, not proof;
average exposure is low (~6–15%), so in a strong alt run buy-and-hold
finishes higher; the graded RAY leg is more volatile than XRP.

## Run

Node 22.18+ (type stripping), standard library only, no dependencies.

```sh
node main.ts       # protocol lines on stdin -> decision lines on stdout
node backtest.ts   # Kraken 15m rolling 288-bar windows (needs network)
```

## Files

- `main.ts` — bot: strategy core + self-simulated ledger + protocol adapter.
- `STRATEGY.md` — how the bot decides (required by the rules).
- `backtest.ts` — Kraken/synthetic sanity backtest vs baselines.
- `.makefun/owner.json` — entry owner wallet.
- `LICENSE` (MIT).
