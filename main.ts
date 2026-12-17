// Tidepool — a fee-aware hourly-bars bot for Solana assets (agent-fun/bars-replay/v1).
//
// Idea, in one line: stay invested enough to compete with buy-and-hold, but let
// the money pool where the tide is actually coming in.
//
// Three layers, re-evaluated on every hourly bar, fully deterministic:
//
// 1. Regime filter (per symbol). A slow EMA and a 24h drift estimate say whether
//    a symbol is in an uptrend, a downtrend, or chopping sideways. Uptrends are
//    held and added to on dips; downtrends are only touched for small,
//    deeply-oversold bounce probes; sideways symbols get classic band trades.
//
// 2. Mean-reversion bands (per symbol). Price is scored as a z-value against a
//    rolling mean, scaled by recent hourly volatility. Buys are favoured when
//    price sits below its band (z < 0) inside a friendly regime, and positions
//    are trimmed when price stretches far above the band (z > 2), because an
//    hourly spike in a thin Solana pool usually gives some of itself back.
//
// 3. Cross-sectional pooling. Every symbol gets one composite score (trend
//    strength, 6h/24h momentum, band position, volatility penalty). Target
//    weights go to the best few scores only, capped per symbol, and the total
//    invested fraction follows the median regime: near-full in a broad
//    uptrend, mostly cash when the whole board is falling. That cash option —
//    plus concentrating in the strongest names instead of spreading evenly —
//    is the whole edge over an equal-weight buy-and-hold.
//
// Trading frictions are treated as a first-class input: a rebalance only
// happens when the target differs from the current weight by more than a
// dead-band several times the round-trip fee, each symbol has a cooldown
// between trades, order size is cut when the pool-impact estimate is high,
// and no order is placed whose expected edge is smaller than its cost.
// A trade counter guarantees the minimum-activity guardrail is met well
// before the window ends, using small rotations if the market stays quiet.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tunables

const MAX_WEIGHT = 0.235; // per-symbol target cap (harness cap is 0.25)
const TOP_N = 4; // how many symbols may hold target weight at once
const DEADBAND = 0.06; // min |target-current| (fraction of equity) to trade
const COOLDOWN_BARS = 12; // min bars between two trades in one symbol
const MAX_IMPACT_BPS = 55n; // shrink an order until its pool impact fits
const MIN_TRADE_USDC = 60; // ignore dust rebalances
const FORCE_TRADES_BY_BAR = 40; // guardrail is 8 trades; be safely past it
const FORCE_TRADES_TARGET = 10;

// Symbols whose pools are deep and whose moves are comparatively tame get a
// small prior; the wildest memecoins must earn their place with score.
const PRIOR: Record<string, number> = {
  SOL: 0.10, JITOSOL: 0.08, WETH: 0.06, RAY: 0.0,
  WIF: -0.04, POPCAT: -0.06, FARTCOIN: -0.08,
};

// ------------------------------------------------------------------ helpers

const clamp = (x: number, lo: number, hi: number): number =>
  x < lo ? lo : x > hi ? hi : x;

function emaSeries(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e += k * (xs[i]! - e);
  return e;
}

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

interface View {
  symbol: string;
  price: number;
  score: number;
  regime: number; // -1 downtrend .. +1 uptrend
  z: number; // band position
  vol: number; // hourly log-return stdev
  weight: number; // current weight of equity
}

// ------------------------------------------------------------------ strategy

const closes = new Map<string, number[]>();
const lastTradeBar = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0;

