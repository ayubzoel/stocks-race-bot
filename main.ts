// Stock Dip Rider — a dip-buying bot for the make.fun tokenized-stocks race.
//
// The idea, adapted from the standing Dip Rider template (which won the 30 Nov
// 24h BTC race with a single oversold dip ride): buy an oversold dip, ride the
// recovery with a wide trailing stop. This race is different in two ways, and
// the bot is built around them:
//
//   1. Four assets, not one. Each asset runs its own independent dip machine:
//      NVDAX, QQQX, SPYX and TSLAX are evaluated on their own bars, and a dip
//      in one does not wait for the others.
//   2. The race guardrail needs at least 20 filled trades. A single one-ride
//      bot makes 1-2, so this bot trades every genuine dip and scales in:
//      a first slice on the signal, a second slice when the dip makes a fresh
//      20-bar low, and a half-sale at +80 bps before the trailing stop takes
//      the rest. Every fill is a real decision on a different bar; nothing is
//      split across orders to inflate the count.
//
// Entry (all five must hold on the decision bar; the buy fills at the next
// open):
//   - RSI(14, Wilder's) below 35 and rising, with RSI below 30 at least once
//     in the last 5 bars: the turn out of oversold, not the fall itself.
//   - Close within 5 bps of the 20-bar low.
//   - Bollinger %B (20 bars, 2 sigma, on typical prices) below 0.1.
//   - Pullback of at least 30 bps from the session high so far: a real dip,
//     not noise near the open. (Stocks move less than BTC, so 30 bps here
//     where the BTC template uses 100.)
//   - At least 60 bars of history.
// A second slice (another 25% of equity) buys only when the signal fires
// again on a later bar and that bar's low is below the 20-bar low at the
// first entry: the dip deepened, so the bot averages in once, never more.
//
// Exit, per position:
//   - Half the position sells when its value reaches 108% of its cost
//     (+80 bps): bank part of the recovery early.
//   - The rest sells on a trailing stop of 100 bps from the position's peak
//     value. After a full exit the asset is disarmed until its RSI rises
//     above 45, so the bot never re-buys the same dip.
//
// Sizing: each slice is 25% of equity (at most two slices, so at most 50% of
// equity in one asset, the cap), bounded by the cash on hand and the
// weight room. Long only, no leverage.
//
// Everything is deterministic: the only inputs are the bars, the indicators
// run in float64, money is compared in bigint quote units, and there is no
// clock, environment read or randomness. Two runs on the same data produce
// the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const RSI_BARS = 14;
const BAND_BARS = 20;
const BAND_SIGMAS = 2;
const LOW_BARS = 20;
const MIN_BARS = 60;
const RSI_CAP = 35;
const RSI_EVER_BELOW = 30;
const RSI_REARM_ABOVE = 45;
const PCTB_BELOW = 0.1;
const NEAR_LOW_BPS = 5;
const PULLBACK_MIN_BPS = 30;
const SLICE_BPS = 2500;
const TRAIL_BPS = 100;
const TARGET_BPS = 80;
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  /** Closes as raw price integers, for the RSI. */
  closes: number[];
  /** The last BAND_BARS typical prices ((h + l + c) / 3), oldest first. */
  typical: number[];
  /** The last LOW_BARS lows, oldest first. */
  lows: number[];
  /** The highest high seen so far in the window. */
  sessionHigh: number;
  /** The first RSI_BARS changes, while the Wilder averages are not set yet. */
  first: number[];
  gain: number | null;
  loss: number | null;
  prevRsi: number | null;
  /** The last five RSI values, oldest first. */
  rsi5: number[];
}

interface Ledger {
  /** The position's peak value in quote units; 0 while flat. */
  peak: bigint;
  /** Slices filled so far in this ride: 0, 1 or 2. */
  slices: number;
  /** The 20-bar low (raw price) at the first slice's decision bar. */
  entryLow20: number;
  /** Whether the +80 bps half-sale has filled. */
  halfSold: boolean;
  /** False after a full exit until RSI rises above RSI_REARM_ABOVE. */
  armed: boolean;
}

