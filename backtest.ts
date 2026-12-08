/**
 * Multi-window backtest for the BTC Ledger bot. Local analysis only:
 * no kit, no submission, no trading, no keys.
 *
 * Why this replaced the original 3-window Kraken check: three
 * overlapping windows from one week cannot distinguish parameter
 * choices, and Kraken lists no RAY/BTC pair (720-bar cap at 15m).
 * This version fetches ~360 days of public 15m klines from Binance
 * Vision (data-api.binance.vision, no key) for BTC/ETH/SOL/RAY in
 * USDT and prices each alt in BTC as altUSDT / BTCUSDT — the same
 * ratio construction the graded DEX candles use (asset USD price /
 * BTC USD price), and it includes the real RAY leg instead of an XRP
 * stand-in. Ratio closes deviate from direct ETHBTC/SOLBTC closes by
 * at most ~0.2% (checked 2026-12-08).
 *
 * Method: bars aligned to UTC midnight, split into NON-overlapping
 * 288-bar (3-day) cold-start windows — the graded shape. Each window
 * starts the bot from cash with no history; orders fill at the next
 * bar's open with the 0.3% fee; leftover positions are liquidated at
 * the last close minus fee. Score = final BTC x (1 - max drawdown),
 * drawdown marked at each step close. Reports the score distribution
 * for the shipped parameters, the previous (v1) parameters, and an
 * equal-weight buy-and-hold reference, overall and by half, so a
 * change has to hold up out of sample rather than in one regime.
 * The kit practice window is never used here.
 *
 * Usage: node backtest.ts [--days 360]   (needs network; behind a
 * proxy, NODE_USE_ENV_PROXY=1 node backtest.ts)
 */

import { createState, step, equityBtc, DEFAULT_PARAMS } from "./main.ts";
import type { StrategyParams } from "./main.ts";

interface Bar {
  t: number;
  open: number;
  close: number;
}
interface Asset {
  symbol: string;
  bars: Bar[];
}
interface Result {
  score: number;
  final: number;
  maxDd: number;
  trades: number;
  avgExposure: number;
  bhScore: number;
}

const FEE = 0.003;
const WINDOW = 288;

/* ------------------------------------------------------------- data load */

async function fetchKlines(symbol: string, startMs: number, endMs: number): Promise<Array<[number, number, number]>> {
  const rows: Array<[number, number, number]> = [];
  let t = startMs;
  while (t < endMs) {
    const url =
      `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}` +
      `&interval=15m&limit=1000&startTime=${t}&endTime=${endMs - 1}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${symbol}: HTTP ${res.status}`);
    const json = (await res.json()) as Array<[number, string, string, string, string, ...unknown[]]>;
    if (json.length === 0) break;
    for (const k of json) rows.push([k[0], Number(k[1]), Number(k[4])]);
    t = json[json.length - 1][0] + 900_000;
  }
  return rows;
}

async function loadAssets(days: number): Promise<Asset[]> {
  const end = Math.floor(Date.now() / 900_000) * 900_000; // drop the live partial bar
  const start = end - days * 86_400_000;
  const btc = await fetchKlines("BTCUSDT", start, end);
  const assets: Asset[] = [];
  for (const symbol of ["ETH", "SOL", "RAY"]) {
    const rows = await fetchKlines(`${symbol}USDT`, start, end);
    if (rows.length !== btc.length) throw new Error(`${symbol}: bar count mismatch vs BTC`);
    assets.push({
      symbol,
      bars: rows.map((r, i) => ({ t: r[0], open: r[1] / btc[i][1], close: r[2] / btc[i][2] })),
    });
  }
  // Align windows to UTC midnight, like the graded window.
  const offset = assets[0].bars.findIndex((b) => b.t % 86_400_000 === 0);
  return assets.map((a) => ({ symbol: a.symbol, bars: a.bars.slice(offset) }));
}

/* ------------------------------------------------------------ simulation */

