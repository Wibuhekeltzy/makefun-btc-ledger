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
- **Entry gates** (all required): at least 65 bars of history (v3;
  v2 used 24, which truncated the 64-bar horizon term and
  double-counted the 24-bar move), score
  ≥ 1.25, EMA(8) > EMA(24) with price above EMA(24), and 24-bar
  momentum above +2.5% — a fee hurdle well above the 0.6% round-trip
  cost, so the bot never pays 0.3% to chase a move smaller than the
  cost of trading it. (v2 raised this from +1.5%; see Validation.)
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
  between trades in one asset; rebalances of existing positions
  within a 25%-of-equity band are ignored, but an initial entry is
  exempt (v3: the band otherwise suppressed valid 20–24% targets,
  which already meet the 20% minimum chunk). With a 0.3% fee per trade and only 288 steps,
  turnover is the enemy: the design target is a handful of large,
  high-conviction trades, not continuous rebalancing. No new entries
  after step 216 (last 18 hours) — too little time left to earn back
  the round-trip fees. (v2 moved this from step 252; see Validation.
  The forced-trade fallback below is exempt, so prize eligibility is
  unaffected.)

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

v1 was set from three overlapping Kraken windows (ETH/SOL/XRP
stand-ins) — too little data to distinguish parameter choices. v2
re-tested the design on 119 non-overlapping 288-bar cold-start
windows (2025-12-14 → 2026-12-06) of Binance Vision public 15m
klines, ETH/SOL/RAY priced in BTC as altUSDT/BTCUSDT — the same
ratio construction as the graded DEX candles, with the real RAY leg
(Kraken lists no RAY/BTC). Next-bar-open fills, 0.3% fees, end
liquidation, score = final × (1 − max DD). `backtest.ts` reproduces
this. The practice window was never used for tuning.

Variants were selected on the recent 180 days (59 windows) and then
checked untouched on the prior 180 days (59 windows); the combined
table adds the one boundary window between the halves. Looser entry
(score 0.85–1.0), higher exposure caps (80–100%), and larger sizing
all hurt the median/mean score in both halves; concentration only
raised the single best window while worsening everything else. Two
changes improved the distribution in both halves and in the
holdout, and are the whole v2 diff:

- fee hurdle +1.5% → +2.5% (24-bar momentum), and
- last new entry step 252 → 216.

Combined 119 windows, score distribution:

| params | median | mean | p90 | max | score>1 | beat equal-weight alt buy-and-hold* | worst DD | trades/window |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| v1 | 0.9838 | 0.9804 | 0.9982 | 1.0261 | 7% | 68% | 6.0% | 4.9 |
| v2 | 0.9923 | 0.9893 | 1.0004 | 1.0356 | 11% | 77% | 6.0% | 3.0 |
| v3 | 0.9929 | 0.9909 | 1.0016 | — | 12% | 78% | 6.0% | 2.9 |

Paired per window, v2 beats v1 in 75/119 windows, mean
+0.89pp of score. Honest limits: median score is still below 1.0 —
alts mostly fell against BTC over this year, and buy-and-hold's
median was 0.96–0.97 — so this is loss avoidance plus selective
participation, not a money printer; average exposure is ~5%, so in
a strong alt rally buy-and-hold (p90 ≈ 1.01–1.02, max ≈ 1.11)
finishes well ahead. The bet is that the winning tail in a flat or
falling-alt window sits near 1.00–1.03, where v2's distribution is
strictly better than v1's.


\* The buy-and-hold comparator is an equal-weight ETH/SOL/RAY basket
held all window (fees in/out), **not** holding BTC. Holding BTC
scores exactly 1.0 before the prize gate; v2/v3 beat 1.0 in only
11–12% of windows. Any earlier wording implying 77% vs BTC hold was
wrong.

## v3 structural review (2026-12-09)

An external critique raised five structural issues; each was
verified in code and tested alone on the same 119 windows, paired,
chronological halves (59/60) reported separately (`experiments.ts`):

- **Late fallback** (remove step-192 30% setup, forced 20%
  strongest-asset at steps 280–284): median/mean up in both halves,
  but score>1 fell in the first half (5% → 3%). Rejected under the
  both-halves rule.
- **Initial-entry band exception**: neutral alone; combined with
  the 65-bar minimum it improved median and mean in both halves,
  score>1 5% → 7% (H1) and 17% → 17% (H2). Adopted.
- **65-bar minimum history**: median/mean up in both halves,
  score>1 11% → 13% overall. Adopted. (Renormalising truncated
  horizon weights instead was weaker.)
- **Drawdown-peak reset**: the breaker fired in only 1/119 windows;
  all-time-peak and 20%-recovery-cap variants were identical to v2.
  No change.
- **Near-hold** (BTC cash + one late 20% qualifying trade): best
  median (0.9961) and worst DD (1.5%), but p90 fell to 0.9990 and
  score>1 to 8% — it compresses away the winning tail that a
  top-3-of-~6,000 payout needs. Rejected as the main strategy.

v3 = v2 + 65-bar minimum + initial-entry exception. No hurdle or
cutoff re-tuning. Combined: median 0.9923 → 0.9929, mean
0.9893 → 0.9909, p90 1.0004 → 1.0016, score>1 11% → 12%, worst DD
unchanged at 6.0%, trades 3.0 → 2.9/window. Modest, structural,
both-halves — not a new edge claim.
