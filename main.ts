// Pump.fun 6h Paper Sprint — disciplined momentum bot (pumpfun-replay/v2).
//
// Strategy in one paragraph: only buy young coins that already show proven
// demand (real SOL reserve in a mid band), with positive recent buy pressure
// and moderate — not parabolic — price momentum, one filled entry per coin,
// at most 5 open positions. Sell the whole position in one order on take
// profit, stop loss, trailing stop, or time stop. Late in the assumed
// ~54,000-slot window, if fewer than 20 coins have round-tripped, relax the
// entry filters and use small filler stakes so the guardrail is met. Stop
// opening new positions if equity falls more than 35% from starting capital.
//
// Deterministic by construction: every decision derives only from the
// hello/batch/state data delivered by the harness. No clock, no randomness,
// no network, no file reads.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL); // 1e9, exact in a double

// ---- tunables -------------------------------------------------------------
const WINDOW_SLOTS = 54_000; // assumed total replay length
const RECENT_SLOTS = 150; // buy-pressure / momentum window
const SHORT_SLOTS = 40; // parabolic check window
const MAX_AGE_SLOTS = 3_000; // normal entry: coin must be this young
const FILLER_MAX_AGE_SLOTS = 6_000;
const MIN_REAL_SOL = 4; // proven demand …
const MAX_REAL_SOL = 65; // … but not close to completion
const FILLER_MIN_REAL_SOL = 2;
const FILLER_MAX_REAL_SOL = 85;
const STAKE_SOL = 0.4;
const FILLER_STAKE_SOL = 0.05;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 SOL round-trip floor
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 3_000;
const TAKE_PROFIT = 1.4; // +40% vs cost basis
const STOP_LOSS = 0.75; // −25% vs cost basis
const TRAIL_ARM = 1.2; // trailing stop arms at +20% peak
const TRAIL_DROP = 0.82; // sell after an 18% fall from the peak price
const TIME_STOP_SLOTS = 6_000;
const TIME_STOP_MAX_RATIO = 1.1; // only if it never really worked
const FILLER_START_FRACTION = 0.55;
const ROUND_TRIP_TARGET = 20;
const DRAWDOWN_STOP = 0.65; // halt new entries below 65% of starting capital
const NO_ENTRY_AFTER = 51_500; // elapsed slots; leave room to exit
const FLATTEN_AFTER = 52_500; // sell everything so round trips are recorded

interface RecentTrade {
  slot: number;
  buySol: number;
  sellSol: number;
  user: string;
}

interface PricePoint {
  slot: number;
  price: number; // virtual quote reserves / virtual token reserves
}

interface Track {
  createdSlot: number | null;
  lastSeenSlot: number;
  trades: number;
  buyers: Set<string>;
  recent: RecentTrade[];
  prices: PricePoint[];
}

interface HeldInfo {
  entrySlot: number;
  peakPrice: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, HeldInfo>();
const attempts = new Map<string, number>(); // buy orders sent per mint
const filledBuys = new Set<string>();
const roundTripped = new Set<string>();
let firstSlot: number | null = null;
let lastPruneSlot = -1;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n || c.virtual_quote_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (!t) {
    t = { createdSlot: null, lastSeenSlot: slot, trades: 0, buyers: new Set(), recent: [], prices: [] };
    tracks.set(mint, t);
  }
  t.lastSeenSlot = slot;
  return t;
}

/** Fold this batch's events and fills into our own per-mint memory.
 *  Returns the mints that traded this batch — the only entry candidates
 *  worth re-evaluating, since a coin's signal only changes when it trades. */
