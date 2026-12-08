/**
 * BTC Ledger bot — make.fun bounty
 * u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4
 *
 * Exact kit protocol (agent-fun/btc-ledger/v1):
 *   stdin, one line per asset per 15-minute step, ETH then SOL then RAY:
 *     {"asset":"ETH","t":<close ms>,"open":"<pBTC int>","high":...,
 *      "low":...,"close":"<pBTC int>","volume":"0"}
 *   Prices are pBTC (10^-12 BTC) per whole unit. An asset with no candle
 *   at a step gets no line that step.
 *   Answer each line with exactly one line:
 *     {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
 *   N a whole number 20..100, percent of TOTAL holdings E (BTC balance +
 *   positions at latest close, as of the line being answered).
 *   Orders fill at the asset's NEXT candle open (0.3% fee); an order whose
 *   asset has no candle at the next step, or decided on the last step,
 *   never fills. A buy is rejected if its spend exceeds the BTC balance
 *   less other pending buys. A sell asking more than the position sells
 *   the whole position. Final window: 288 steps (3 days) of 15m candles
 *   recorded after entries close. Score = final BTC x (1 - worst DD).
 *   An entry with no filled trade ranks below every entry that traded.
 *   Runs twice; must be deterministic (no randomness, no clock, no I/O
 *   beyond stdin/stdout).
 *
 * The bot gets NO balance feedback, so it simulates its own ledger:
 * cash, units per asset, and pending orders resolved at the next line
 * for that asset (fill at that candle's open if it is exactly the next
 * step, discard if the asset skipped a step). Other assets' pending
 * fills are applied when their next line arrives, a few lines later;
 * E in between is off by at most that fill's fee/price move, which
 * cannot change an integer-percent decision except at exact boundaries.
 *
 * Strategy: BTC cash is the default (final 1.0, DD 0, but no prize
 * without a trade), so an alt priced in BTC must earn its place with
 * risk-adjusted multi-horizon momentum + EMA trend + a fee hurdle.
 * Retuned for 15m bars over a 288-step cold-start window: horizons
 * 8/24/64 bars (2h/6h/16h), 65-bar warm-up (full 64-bar horizon),
 * fewer larger trades (24-bar minimum between trades per asset,
 * 25% rebalance band with an initial-entry exception),
 * exposure cap 60% total / 50% per asset — a deliberate risk call:
 * only the top 3 of ~6k entries are paid, so a bot capped at ~20%
 * exposure cannot reach the tail even when right, while 100% exposure
 * lets one bad 3-day alt slide destroy both final BTC and the
 * (1 - DD) multiplier. Stops and a drawdown circuit-breaker guard
 * the multiplier. A forced-trade fallback late in the window
 * guarantees at least one filled trade (see STRATEGY.md).
 *
 * Runtime: Node 22.18+ type stripping, standard library only.
 */

import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export type Action = "buy" | "sell" | "hold";

export interface Tick {
  symbol: string;
  /** Close price in BTC per whole unit. */
  price: number;
  /** Open price in BTC per whole unit (fill price for pending orders). */
  open?: number;
  /** Candle close time, ms since epoch (seconds also accepted). */
  timestamp?: number;
}

export interface Decision {
  action: Action;
  symbol: string;
  /** Whole percent of total holdings, 20..100 for buy/sell, 0 for hold. */
  percent: number;
  reason: string;
}

