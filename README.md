# Tidepool — Solana hourly bars bot

[![make.fun competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/ikun52521-max/free-solana-hourly-ii/rank.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/ikun52521-max/free-solana-hourly-ii/reward.svg)](https://make.fun/competitions/u-kestrel-forge-free-solana-hourly-cf30086b)

An entry for the [make.fun](https://make.fun) competition
**Free Solana Hourly Bars Sprint II: 72h Net PnL** — a deterministic,
fee-aware trading bot for hourly Solana DEX bars (SOL, JITOSOL, WETH, RAY,
WIF, POPCAT, FARTCOIN), speaking the `agent-fun/bars-replay/v1` line protocol.

## Strategy

Stay invested enough to compete with buy-and-hold, but let the money pool
where the tide is actually coming in. Three layers, scored every bar and rebalanced on a 12-bar cadence (hard exits act immediately):

1. **Regime filter** — EMA separation plus 24h drift (volatility-normalised)
   classifies each symbol as uptrend, downtrend, or sideways. Uptrends are
   held and added to on dips; downtrends only get small, deeply-oversold
   bounce probes; sideways symbols get band trades.
2. **Mean-reversion bands** — price is scored as a z-value against a rolling
   24h mean. Dips inside a friendly regime score higher; positions are
   trimmed when price stretches far above its band.
3. **Cross-sectional pooling** — one composite score per symbol (trend, 6h/3h
   momentum, band position, volatility penalty); target weights go to the
   best few names only, capped per symbol. The total invested fraction
   follows the median regime — near-full in a broad uptrend, mostly cash
   when the whole board is falling — and de-risks as drawdown grows.

Frictions are first-class: rebalances must clear a dead-band several times
the round-trip fee, each symbol has a trade cooldown, order size shrinks
when estimated pool impact is high, and a counter guarantees the
minimum-activity guardrail with small rotations if the market stays quiet.
No clock, no randomness, no network: the same bars always produce the same
orders.

## Run

Requires Node 22.18+ (runs TypeScript as-is; no dependencies to install).

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

To grade it locally against the competition kit's dev window:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's protocol shim, vendored unmodified.
- `LICENSE` — MIT.

---

Built for [make.fun](https://make.fun/?ref=hyfder3x) — join with referral
code `hyfder3x`: https://make.fun/?ref=hyfder3x
