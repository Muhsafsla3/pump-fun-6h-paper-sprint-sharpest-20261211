// Pump.fun 6h Paper Sprint — disciplined momentum bot (agent-fun/replay/v2).
//
// Strategy in one breath: only buy young coins whose last ~150 slots show
// real buy pressure from several distinct wallets and a healthy (not
// parabolic) price climb over the last ~50 slots; take profit fast, cut
// losses, trail winners, and stop trading well before the assumed
// 54,000-slot window ends. Fully deterministic: no clock, no randomness,
// no network — every decision is a pure function of the batches seen,
// with mint address as the final tie-break.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (all slots / SOL / ratios, named once) -----------------------
const WINDOW_SLOTS = 150; // buy-pressure lookback
const MOMENTUM_SLOTS = 50; // price-climb lookback
const PARABOLIC_SLOTS = 40; // too-fast lookback
const MAX_AGE_SLOTS = 3_000;
const MIN_RESERVE_SOL = 4;
const MAX_RESERVE_SOL = 65;
const MIN_RECENT_BUYERS = 3;
const MIN_TRADES = 8;
const MIN_TOTAL_BUYERS = 5;
const MIN_MOMENTUM = 0.03; // +3% vs ~50 slots ago
const MAX_MOMENTUM = 0.8; // +80%
const MAX_RISE_40 = 0.6; // reject > +60% inside 40 slots
const MAX_RISE_WINDOW = 1.2; // reject > +120% across the window
const TARGET_STAKE = 400_000_000n; // 0.4 SOL
const FILLER_STAKE = 50_000_000n; // 0.05 SOL
const MIN_STAKE = 20_000_000n; // 0.02 SOL
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 3_000;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
const TAKE_PROFIT = 1.4; // sell all at +40% over cost
const STOP_LOSS = 0.75; // sell all at -25% under cost
const TRAIL_ARM = 1.2; // trailing stop arms at +20%
const TRAIL_DROP = 0.82; // ...and fires 18% below the peak ratio
const TIME_STOP_SLOTS = 6_000;
const TIME_STOP_MAX_RATIO = 1.1; // time-stop only if profit < +10%
const ASSUMED_WINDOW = 54_000; // 6h of slots, roughly
const FILLER_AFTER = 0.55; // past 55% of the window...
const FILLER_MIN_ROUND_TRIPS = 20; // ...with <20 round-trips+open, loosen up
const FILLER_MIN_RESERVE_SOL = 2;
const FILLER_MAX_RESERVE_SOL = 85;
const FILLER_MAX_AGE_SLOTS = 6_000;
const EQUITY_FLOOR = 0.65; // below 65% of starting capital: no new entries
const STOP_ENTRY_ELAPSED = 51_500;
const FLATTEN_ELAPSED = 52_500;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number; // virtual_quote / virtual_token
}

