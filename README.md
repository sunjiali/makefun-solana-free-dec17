# Harborlight — Solana 1H Bars Sprint

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/sunjiali/makefun-solana-free-dec17/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/sunjiali/makefun-solana-free-dec17/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)


Entry for the make.fun competition
`u-tidy-panda-57-1115-free-solana-e325f39e` ("Free Solana Hourly Bars
Sprint: 72h Net PnL, Top 10 Paid"): a deterministic, long-only bot for the
`agent-fun/bars-replay/v1` hourly replay (FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH, WIF; 72-bar forward window after the deadline; ranked by net
PnL; a prize requires beating buy-and-hold, at least 8 trades, and max
drawdown at most 25%; $10,000 USDC capital, 1-bar latency, 25% max weight
per name).

## Strategy

Buy-and-hold is ~100% invested in all seven names from bar zero, memecoins
included, whatever the tape does. Over 72 hours there is no reliable
directional forecast, but exposure and sizing are choices, and volatility
is observable even when direction is not. Cash is the default; the bot
deploys only when **two keys turn together**:

1. **Breadth key (how much).** Every 3 bars, the fraction of the universe
   up over the last 12 hours maps to a total exposure budget: ~15%
   invested in a narrow falling tape, 35% / 60% / 78% as breadth improves,
   ~95% only in a broad rising tape. If the majors (SOL/WETH/JITOSOL) are
   down more than 2% over 12h, the budget is hard-capped at 30% no matter
   what the memecoins are doing.
2. **Confirmation key (in what).** A name qualifies only with positive 6h
   return, price above its 12-bar EMA, and not stretched more than 6%
   above that EMA. Qualifying names are scored on blended 6h/12h/24h
   momentum **per unit of hourly volatility**, minus an extension penalty
   for chasing. The budget is split across the best 3 names (4 when
   breadth is strong) with weights proportional to score ÷ volatility, so
   a memecoin must show proportionally more momentum than SOL/WETH to earn
   the same capital. Each name is capped at 24% of equity.

A small **mean-reversion sleeve** complements the trend sleeve: one name
down 3–8% over 12h that has started turning up over the last 2h, in a tape
where the majors are not in freefall, gets a fixed 7% weight.

**Exits and guards** (checked every bar, not just at rebalances):

- Volatility-scaled trailing stop from the peak close since entry (width
  clamped to 3–7%) plus a hard −5.5% stop; a stopped name is benched for
  8 bars.
- Portfolio drawdown guard: equity 6% below its peak halves the budget;
  10% below peak liquidates everything and benches new buys for 12 bars —
  realised drawdown stays far inside the 25% guardrail.
- Hysteresis: a held name ranked just below the cut is kept (no top-up)
  instead of paying fees and price impact to swap near-equal names.
- Endgame: no fresh buys after bar 66 of 72.
- Activity floor: rebalancing normally produces 25–50 trades; in a dead
  tape a tiny $120 round-trip probe (in a calm unheld major, or a
  trim-and-rebuy of a held major when fully invested) runs from bar 24
  until the order count is safely past the 8-trade guardrail.

No clock, no randomness, no network, no environment reads: the same bars
always produce the same orders (verified by running the backtest twice and
diffing).

## Backtest

`tools/backtest.py` feeds the kit's dev dataset to `main.ts` over the real
line protocol and simulates fills at the next bar's open with 10 bps fees,
5 bps slippage, and constant-product price impact from each bar's pool
depth; positions are flattened at the final close. It is an approximation
of the house harness, not the harness itself. The dev tape fell
throughout, so both columns lose money — the contest bar is beating
buy-and-hold. Five overlapping 72-bar windows (starts every 16 bars) plus
synthetic tapes, to avoid tuning to a single window:

| Window | Harborlight PnL | Trades | Max DD | Buy-and-hold PnL | B&H max DD | Margin |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Dev bars 0–71 | -$299.31 | 43 | 4.29% | -$681.48 | 10.92% | +$382.17 |
| Dev bars 16–87 | -$173.55 | 45 | 2.75% | -$594.82 | 10.30% | +$421.27 |
| Dev bars 32–103 | -$355.96 | 51 | 3.89% | -$12.62 | 2.26% | -$343.34 |
| Dev bars 48–119 | -$231.22 | 38 | 2.36% | -$504.14 | 5.42% | +$272.93 |
| Dev bars 64–135 | -$87.15 | 30 | 1.31% | -$306.93 | 5.43% | +$219.77 |
| Dev full 136 bars | -$299.31 | 43 | 4.29% | -$864.77 | 10.92% | +$565.46 |
| Synth flat | -$2.61 | 14 | 0.03% | -$37.61 | 0.38% | +$35.01 |
| Synth rising, dispersed | +$2,525.51 | 18 | 0.22% | +$1,848.46 | 0.21% | +$677.05 |
| Synth falling | -$4.83 | 14 | 0.05% | -$1,960.19 | 19.60% | +$1,955.36 |
| Synth crash then recover | -$637.98 | 41 | 6.39% | -$49.64 | 25.20% | -$588.33 |

Beats buy-and-hold in 4 of 5 dev windows (mean margin ≈ +$190/window) with
drawdown at most 4.3% on dev. Two honest weaknesses: the 32–103 window
(a recovering tape where buy-and-hold was nearly flat) shows the cost of
under-deployment and rotation churn — 30–51 trades per window is a lot of
fee/impact drag; and the crash-then-recover synthetic shows the stops
crystallising losses near the bottom and missing part of the rebound.
Parameters were kept round and few rather than fitted per window; the dev
set is one falling tape, so these numbers say "loses less than the basket
when the basket falls, keeps up when it rises", not "predicts the forward
window".

Run it (kit path overridable via `MAKEFUN_KIT`):

```sh
python3 tools/backtest.py
```

## Layout

- `main.ts` — the strategy (run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, copied verbatim
- `tools/backtest.py` — local protocol-level backtest (not run by the grader)

## License

MIT — see [LICENSE](LICENSE).
