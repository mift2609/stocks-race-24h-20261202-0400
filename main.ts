// Cross-sectional trend bot for tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea, in one paragraph: one-minute bars of single stocks are mostly noise,
// and a full round trip costs ~42 bps in fees, slippage and pool impact, so
// this bot trades rarely and only into confirmed multi-hour trends. It ranks
// each symbol by its trailing 120-bar return, enters the strongest ones in
// four tranches while the trend stays intact, scales out in three partial
// take-profits as the move extends, and otherwise lets a trailing stop or a
// broken trend take it out. A 90-bar cooldown stops it re-buying the top it
// just sold, and a slow rebalance keeps two simultaneous positions near equal
// weight. Everything is deterministic: same bars, same orders.
//
// Protocol: agent-fun/bars-replay/v1, spoken through the kit's shim
// (vendor/makefun-bars.ts). Stdlib only, no network, no wall clock, no files
// outside the repo. Prices are handled as floats for the indicators (the
// bars' own closes, deterministic IEEE 754) and money as bigint quote units.

import { runBars, type Bar, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- tunables (chosen on the frozen dev window; see README) -----------------
const LOOKBACK = 120; // bars for the trailing-return trend rank
const SHORT = 30; // bars for the short confirmation return
const EMA_BARS = 240; // bars for the slow trend filter
const ENTRY_THR = 0.008; // trailing 120-bar return above this to enter
const SHORT_THR = 0.004; // trailing 30-bar return above this to enter
const INTACT_THR = 0.002; // trailing 120-bar return above this to keep scaling in
const TP_STAGES = [0.015, 0.03, 0.045]; // partial take-profits: sell a quarter each
const TP_FINAL = 0.06; // take everything at +6%
const STOP = 0.02; // hard stop at -2% from the fill
const TRAIL = 0.02; // trailing stop: 2% under the peak close since entry
const COOLDOWN = 90; // bars to wait before re-entering a symbol just exited
const MAX_POS = 2; // positions held at once
const TRANCHE_PCTS = [25n, 25n, 25n, 25n]; // entry split over four bars
const TP_FRACTION = 4n; // each partial take-profit sells a quarter of the position
const MAX_SLIPPAGE_BPS = 200; // 2%: far above any 1-minute gap seen in the data
const REBAL_EVERY = 60; // bars between rebalance checks
const REBAL_DRIFT_BPS = 500n; // rebalance when the value gap tops 5% of equity

// --- per-symbol state --------------------------------------------------------
interface SymState {
  /** Closes in USDC (float), one per bar this symbol has shown, oldest first. */
  closes: number[];
  /** EMA(EMA_BARS) of the closes, null until the first bar. */
  ema: number | null;
  /** Fill price (USDC) of the open position, null while flat. */
  entry: number | null;
  /** Highest close since entry, in USDC. */
  peak: number;
  /** How many partial take-profits have been taken (0..TP_STAGES.length). */
  stage: number;
  /** Batch seq of the last full exit, -1e9 when never exited. */
  lastExit: number;
  /** Entry still scaling in: total target notional and next tranche index. */
  pending: { total: bigint; idx: number } | null;
}

const syms = new Map<string, SymState>();
/** A rebalance buy waiting for the next batch: symbol and notional. */
let rebalBuy: { symbol: string; amount: bigint } | null = null;

function symState(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], ema: null, entry: null, peak: 0, stage: 0, lastExit: -1e9, pending: null };
    syms.set(symbol, s);
  }
  return s;
}

/** A bar's close in USDC (float), from its raw units at the hello price scale. */
function closeUsd(state: BarsState, bar: Bar): number {
  const scale = state.symbols.get(bar.symbol)?.price_scale ?? 7;
  return Number(bar.c) / 10 ** scale;
}

/** The trailing return over `n` bars of a symbol's own closes, null without them. */
function trailingReturn(s: SymState, n: number): number | null {
  const c = s.closes;
  if (c.length <= n) return null;
  const now = c[c.length - 1]!;
  const then = c[c.length - 1 - n]!;
  if (then <= 0) return null;
  return now / then - 1;
}

/** Whether the symbol's trend signal holds on this bar: strong trailing return,
 *  a positive short return, and the close above its slow EMA. */
