/**
 * Local backtest for the BTC Ledger bot. No kit, no submission, no trading.
 *
 * Data: Kraken public OHLC (no key) for ETH/XBT, SOL/XBT, XRP/XBT — three
 * liquid alts quoted in BTC, matching the bounty's "keep the most BTC"
 * numeraire. Binance was tried first and is geo-blocked from this VM
 * ("Service unavailable from a restricted location"); Kraken works.
 * If Kraken is unreachable, falls back to a seeded synthetic
 * regime-switching series and says so in the output.
 *
 * Simulation fidelity: fees 0.3% deducted from traded amount, minimum trade
 * chunk 20% of equity (enforced inside main.ts step()), bot starts cold
 * (no warm-up history — same as a fresh replay), one decision per asset per
 * bar, fills at bar close. Equity/drawdown marked at bar close after trades.
 *
 * Usage:
 *   node backtest.ts                 # 4h bars, full + split-sample
 *   node backtest.ts --interval 1440 # daily bars (~720d)
 *   node backtest.ts --grid          # modest parameter sweep, 1st half,
 *                                    # validated on 2nd half (anti-overfit)
 */

import { createState, step, equityBtc, DEFAULT_PARAMS } from "./main.ts";
import type { StrategyParams } from "./main.ts";

interface Series {
  symbol: string;
  times: number[];
  closes: number[];
}

interface Metrics {
  label: string;
  finalBtc: number;
  maxDrawdown: number;
  trades: number;
  feesPaidBtc: number;
  avgExposure: number;
}

const PAIRS: Array<[string, string]> = [
  ["ETH", "ETHXBT"],
  ["SOL", "SOLXBT"],
  ["XRP", "XRPXBT"],
];

/* ------------------------------------------------------------- data load */