interface Coin {
  createdSlot: number;
  ticks: TradeTick[];
  prices: PriceTick[];
  buyersTotal: Set<string>;
  tradeCount: number;
  buyOrdersSent: number;
  entryFilled: boolean;
  exited: boolean;
  entrySlot: number | null;
  peakRatio: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
let startSlot: number | null = null;
let startCapital = 0n;
let roundTrips = 0;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createdSlot: slot,
      ticks: [],
      prices: [],
      buyersTotal: new Set<string>(),
      tradeCount: 0,
      buyOrdersSent: 0,
      entryFilled: false,
      exited: false,
      entrySlot: null,
      peakRatio: 0,
      sellPending: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function pushPrice(c: Coin, slot: number, price: number): void {
  if (price <= 0) return;
  const last = c.prices[c.prices.length - 1];
  if (last !== undefined && last.slot === slot) last.price = price;
  else c.prices.push({ slot, price });
  // Keep a little more than the widest lookback, plus one older anchor.
  while (c.prices.length > 2 && c.prices[1].slot < slot - WINDOW_SLOTS - 60) c.prices.shift();
}

/** Price at or just before `target` slot; earliest known if none is older. */
function priceNear(c: Coin, target: number): number {
  let found = 0;
  for (const p of c.prices) {
    if (p.slot <= target) found = p.price;
    else break;
  }
  if (found > 0) return found;
  return c.prices.length > 0 ? c.prices[0].price : 0;
}

/** Fold this batch's events and fills into per-coin memory. */
function observe(batch: Batch): Set<string> {
  const traded = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinFor(e.mint, e.slot);
      c.createdSlot = e.slot;
      pushPrice(c, e.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
    } else if (e.event === 'TradeEvent') {
      const c = coinFor(e.mint, e.slot);
      const quote = BigInt(e.quote_amount !== '0' ? e.quote_amount : e.sol_amount);
      c.ticks.push({ slot: e.slot, isBuy: e.is_buy, quoteSol: Number(quote) / 1e9, user: e.user });
      while (c.ticks.length > 0 && c.ticks[0].slot < batch.slot - WINDOW_SLOTS - 10) c.ticks.shift();
      c.tradeCount += 1;
      if (e.is_buy) c.buyersTotal.add(e.user);
      pushPrice(c, e.slot, priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)));
      traded.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    const c = coinFor(f.mint, batch.slot);
    if (f.side === 'buy' && f.status === 'filled') {
      c.entryFilled = true;
      if (c.entrySlot === null) c.entrySlot = f.slot;
      if (c.peakRatio < 1) c.peakRatio = 1;
    } else if (f.side === 'sell') {
      c.sellPending = false;
      if (f.status === 'filled') {
        c.exited = true;
        c.entrySlot = null;
        c.peakRatio = 0;
        roundTrips += 1;
      }
    }
    // A rejected/failed buy needs no bookkeeping: buyOrdersSent already
    // counts it, and the entry rule allows exactly one retry.
  }
  // Marks refresh the price of coins we hold even in quiet batches.
  for (const m of batch.marks) {
    const c = coins.get(m.mint);
    if (c !== undefined) {
      pushPrice(c, m.slot, priceOf(BigInt(m.virtual_quote_reserves), BigInt(m.virtual_token_reserves)));
    }
  }
  return traded;
}

/** Cash plus positions marked at their latest curve price, in lamports. */
function equityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.virtual_token_reserves > 0n) {
      equity += (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
    } else {
      equity += holding.cost_lamports;
    }
  }
  return equity;
}

/** Current value / cost for a held position; 0 when it cannot be marked. */
function profitRatio(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return 0;
  if (holding.cost_lamports <= 0n || curve.virtual_token_reserves <= 0n) return 0;
  const value = (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  return Number(value) / Number(holding.cost_lamports);
}

/** Sell-all exits: TP, SL, trailing stop, time stop, end-of-window flatten. */
function exitOrders(state: BotState, batch: Batch, elapsed: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const mints = [...state.positions.keys()].sort();
  for (const mint of mints) {
    if (orders.length >= MAX_ORDERS) break;
    const holding = state.positions.get(mint);
    if (holding === undefined || holding.token_amount <= 0n) continue;
    const c = coinFor(mint, batch.slot);
    if (c.sellPending) continue;
    if (c.entrySlot === null) c.entrySlot = batch.slot;
    const ratio = profitRatio(state, mint);
    if (ratio > c.peakRatio) c.peakRatio = ratio;
    const flatten = elapsed > FLATTEN_ELAPSED;
    const takeProfit = ratio >= TAKE_PROFIT;
    const stopLoss = ratio > 0 && ratio <= STOP_LOSS;
    const trailing = c.peakRatio >= TRAIL_ARM && ratio > 0 && ratio <= c.peakRatio * TRAIL_DROP;
    const heldSlots = batch.slot - c.entrySlot;
    const timeStop = heldSlots > TIME_STOP_SLOTS && ratio > 0 && ratio < TIME_STOP_MAX_RATIO;
    if (flatten || takeProfit || stopLoss || trailing || timeStop) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      c.sellPending = true;
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
}

/** Score a traded-this-batch mint, or return null when any filter rejects it. */
function evaluate(state: BotState, batch: Batch, mint: string, filler: boolean): Candidate | null {
  const c = coins.get(mint);
  const curve = state.curves.get(mint);
  if (c === undefined || curve === undefined || curve.complete) return null;
  // One filled entry per coin, ever; a failed/rejected buy may retry once.
  if (c.entryFilled || c.exited || c.buyOrdersSent >= 2) return null;
  if (state.positions.has(mint)) return null;
  for (const p of state.pending.values()) if (p.order.mint === mint) return null;

  const age = batch.slot - c.createdSlot;
  if (age < 0 || age > (filler ? FILLER_MAX_AGE_SLOTS : MAX_AGE_SLOTS)) return null;
  const reserveSol = Number(curve.real_quote_reserves) / 1e9;
  const minReserve = filler ? FILLER_MIN_RESERVE_SOL : MIN_RESERVE_SOL;
  const maxReserve = filler ? FILLER_MAX_RESERVE_SOL : MAX_RESERVE_SOL;
  if (reserveSol < minReserve || reserveSol > maxReserve) return null;
  if (c.tradeCount < MIN_TRADES || c.buyersTotal.size < MIN_TOTAL_BUYERS) return null;

  // Buy pressure inside the trailing window.
  let buySol = 0;
  let sellSol = 0;
  const recentBuyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.slot <= batch.slot - WINDOW_SLOTS) continue;
    if (t.isBuy) {
      buySol += t.quoteSol;
      recentBuyers.add(t.user);
    } else {
      sellSol += t.quoteSol;
    }
  }
  const net = buySol - sellSol;
  if (recentBuyers.size < MIN_RECENT_BUYERS) return null;
  if (filler ? net < 0 : buySol <= sellSol || net <= 0) return null;

  // Momentum: a real climb, but not a vertical one.
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || c.prices.length === 0 || c.prices[0].slot > batch.slot - 30) return null;
  const ref50 = priceNear(c, batch.slot - MOMENTUM_SLOTS);
  const ref40 = priceNear(c, batch.slot - PARABOLIC_SLOTS);
  const refWindow = priceNear(c, batch.slot - WINDOW_SLOTS);
  if (ref50 <= 0 || ref40 <= 0 || refWindow <= 0) return null;
  const momentum = price / ref50 - 1;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;
  if (price / ref40 - 1 > MAX_RISE_40) return null;
  if (price / refWindow - 1 > MAX_RISE_WINDOW) return null;

  // Rank by climb first, then how one-sided the flow is, then buyer breadth.
  // Pure arithmetic on observed data, so replays rank identically; the mint
  // string breaks any remaining tie in entryOrders.
  const flowRatio = buySol + sellSol > 0 ? net / (buySol + sellSol) : 0;
  const breadth = Math.min(recentBuyers.size, 12) / 12;
  const score = momentum + 0.25 * flowRatio + 0.1 * breadth;
  return { mint, score };
}

