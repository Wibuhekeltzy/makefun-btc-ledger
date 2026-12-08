# Strategy — BTC Ledger bot

## Protocol handling

The bot speaks the kit's line protocol exactly: one JSON candle line in
(ETH, SOL, RAY in order per 15-minute step, prices as pBTC integer
strings), one JSON decision line out per input line —
`{"action":"hold"}` or `{"action":"buy"|"sell","pct":N}` with N a whole
number 20–100, percent of total holdings. Nothing else is written to
stdout. Unparseable lines are answered `hold`; end of input exits
cleanly. No randomness, no clock, no network, no files: two runs on the
same candles give identical decisions.

The bot receives no balance feedback, so it simulates its own ledger:
BTC cash, units per asset, and one pending order per asset. A pending
order fills at the open of that asset's next candle (0.3% fee) when
that candle is exactly the next 15-minute step; if the asset skips a
step the order is discarded as unfilled, matching the harness. Total
holdings E = cash (including BTC committed to pending buys, which the
harness still counts until the fill) + positions valued at their
latest close. Buy sizes are capped so spend never exceeds cash less
other pending buys (the harness rejection rule). Sell quantities are
computed at decision time from pct% of E at the latest close, capped
at the position, so a full exit of a position under 20% of holdings
still closes it. No order is sent on the last step (it could not fill).

## How it decides

BTC cash is the default: it finishes at 1.0 BTC with zero drawdown, so
an altcoin priced in BTC must earn its place. Per asset, from its
close history (cold start, no warm-up data):

- **Risk-adjusted momentum score**: log-momentum over 8/24/64 bars
  (2h/6h/16h at 15m), each divided by realised volatility × √horizon
  (48-bar vol window), weighted 0.30/0.45/0.25. This puts horizons and
  assets on one scale: a score near 1 means the move is about one
  standard deviation of the horizon return — a trend, not noise.
- **Entry gates** (all required): at least 24 bars of history, score
  ≥ 1.25, EMA(8) > EMA(24) with price above EMA(24), and 24-bar
  momentum above +1.5% — a fee hurdle well above the 0.6% round-trip
  cost, so the bot never pays 0.3% to chase a move smaller than the
  cost of trading it.
- **Sizing**: target weight grows with score strength and shrinks with
  volatility (volatility targeting around 0.35% per 15m bar), capped
  at 50% per asset and 60% total alt exposure, allocated
  strongest-first. Targets under the 20% minimum chunk are zero.
  The 60% exposure cap is a deliberate risk call: only the top 3 of
  ~6,000 entries are paid, so a very low-exposure bot cannot reach
  the winning tail even when right; full exposure lets one bad
  3-day slide damage both final BTC and the (1 − drawdown) score
  multiplier. 60/50 balances tail reach against that multiplier.
- **Hysteresis and fee throttling**: enter at score ≥ 1.25, exit only
  when score < 0 or the EMA trend is lost; at least 24 bars (6h)
  between trades in one asset; rebalances within a 25%-of-equity
  band are ignored. With a 0.3% fee per trade and only 288 steps,
  turnover is the enemy: the design target is a handful of large,
  high-conviction trades, not continuous rebalancing. No new entries
  after step 252 (last 9 hours) — too little time left to earn back
  the round-trip fees.

## Risk controls

- Per-position **stop-loss** at −3.5% from volume-weighted entry.
- **Trailing stop** at −5% from the post-entry peak close.
- Portfolio **drawdown circuit-breaker**: target exposure scales down
  linearly past 2.5% drawdown from the equity peak; past 5% everything
  held is sold and entries pause for 32 steps. After a flat cooldown
  the equity peak resets — cash cannot recover in BTC terms, so
  without the reset one drawdown would lock the bot out forever.
  Stops and the circuit-breaker override the trade throttling.

## Guaranteeing a trade

An entry with no filled trade ranks below every entry that traded and
takes no prize, however safe its 1.0 BTC looks. So if nothing has
filled by step 192, the bot takes the best available setup (highest
score, score > 0.3, 24-bar momentum > +0.5%) at 30% of holdings; if
still nothing by step 240 it buys 20% of the asset answering that line
regardless of signal. A small, possibly losing trade that keeps prize
eligibility beats a perfect record of holds.

## Validation

Parameters were set from Kraken public OHLC backtests of BTC-quoted
alts (ETH/SOL/XRP as liquid stand-ins) with cold starts, 0.3% fees and
the 20% chunk rule, using split-sample checks rather than fitting the
practice window. `backtest.ts` reproduces those runs. The practice
window is used only as a protocol/sanity check via the kit's
grade-local, not for parameter tuning.
