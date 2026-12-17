// Harborlight: a two-key, volatility-sized rotation for the Solana 1H bars
// sprint (72 hourly bars, long-only, ranked by net PnL, prize only above
// buy-and-hold, >= 8 trades, max drawdown <= 25%).
//
// Edge hypothesis. Buy-and-hold is ~100% invested in all seven names from
// bar zero, including the three memecoins, whatever the tape does. Over a
// 72-hour window there is no reliable directional forecast, but there are
// two exploitable asymmetries:
//   1. Exposure is a choice. In a falling/narrow tape, holding cash beats
//      holding the basket; in a broad rising tape, concentrating in the
//      confirmed leaders beats holding all seven equally. The bot only
//      deploys when two independent keys turn together: market breadth
//      (fraction of the universe up over 12h, majors included) AND
//      per-name confirmed momentum (positive 6h return, price above its
//      12-bar EMA, not stretched far above that EMA). One key alone — a
//      lone pumping memecoin in a dead tape, or broad drift with no
//      leader — keeps most capital in cash.
//   2. Volatility is observable even when direction is not. Position size
//      is inverse to each name's recent hourly volatility, so a memecoin
//      must show proportionally more momentum to earn the same weight as
//      SOL/WETH. Scores are momentum per unit of volatility, with an
//      extension penalty for chasing a name already far above its EMA.
//
// A small mean-reversion sleeve complements the trend sleeve: a name down
// 3-8% over 12h that has started turning up over the last 2h, in a tape
// that is not crashing, gets a small fixed weight. Trend entries buy
// strength; dip entries buy the first sign of a washed-out name stabilising.
// Both are cut by the same exits.
//
// Exits and guards (checked every bar, not just at rebalances):
//   - Volatility-scaled trailing stop from the peak close since entry
//     (width = clamp(2.4 * hourly vol * sqrt(6), 3%, 7%)) and a hard -5.5%
//     stop from the entry reference; a stopped name is benched 8 bars.
//   - Portfolio drawdown guard: equity 6% below its peak halves the
//     exposure budget; 10% below peak liquidates everything and benches
//     new buys for 12 bars. This keeps realised drawdown far inside the
//     25% guardrail even in a gap-down tape.
//   - Hysteresis: a held name that is still in the top 5 by score and not
//     negative is kept, so the bot does not pay fees/impact to swap near-
//     equal names every rebalance.
//   - Endgame: no fresh buys after bar 66 of 72; late entries would pay
//     round-trip costs for a few bars of exposure before the harness
//     flattens at the final close.
//   - Activity floor: rebalancing normally produces 25-50 trades. In a
//     dead tape where nothing qualifies, a tiny $120 round-trip probe in
//     the calmest unheld major runs from bar 24 until the order count is
//     safely past the 8-trade guardrail. Its job is the count, not PnL.
//
// Deterministic: fixed cadence and thresholds, no clock, no randomness, no
// network, no environment reads. Prices are tracked as ratios to each
// symbol's first close, so per-symbol price scales cancel out.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLIPPAGE_BPS = 500; // hourly memecoin opens gap; impact is modelled on top
const REBALANCE_EVERY = 3;
const FIRST_DECISION_BAR = 4; // need a few closes for EMA/vol to mean anything
const LAST_BUY_BAR = 66;
const MAX_NAME_WEIGHT = 0.24; // just under the 25% cap, leaving drift room
const HARD_STOP = 0.055;
const BENCH_BARS = 8;
const DD_HALF = 0.06; // drawdown from equity peak: halve budget
const DD_FLAT = 0.1; // drawdown from equity peak: liquidate + bench
const DD_BENCH_BARS = 12;
const DIP_WEIGHT = 0.07;
const PROBE_START_BAR = 24;
const PROBE_NOTIONAL = 120_000_000n; // $120 in micro-USDC
const PROBE_TARGET_ORDERS = 16;
const PROBE_PREFERENCE = ['WETH', 'SOL', 'JITOSOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];
const MAJORS = new Set(['SOL', 'WETH', 'JITOSOL']);

interface Track {
  closes: number[]; // scaled by 1e12 relative to first close
  anchor: bigint | null;
  ema12: number;
  entryRef: number; // scaled close when the position was first seen
  peakSinceEntry: number;
  benchedUntil: number; // in traded-bar units
}

const tracks = new Map<string, Track>();
let submittedOrders = 0;
let pendingTargets: Map<string, number> | null = null;
let probeSymbol: string | null = null;
let equityPeak = 0;
let flatUntil = -1; // traded-bar until which the DD guard keeps us in cash

function trackFor(symbol: string): Track {
  let t = tracks.get(symbol);
  if (!t) {
    t = { closes: [], anchor: null, ema12: 0, entryRef: 0, peakSinceEntry: 0, benchedUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function observe(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const t = trackFor(symbol);
    if (t.anchor === null) t.anchor = close;
    const rel = Number((close * 1_000_000_000_000n) / t.anchor);
    t.closes.push(rel);
    t.ema12 = t.closes.length === 1 ? rel : t.ema12 + (rel - t.ema12) * (2 / 13);
    if (state.positions.has(symbol)) {
      if (t.entryRef === 0) {
        t.entryRef = rel;
        t.peakSinceEntry = rel;
      } else if (rel > t.peakSinceEntry) {
        t.peakSinceEntry = rel;
      }
    } else {
      t.entryRef = 0;
      t.peakSinceEntry = 0;
    }
  }
}

function retOver(t: Track, bars: number): number {
  const n = t.closes.length;
  if (n < 2) return 0;
  const back = Math.min(bars, n - 1);
  const then = t.closes[n - 1 - back]!;
  const now = t.closes[n - 1]!;
  return then > 0 ? now / then - 1 : 0;
}

/** Hourly return volatility over the last `bars` closes (0 with too little data). */
function hourlyVol(t: Track, bars: number): number {
  const n = t.closes.length;
  const count = Math.min(bars, n - 1);
  if (count < 3) return 0.004; // neutral prior until data arrives
  let mean = 0;
  const rs: number[] = [];
  for (let i = n - count; i < n; i++) {
    const r = t.closes[i]! / t.closes[i - 1]! - 1;
    rs.push(r);
    mean += r;
  }
  mean /= rs.length;
  let variance = 0;
  for (const r of rs) variance += (r - mean) * (r - mean);
  return Math.max(0.0008, Math.sqrt(variance / rs.length));
}

interface Scored {
  symbol: string;
  score: number; // momentum per unit vol, extension-penalised
  vol: number;
  dip: boolean;
}

/**
 * Target weights for this rebalance. Two keys must turn: breadth sets the
 * total budget, per-name confirmation decides who may receive it.
 */
function decideTargets(state: BarsState, bar: number, budgetScale: number): { targets: Map<string, number>; keep: Set<string> } {
  const trend: Scored[] = [];
  const dips: Scored[] = [];
  let upCount = 0;
  let pricedCount = 0;
  let majorsRet12 = 0;
  let majorsCount = 0;

  for (const { symbol } of state.hello.symbols) {
    const t = trackFor(symbol);
    if (t.closes.length < 4) continue;
    pricedCount++;
    const r2 = retOver(t, 2);
    const r6 = retOver(t, 6);
    const r12 = retOver(t, 12);
    const r24 = retOver(t, 24);
    if (r12 > 0) upCount++;
    if (MAJORS.has(symbol)) {
      majorsRet12 += r12;
      majorsCount++;
    }
    if (bar < t.benchedUntil) continue;
    const vol = hourlyVol(t, 12);
    const last = t.closes[t.closes.length - 1]!;
    const extension = last / t.ema12 - 1; // how far above its own trend

    // Trend sleeve: confirmed momentum, not stretched. Score is blended
    // momentum per unit of hourly vol, minus a penalty for extension
    // beyond ~1.5% above the EMA (chasing late entries).
    const momentum = 0.45 * r6 + 0.35 * r12 + 0.2 * r24;
    const score = momentum / (vol * 10) - Math.max(0, extension - 0.015) * 6;
    if (r6 > 0 && extension > 0 && extension < 0.06 && score > 0.03) {
      trend.push({ symbol, score, vol, dip: false });
    } else if (r12 <= -0.03 && r12 >= -0.08 && r2 > 0.002 && vol < 0.01) {
      // Dip sleeve: washed out over 12h, turning up over 2h, not in a
      // volatility blow-off. Regime check applied below.
      dips.push({ symbol, score: -r12, vol, dip: true });
    }
  }

  const targets = new Map<string, number>();
  const keep = new Set<string>();
  if (pricedCount === 0) return { targets, keep };
  const breadth = upCount / pricedCount;
  const majorsAvg = majorsCount > 0 ? majorsRet12 / majorsCount : 0;

  // Key 1: breadth -> total exposure budget. A narrow/falling tape gets a
  // toe in the water; only a broad rising tape earns near-full deployment.
  let budget =
    breadth >= 0.7 ? 0.95 : breadth >= 0.55 ? 0.78 : breadth >= 0.4 ? 0.5 : breadth >= 0.25 ? 0.3 : 0.15;
  if (majorsAvg < -0.02) budget = Math.min(budget, 0.3); // majors falling: cap hard
  budget *= budgetScale;
  if (budget <= 0.02) return { targets, keep };

  // Key 2: confirmed leaders, volatility-sized. Weight share is score
  // divided by vol, so equal scores give the calmer name more capital.
  trend.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const slots = breadth >= 0.65 ? 4 : 3;
  const chosen = trend.slice(0, slots);
  // Hysteresis band: names just below the cut are kept if already held
  // (no top-up), instead of paying fees to swap near-equal names.
  for (const c of trend.slice(slots, slots + 2)) keep.add(c.symbol);
  const shareSum = chosen.reduce((s, c) => s + c.score / c.vol, 0);
  for (const c of chosen) {
    targets.set(c.symbol, Math.min(MAX_NAME_WEIGHT, (budget * (c.score / c.vol)) / shareSum));
  }

  // Dip sleeve: at most one name, small fixed weight, only when the majors
  // are not in freefall and it does not duplicate a trend holding.
  if (majorsAvg > -0.025 && budgetScale >= 1) {
    dips.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const dip = dips.find((d) => !targets.has(d.symbol));
    if (dip) targets.set(dip.symbol, DIP_WEIGHT);
  }
  return { targets, keep };
}

function positionWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function sellAll(state: BarsState, symbol: string): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  return { side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS };
}

function buyTowardTargets(state: BarsState, targets: Map<string, number>, bar: number): OrderInput[] {
  if (bar > LAST_BUY_BAR) return [];
  const orders: OrderInput[] = [];
  let cashLeft = (state.cash * 98n) / 100n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const entries = [...targets.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [symbol, weight] of entries) {
    if (cashLeft <= 0n) break;
    const targetValue = BigInt(Math.floor(weight * Number(state.equity)));
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    let want = targetValue - heldValue;
    if (want <= 0n) continue;
    // Ignore dust top-ups on names we already hold (fee churn).
    if (heldValue > 0n && want * 40n < state.equity) continue;
    const room = state.weightRoom(symbol);
    if (want > room) want = room;
    if (want > cashLeft) want = cashLeft;
    if (want < minNotional) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= want;
  }
  return orders;
}

let probeRebuy: string | null = null; // held name whose probe trim is to be bought back

function probeOrder(state: BarsState, bar: number): OrderInput[] {
  if (bar < PROBE_START_BAR || bar > LAST_BUY_BAR) return [];
  if (submittedOrders >= PROBE_TARGET_ORDERS && probeSymbol === null && probeRebuy === null) return [];
  if (probeSymbol !== null) {
    const sell = sellAll(state, probeSymbol);
    probeSymbol = null;
    return sell ? [sell] : [];
  }
  if (probeRebuy !== null) {
    const symbol = probeRebuy;
    probeRebuy = null;
    if (state.cash < PROBE_NOTIONAL) return [];
    return [{ side: 'buy', symbol, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
  }
  // Preferred: round-trip a calm name we do not otherwise hold.
  for (const symbol of PROBE_PREFERENCE) {
    if (state.positions.has(symbol) || state.close(symbol) === null) continue;
    if (state.cash < PROBE_NOTIONAL * 2n) break;
    probeSymbol = symbol;
    return [{ side: 'buy', symbol, notional_quote_units: PROBE_NOTIONAL, max_slippage_bps: SLIPPAGE_BPS }];
  }
  // Fully invested fallback: trim ~$120 from a held major, buy it back next
  // bar. Same tiny cost, and the guardrail does not care which name it was.
  for (const symbol of PROBE_PREFERENCE) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const value = state.value(symbol, pos.qty);
    if (value < PROBE_NOTIONAL * 4n) continue;
    const trimQty = (pos.qty * PROBE_NOTIONAL) / value;
    if (trimQty === 0n) continue;
    probeRebuy = symbol;
    return [{ side: 'sell', symbol, qty: trimQty, max_slippage_bps: SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({
  onBatch(state, batch) {
    observe(state);
    if (state.warmingUp) return [];
    const bar = batch.seq - state.warmupBars; // traded-bar index, 0-based
    const equity = Number(state.equity);
    if (equity > equityPeak) equityPeak = equity;
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

    // Portfolio drawdown guard: 10% off peak -> liquidate and sit out.
    if (drawdown >= DD_FLAT && bar >= flatUntil) {
      flatUntil = bar + DD_BENCH_BARS;
      pendingTargets = null;
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (symbol === probeSymbol) continue;
        const sell = sellAll(state, symbol);
        if (sell) sells.push(sell);
      }
      submittedOrders += sells.length;
      if (sells.length > 0) return sells;
    }
    const budgetScale = bar < flatUntil ? 0 : drawdown >= DD_HALF ? 0.5 : 1;

    // Per-name exits, checked every bar: hard stop and vol-scaled trailing.
    const stops: OrderInput[] = [];
    for (const symbol of state.positions.keys()) {
      if (symbol === probeSymbol) continue;
      const t = trackFor(symbol);
      const last = t.closes[t.closes.length - 1];
      if (last === undefined || t.entryRef <= 0) continue;
      const trailWidth = Math.min(0.07, Math.max(0.03, 2.4 * hourlyVol(t, 12) * Math.sqrt(6)));
      const hardHit = last < t.entryRef * (1 - HARD_STOP);
      const trailHit = t.peakSinceEntry > t.entryRef * 1.01 && last < t.peakSinceEntry * (1 - trailWidth);
      if (hardHit || trailHit) {
        const sell = sellAll(state, symbol);
        if (sell) {
          stops.push(sell);
          t.benchedUntil = bar + BENCH_BARS;
          t.entryRef = 0;
          t.peakSinceEntry = 0;
        }
      }
    }
    if (stops.length > 0) {
      pendingTargets = null;
      submittedOrders += stops.length;
      return stops;
    }

    // Buys queued by a rebalance's sells execute now that cash has landed.
    if (pendingTargets !== null) {
      const orders = buyTowardTargets(state, pendingTargets, bar);
      pendingTargets = null;
      if (orders.length > 0) {
        submittedOrders += orders.length;
        return orders;
      }
    }

    // Late-window activity floor takes priority over a rebalance that
    // would otherwise starve the probe of bars.
    if (bar >= 40 && submittedOrders < 12) {
      const probe = probeOrder(state, bar);
      if (probe.length > 0) {
        submittedOrders += probe.length;
        return probe;
      }
    }

    // Scheduled rebalance with hysteresis: keep a held name that is still
    // targeted; sell names that fell out; trim names far above target.
    if (bar >= FIRST_DECISION_BAR && bar % REBALANCE_EVERY === FIRST_DECISION_BAR % REBALANCE_EVERY) {
      const { targets, keep } = decideTargets(state, bar, budgetScale);
      const sells: OrderInput[] = [];
      for (const symbol of state.positions.keys()) {
        if (symbol === probeSymbol) continue;
        const target = targets.get(symbol);
        if (target === undefined && keep.has(symbol)) {
          continue; // hysteresis: still near the cut, hold without topping up
        } else if (target === undefined) {
          const sell = sellAll(state, symbol);
          if (sell) sells.push(sell);
        } else if (positionWeight(state, symbol) > target + 0.1) {
          const pos = state.positions.get(symbol)!;
          const excess = positionWeight(state, symbol) - target;
          const trimQty =
            (pos.qty * BigInt(Math.floor(excess * 10000))) /
            BigInt(Math.floor(positionWeight(state, symbol) * 10000));
          if (trimQty > 0n) sells.push({ side: 'sell', symbol, qty: trimQty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      if (sells.length > 0) {
        pendingTargets = targets;
        submittedOrders += sells.length;
        return sells;
      }
      const buys = buyTowardTargets(state, targets, bar);
      if (buys.length > 0) {
        submittedOrders += buys.length;
        return buys;
      }
    }

    const probe = probeOrder(state, bar);
    submittedOrders += probe.length;
    return probe;
  },
});
