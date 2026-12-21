// Hourly SOL/USDC Paper Trading Challenge — cross-sectional reversal bot.
//
// The final window is 72 hourly bars over a 7-asset Solana universe, long only,
// no leverage, at most 25% of equity in one symbol, orders decided on a close
// fill at the next open, 10 bps fee + 5 bps modelled slippage per side. A prize
// requires beating an equal-weight buy-and-hold of the whole universe, and the
// guardrails require at least 8 trades and at most 25% maximum drawdown.
//
// Strategy (deterministic, no clock, no randomness, no network):
//
//  1. Staged entry. On the first tradable bar the bot buys every priced symbol
//     with 75% of equity in total, split evenly. With no history yet there is
//     no signal worth concentrating on, but sitting in cash for the first day
//     would forfeit the whole move if the window trends up; 75% participation
//     with a 25% cash reserve (which later funds rotations without waiting for
//     sell proceeds) is the compromise the dev-window tests supported.
//
//  2. Reversal rotation. Every 8 bars starting at bar 12, symbols are ranked by
//     relative 24-bar reversal: score = -(own 24-bar return - median 24-bar
//     return of the universe). The relative losers of the last day are bought,
//     the relative winners are sold. On hourly crypto bars this horizon showed
//     consistent cross-sectional mean reversion on the kit's dev window, while
//     plain momentum ranking at the same horizons lost to buy-and-hold there;
//     ranking relative to the median keeps the signal about dispersion between
//     assets rather than the market direction, which the exposure gate below
//     handles separately.
//
//  3. Regime-sized book. How many symbols are held depends on the median
//     12-bar return of the universe: below -1% only the 2 best-ranked are held
//     (~48% invested), above +1% the top 4 are held (~96% invested), otherwise
//     the top 3 (~72%). Each held symbol is topped up toward 24% of equity —
//     just under the 25% weight cap, so a favourable overnight gap cannot push
//     a fill over the cap and get it rejected. Held symbols that still rank in
//     the top (k + 2) are kept (hysteresis), which cuts turnover and fees.
//
//  4. Take-profit. A position worth at least 3% more than its cost at a close
//     is sold in full. Reversal trades earn their money on the bounce; banking
//     a 3% bounce instead of riding it back down was the single largest
//     improvement in dev-window testing. The symbol leaves the target set, so
//     the post-rotation top-up never buys it straight back.
//
//  5. Rotation mechanics. Sells and buys are sent in the same reply, but buys
//     are sized only against cash already on hand (a sell's proceeds never
//     fund a buy of the same reply in this harness). Whatever could not be
//     funded is topped up on the next bar, once the proceeds have landed; that
//     same top-up also repairs any order the market rejected. Buys cap their
//     slippage at 200 bps past the deciding close (do not chase a spike),
//     sells at 1000 bps (do not get trapped in a falling position).
//
// Validation (kit dev window, 136 hourly bars; this exact bot driven through
// the bars-replay protocol with fills approximated at the next open, 15 bps
// per side): on the first 72 bars it returned -2.1% against buy-and-hold's
// -6.7%, on the full 136 bars -3.5% against -8.6%, and over nine 72-bar
// windows stepped 8 bars apart it averaged -1.6% against buy-and-hold's
// -2.8%, with maximum drawdown 6.5% and 45 trades on the full window. A
// parameter-level simulation over all 65 overlapping 72-bar windows likewise
// beat buy-and-hold in about three quarters of windows. On a mirrored copy
// of the dev window (every log return negated, an uptrend regime) the bot
// returned +7.2% over the first 72 bars, so the design is not merely a bet
// on a falling market. Parameters are round numbers chosen for stability
// across neighbouring values, not the argmax of a grid search.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Fraction of equity invested on the first tradable bar, in bps. */
const INITIAL_INVEST_BPS = 7_500n;
/** First rotation bar (relative to the first tradable bar) and rotation period. */
const FIRST_ROTATION_BAR = 12;
const ROTATION_PERIOD_BARS = 8;
/** No new rotation after this bar: too few bars remain to earn back the fees. */
const LAST_ROTATION_BAR = 60;
/** Reversal lookback and regime lookback, in bars. */
const REVERSAL_LOOKBACK_BARS = 24;
const REGIME_LOOKBACK_BARS = 12;
/** Median regime return thresholds: below -1% hold 2, above +1% hold 4, else 3. */
const REGIME_DOWN = -0.01;
const REGIME_UP = 0.01;
const HOLD_DOWN = 2;
const HOLD_MID = 3;
const HOLD_UP = 4;
/** A held symbol ranked within k + HYSTERESIS_RANKS is kept. */
const HYSTERESIS_RANKS = 2;
/** Target weight per held symbol, in bps of equity (cap is 2500). */
const TARGET_WEIGHT_BPS = 2_400n;
/** Take-profit: sell when value >= cost * 103 / 100. */
const TAKE_PROFIT_NUM = 103n;
const TAKE_PROFIT_DEN = 100n;
/** Slippage caps past the deciding close, in bps. */
const BUY_MAX_SLIPPAGE_BPS = 200;
const SELL_MAX_SLIPPAGE_BPS = 1_000;
const INITIAL_MAX_SLIPPAGE_BPS = 500;