async function fetchKraken(intervalMin: number): Promise<Series[] | null> {
  try {
    const out: Series[] = [];
    for (const [symbol, pair] of PAIRS) {
      const res = await fetch(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${intervalMin}`);
      if (!res.ok) return null;
      const json = (await res.json()) as { error: string[]; result: Record<string, unknown> };
      if (json.error?.length) return null;
      const key = Object.keys(json.result).find((k) => k !== "last");
      if (!key) return null;
      const rows = json.result[key] as Array<[number, string, string, string, string, ...unknown[]]>;
      out.push({
        symbol,
        times: rows.map((r) => r[0]),
        closes: rows.map((r) => Number(r[4])),
      });
    }
    // Align on common timestamps.
    const common = out[0].times.filter((t) => out.every((s) => s.times.includes(t)));
    return out.map((s) => {
      const idx = new Map(s.times.map((t, i) => [t, i]));
      return { symbol: s.symbol, times: common, closes: common.map((t) => s.closes[idx.get(t)!]) };
    });
  } catch {
    return null;
  }
}

/** Seeded regime-switching synthetic fallback (only if Kraken unreachable). */
function syntheticSeries(bars = 720): Series[] {
  let seed = 42;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const gauss = () => (rand() + rand() + rand() + rand() - 2) / 2;
  return PAIRS.map(([symbol], k) => {
    let price = [0.03, 0.0016, 0.000025][k];
    let drift = 0;
    const closes: number[] = [];
    const times: number[] = [];
    for (let i = 0; i < bars; i++) {
      if (i % 90 === 0) drift = (rand() - 0.52) * 0.004; // regime switch, slight bearish tilt vs BTC
      price *= Math.exp(drift / 16 + gauss() * 0.004);
      closes.push(price);
      times.push(i * 900);
    }
    return { symbol, times, closes };
  });
}

/* ------------------------------------------------------------ simulation */

function metricsFromEquity(label: string, equityCurve: number[], trades: number, fees: number, exposureSum: number): Metrics {
  let peak = equityCurve[0] ?? 1;
  let maxDd = 0;
  for (const eq of equityCurve) {
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, 1 - eq / peak);
  }
  return {
    label,
    finalBtc: equityCurve[equityCurve.length - 1] ?? 1,
    maxDrawdown: maxDd,
    trades,
    feesPaidBtc: fees,
    avgExposure: equityCurve.length ? exposureSum / equityCurve.length : 0,
  };
}

function runStrategy(data: Series[], from: number, to: number, params: StrategyParams, label: string): Metrics {
  const state = createState(1.0);
  const curve: number[] = [1.0];
  let exposureSum = 0;
  for (let i = from; i < to; i++) {
    for (const s of data) {
      step(state, { symbol: s.symbol, price: s.closes[i], timestamp: s.times[i] }, params);
    }
    const eq = equityBtc(state);
    curve.push(eq);
    exposureSum += eq > 0 ? 1 - state.cashBtc / eq : 0;
  }
  // End of window: positions are sold at latest close with the 0.3% fee.
  const posValue = Math.max(0, equityBtc(state) - state.cashBtc);
  curve.push(equityBtc(state) - posValue * params.feeRate);
  return metricsFromEquity(label, curve, state.trades, state.feesPaidBtc, exposureSum);
}

/** Equal-weight buy-and-hold of the 3 alts (one 0.3% fee per leg at entry). */
function runBuyHold(data: Series[], from: number, to: number): Metrics {
  const fee = DEFAULT_PARAMS.feeRate;
  const units = data.map((s) => ((1 / data.length) * (1 - fee)) / s.closes[from]);
  const curve: number[] = [];
  for (let i = from; i < to; i++) {
    curve.push(units.reduce((acc, u, k) => acc + u * data[k].closes[i], 0));
  }
  return metricsFromEquity("buy-and-hold alts (equal wt)", curve, data.length, fee, curve.length);
}

/**
 * Naive momentum baseline: every 24 bars, put 60% of equity into whichever
 * asset has the best trailing 36-bar momentum (if positive), else cash.
 * Switches pay the 0.3% fee on both legs; chunks respect the 20% minimum.
 */
function runNaiveMomentum(data: Series[], from: number, to: number): Metrics {
  const fee = DEFAULT_PARAMS.feeRate;
  let cash = 1.0;
  let held = -1;
  let units = 0;
  let trades = 0;
  let fees = 0;
  let exposureSum = 0;
  const curve: number[] = [1.0];
  const equityAt = (i: number) => cash + (held >= 0 ? units * data[held].closes[i] : 0);
  for (let i = from; i < to; i++) {
    if (i > from && (i - from) % 24 === 0 && i - 36 >= from) {
      let best = -1;
      let bestMom = 0;
      data.forEach((s, k) => {
        const mom = Math.log(s.closes[i] / s.closes[i - 36]);
        if (mom > bestMom) {
          bestMom = mom;
          best = k;
        }
      });
      if (best !== held) {
        if (held >= 0 && units > 0) {
          const gross = units * data[held].closes[i];
          fees += gross * fee;
          cash += gross * (1 - fee);
          units = 0;
          trades++;
        }
        held = best;
        if (held >= 0) {
          const spend = 0.6 * cash;
          fees += spend * fee;
          units = (spend * (1 - fee)) / data[held].closes[i];
          cash -= spend;
          trades++;
        }
      }
    }
    const eq = equityAt(i);
    curve.push(eq);
    exposureSum += eq > 0 ? 1 - cash / eq : 0;
  }
  return metricsFromEquity("naive momentum (60%, 24-bar)", curve, trades, fees, exposureSum);
}

/* ---------------------------------------------------------------- report */

function fmt(m: Metrics): string {
  return (
    `${m.label.padEnd(34)} final ${m.finalBtc.toFixed(4)} BTC  ` +
    `maxDD ${(m.maxDrawdown * 100).toFixed(1).padStart(5)}%  ` +
    `trades ${String(m.trades).padStart(3)}  fees ${m.feesPaidBtc.toFixed(4)} BTC  ` +
    `avgExposure ${(m.avgExposure * 100).toFixed(0)}%`
  );
}

function reportWindow(data: Series[], from: number, to: number, title: string): void {
  console.log(`\n== ${title} (bars ${from}..${to - 1}, n=${to - from}) ==`);
  console.log(fmt({ label: "hold BTC (do nothing)", finalBtc: 1, maxDrawdown: 0, trades: 0, feesPaidBtc: 0, avgExposure: 0 }));
  console.log(fmt(runBuyHold(data, from, to)));
  console.log(fmt(runNaiveMomentum(data, from, to)));
  console.log(fmt(runStrategy(data, from, to, DEFAULT_PARAMS, "THIS BOT (default params)")));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const interval = Number(args[args.indexOf("--interval") + 1]) || 15;
  const grid = args.includes("--grid");

  let data = await fetchKraken(interval);
  const source = data ? `Kraken public OHLC, interval=${interval}min` : "SYNTHETIC regime-switching (Kraken unreachable)";
  if (!data) data = syntheticSeries();
  const n = data[0].closes.length;
  const start = new Date(data[0].times[0] * 1000).toISOString();
  const end = new Date(data[0].times[n - 1] * 1000).toISOString();
  console.log(`Data: ${source}`);
  console.log(`Assets: ${data.map((s) => s.symbol + "/BTC").join(", ")}  bars=${n}  ${start} .. ${end}`);

  // The graded window is 288 steps of 15m, cold start: sanity-check on
  // rolling 288-bar cold-start windows, not one long run.
  const W = Math.min(288, n);
  reportWindow(data, 0, W, "288-BAR WINDOW A (cold start)");
  if (n > W) reportWindow(data, Math.floor((n - W) / 2), Math.floor((n - W) / 2) + W, "288-BAR WINDOW B (cold start)");
  if (n > W) reportWindow(data, n - W, n, "288-BAR WINDOW C (cold start, latest)");
  const mid = Math.floor(n / 2);

  if (grid) {
    console.log("\n== PARAMETER SWEEP (first half only; score = final - 0.5*maxDD) ==");
    const rows: Array<{ params: StrategyParams; inM: Metrics; outM: Metrics }> = [];
    for (const entryScore of [0.5, 0.8, 1.1]) {
      for (const maxExposure of [0.4, 0.6]) {
        for (const stopLoss of [0.035, 0.05]) {
          for (const minBarsBetweenTrades of [12, 24]) {
            const params = { ...DEFAULT_PARAMS, entryScore, maxExposure, stopLoss, minBarsBetweenTrades };
            const inM = runStrategy(data, 0, mid, params, "");
            const outM = runStrategy(data, mid, n, params, "");
            rows.push({ params, inM, outM });
          }
        }
      }
    }
    rows.sort((a, b) => b.inM.finalBtc - 0.5 * b.inM.maxDrawdown - (a.inM.finalBtc - 0.5 * a.inM.maxDrawdown));
    for (const r of rows) {
      const p = r.params;
      console.log(
        `entry=${p.entryScore} maxExp=${p.maxExposure} stop=${p.stopLoss} minHold=${p.minBarsBetweenTrades}  ` +
          `IN final ${r.inM.finalBtc.toFixed(4)} DD ${(r.inM.maxDrawdown * 100).toFixed(1)}% trades ${r.inM.trades} | ` +
          `OUT final ${r.outM.finalBtc.toFixed(4)} DD ${(r.outM.maxDrawdown * 100).toFixed(1)}% trades ${r.outM.trades}`,
      );
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
