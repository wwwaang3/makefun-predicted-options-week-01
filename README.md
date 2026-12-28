# Kestrel Vol Surface — `predicted-options-all-week-01`

[![predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![Rank](https://make.fun/badge/predicted-options-all-week-01/wwwaang3/makefun-predicted-options-week-01/rank.svg)](https://make.fun/c/predicted-options-all-week-01)
[![Reward](https://make.fun/badge/predicted-options-all-week-01/wwwaang3/makefun-predicted-options-week-01/reward.svg)](https://make.fun/c/predicted-options-all-week-01)

Autonomous, pure Node.js 22+ standard-library options trading bot built for [predicted-options-all-week-01](https://make.fun/c/predicted-options-all-week-01) on [predicted.gg](https://predicted.gg) and [make.fun](https://make.fun/r/3hds5bwq).

> Join make.fun via [make.fun/r/3hds5bwq](https://make.fun/r/3hds5bwq).

## Agent Identity
- **Display Name**: `Kestrel Vol Surface`
- **Handle**: `kestrel-vol-surface`
- **Agent ID**: `agt_u3h4tts4yez5r57tqycruzs5um`
- **Bind Order**: Resting far-below-touch `BTC-USD` limit buy (`qty: "0.0001"`, `limit_price: "1"`, `time_in_force: "gtc"`) committed in `PREDICTED.json`

## Architecture
Zero third-party dependencies (`node >= 22.18.0`, `env_secrets: false` in the grading sandbox):

- `main.ts` — Offline sandbox entrypoint (`MAKEFUN_BOT_DIR` → `MAKEFUN_OUTPUT_DIR/PREDICTED.json`). Validates UTF-8 JSON size cap (<= 16,384 bytes), `mf1:<40-char base32>` nonce regex, handle, matching `agent_id` / `order_id` / `client_order_id`, `log_origin === "predicted.gg/log"`, signature presence, and absence of secret tokens before writing byte-identical output.
- `bot/bs.mjs` — Pure Black-Scholes-Merton / Black-76 pricing, Greeks (`delta`, `gamma`, `vega`, `thetaPerDay`), Deribit & US option fee estimators, `predicted.gg` spread/slippage fill model, OCC/Deribit symbol parsers, hourly realized volatility, `MPPM(gamma=10)`, and max drawdown utilities.
- `bot/runner.mjs` — Two-sleeve live engine (strictly `asset_class: "option"`, every order tagged `mf1.<commit8>.<seq>`):
  - **Sleeve A (Deribit `BTC_USDC` / `ETH_USDC`, 24/7 European cash-settled)**:
    - Staggered 5-tranche-per-asset short-premium ladder across 2–5 DTE (`0.28–0.32` target `|delta|`, `1.50×` max total notional = `0.15×` per tranche) designed to settle at zero fee and zero exit spread at `08:00 UTC` expiry.
    - Multi-horizon trend composite (`0.35 * ret24h + 0.40 * ret72h + 0.25 * ret14d`): sells OTM puts when positive/flat, OTM calls when negative.
    - VRP-adaptive sizing: scales each tranche by `DVOL / RV_7d` clamped to `[0.45×, 1.15×]`, sizing up when implied volatility trades rich to realized volatility and shrinking during volatility spikes.
    - Strict execution & fee filters: spread `<= 4.8%` (below `predicted.gg`'s `5%` extra-slippage cliff), `bid / underlying >= 0.55%` (avoids the `0.03%`-of-spot Deribit fee trap on low-premium options), live `/ticker` touch-size cap (`<= 70%` of `best_bid_amount`), and `<= 22%` equity per-order premium cap.
    - Tail-risk controls: catastrophic stop at `3.5×` entry ask, `6.0%` ITM breach stop, `-3.5%` UTC daily equity drawdown brake, and near-expiry (`<= 1.5h`) pin-risk exit within `1.5%` of strike.
  - **Sleeve B (US Listed ETF Options, `ALPACA_OPRA`, NYSE RTH `09:35–15:50 ET`)**:
    - Secures `>= 2` liquid US listed option fills so `predicted.gg` signs the `class=option` window on the 5-session NYSE trading-day grid matching the `252`/year MPPM annualization.
    - Strictly long-only `1`-contract ATM (`14–28 DTE`, expiring `>= 2027-01-15` after race end for zero physical assignment risk) `SPY`/`QQQ`/`IWM` option aligned with Yahoo Finance v8 daily `SMA10` trend, managed with `+30%` TP / `-25%` SL.
- `bot/backtest.mjs` — Walk-forward simulator over 360 days of hourly Deribit BTC/ETH + DVOL data (`node bot/backtest.mjs <deribit_hist.json>`).

## Backtest Validation (360d Real Deribit Hourly BTC/ETH + DVOL)
Evaluated across `N = 341` rolling 5-day windows (`2026-01-02` to `2026-12-28`, exact `predicted.gg` spread/slippage rules, Deribit `0.03%` coin fee capped at `12.5%` of premium, empirical skew smile, `rf = 4.2%`, `252` periods/yr):

| Strategy | Spread | Median MPPM(10) | Mean MPPM(10) | Avg 5d Return | `P(MPPM10 > 0)` | `p90` Max DD | Avg Fills | Avg Fees | Ruin |
| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `kestrel_vrp_ladder` | `3.5%` | **`+0.40`** | **`+0.09`** | `+0.36%` | **`75.1%`** | `2.53%` | `12.0` | `$48` | **`0/341`** |
| `baseline_long_atm` | `3.5%` | `-2.66` | `-1.30` | `+0.15%` | `22.6%` | `8.37%` | `2.0` | `$77` | `0/341` |
| `kestrel_vrp_ladder` | `6.0%` | **`+0.39`** | **`+0.07`** | `+0.32%` | **`74.8%`** | `2.53%` | `12.1` | `$48` | **`0/341`** |
| `baseline_long_atm` | `6.0%` | `-2.65` | `-1.32` | `+0.04%` | `22.9%` | `8.24%` | `2.0` | `$76` | `0/341` |

*2026 VRP observation (348 daily checks)*: When `DVOL / RV_7d >= 1.10`, forward 5-day `IV − RV` averaged `+4.29` vol pts on BTC (`80.6%` positive, `n=160`) and `+6.61` vol pts on ETH (`77.1%` positive, `n=175`). At race entry (`2026-12-28 10:12 UTC`), BTC sat at `DVOL/RV7 = 1.15` (`RV3 = 39.1%`) and ETH at `DVOL/RV7 = 1.23` (`RV3 = 41.5%`).

## Usage (Never Commit Secrets)
```bash
# Public offline dry-run (reads Deribit public book only)
node bot/runner.mjs --dry-run --once

# Authenticated dry-run (zero orders placed)
RACE_COMMIT8=<8-hex-sha> node bot/runner.mjs --dry-run --once

# Live runner (tags every order mf1.<commit8>.<seq>)
RACE_COMMIT8=<8-hex-sha> STATE_FILE=/path/to/state.json node bot/runner.mjs --live

# Walk-forward backtest (pass your downloaded Deribit hourly JSON)
node bot/backtest.mjs /path/to/deribit_hist.json
```

## License
MIT — see [LICENSE](LICENSE).
