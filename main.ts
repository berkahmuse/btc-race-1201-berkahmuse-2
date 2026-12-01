// Ridge Runner — a slow-momentum trend rider for cbBTC on 1-minute bars.
//
// Strategy, in one paragraph: BTC's 1-minute bars are mostly noise — a full-size
// round trip pays ~30 bps in fee, slippage and price impact, so fast signals
// whipsaw themselves to death (on the dev window every EMA cross faster than
// 21/50 lost money). This bot therefore trades only a confirmed slow trend and
// then mostly sits still: it buys 100% of equity when the close is up at least
// 15 bps over the trailing 60 bars or the trailing 120 bars, rides the trend
// behind a 2% trailing stop measured from the highest close since entry, and
// once the position is up 2% the stop tightens to 1% to bank the move. After a
// stop-out it re-enters only on a fresh high above the peak it just left, so a
// choppy top cannot churn it. If it has still never traded by bar 1260 it buys
// the next close above its 30-bar average, so the entry always meets the
// competition's 1-trade guardrail. One order per reply at most, long only,
// deterministic: the same bars always give the same orders.
//
// Wire: the harness speaks agent-fun/bars-replay/v1 — one hello, then one batch
// per bar (each batch carries the bar that just closed, the fills of the orders
// sent on the previous batch, and the account), then done. The bot answers
// every batch with exactly one reply echoing its seq and carrying its orders.
// Orders decided on a batch fill at the next bar's open, so every decision here
// reads only closes the bot has already been sent.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing momentum lookbacks, in bars. */
const MOM_SHORT = 60;
const MOM_LONG = 120;
/** Entry: close up at least this much over either lookback (15 bps). */
const MOM_THR = 0.0015;
/** Trailing stop from the highest close since entry: 2% normally... */
const TRAIL_WIDE = 0.02;
/** ...tightened to 1% once the position is up this much over its cost. */
const TRAIL_TIGHT = 0.01;
const TIGHTEN_AT = 0.02;
/** Slippage cap per order, 1% past the close the order was decided on. */
const MAX_SLIPPAGE_BPS = 100;
/** Late-participation fallback: first bar on which the bot may force an entry. */
const FALLBACK_BAR = 1260;
const FALLBACK_SMA = 30;

/** Closes seen so far, in raw price units (price_scale 5), oldest first. */
const closes: number[] = [];
/** Highest close since the current entry, or null while flat. */
let peak: number | null = null;
/** Highest close before the last stop-out; a re-entry must beat it. */
let exitPeak: number | null = null;
/** Whether this run has ever sent a buy (drives the late fallback). */
let everTraded = false;

/** Trailing return of the latest close over `lookback` bars, or null. */
function trailingReturn(lookback: number): number | null {
  const n = closes.length;
  if (n <= lookback) return null;
  const now = closes[n - 1];
  const then = closes[n - 1 - lookback];
  if (then <= 0) return null;
  return now / then - 1;
}

/** Mean of the last `k` closes, or null. */
function sma(k: number): number | null {
  const n = closes.length;
  if (n < k) return null;
  let sum = 0;
  for (let i = n - k; i < n; i++) sum += closes[i];
  return sum / k;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Feed every fresh CBBTC bar into the history; a missing minute adds nothing.
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null || closes.length === 0) return [];
    const lastClose = closes[closes.length - 1];
    const { fees } = state.hello;
    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      // Holding: maintain the peak and check the trailing stop.
      peak = peak === null ? lastClose : Math.max(peak, lastClose);
      const value = state.value(SYMBOL, held.qty);
      const gain = value > 0n && held.cost > 0n ? Number(value - held.cost) / Number(held.cost) : 0;
      const trail = gain >= TIGHTEN_AT ? TRAIL_TIGHT : TRAIL_WIDE;
      if (lastClose < peak * (1 - trail)) {
        exitPeak = peak;
        peak = null;
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
      return [];
    }

    // Flat: look for a confirmed slow uptrend.
    const rShort = trailingReturn(MOM_SHORT);
    const rLong = trailingReturn(MOM_LONG);
    const momentum = (rShort !== null && rShort > MOM_THR) || (rLong !== null && rLong > MOM_THR);
    // After a stop-out, only a fresh high above the peak just left re-enters.
    const aboveExitPeak = exitPeak === null || lastClose > exitPeak;
    let enter = momentum && aboveExitPeak;

    if (!enter && !everTraded && state.seq >= FALLBACK_BAR) {
      // Late fallback: guarantee at least one trade for the guardrail.
      const avg = sma(FALLBACK_SMA);
      if (avg !== null && lastClose > avg) enter = true;
    }
    if (!enter) return [];

    const room = state.weightRoom(SYMBOL);
    let stake = state.cash < room ? state.cash : room;
    if (stake < BigInt(fees.min_notional_quote_units)) return [];
    everTraded = true;
    const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS };
    return [buy];
  },
});