/** An order this bot sent and has not seen a fill for yet. */
interface Pending {
  kind: 'buy1' | 'buy2' | 'half' | 'trail';
}

const series = new Map<string, Series>();
const ledger = new Map<string, Ledger>();
/**
 * Keyed `${symbol}:${decidedBar}` where decidedBar is the decision batch's
 * bar-close timestamp in ms (batch.t) — the same value a fill carries as
 * decided_bar. NOT the batch seq: fills never carry the seq, so keying by
 * seq silently drops every fill (found the hard way: the first grade ran
 * with a dead ledger — halfSold never set, so the bot half-sold the same
 * position every bar down to dust and collected 259 rejections).
 */
const pending = new Map<string, Pending>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    series.set(symbol, (s = {
      closes: [], typical: [], lows: [], sessionHigh: 0,
      first: [], gain: null, loss: null, prevRsi: null, rsi5: [],
    }));
  }
  return s;
}

function getLedger(symbol: string): Ledger {
  let l = ledger.get(symbol);
  if (l === undefined) ledger.set(symbol, (l = { peak: 0n, slices: 0, entryLow20: 0, halfSold: false, armed: true }));
  return l;
}

function push(bar: Bar): void {
  const s = getSeries(bar.symbol);
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  s.closes.push(c);
  s.typical.push((h + l + c) / 3);
  if (s.typical.length > BAND_BARS) s.typical.shift();
  s.lows.push(l);
  if (s.lows.length > LOW_BARS) s.lows.shift();
  if (h > s.sessionHigh) s.sessionHigh = h;
  // The RSI before this bar's change: "rising" compares against it.
  const prev = rsi(s);
  if (s.closes.length > 1) {
    const change = c - s.closes[s.closes.length - 2];
    if (s.gain === null || s.loss === null) {
      s.first.push(change);
      if (s.first.length === RSI_BARS) {
        s.gain = s.first.reduce((a, x) => a + (x > 0 ? x : 0), 0) / RSI_BARS;
        s.loss = s.first.reduce((a, x) => a + (x < 0 ? -x : 0), 0) / RSI_BARS;
      }
    } else {
      s.gain = (s.gain * (RSI_BARS - 1) + (change > 0 ? change : 0)) / RSI_BARS;
      s.loss = (s.loss * (RSI_BARS - 1) + (change < 0 ? -change : 0)) / RSI_BARS;
    }
  }
  s.prevRsi = prev;
  const r = rsi(s);
  if (r !== null) {
    s.rsi5.push(r);
    if (s.rsi5.length > 5) s.rsi5.shift();
  }
}

function rsi(s: Series): number | null {
  if (s.gain === null || s.loss === null) return null;
  const moved = s.gain + s.loss;
  return moved === 0 ? 50 : (100 * s.gain) / moved;
}

/** Bollinger %B of the latest typical price, or null before BAND_BARS bars. */
function pctB(s: Series): number | null {
  if (s.typical.length < BAND_BARS) return null;
  const mean = s.typical.reduce((a, x) => a + x, 0) / BAND_BARS;
  const variance = s.typical.reduce((a, x) => a + (x - mean) * (x - mean), 0) / BAND_BARS;
  const sd = Math.sqrt(variance);
  if (sd === 0) return 0.5;
  return (s.typical[s.typical.length - 1]! - (mean - BAND_SIGMAS * sd)) / (2 * BAND_SIGMAS * sd);
}

/** The 20-bar low, or null before LOW_BARS bars. */
function low20(s: Series): number | null {
  if (s.lows.length < LOW_BARS) return null;
  return Math.min(...s.lows);
}

/** Whether the dip-buy signal holds for this symbol on this bar's close. */
function signals(s: Series): boolean {
  if (s.closes.length < MIN_BARS) return false;
  const r = rsi(s);
  if (r === null || r >= RSI_CAP) return false;
  if (s.prevRsi === null || r <= s.prevRsi) return false;
  if (!s.rsi5.some((x) => x < RSI_EVER_BELOW)) return false;
  const pb = pctB(s);
  if (pb === null || pb >= PCTB_BELOW) return false;
  const low = low20(s);
  if (low === null) return false;
  const c = s.closes[s.closes.length - 1]!;
  if (((c - low) / low) * 10000 > NEAR_LOW_BPS) return false;
  if (((s.sessionHigh - c) / s.sessionHigh) * 10000 < PULLBACK_MIN_BPS) return false;
  return true;
}