function signalOn(state: BarsState, s: SymState): boolean {
  const tr = trailingReturn(s, LOOKBACK);
  const trShort = trailingReturn(s, SHORT);
  const c = s.closes[s.closes.length - 1];
  if (tr === null || trShort === null || c === undefined || s.ema === null) return false;
  return tr > ENTRY_THR && trShort > SHORT_THR && c > s.ema;
}

/** Whether the trend is still intact enough to keep scaling an entry in. */
function trendIntact(s: SymState): boolean {
  const tr = trailingReturn(s, LOOKBACK);
  const c = s.closes[s.closes.length - 1];
  if (tr === null || c === undefined || s.ema === null) return false;
  return tr > INTACT_THR && c > s.ema;
}

// --- order helpers -----------------------------------------------------------
/** Raw token units for `usd` worth of a symbol at `priceUsd` (floored). */
function qtyForUsd(state: BarsState, symbol: string, usd: number, priceUsd: number): bigint {
  const qtyScale = state.symbols.get(symbol)?.qty_scale ?? 8;
  if (priceUsd <= 0 || usd <= 0) return 0n;
  return BigInt(Math.floor((usd / priceUsd) * 10 ** qtyScale));
}

/** Decide this batch's orders: sells first, then buys (a sell's proceeds never
 *  fund a buy of the same reply, so buys are sized from the cash on hand). */