export interface StrategyParams {
  feeRate: number;
  minTradePercent: number;
  minHistory: number;
  horizons: number[];
  horizonWeights: number[];
  volWindow: number;
  emaFast: number;
  emaSlow: number;
  entryScore: number;
  exitScore: number;
  feeHurdleMomentum: number;
  maxAssetWeight: number;
  maxExposure: number;
  baseWeight: number;
  weightSlope: number;
  refVolPerBar: number;
  minBarsBetweenTrades: number;
  stopLoss: number;
  trailingStop: number;
  softDrawdown: number;
  hardDrawdown: number;
  cooldownTicks: number;
  rebalanceBand: number;
  totalSteps: number;
  lastEntryStep: number;
  forceTradeStep: number;
  forceTradeDeadlineStep: number;
  // v3 structural variants (defaults reproduce v2 exactly):
  fallbackMode: "v2" | "late" | "nearhold";
  initialEntryException: boolean;
  existingRebalanceBand: number | null;
  horizonMode: "truncate" | "full-renorm";
  ddRecoveryMode: "reset" | "alltime" | "cap20";
}

export const DEFAULT_PARAMS: StrategyParams = {
  feeRate: 0.003,
  minTradePercent: 20,
  // v3: 65 bars so the 64-bar horizon is fully available before any
  // entry (v2 entered from 24 bars with the 64-bar term truncated,
  // double-counting the 24-bar move). Improved median/mean in both
  // chronological halves of the 119-window backtest.
  minHistory: 65,
  horizons: [8, 24, 64],
  horizonWeights: [0.3, 0.45, 0.25],
  volWindow: 48,
  emaFast: 8,
  emaSlow: 24,
  entryScore: 1.25, // strict: sweep showed loose entry churns fees at 15m
  exitScore: 0.0,
  feeHurdleMomentum: 0.025, // 24-bar log momentum > 2.5%: v2 raised from 1.5% (see STRATEGY.md)
  maxAssetWeight: 0.5,
  maxExposure: 0.6,
  baseWeight: 0.3,
  weightSlope: 0.3,
  refVolPerBar: 0.0035, // typical alt/BTC 15m volatility
  minBarsBetweenTrades: 24, // 6h between trades in one asset
  stopLoss: 0.035,
  trailingStop: 0.05,
  softDrawdown: 0.025,
  hardDrawdown: 0.05,
  cooldownTicks: 96, // lines = 32 steps at 3 lines/step
  rebalanceBand: 0.25,
  totalSteps: 288,
  lastEntryStep: 216, // no new entries in the last 18 hours: v2 moved from 252 (see STRATEGY.md)
  forceTradeStep: 192, // from step 192, take a decent setup to get a trade
  forceTradeDeadlineStep: 240, // by step 240 trade regardless (prize gate)
  fallbackMode: "v2",
  // v3: a valid 20-24% initial target is no longer suppressed by the
  // 25% rebalance band (band still applies to existing positions).
  initialEntryException: true,
  existingRebalanceBand: null,
  horizonMode: "truncate",
  ddRecoveryMode: "reset",
};

/* ------------------------------------------------------- pure math helpers */

export function logReturns(prices: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i] > 0 && prices[i - 1] > 0) out.push(Math.log(prices[i] / prices[i - 1]));
  }
  return out;
}