function ingest(state: BotState, batch: Batch): Set<string> {
  const traded = new Set<string>();
  if (firstSlot === null) firstSlot = batch.slot;

  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      filledBuys.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, { entrySlot: batch.slot, peakPrice: priceOf(state, f.mint) ?? 0 });
      }
    } else if (filledBuys.has(f.mint)) {
      roundTripped.add(f.mint);
      held.delete(f.mint);
    }
  }

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, e.slot);
      t.createdSlot = e.slot;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0 && vq > 0) t.prices.push({ slot: e.slot, price: vq / vt });
    } else if (e.event === 'TradeEvent') {
      traded.add(e.mint);
      const t = trackFor(e.mint, e.slot);
      t.trades += 1;
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      if (e.is_buy) {
        if (t.buyers.size < 256) t.buyers.add(e.user);
        t.recent.push({ slot: e.slot, buySol: sol, sellSol: 0, user: e.user });
      } else {
        t.recent.push({ slot: e.slot, buySol: 0, sellSol: sol, user: e.user });
      }
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0 && vq > 0) t.prices.push({ slot: e.slot, price: vq / vt });
      // Keep only what the windows below can still read.
      const cutoff = batch.slot - RECENT_SLOTS - 50;
      while (t.recent.length > 0 && t.recent[0].slot < cutoff) t.recent.shift();
      while (t.prices.length > 1 && t.prices[0].slot < cutoff) t.prices.shift();
    }
  }

  // Positions we hold but somehow have no entry record for (defensive).
  for (const mint of state.positions.keys()) {
    if (!held.has(mint)) held.set(mint, { entrySlot: batch.slot, peakPrice: priceOf(state, mint) ?? 0 });
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !roundTripped.has(mint)) {
      // Position vanished without a sell fill we saw (e.g. harness close we
      // already counted) — drop the stale record unless a sell is pending.
      let sellPending = false;
      for (const p of state.pending.values()) if (p.order.side === 'sell' && p.order.mint === mint) sellPending = true;
      if (!sellPending) held.delete(mint);
    }
  }

  // Periodic prune so memory stays bounded over a long replay: forget coins
  // too old to enter that we neither hold nor ever filled a buy on.
  if (batch.slot - lastPruneSlot >= 500) {
    lastPruneSlot = batch.slot;
    for (const [mint, t] of tracks) {
      const age = t.createdSlot === null ? batch.slot - t.lastSeenSlot : batch.slot - t.createdSlot;
      if (age > FILLER_MAX_AGE_SLOTS + 500 && !state.positions.has(mint) && !filledBuys.has(mint)) {
        tracks.delete(mint);
      }
    }
  }
  return traded;
}

interface WindowStats {
  buySol: number;
  sellSol: number;
  buyTrades: number;
  recentBuyers: number;
}

function windowStats(t: Track, slot: number): WindowStats {
  let buySol = 0;
  let sellSol = 0;
  let buyTrades = 0;
  const buyers = new Set<string>();
  for (const r of t.recent) {
    if (r.slot < slot - RECENT_SLOTS) continue;
    buySol += r.buySol;
    sellSol += r.sellSol;
    if (r.buySol > 0) {
      buyTrades += 1;
      buyers.add(r.user);
    }
  }
  return { buySol, sellSol, buyTrades, recentBuyers: buyers.size };
}

/** Price ratio now vs the oldest sample at least `minAge` slots back, or null. */
function momentum(t: Track, slot: number, nowPrice: number, minAge: number): number | null {
  let base: PricePoint | null = null;
  for (const p of t.prices) {
    if (p.slot <= slot - minAge) base = p;
    else break;
  }
  if (!base || base.price <= 0) return null;
  return nowPrice / base.price;
}