function entryOrders(
  state: BotState,
  batch: Batch,
  traded: Set<string>,
  elapsed: number,
  alreadyOrdered: number,
): OrderInput[] {
  if (elapsed > STOP_ENTRY_ELAPSED) return [];
  if (startCapital > 0n && equityLamports(state) * 100n < startCapital * BigInt(Math.round(EQUITY_FLOOR * 100))) {
    return [];
  }
  const openCount = state.positions.size + roundTrips;
  const filler = elapsed > ASSUMED_WINDOW * FILLER_AFTER && openCount < FILLER_MIN_ROUND_TRIPS;
  const positionCap = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions);
  const orderCap = Math.min(MAX_ORDERS, state.hello.caps.max_orders_per_batch);
  let committed = state.committedPositionCount();
  let freeCash = state.freeCashLamports() - state.txFeeLamports();
  const target = filler ? FILLER_STAKE : TARGET_STAKE;

  const candidates: Candidate[] = [];
  for (const mint of traded) {
    const cand = evaluate(state, batch, mint, filler);
    if (cand !== null) candidates.push(cand);
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

  const orders: OrderInput[] = [];
  for (const cand of candidates) {
    if (committed >= positionCap) break;
    if (alreadyOrdered + orders.length >= orderCap) break;
    const cap = state.maxBuyLamports(cand.mint);
    let stake = target;
    if (stake > cap) stake = cap;
    if (stake > freeCash) stake = freeCash;
    if (stake < MIN_STAKE) continue;
    orders.push({ side: 'buy', mint: cand.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    const c = coins.get(cand.mint);
    if (c !== undefined) c.buyOrdersSent += 1;
    committed += 1;
    freeCash -= stake + state.txFeeLamports();
  }
  return orders;
}

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
  },
  onBatch(state, batch) {
    if (startSlot === null) startSlot = batch.slot;
    if (startCapital === 0n) startCapital = BigInt(state.hello.capital.lamports);
    const elapsed = batch.slot - startSlot;
    const traded = observe(batch);
    const exits = exitOrders(state, batch, elapsed);
    const entries = entryOrders(state, batch, traded, elapsed, exits.length);
    return [...exits, ...entries].slice(0, Math.min(MAX_ORDERS, state.hello.caps.max_orders_per_batch));
  },
});