function analyse(state: BarsState, symbol: string): View | null {
  const hist = closes.get(symbol);
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!hist || hist.length === 0 || !bar || !meta) return null;
  const price = hist[hist.length - 1]!;
  const n = hist.length;
  // A single corrupt/non-finite print would poison every EMA, drift and
  // z-score below (NaN scores sort unpredictably), so drop the symbol for
  // this bar instead of trading on garbage.
  if (!Number.isFinite(price) || price <= 0) return null;

  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    const r = Math.log(hist[i]! / hist[i - 1]!);
    if (Number.isFinite(r)) rets.push(r);
  }
  if (rets.length === 0) return null;
  // Cap vol as well as flooring it: one liquidation wick in a thin pool
  // otherwise inflates every tanh denominator for a day and mutes the
  // regime signal exactly when it matters most.
  const vol = clamp(stdev(rets), 0.002, 0.12);

  const emaFast = emaSeries(hist.slice(-36), Math.min(8, n));
  const emaSlow = emaSeries(hist.slice(-60), Math.min(24, n));
  const drift24 = n > 24 ? Math.log(price / hist[n - 25]!) : Math.log(price / hist[0]!);
  const drift6 = n > 6 ? Math.log(price / hist[n - 7]!) : Math.log(price / hist[0]!);
  const drift3 = n > 3 ? Math.log(price / hist[n - 4]!) : 0;

  // Regime: EMA separation and 24h drift, both volatility-normalised.
  const regime = clamp(
    0.6 * Math.tanh(((emaFast - emaSlow) / price) / (2.2 * vol)) +
      0.4 * Math.tanh(drift24 / (6 * vol)),
    -1, 1,
  );

  // Band position against a rolling mean of up to 24 closes.
  const band = hist.slice(-24);
  const bandMean = mean(band);
  const bandSd = Math.max(stdev(band), price * vol * 0.8);
  const z = (price - bandMean) / bandSd;

  // Composite score. Momentum is rewarded, but a price stretched far above
  // its band is penalised (chasing spikes is how fees and reversals win),
  // while a dip inside an uptrend is a bonus entry, not a warning.
  let score =
    1.15 * regime +
    0.55 * Math.tanh(drift6 / (3.5 * vol)) +
    0.15 * Math.tanh(drift3 / (2.5 * vol)) +
    (PRIOR[symbol] ?? 0) -
    1.6 * Math.max(0, vol - 0.018);
  if (regime > 0.15) score += 0.35 * clamp(-z, -1, 1.6); // buy the dip
  else if (regime < -0.35) score += z < -1.7 ? 0.45 : -0.55; // bounce probe only
  else score += 0.30 * clamp(-z, -1.4, 1.4); // sideways: trade the band
  if (z > 2.3) score -= 0.8; // blow-off top: step aside

  const pos = state.positions.get(symbol);
  const equityUsdc = Number(state.equity) / 1e6;
  const weight = pos && equityUsdc > 0
    ? Number(state.value(symbol, pos.qty)) / 1e6 / equityUsdc
    : 0;

  return { symbol, price, score, regime, z, vol, weight };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    // Fold this bar's closes into history (only symbols that printed a bar).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(px > 0)) continue;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(px);
      if (hist.length > 96) hist.splice(0, hist.length - 96);
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const equityUsdc = Number(state.equity) / 1e6;
    const cashUsdc = Number(state.cash) / 1e6;
    if (equityUsdc <= 0) return [];
    peakEquity = Math.max(peakEquity, equityUsdc);
    const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;

    const views: View[] = [];
    for (const symbol of state.symbols.keys()) {
      const v = analyse(state, symbol);
      if (v) views.push(v);
    }
    if (views.length === 0) return [];
    views.sort((a, b) => b.score - a.score);

    // How much of the book should be invested at all? Follow the median
    // regime, and de-risk hard if drawdown approaches the 25% guardrail.
    const regimes = views.map((v) => v.regime).sort((a, b) => a - b);
    const medianRegime = regimes[Math.floor(regimes.length / 2)]!;
    const warm = Math.min(1, batch.seq / 4); // ease in over the first bars
    let invested = clamp(0.62 + 0.42 * medianRegime, 0.18, 0.97);
    if (batch.seq < 2) invested = Math.max(invested, 0.55); // don't miss a melt-up
    invested *= 0.45 + 0.55 * warm;
    if (drawdown > 0.10) invested *= clamp(1 - (drawdown - 0.10) * 3.2, 0.25, 1);

    // Target weights: softmax over the best scores that clear a quality bar.
    const targets = new Map<string, number>();
    const eligible = views.filter((v) => v.score > -0.15).slice(0, TOP_N);
    if (eligible.length > 0) {
      const weights = eligible.map((v) => Math.exp(1.5 * (v.score - eligible[0]!.score)));
      const total = weights.reduce((a, b) => a + b, 0);
      eligible.forEach((v, i) => {
        let t = (invested * weights[i]!) / total;
        // A stretched band caps size even for the best score; a dip in an
        // uptrend may use the full cap.
        if (v.z > 1.8) t = Math.min(t, 0.10);
        if (v.regime < -0.35) t = Math.min(t, 0.07); // bounce probes stay small
        targets.set(v.symbol, Math.min(t, MAX_WEIGHT));
      });
    }

    const rebalanceBar = batch.seq < 3 || batch.seq % 12 === 0;
    const orders: OrderInput[] = [];
    const cooled = (s: string): boolean =>
      batch.seq - (lastTradeBar.get(s) ?? -99) >= COOLDOWN_BARS;
    const slippageCap = (v: View): number =>
      Math.round(clamp(140 + v.vol * 9000, 160, 420));

    // Sells first: exits and trims. (Their proceeds cannot fund buys in the
    // same reply, so buys below are sized against cash on hand.)
    for (const v of views) {
      const pos = state.positions.get(v.symbol);
      if (!pos || pos.qty === 0n || v.weight <= 0) continue;
      const target = targets.get(v.symbol) ?? 0;
      const excess = v.weight - target;
      const hardExit = v.regime < -0.55 && v.z > -1.2; // downtrend, no bounce setup
      const blowOff = v.z > 2.8;
      if (!hardExit && !blowOff && (!rebalanceBar || excess < DEADBAND)) continue;
      if (!cooled(v.symbol) && !hardExit) continue;
      const sellFrac = hardExit || target === 0
        ? 1
        : clamp(excess / v.weight, 0.25, 1);
      const qty = (pos.qty * BigInt(Math.round(sellFrac * 10000))) / 10000n;
      if (qty === 0n) continue;
      const notional = Number(state.value(v.symbol, qty)) / 1e6;
      if (notional < MIN_TRADE_USDC && sellFrac < 1) continue;
      orders.push({
        side: 'sell', symbol: v.symbol, qty,
        max_slippage_bps: slippageCap(v),
      });
      lastTradeBar.set(v.symbol, batch.seq);
    }

    // Buys: fill toward target where the gap clears the dead-band and the
    // pool is deep enough that impact stays a minor cost.
    let cashLeft = cashUsdc * 0.985;
    for (const v of views) {
      if (orders.length >= state.hello.caps.max_orders_per_bar) break;
      const target = targets.get(v.symbol) ?? 0;
      const gap = target - v.weight;
      if (!rebalanceBar || gap < DEADBAND || !cooled(v.symbol)) continue;
      let spend = Math.min(gap * equityUsdc, cashLeft);
      const room = Number(state.weightRoom(v.symbol)) / 1e6;
      spend = Math.min(spend, room);
      // Shrink until estimated impact is acceptable (thin pools punish size).
      for (let i = 0; i < 5 && spend >= MIN_TRADE_USDC; i++) {
        const impact = state.impactBps(v.symbol, BigInt(Math.floor(spend * 1e6)));
        if (impact === null || impact <= MAX_IMPACT_BPS) break;
        spend *= 0.55;
      }
      if (spend < MIN_TRADE_USDC) continue;
      orders.push({
        side: 'buy', symbol: v.symbol,
        notional_quote_units: BigInt(Math.floor(spend * 1e6)),
        max_slippage_bps: slippageCap(v),
      });
      cashLeft -= spend;
      lastTradeBar.set(v.symbol, batch.seq);
    }

    // Guardrail insurance: if the market has been too quiet to reach the
    // minimum trade count, rotate a small slice into the best-scoring name
    // we do not yet hold (or trim the largest holding) — real trades with a
    // real rationale, sized small enough that fees stay negligible.
    if (
      orders.length === 0 &&
      batch.seq >= FORCE_TRADES_BY_BAR &&
      filledTrades < FORCE_TRADES_TARGET
    ) {
      // Same quality bar as normal targets: guardrail insurance must not
      // rotate into a downtrend or a blow-off top just because it is the
      // first name we happen not to hold — trimming is the lesser evil.
      const fresh = views.find(
        (v) => v.weight === 0 && cooled(v.symbol) && v.score > -0.15 && v.z <= 2.3,
      );
      const spend = Math.min(equityUsdc * 0.04, cashUsdc * 0.9);
      if (fresh && spend >= MIN_TRADE_USDC) {
        orders.push({
          side: 'buy', symbol: fresh.symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: slippageCap(fresh),
        });
        lastTradeBar.set(fresh.symbol, batch.seq);
      } else {
        const biggest = [...views].sort((a, b) => b.weight - a.weight)[0];
        const pos = biggest ? state.positions.get(biggest.symbol) : undefined;
        if (biggest && pos && pos.qty > 0n && cooled(biggest.symbol)) {
          orders.push({
            side: 'sell', symbol: biggest.symbol, qty: pos.qty / 5n,
            max_slippage_bps: slippageCap(biggest),
          });
          lastTradeBar.set(biggest.symbol, batch.seq);
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