function decide(state: BarsState, batch: Batch): OrderInput[] {
  if (state.warmingUp) return [];
  const { caps, fees } = state.hello;
  const minNotional = BigInt(fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  const exitedNow = new Set<string>();
  const soldNow = new Set<string>();
  let spentCash = 0n;

  // Fold the fills this batch reports into the per-symbol state: a filled buy
  // opens (or adds to) a position at its fill price, a filled sell that
  // empties one closes it and starts the cooldown.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    const s = symState(f.symbol);
    const priceUsd = Number(f.price) / 10 ** (state.symbols.get(f.symbol)?.price_scale ?? 7);
    if (f.side === 'buy') {
      if (s.entry === null) {
        s.entry = priceUsd;
        s.peak = priceUsd;
        s.stage = 0;
      } else if (priceUsd > s.peak) {
        s.peak = priceUsd;
      }
    } else if (!state.positions.has(f.symbol)) {
      s.entry = null;
      s.peak = 0;
      s.stage = 0;
      s.pending = null;
      s.lastExit = batch.seq;
    }
  }

  // --- exits: partial take-profits, then the full exit rules ---------------
  for (const { symbol } of state.hello.symbols) {
    const held = state.positions.get(symbol);
    const s = symState(symbol);
    if (held === undefined || s.entry === null) continue;
    const c = s.closes[s.closes.length - 1];
    if (c === undefined) continue;
    if (c > s.peak) s.peak = c;
    const ret = c / s.entry - 1;
    const tr = trailingReturn(s, LOOKBACK);
    const sellAll = (): void => {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      exitedNow.add(symbol);
      soldNow.add(symbol);
    };
    if (ret >= TP_FINAL || ret <= -STOP || c <= s.peak * (1 - TRAIL) || (tr !== null && tr < 0)) {
      sellAll();
    } else if (s.stage < TP_STAGES.length && ret >= TP_STAGES[s.stage]!) {
      const qty = held.qty / TP_FRACTION;
      if (qty > 0n && state.value(symbol, qty) >= minNotional) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldNow.add(symbol);
        s.stage += 1;
      }
    }
  }

  // --- the rebalance buy decided on the previous batch ----------------------
  if (rebalBuy !== null) {
    const rb = rebalBuy;
    rebalBuy = null;
    const s = symState(rb.symbol);
    if (state.positions.has(rb.symbol) && !exitedNow.has(rb.symbol) && s.entry !== null) {
      // A rebalance buy must respect the per-position weight cap: the target
      // may already sit at it, in which case the buy is refused (max_weight).
      let amount = rb.amount;
      const room = state.weightRoom(rb.symbol);
      if (room < amount) amount = room;
      const cashRoom = state.cash - spentCash;
      if (cashRoom < amount) amount = cashRoom;
      if (amount >= minNotional) {
        orders.push({ side: 'buy', symbol: rb.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        spentCash += amount;
      }
    }
  }

  // --- finish entries still scaling in --------------------------------------
  for (const { symbol } of state.hello.symbols) {
    const s = symState(symbol);
    if (s.pending === null) continue;
    if (!state.positions.has(symbol) || s.pending.idx >= TRANCHE_PCTS.length) {
      s.pending = null;
      continue;
    }
    if (!trendIntact(s)) {
      s.pending = null;
      continue;
    }
    const amount = (s.pending.total * TRANCHE_PCTS[s.pending.idx]!) / 100n;
    const room = state.cash - spentCash;
    if (amount >= minNotional && amount <= room) {
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spentCash += amount;
      s.pending.idx += 1;
      if (s.pending.idx >= TRANCHE_PCTS.length) s.pending = null;
    } else {
      s.pending = null;
    }
  }

  // --- new entries: the strongest trends first, up to the position cap -----
  const heldCount = state.positions.size;
  const freeSlots = MAX_POS - heldCount;
  if (freeSlots > 0) {
    const ranked: { symbol: string; tr: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = symState(symbol);
      if (state.positions.has(symbol) || s.pending !== null) continue;
      if (batch.seq - s.lastExit < COOLDOWN) continue;
      if (!signalOn(state, s)) continue;
      ranked.push({ symbol, tr: trailingReturn(s, LOOKBACK)! });
    }
    ranked.sort((a, b) => (a.tr > b.tr ? -1 : a.tr < b.tr ? 1 : a.symbol < b.symbol ? -1 : 1));
    for (const { symbol } of ranked.slice(0, freeSlots)) {
      const room = state.weightRoom(symbol);
      let target = state.equity / BigInt(MAX_POS);
      if (room < target) target = room;
      const cashRoom = state.cash - spentCash;
      if (cashRoom < target) target = cashRoom;
      if (target < minNotional) continue;
      const first = (target * TRANCHE_PCTS[0]!) / 100n;
      if (first < minNotional || first > cashRoom) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: first, max_slippage_bps: MAX_SLIPPAGE_BPS });
      spentCash += first;
      const s = symState(symbol);
      s.pending = TRANCHE_PCTS.length > 1 ? { total: target, idx: 1 } : null;
    }
  }

  // --- rebalance: keep two positions near equal weight ----------------------
  if (batch.seq % REBAL_EVERY === 0 && batch.seq > 0 && rebalBuy === null && orders.length + 2 <= caps.max_orders_per_bar) {
    const heldSyms = [...state.positions.keys()].filter((sym) => !soldNow.has(sym));
    if (heldSyms.length === 2) {
      const [a, b] = heldSyms as [string, string];
      const valA = state.value(a, state.positions.get(a)!.qty);
      const valB = state.value(b, state.positions.get(b)!.qty);
      const hi = valA >= valB ? a : b;
      const lo = hi === a ? b : a;
      const gap = valA >= valB ? valA - valB : valB - valA;
      if (gap > (REBAL_DRIFT_BPS * state.equity) / 10_000n) {
        const move = gap / 2n;
        // Only rebalance when the buy side has room under the weight cap:
        // otherwise the sell would trim one position with nowhere to go.
        if (state.weightRoom(lo) < minNotional) return orders.slice(0, caps.max_orders_per_bar);
        const hiClose = symState(hi).closes[symState(hi).closes.length - 1];
        if (hiClose !== undefined && hiClose > 0) {
          const qty = qtyForUsd(state, hi, Number(move) / 1_000_000, hiClose);
          if (qty > 0n && qty < state.positions.get(hi)!.qty && state.value(hi, qty) >= minNotional) {
            orders.push({ side: 'sell', symbol: hi, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            rebalBuy = { symbol: lo, amount: move };
          }
        }
      }
    }
  }

  return orders.slice(0, caps.max_orders_per_bar);
}

// --- the run -----------------------------------------------------------------
await runBars({
  onBatch(state, batch) {
    // Fold this batch's bars into the indicators (a symbol with no bar here
    // simply adds nothing; the bars either side of a gap stay neighbours).
    for (const bar of batch.bars) {
      const s = symState(bar.symbol);
      const c = closeUsd(state, bar);
      s.closes.push(c);
      const k = 2 / (EMA_BARS + 1);
      s.ema = s.ema === null ? c : c * k + s.ema * (1 - k);
    }
    return decide(state, batch);
  },
});