export function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1));
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function emaLast(prices: number[], period: number): number {
  if (prices.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = prices[0];
  for (let i = 1; i < prices.length; i++) ema = prices[i] * k + ema * (1 - k);
  return ema;
}

export function momentum(prices: number[], horizon: number): number {
  const h = Math.min(horizon, prices.length - 1);
  if (h <= 0) return 0;
  const then = prices[prices.length - 1 - h];
  const now = prices[prices.length - 1];
  return then > 0 && now > 0 ? Math.log(now / then) : 0;
}

export function realizedVol(prices: number[], window: number): number {
  return stdev(logReturns(prices.slice(-(window + 1))));
}

/* ---------------------------------------------------------- signal scoring */

export interface Signal {
  symbol: string;
  bars: number;
  score: number;
  slowMomentum: number;
  volPerBar: number;
  trendUp: boolean;
  eligible: boolean;
}

/**
 * score = sum_h w_h * mom_h / (vol * sqrt(h)): momentum in units of the
 * horizon's own volatility, so 8/24/64-bar moves and ETH/SOL/RAY share
 * one scale. Entry also needs EMA(8) > EMA(24), price above EMA(24),
 * and 24-bar momentum above the fee hurdle.
 */
export function computeSignal(symbol: string, prices: number[], p: StrategyParams): Signal {
  const bars = prices.length;
  const vol = realizedVol(prices, p.volWindow);
  const mid = p.horizons[Math.floor(p.horizons.length / 2)] ?? 24;
  const slowMomentum = momentum(prices, mid);
  let score = 0;
  if (vol > 1e-9) {
    if (p.horizonMode === "full-renorm") {
      // Only fully-available horizons, weights renormalised to sum 1:
      // a truncated 64-bar term at 24 bars just double-counts the
      // 24-bar move at full 0.25 weight.
      let wSum = 0;
      for (let i = 0; i < p.horizons.length; i++) {
        if (bars - 1 >= p.horizons[i]) wSum += p.horizonWeights[i] ?? 0;
      }
      if (wSum > 0) {
        for (let i = 0; i < p.horizons.length; i++) {
          const h = p.horizons[i];
          if (bars - 1 < h) continue;
          score += ((p.horizonWeights[i] ?? 0) / wSum) * (momentum(prices, h) / (vol * Math.sqrt(h)));
        }
      }
    } else {
      for (let i = 0; i < p.horizons.length; i++) {
        const h = Math.min(p.horizons[i], bars - 1);
        if (h <= 0) continue;
        score += (p.horizonWeights[i] ?? 0) * (momentum(prices, h) / (vol * Math.sqrt(h)));
      }
    }
  }
  const price = prices[bars - 1] ?? 0;
  const trendUp =
    bars >= p.emaSlow &&
    emaLast(prices, p.emaFast) > emaLast(prices, p.emaSlow) &&
    price > emaLast(prices, p.emaSlow);
  const eligible =
    bars >= p.minHistory &&
    trendUp &&
    score >= p.entryScore &&
    slowMomentum >= p.feeHurdleMomentum;
  return { symbol, bars, score, slowMomentum, volPerBar: vol, trendUp, eligible };
}

/**
 * Target weights: eligible assets (or held assets whose score has not
 * decayed below exitScore — hysteresis) sized by score strength and
 * volatility targeting, allocated strongest-first under the exposure
 * cap, which scales down in drawdown. Sub-20% targets are zero: they
 * cannot be traded under the minimum-chunk rule.
 */
export function computeTargets(
  signals: Signal[],
  heldSymbols: ReadonlySet<string>,
  drawdown: number,
  p: StrategyParams,
  exposureCapOverride?: number,
): Map<string, number> {
  const ddScale =
    drawdown <= p.softDrawdown
      ? 1
      : clamp(1 - (drawdown - p.softDrawdown) / Math.max(p.hardDrawdown - p.softDrawdown, 1e-9), 0, 1);
  const exposureCap = Math.min(p.maxExposure * ddScale, exposureCapOverride ?? Infinity);
  const minWeight = p.minTradePercent / 100;

  const candidates = signals
    .filter((s) => s.eligible || (heldSymbols.has(s.symbol) && s.score >= p.exitScore && s.trendUp))
    .sort((a, b) => b.score - a.score);

  const targets = new Map<string, number>();
  for (const s of signals) targets.set(s.symbol, 0);
  let remaining = exposureCap;
  for (const s of candidates) {
    const strength = clamp(p.baseWeight + p.weightSlope * (s.score - p.entryScore), minWeight, p.maxAssetWeight);
    const volScale = s.volPerBar > 1e-9 ? clamp(p.refVolPerBar / s.volPerBar, 0.5, 1.3) : 1;
    const desired = clamp(strength * volScale, 0, p.maxAssetWeight);
    const allocated = Math.min(desired, remaining);
    if (allocated >= minWeight) {
      targets.set(s.symbol, allocated);
      remaining -= allocated;
    }
  }
  return targets;
}

/* ------------------------------------------------------------- bot state */

export interface PendingOrder {
  action: "buy" | "sell";
  pct: number;
  /** Buy: BTC spend fixed at decision (pct% of E then). Sell: units. */
  spendBtc: number;
  qty: number;
  decisionT: number; // ms, candle close the order was decided on
  decisionBar: number;
}

export interface AssetState {
  history: number[];
  units: number;
  entryPrice: number;
  peakPriceSinceEntry: number;
  barsSeen: number;
  lastTradeBar: number;
  pending: PendingOrder | null;
}

export interface BotState {
  cashBtc: number;
  assets: Map<string, AssetState>;
  equityPeakBtc: number;
  tickCount: number;
  cooldownUntilTick: number;
  trades: number; // FILLED trades only
  feesPaidBtc: number;
  firstT: number | null;
  stepIdx: number;
  recoveryCapActive: boolean;
}

export function createState(startBtc = 1.0): BotState {
  return {
    cashBtc: startBtc,
    assets: new Map(),
    equityPeakBtc: startBtc,
    tickCount: 0,
    cooldownUntilTick: 0,
    trades: 0,
    feesPaidBtc: 0,
    firstT: null,
    stepIdx: 0,
    recoveryCapActive: false,
  };
}

function assetState(state: BotState, symbol: string): AssetState {
  let a = state.assets.get(symbol);
  if (!a) {
    a = {
      history: [],
      units: 0,
      entryPrice: 0,
      peakPriceSinceEntry: 0,
      barsSeen: 0,
      lastTradeBar: -Infinity,
      pending: null,
    };
    state.assets.set(symbol, a);
  }
  return a;
}

/** Total holdings E: cash (incl. pending-buy BTC) + positions at latest close. */
export function equityBtc(state: BotState): number {
  let eq = state.cashBtc;
  for (const a of state.assets.values()) {
    const px = a.history[a.history.length - 1];
    if (a.units > 0 && px > 0) eq += a.units * px;
  }
  return eq;
}

export function drawdownOf(state: BotState, equity: number): number {
  return state.equityPeakBtc > 0 ? Math.max(0, 1 - equity / state.equityPeakBtc) : 0;
}

const STEP_MS = 15 * 60 * 1000;

function normalizeT(t: number | undefined): number | null {
  if (t === undefined || !Number.isFinite(t) || t <= 0) return null;
  return t < 1e11 ? t * 1000 : t; // seconds -> ms
}

/**
 * Resolve this asset's pending order against its new candle. Fills only
 * if this candle is exactly the next step after the decision candle;
 * a gap means the asset had no candle at the next step and the order
 * never filled. Fill price is this candle's open, fee 0.3%.
 */
function resolvePending(state: BotState, a: AssetState, tick: Tick, p: StrategyParams): void {
  const pend = a.pending;
  if (!pend) return;
  a.pending = null;
  const t = normalizeT(tick.timestamp);
  if (t !== null && pend.decisionT > 0 && t !== pend.decisionT + STEP_MS) return; // gap: no fill
  const open = tick.open !== undefined && tick.open > 0 ? tick.open : tick.price;
  if (!(open > 0)) return;
  if (pend.action === "buy") {
    const spend = Math.min(pend.spendBtc, state.cashBtc);
    if (spend <= 0) return;
    const fee = spend * p.feeRate;
    const units = (spend - fee) / open;
    const oldUnits = a.units;
    a.entryPrice =
      oldUnits + units > 0 ? (a.entryPrice * oldUnits + open * units) / (oldUnits + units) : open;
    a.units += units;
    if (oldUnits === 0) a.peakPriceSinceEntry = open;
    state.cashBtc -= spend;
    state.feesPaidBtc += fee;
  } else {
    const units = Math.min(pend.qty, a.units);
    if (units <= 0) return;
    const gross = units * open;
    const fee = gross * p.feeRate;
    state.cashBtc += gross - fee;
    state.feesPaidBtc += fee;
    a.units -= units;
    if (a.units <= 1e-12) {
      a.units = 0;
      a.entryPrice = 0;
      a.peakPriceSinceEntry = 0;
    }
  }
  state.trades++;
  a.lastTradeBar = pend.decisionBar;
}

function pendingBuySpend(state: BotState): number {
  let sum = 0;
  for (const a of state.assets.values()) {
    if (a.pending?.action === "buy") sum += a.pending.spendBtc;
  }
  return sum;
}

function anyPending(state: BotState): boolean {
  for (const a of state.assets.values()) if (a.pending) return true;
  return false;
}

/* ------------------------------------------------------------ core step */

/**
 * Advance by one candle line and return the decision for that asset.
 * Order of business: resolve pending fill, update history/equity, then
 * risk exits first (circuit-breaker, stops), forced-trade fallback,
 * then target-weight rebalancing under fee throttling. Orders are
 * recorded as pending; they fill (or not) at the next candle.
 */
export function step(state: BotState, tick: Tick, p: StrategyParams = DEFAULT_PARAMS): Decision {
  const a = assetState(state, tick.symbol);
  const hold = (reason: string): Decision => ({ action: "hold", symbol: tick.symbol, percent: 0, reason });
  const t = normalizeT(tick.timestamp);
  if (t !== null) {
    if (state.firstT === null) state.firstT = t;
    state.stepIdx = Math.max(state.stepIdx, Math.round((t - state.firstT) / STEP_MS));
  }
  resolvePending(state, a, tick, p);
  state.tickCount++;
  a.barsSeen++;
  const price = tick.price;
  if (!(price > 0)) return hold("no valid price");
  a.history.push(price);
  if (a.history.length > 400) a.history.splice(0, a.history.length - 400);
  if (a.units > 0) a.peakPriceSinceEntry = Math.max(a.peakPriceSinceEntry, price);

  // Last step: orders never fill, so never send one.
  if (state.stepIdx >= p.totalSteps - 1) return hold("last step: order would not fill");
  // One pending order per asset at a time (resolved above, so this only
  // triggers on duplicate lines for the same candle).
  if (a.pending) return hold("order already pending for this asset");

  const equity = equityBtc(state);
  state.equityPeakBtc = Math.max(state.equityPeakBtc, equity);
  const dd = drawdownOf(state, equity);
  const currentWeight = equity > 0 ? (a.units * price) / equity : 0;
  const decisionT = t ?? 0;

  const placeSellAll = (reason: string): Decision => {
    const pct = clamp(Math.max(p.minTradePercent, Math.ceil(currentWeight * 100)), 20, 100);
    const qty = Math.min(a.units, ((pct / 100) * equity) / price);
    a.pending = { action: "sell", pct, spendBtc: 0, qty, decisionT, decisionBar: a.barsSeen };
    return { action: "sell", symbol: tick.symbol, percent: pct, reason };
  };
  const placeBuy = (pctRaw: number, reason: string): Decision | null => {
    const maxPctByCash = equity > 0 ? Math.floor(((state.cashBtc - pendingBuySpend(state)) / equity) * 100) : 0;
    const pct = clamp(Math.min(Math.round(pctRaw), maxPctByCash), 0, 100);
    if (pct < p.minTradePercent) return null;
    a.pending = {
      action: "buy",
      pct,
      spendBtc: (pct / 100) * equity,
      qty: 0,
      decisionT,
      decisionBar: a.barsSeen,
    };
    return { action: "buy", symbol: tick.symbol, percent: pct, reason };
  };

  // Signals for every asset seen so far (for targets + forced trade).
  const signals: Signal[] = [];
  const held = new Set<string>();
  for (const [symbol, st] of state.assets) {
    if (st.history.length > 0) signals.push(computeSignal(symbol, st.history, p));
    if (st.units > 0) held.add(symbol);
  }
  const signal = signals.find((s) => s.symbol === tick.symbol);

  // 1) Hard drawdown circuit-breaker. The official worst-DD never
  // resets, so v3 tests whether resetting the internal peak (v2)
  // re-risks into a second drawdown leg.
  if (state.recoveryCapActive && equity >= state.equityPeakBtc) state.recoveryCapActive = false;
  const recoveryActive = p.ddRecoveryMode === "cap20" && state.recoveryCapActive;
  if (dd >= p.hardDrawdown && !recoveryActive) {
    if (a.units > 0) {
      state.cooldownUntilTick = state.tickCount + p.cooldownTicks;
      if (p.ddRecoveryMode === "cap20") state.recoveryCapActive = true;
      return placeSellAll(`circuit-breaker: DD ${(dd * 100).toFixed(1)}%`);
    }
    const flat = [...state.assets.values()].every((x) => x.units === 0) && !anyPending(state);
    if (state.tickCount > state.cooldownUntilTick && flat) {
      if (p.ddRecoveryMode === "reset") {
        state.equityPeakBtc = equity; // cash never recovers; reset or lock out forever
        return hold("circuit-breaker cooldown");
      } else if (p.ddRecoveryMode === "cap20") {
        state.recoveryCapActive = true; // fall through: re-enter capped at 20%
      } else {
        return hold("circuit-breaker: all-time peak, no re-entry");
      }
    } else {
      return hold("circuit-breaker cooldown");
    }
  }

  // 2) Per-position stops (override throttling).
  if (a.units > 0 && a.entryPrice > 0) {
    const posReturn = price / a.entryPrice - 1;
    const fromPeak = a.peakPriceSinceEntry > 0 ? price / a.peakPriceSinceEntry - 1 : 0;
    if (posReturn <= -p.stopLoss) return placeSellAll(`stop-loss ${(posReturn * 100).toFixed(1)}%`);
    if (fromPeak <= -p.trailingStop) return placeSellAll(`trailing stop ${(fromPeak * 100).toFixed(1)}% from peak`);
  }

  const throttled = a.barsSeen - a.lastTradeBar < p.minBarsBetweenTrades;
  const targets = recoveryActive
    ? computeTargets(signals, held, Math.min(dd, p.softDrawdown), p, 0.2)
    : computeTargets(signals, held, dd, p);
  const target = targets.get(tick.symbol) ?? 0;

  // 3) Forced-trade fallback: no filled trade = no prize at all, so a
  // late, modest, best-available entry beats a perfect record of holds.
  if (state.trades === 0 && !anyPending(state) && a.units === 0) {
    const best = [...signals].sort((x, y) => y.score - x.score)[0];
    const isBest = signal !== undefined && best !== undefined && best.symbol === tick.symbol;
    const decent = isBest && signal.score > 0.3 && signal.slowMomentum > 0.005;
    if (p.fallbackMode === "v2" && state.stepIdx >= p.forceTradeStep) {
      if (decent) {
        const d = placeBuy(30, `forced-trade setup: best score ${signal.score.toFixed(2)} at step ${state.stepIdx}`);
        if (d) return d;
      }
      if (state.stepIdx >= p.forceTradeDeadlineStep) {
        const d = placeBuy(20, `forced trade by deadline step ${state.stepIdx} (prize gate)`);
        if (d) return d;
      }
    } else if (p.fallbackMode === "late" && state.stepIdx >= 280) {
      // No step-192 bypass: only in the last 8 steps, smallest chunk,
      // strongest asset, retrying each step if the order cannot fill.
      // At step 284 any asset line buys, so a missing candle for the
      // strongest asset cannot forfeit prize eligibility.
      if (isBest || state.stepIdx >= 284) {
        const d = placeBuy(20, `forced late trade: strongest asset at step ${state.stepIdx} (prize gate)`);
        if (d) return d;
      }
    } else if (p.fallbackMode === "nearhold" && state.stepIdx >= p.lastEntryStep) {
      if (decent) {
        const d = placeBuy(20, `near-hold qualifying trade: best score ${signal.score.toFixed(2)} at step ${state.stepIdx}`);
        if (d) return d;
      }
      if (state.stepIdx >= 284 && (isBest || state.stepIdx >= 284)) {
        const d = placeBuy(20, `forced late trade at step ${state.stepIdx} (prize gate)`);
        if (d) return d;
      }
    }
  }

  // 4) Exit when target is zero (score decayed / trend lost).
  if (target === 0 && a.units > 0) {
    if (throttled) return hold("exit signal but throttled (fee control)");
    return placeSellAll(`exit: score ${signal?.score.toFixed(2) ?? "?"} / trend lost`);
  }

  // 5) Rebalance toward target in >=20% chunks. The 25% band can
  // suppress a valid 20-24% initial entry (target >= 20% minimum
  // chunk, gap < band); v3 tests an initial-entry exception and a
  // tighter band for existing positions.
  const gap = target - currentWeight;
  const band =
    currentWeight === 0 && p.initialEntryException
      ? 0
      : currentWeight > 0 && p.existingRebalanceBand !== null
        ? p.existingRebalanceBand
        : p.rebalanceBand;
  if (Math.abs(gap) < band) return hold("within rebalance band");
  if (throttled) return hold("throttled: minimum bars between trades");
  if (gap > 0) {
    if (p.fallbackMode === "nearhold") return hold("near-hold: no normal entries");
    if (state.stepIdx > p.lastEntryStep) return hold("too late for a new entry to pay its fees");
    if (state.tickCount <= state.cooldownUntilTick) return hold("post-circuit-breaker cooldown");
    const d = placeBuy(gap * 100, `entry/add: score ${signal?.score.toFixed(2)}, target ${(target * 100).toFixed(0)}%`);
    return d ?? hold("buy chunk below 20% / insufficient free cash");
  }
  const pct = clamp(Math.round(Math.min(-gap, currentWeight) * 100), 0, 100);
  if (pct < p.minTradePercent) return hold("trim chunk below 20% minimum");
  const qty = Math.min(a.units, ((pct / 100) * equity) / price);
  a.pending = { action: "sell", pct, spendBtc: 0, qty, decisionT, decisionBar: a.barsSeen };
  return { action: "sell", symbol: tick.symbol, percent: pct, reason: `trim to target ${(target * 100).toFixed(0)}%` };
}

/* ------------------------------------------------------------- adapter */

const P_BTC = 1e12;

export function parseLine(line: string): Tick | null {
  try {
    const o = JSON.parse(line) as Record<string, unknown>;
    const asset = o.asset;
    const close = Number(o.close);
    const open = Number(o.open);
    const t = Number(o.t);
    if (typeof asset !== "string" || !(close > 0)) return null;
    return {
      symbol: asset,
      price: close / P_BTC,
      open: open > 0 ? open / P_BTC : undefined,
      timestamp: Number.isFinite(t) && t > 0 ? t : undefined,
    };
  } catch {
    return null;
  }
}

export function formatDecision(d: Decision): string {
  if (d.action === "hold") return JSON.stringify({ action: "hold" });
  return JSON.stringify({ action: d.action, pct: clamp(Math.round(d.percent), 20, 100) });
}

export async function main(): Promise<void> {
  const state = createState(1.0);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let decision: Decision;
    try {
      const tick = parseLine(line);
      decision =
        tick === null
          ? { action: "hold", symbol: "", percent: 0, reason: "unparseable line" }
          : step(state, tick);
    } catch {
      decision = { action: "hold", symbol: "", percent: 0, reason: "internal error guard" };
    }
    process.stdout.write(formatDecision(decision) + "\n");
  }
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  main().catch(() => process.exit(1));
}
