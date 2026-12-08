/**
 * v3 structural experiments. Local analysis only.
 * Same data/windows as backtest.ts (Binance Vision 15m, ETH/SOL/RAY
 * in BTC via USDT ratio, non-overlapping 288-bar cold starts).
 * Each variant changes ONE structural thing vs v2 defaults; combos
 * are added explicitly. Reports overall + chronological halves.
 * Usage: NODE_USE_ENV_PROXY=1 node experiments.ts [--days 360]
 */
import { createState, step, equityBtc, DEFAULT_PARAMS } from "./main.ts";
import type { StrategyParams } from "./main.ts";

interface Bar { t: number; open: number; close: number }
interface Asset { symbol: string; bars: Bar[] }
interface Result {
  score: number; final: number; maxDd: number; trades: number;
  forced: number; breaker: number; bhScore: number;
}
const FEE = 0.003;
const WINDOW = 288;

async function fetchKlines(symbol: string, startMs: number, endMs: number): Promise<Array<[number, number, number]>> {
  const rows: Array<[number, number, number]> = [];
  let t = startMs;
  while (t < endMs) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=15m&limit=1000&startTime=${t}&endTime=${endMs - 1}`;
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
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const btc = await fetchKlines("BTCUSDT", start, end);
  const assets: Asset[] = [];
  for (const symbol of ["ETH", "SOL", "RAY"]) {
    const rows = await fetchKlines(`${symbol}USDT`, start, end);
    if (rows.length !== btc.length) throw new Error(`${symbol}: bar count mismatch`);
    assets.push({ symbol, bars: rows.map((r, i) => ({ t: r[0], open: r[1] / btc[i][1], close: r[2] / btc[i][2] })) });
  }
  const offset = assets[0].bars.findIndex((b) => b.t % 86_400_000 === 0);
  return assets.map((a) => ({ symbol: a.symbol, bars: a.bars.slice(offset) }));
}

function runWindow(data: Asset[], start: number, p: StrategyParams): Result {
  const state = createState(1.0);
  const curve = [1.0];
  let forced = 0;
  let breaker = 0;
  for (let i = start; i < start + WINDOW; i++) {
    for (const a of data) {
      const b = a.bars[i];
      const d = step(state, { symbol: a.symbol, price: b.close, open: b.open, timestamp: b.t + 900_000 }, p);
      if (d.action === "buy" && /forced|near-hold qualifying/.test(d.reason)) forced++;
      if (/circuit-breaker:/.test(d.reason)) breaker++;
    }
    curve.push(equityBtc(state));
  }
  const posValue = Math.max(0, equityBtc(state) - state.cashBtc);
  const final = equityBtc(state) - posValue * FEE;
  curve.push(final);
  let peak = 1, maxDd = 0;
  for (const eq of curve) { peak = Math.max(peak, eq); maxDd = Math.max(maxDd, 1 - eq / peak); }
  const units = data.map((a) => ((1 / data.length) * (1 - FEE)) / a.bars[start].close);
  let bhPeak = 0, bhDd = 0, bhFinal = 0;
  for (let i = start; i < start + WINDOW; i++) {
    const eq = units.reduce((acc, u, k) => acc + u * data[k].bars[i].close, 0);
    if (i === start + WINDOW - 1) bhFinal = eq * (1 - FEE);
    bhPeak = Math.max(bhPeak, eq); bhDd = Math.max(bhDd, 1 - eq / bhPeak);
  }
  return { score: final * (1 - maxDd), final, maxDd, trades: state.trades, forced, breaker, bhScore: bhFinal * (1 - bhDd) };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const quantile = (xs: number[], f: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(f * s.length))];
};

function line(label: string, res: Result[]): string {
  const s = res.map((r) => r.score);
  const pct = (n: number) => `${((n / res.length) * 100).toFixed(0)}%`;
  return `${label.padEnd(34)} n=${res.length} med ${quantile(s, 0.5).toFixed(4)} mean ${mean(s).toFixed(4)} ` +
    `p90 ${quantile(s, 0.9).toFixed(4)} >1 ${pct(res.filter((r) => r.score > 1).length)} ` +
    `beatEqBH ${pct(res.filter((r) => r.score > r.bhScore).length)} ` +
    `worstDD ${(Math.max(...res.map((r) => r.maxDd)) * 100).toFixed(1)}% ` +
    `trades ${mean(res.map((r) => r.trades)).toFixed(2)} ` +
    `forcedWin ${pct(res.filter((r) => r.forced > 0).length)} breakerWin ${pct(res.filter((r) => r.breaker > 0).length)}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const days = Number(args[args.indexOf("--days") + 1]) || 360;
  const data = await loadAssets(days);
  const n = Math.floor(data[0].bars.length / WINDOW);
  const half = Math.floor(n / 2);
  console.log(`${new Date(data[0].bars[0].t).toISOString()} .. ${new Date(data[0].bars[n * WINDOW - 1].t + 900_000).toISOString()}, ${n} windows, halves ${half}/${n - half}`);

  const V = (over: Partial<StrategyParams>): StrategyParams => ({ ...DEFAULT_PARAMS, ...over });
  const variants: Array<[string, StrategyParams]> = [
    ["v2 baseline", V({})],
    ["A late fallback 280-284", V({ fallbackMode: "late" })],
    ["B initial-entry exception", V({ initialEntryException: true })],
    ["B2 exception + 5% existing band", V({ initialEntryException: true, existingRebalanceBand: 0.05 })],
    ["C1 minHistory 65", V({ minHistory: 65 })],
    ["C2 horizon full-renorm", V({ horizonMode: "full-renorm" })],
    ["D1 DD all-time no re-entry", V({ ddRecoveryMode: "alltime" })],
    ["D2 DD recovery cap20", V({ ddRecoveryMode: "cap20" })],
    ["E near-hold late qualifying", V({ fallbackMode: "nearhold" })],
  ];
  // Optional combo passed as JSON in argv, e.g. --combo '{"fallbackMode":"late"}'
  const ci = args.indexOf("--combo");
  if (ci >= 0) {
    variants.length = 1; // baseline + combo only (fetch dominates runtime)
    variants.push(["COMBO", V(JSON.parse(args[ci + 1]))]);
  }

  for (const [label, p] of variants) {
    const res: Result[] = [];
    for (let s = 0; s + WINDOW <= data[0].bars.length; s += WINDOW) res.push(runWindow(data, s, p));
    console.log(line(label, res));
    console.log(line(`  ${label} H1`, res.slice(0, half)));
    console.log(line(`  ${label} H2`, res.slice(half)));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