function runWindow(data: Asset[], start: number, p: StrategyParams): Result {
  const state = createState(1.0);
  const curve = [1.0];
  let exposureSum = 0;
  for (let i = start; i < start + WINDOW; i++) {
    for (const a of data) {
      const b = a.bars[i];
      step(state, { symbol: a.symbol, price: b.close, open: b.open, timestamp: b.t + 900_000 }, p);
    }
    const eq = equityBtc(state);
    curve.push(eq);
    exposureSum += eq > 0 ? 1 - state.cashBtc / eq : 0;
  }
  const posValue = Math.max(0, equityBtc(state) - state.cashBtc);
  const final = equityBtc(state) - posValue * FEE;
  curve.push(final);
  let peak = 1;
  let maxDd = 0;
  for (const eq of curve) {
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, 1 - eq / peak);
  }
  // Equal-weight buy-and-hold reference, fees in and out.
  const units = data.map((a) => ((1 / data.length) * (1 - FEE)) / a.bars[start].close);
  let bhPeak = 0;
  let bhDd = 0;
  let bhFinal = 0;
  for (let i = start; i < start + WINDOW; i++) {
    const eq = units.reduce((acc, u, k) => acc + u * data[k].bars[i].close, 0);
    if (i === start + WINDOW - 1) bhFinal = eq * (1 - FEE);
    bhPeak = Math.max(bhPeak, eq);
    bhDd = Math.max(bhDd, 1 - eq / bhPeak);
  }
  return {
    score: final * (1 - maxDd),
    final,
    maxDd,
    trades: state.trades,
    avgExposure: exposureSum / WINDOW,
    bhScore: bhFinal * (1 - bhDd),
  };
}

function runAll(data: Asset[], p: StrategyParams): Result[] {
  const out: Result[] = [];
  for (let s = 0; s + WINDOW <= data[0].bars.length; s += WINDOW) out.push(runWindow(data, s, p));
  return out;
}

/* ---------------------------------------------------------------- report */

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const quantile = (xs: number[], f: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(f * s.length))];
};

function report(label: string, res: Result[]): void {
  const scores = res.map((r) => r.score);
  const pct = (n: number) => `${((n / res.length) * 100).toFixed(0)}%`;
  console.log(
    `${label.padEnd(28)} n=${res.length} med ${quantile(scores, 0.5).toFixed(4)} ` +
      `mean ${mean(scores).toFixed(4)} p90 ${quantile(scores, 0.9).toFixed(4)} ` +
      `max ${Math.max(...scores).toFixed(4)} min ${Math.min(...scores).toFixed(4)} ` +
      `score>1 ${pct(res.filter((r) => r.score > 1).length)} ` +
      `beatBH ${pct(res.filter((r) => r.score > r.bhScore).length)} ` +
      `worstDD ${(Math.max(...res.map((r) => r.maxDd)) * 100).toFixed(1)}% ` +
      `trades ${mean(res.map((r) => r.trades)).toFixed(1)} ` +
      `expo ${(mean(res.map((r) => r.avgExposure)) * 100).toFixed(0)}%`,
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const days = Number(args[args.indexOf("--days") + 1]) || 360;
  const data = await loadAssets(days);
  const n = Math.floor(data[0].bars.length / WINDOW);
  console.log(
    `Binance Vision 15m, ETH/SOL/RAY in BTC via USDT ratio, ` +
      `${new Date(data[0].bars[0].t).toISOString()} .. ` +
      `${new Date(data[0].bars[n * WINDOW - 1].t + 900_000).toISOString()}, ` +
      `${n} non-overlapping 288-bar cold-start windows`,
  );

  // v1 = the originally submitted parameters; v2 = shipped defaults.
  const v1: StrategyParams = { ...DEFAULT_PARAMS, feeHurdleMomentum: 0.015, lastEntryStep: 252 };
  const v1Res = runAll(data, v1);
  const v2Res = runAll(data, DEFAULT_PARAMS);
  const bhRes = v1Res.map((r) => ({ ...r, score: r.bhScore }));

  report("v1 params (hurdle1.5/last252)", v1Res);
  report("v2 params (hurdle2.5/last216)", v2Res);
  report("buy-hold equal weight (ref)", bhRes);

  const half = Math.floor(n / 2);
  report("v1 first half", v1Res.slice(0, half));
  report("v2 first half", v2Res.slice(0, half));
  report("v1 second half", v1Res.slice(half));
  report("v2 second half", v2Res.slice(half));

  const diffs = v2Res.map((r, i) => r.score - v1Res[i].score);
  const m = mean(diffs);
  const sd = Math.sqrt(mean(diffs.map((d) => (d - m) * (d - m))));
  console.log(
    `paired v2-v1: mean ${(m * 100).toFixed(2)}pp, wins ${diffs.filter((d) => d > 0).length}/${n}, ` +
      `t=${(m / (sd / Math.sqrt(n))).toFixed(2)}`,
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