/** Fold the fills of a batch into the ledgers before deciding on it. */
function applyFills(state: BarsState, fills: Fill[]): void {
  for (const f of fills) {
    const key = `${f.symbol}:${f.decided_bar}`;
    const p = pending.get(key);
    pending.delete(key);
    if (f.status !== 'filled' || p === undefined) continue;
    const l = getLedger(f.symbol);
    if (p.kind === 'half') {
      // The position halved: rebase the peak to the remaining quantity.
      const held = state.positions.get(f.symbol);
      const qtyAfter = held === undefined ? 0n : held.qty;
      const qtyBefore = qtyAfter + BigInt(f.qty);
      if (qtyBefore > 0n) l.peak = (l.peak * qtyAfter) / qtyBefore;
      l.halfSold = true;
    } else if (p.kind === 'trail') {
      l.peak = 0n;
      l.slices = 0;
      l.entryLow20 = 0;
      l.halfSold = false;
      l.armed = false;
    } else if (p.kind === 'buy1') {
      l.slices = 1;
      const held = state.positions.get(f.symbol);
      if (held !== undefined) l.peak = state.value(f.symbol, held.qty, BigInt(f.price));
    } else if (p.kind === 'buy2') {
      l.slices = 2;
      const held = state.positions.get(f.symbol);
      if (held !== undefined) {
        const atFill = state.value(f.symbol, held.qty, BigInt(f.price));
        if (atFill > l.peak) l.peak = atFill;
      }
    }
  }
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) push(bar);
    applyFills(state, batch.fills);
    if (state.warmingUp) return [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const l = getLedger(symbol);
      const held = state.positions.get(symbol);
      const r = rsi(s);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        if (value > l.peak) l.peak = value;
        if (!l.halfSold && value * 10000n >= held.cost * BigInt(10000 + TARGET_BPS)) {
          const qty = held.qty / 2n;
          // A partial sell below the $1 minimum is rejected, so never send a
          // half that small; the trail exit below empties the position and
          // is exempt from the minimum.
          if (qty > 0n && state.value(symbol, qty) >= BigInt(fees.min_notional_quote_units)) {
            sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            pending.set(`${symbol}:${batch.t}`, { kind: 'half' });
          }
        } else if (value * 10000n <= l.peak * BigInt(10000 - TRAIL_BPS)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pending.set(`${symbol}:${batch.t}`, { kind: 'trail' });
        } else if (l.slices === 1 && signals(s)) {
          const thisLow = Number(batch.bars.find((b) => b.symbol === symbol)!.l);
          if (thisLow < l.entryLow20) {
            const room = state.weightRoom(symbol);
            let stake = (BigInt(SLICE_BPS) * state.equity) / BPS;
            if (stake > room) stake = room;
            if (stake > cash) stake = cash;
            if (stake >= BigInt(fees.min_notional_quote_units)) {
              buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
              pending.set(`${symbol}:${batch.t}`, { kind: 'buy2' });
              cash -= stake;
            }
          }
        }
        continue;
      }
      if (!l.armed) {
        if (r !== null && r > RSI_REARM_ABOVE) l.armed = true;
        continue;
      }
      if (!signals(s)) continue;
      const room = state.weightRoom(symbol);
      let stake = (BigInt(SLICE_BPS) * state.equity) / BPS;
      if (stake > room) stake = room;
      if (stake > cash) stake = cash;
      if (stake < BigInt(fees.min_notional_quote_units)) continue;
      const low = low20(s)!;
      buys.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: MAX_SLIPPAGE_BPS });
      pending.set(`${symbol}:${batch.t}`, { kind: 'buy1' });
      l.entryLow20 = low;
      cash -= stake;
    }
    return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
  },
});