function equityLamports(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, pos] of state.positions) {
    const price = priceOf(state, mint);
    if (price !== null) equity += BigInt(Math.floor(price * Number(pos.token_amount)));
    else equity += pos.cost_lamports;
  }
  return equity;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const traded = ingest(state, batch);
  const slot = batch.slot;
  const elapsed = firstSlot === null ? 0 : slot - firstSlot;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const orders: OrderInput[] = [];

  const pendingBuys = new Set<string>();
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    else pendingSells.add(p.order.mint);
  }

  // ---- exits first: one all-out sell per position, cheapest in tx fees ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve?.complete) continue;
    const price = priceOf(state, mint);
    if (price === null || pos.token_amount === 0n || pos.cost_lamports === 0n) continue;

    const info = held.get(mint) ?? { entrySlot: slot, peakPrice: price };
    if (price > info.peakPrice) info.peakPrice = price;
    held.set(mint, info);

    const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
    const ratio = entryPrice > 0 ? price / entryPrice : 1;
    const peakRatio = entryPrice > 0 ? info.peakPrice / entryPrice : 1;
    const heldSlots = slot - info.entrySlot;

    const takeProfit = ratio >= TAKE_PROFIT;
    const stopLoss = ratio <= STOP_LOSS;
    const trailing = peakRatio >= TRAIL_ARM && price <= info.peakPrice * TRAIL_DROP;
    const timeStop = heldSlots > TIME_STOP_SLOTS && ratio < TIME_STOP_MAX_RATIO;
    const endFlatten = elapsed >= FLATTEN_AFTER;

    if (takeProfit || stopLoss || trailing || timeStop || endFlatten) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }

  // ---- entries -------------------------------------------------------------
  const capital = BigInt(state.hello.capital.lamports);
  const drawdownHalt = equityLamports(state) * 100n < capital * BigInt(Math.round(DRAWDOWN_STOP * 100));
  if (drawdownHalt || elapsed >= NO_ENTRY_AFTER) return orders;

  const openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (openSlots <= 0) return orders;

  const fillerNeeded =
    elapsed >= WINDOW_SLOTS * FILLER_START_FRACTION &&
    roundTripped.size + state.committedPositionCount() < ROUND_TRIP_TARGET;

  interface Candidate {
    mint: string;
    score: number;
    stakeSol: number;
  }
  const candidates: Candidate[] = [];

  for (const mint of traded) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (filledBuys.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
    if ((attempts.get(mint) ?? 0) >= 2) continue; // at most one retry after a failed/rejected buy
    const t = tracks.get(mint);
    if (!t || t.createdSlot === null) continue;
    const age = slot - t.createdSlot;
    if (age < 10) continue; // let a little history form
    const realSol = Number(curve.real_quote_reserves) / SOL;
    const price = priceOf(state, mint);
    if (price === null) continue;
    const w = windowStats(t, slot);
    const net = w.buySol - w.sellSol;
    const mom = momentum(t, slot, price, 50); // vs ~50+ slots ago
    const shortMom = momentum(t, slot, price, SHORT_SLOTS);

    // Parabolic guard applies in both modes: never chase a vertical move.
    if (shortMom !== null && shortMom > 1.6) continue;
    if (mom !== null && mom > 2.2) continue;

    const normal =
      age <= MAX_AGE_SLOTS &&
      realSol >= MIN_REAL_SOL &&
      realSol <= MAX_REAL_SOL &&
      t.trades >= 8 &&
      t.buyers.size >= 5 &&
      w.buyTrades >= 3 &&
      w.recentBuyers >= 3 &&
      w.buySol > w.sellSol &&
      net > 0 &&
      mom !== null &&
      mom >= 1.03 &&
      mom <= 1.8;

    const filler =
      fillerNeeded &&
      age <= FILLER_MAX_AGE_SLOTS &&
      realSol >= FILLER_MIN_REAL_SOL &&
      realSol <= FILLER_MAX_REAL_SOL &&
      t.trades >= 3 &&
      net >= 0 &&
      w.buySol > 0;

    if (!normal && !filler) continue;

    // Deterministic score: buy-pressure strength, breadth, healthy momentum.
    const pressure = w.buySol / (w.buySol + w.sellSol + 0.001);
    const momScore = mom === null ? 0 : Math.min(mom - 1, 0.8);
    const score = pressure * 2 + Math.min(w.recentBuyers, 10) * 0.1 + momScore + Math.min(net, 5) * 0.05;
    candidates.push({ mint, score, stakeSol: normal ? STAKE_SOL : FILLER_STAKE_SOL });
  }

  // Best first; mint as tie-breaker so ordering never depends on map order.
  candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  let slotsLeft = openSlots;
  for (const c of candidates) {
    if (slotsLeft <= 0 || orders.length >= maxOrders) break;
    const cap = state.maxBuyLamports(c.mint);
    let stake = BigInt(Math.round(c.stakeSol * SOL));
    if (stake > cap) stake = cap;
    const affordable = freeCash - txFee;
    if (stake > affordable) stake = affordable;
    if (stake < BigInt(Math.round(MIN_STAKE_SOL * SOL))) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
    attempts.set(c.mint, (attempts.get(c.mint) ?? 0) + 1);
    freeCash -= stake + txFee;
    slotsLeft -= 1;
  }

  return orders;
}

await runBot({ onBatch });
