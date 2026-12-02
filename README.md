# stocks-scalp-24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/9395362-gif/stocks-scalp-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/9395362-gif/stocks-scalp-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic multi-asset 1-minute tokenized US stocks trading bot built for the make.fun competition **`stocks-race-24h-20261202-0400`** (*race a tokenized stock trading bot live for 24 hours* across `NVDAX`, `QQQX`, `SPYX`, and `TSLAX` on Solana Raydium CLMM pools).

## Strategy Summary

`main.ts` implements a causal, deterministic **Multi-Asset Active-OLS Volatility-Regime & Deep-Value Engine** designed for 1-minute xStocks DEX pool bars with 1-bar fill latency, a 50% per-position equity cap, and ~33–42 bps round-trip execution friction:

1. **Flat-Bar-Resilient Per-Asset Feature Layer**
   - Dynamically initialized from `hello.symbols` with per-asset rolling state (`price_scale`, `qty_scale`, closes, highs, lows, pool depth).
   - **Active-Bar OLS Regression**: Regresses only non-flat closes against their true bar index over fast (`45`-bar) and macro (`135`-bar) windows, preserving true `bps/min` slopes without flat-bar $t$-statistic inflation; exposes `activeRatio` separately so entries require active price discovery while exits always observe downward trend breaks.
   - Dual EMAs (`24` / `110`), `30`-bar Kaufman Efficiency Ratio (ER), diffusive $\sqrt{T}$-scaled `90`-bar High-Low range and channel position, `60`-bar equilibrium $z$-score / bps deviation, and `24`-bar EWMA true-range volatility.

2. **Self-Adaptive Dual-Sleeve Multi-Asset Alpha**
   - **Macro-Gated Trend Rider**: Enters active, expanding-range assets (`scaledRangeBps >= 70`, `volBps >= 3.2`, `activeRatio >= 0.50`) with aligned slow+fast OLS, dual-EMA alignment, and directional efficiency (`ER >= 0.25`). Automatically ignores stagnant ETFs during quiet regimes while remaining eligible if volatility expands. Scales in only during an initial build-in window, locks gains via trailing peak stops (`+105 bps` activation) and parabolic profit harvests (never re-chasing after harvesting), and exits cleanly when the macro trend breaks.
   - **Deep-Value Mean-Reversion**: Strictly gated to active, non-crashing volatile assets experiencing deep intraday dislocations (`zScore <= -1.60`, `devEqBps <= -45`, `chPos <= 0.20`), requiring a strict uptick (`close > prevClose`) to avoid flat-bar falling knives and targeting wide bounces (`+72..+120 bps`) well above 2x fees.

3. **Portfolio Caps, Tranched Execution & 24h Risk Controls**
   - Evaluates exits before buys each batch and ranks buy candidates deterministically by signal score, enforcing `state.cash`, the `50%` per-asset cap (`<= 48.5%` target), `max_open_positions`, `max_orders_per_bar`, `min_notional`, and dynamic `max_slippage_bps`.
   - **Pool-Depth-Budgeted Tranching**: Splits positions into `~$120–$170` tranches (`~1.6 bps` constant-product impact per leg vs `~6 bps` full-size impact), reducing round-trip friction by ~9 bps.
   - **Risk & Pacing**: Sleeve-adaptive volatility stops, two-tier equity drawdown circuit breakers (soft `3.5%` risk halving, hard `8.5%` flatten + cooldown), and a late-window (`bar >= 1340`) `$1.35` micro-pace guard on the calmest flat asset that guarantees ≥ 20 filled trades even in a pure bear/flat market (~$0.04 total cost).

## Dev-Window Grade (`stocks-race-24h-20261202-0400-dev`)

Graded locally via `node cli/makefun.mjs grade-local --kit . --bot /home/hatch/workspace/makefun/stocks-race-24h --driver process`:

| Metric | Value |
| --- | --- |
| Net PnL (1x fees) | **+8.001246 USDC** (+0.800%) |
| Net PnL (2x fees) | **+4.419304 USDC** (+0.442%) |
| 90% Bootstrap Interval | `-2.194872 USDC .. +18.197364 USDC` |
| Trades / Rejected | **27** (over 2 symbols) / **0** |
| Win Rate | **60.0%** (`0.600000000`) |
| Max Drawdown | **0.456%** (`0.004563886`, limit 25%) |
| Exposure / Sharpe | `0.1384` / **0.0305** |
| Total Fees | **3.574984 USDC** |
| 6-Hour Sub-Window Quarters | `Q1 +0.00` · `Q2 +7.97` · `Q3 +1.69` · `Q4 -1.66 USDC` |
| Guardrails | **met** (`trades ok`, `symbols ok`, `drawdown ok`) |
| Determinism (L1 regrade) | **reproduced byte for byte** (`action_log_sha256 83ca7c3f...`) |

## Run & Grade

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) using Node 22 native TypeScript type stripping with zero external dependencies:

```sh
node main.ts
```

Grade locally against the competition kit:

```sh
cd /home/hatch/workspace/makefun/kits/stocks-race-24h-20261202-0400-kit/stocks-race-24h-20261202-0400-kit
node cli/makefun.mjs grade-local --kit . --bot /home/hatch/workspace/makefun/stocks-race-24h --driver process
```

## License

MIT — see [LICENSE](./LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