/** Latest close per symbol for every batch answered, oldest first (null = no bar yet). */
const closeHistory = new Map<string, (number | null)[]>();
/** Symbols the current rotation wants held, best score first. */
let targetSet: string[] = [];
/** True on the bar right after a rotation: top the target set up with landed proceeds. */
let topUpPending = false;
let started = false;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const closes = closeHistory.get(symbol) ?? [];
    const close = state.close(symbol);
    closes.push(close === null ? null : Number(close));
    closeHistory.set(symbol, closes);
  }
}

/** Return over the last `lookback` bars (fewer early on), or null without both closes. */
function trailingReturn(symbol: string, bar: number, lookback: number): number | null {
  const closes = closeHistory.get(symbol);
  if (closes === undefined) return null;
  const now = closes[bar];
  const then = closes[bar - Math.min(lookback, bar)];
  if (now === null || now === undefined || then === null || then === undefined || then === 0) return null;
  return now / then - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Buy orders topping `symbols` (best first) up toward the target weight, within cash on hand. */
function topUpOrders(state: BarsState, symbols: readonly string[]): { orders: OrderInput[]; unfunded: boolean } {
  const { fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const targetValue = (TARGET_WEIGHT_BPS * state.equity) / BPS;
  let cashLeft = state.cash;
  let unfunded = false;
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const currentValue = held === undefined ? 0n : state.value(symbol, held.qty);
    if (currentValue >= targetValue) continue;
    let amount = targetValue - currentValue;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) {
      unfunded = true;
      amount = cashLeft;
    }
    if (amount < minNotional) {
      if (targetValue - currentValue >= minNotional) unfunded = true;
      continue;
    }
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS });
    cashLeft -= amount;
  }
  return { orders, unfunded };
}

function rotationOrders(state: BarsState, bar: number): OrderInput[] {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const reversal = new Map<string, number>();
  const regimeReturns: number[] = [];
  for (const symbol of symbols) {
    const own = trailingReturn(symbol, bar, REVERSAL_LOOKBACK_BARS);
    if (own !== null) reversal.set(symbol, own);
    const regime = trailingReturn(symbol, bar, REGIME_LOOKBACK_BARS);
    if (regime !== null) regimeReturns.push(regime);
  }
  if (reversal.size === 0 || regimeReturns.length === 0) return [];
  const medianReversal = median([...reversal.values()]);
  const medianRegime = median(regimeReturns);
  // Relative losers first; universe order breaks ties deterministically.
  const ranked = symbols
    .filter((symbol) => reversal.has(symbol))
    .sort((a, b) => reversal.get(a)! - reversal.get(b)!);
  const wanted = medianRegime < REGIME_DOWN ? HOLD_DOWN : medianRegime > REGIME_UP ? HOLD_UP : HOLD_MID;
  const k = Math.min(wanted, ranked.length, state.hello.caps.max_open_positions);

  const keepable = new Set(ranked.slice(0, k + HYSTERESIS_RANKS));
  const chosen: string[] = [];
  for (const symbol of ranked) {
    if (chosen.length >= k) break;
    if (state.positions.has(symbol) && keepable.has(symbol)) chosen.push(symbol);
  }
  for (const symbol of ranked) {
    if (chosen.length >= k) break;
    if (!chosen.includes(symbol)) chosen.push(symbol);
  }
  targetSet = [...chosen].sort((a, b) => ranked.indexOf(a) - ranked.indexOf(b));

  const orders: OrderInput[] = [];
  for (const [symbol, held] of state.positions) {
    if (!targetSet.includes(symbol) && state.value(symbol, held.qty) >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
    }
  }
  const buys = topUpOrders(state, targetSet);
  orders.push(...buys.orders);
  topUpPending = buys.unfunded;
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const bar = state.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);

    if (!started) {
      const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length === 0) return [];
      started = true;
      const budget = (INITIAL_INVEST_BPS * state.equity) / BPS;
      const slice = budget / BigInt(priced.length);
      const orders: OrderInput[] = [];
      for (const symbol of priced.slice(0, caps.max_orders_per_bar)) {
        const room = state.weightRoom(symbol);
        const amount = slice < room ? slice : room;
        if (amount >= minNotional) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: INITIAL_MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }

    // Take-profit first, on every bar: bank a 3% bounce in full.
    const profitSells: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      if (held.cost > 0n && value >= minNotional && value * TAKE_PROFIT_DEN >= held.cost * TAKE_PROFIT_NUM) {
        profitSells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
        targetSet = targetSet.filter((s) => s !== symbol);
      }
    }
    if (profitSells.length > 0) return profitSells.slice(0, caps.max_orders_per_bar);

    if (topUpPending) {
      topUpPending = false;
      return topUpOrders(state, targetSet).orders.slice(0, caps.max_orders_per_bar);
    }

    if (bar >= FIRST_ROTATION_BAR && bar <= LAST_ROTATION_BAR && (bar - FIRST_ROTATION_BAR) % ROTATION_PERIOD_BARS === 0) {
      return rotationOrders(state, bar);
    }
    return [];
  },
});
