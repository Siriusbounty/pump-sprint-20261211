// Flow-sequence bot for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea: a bonding-curve coin is only bought when the *order* of its on-chain
// events looks like organic accumulation rather than a single wallet painting
// the tape. For every mint we replay its event sequence and score:
//   - breadth: how many distinct wallets bought, in what order;
//   - concentration: the largest buyer's share of all buy SOL (wash/spike
//     signature when one wallet dominates);
//   - round-tripping: wallets that both bought and sold already (wash flow);
//   - creator behaviour: a creator sell before entry vetoes the coin;
//   - recent sequence: buys vs sells in the last trades, by count and SOL.
// Position size scales with that flow score. Exits are also sequence-driven:
// a reversal in the recent trade order (sell count and sell SOL taking over),
// a creator sell, a trailing give-back from the peak, a hard stop, or flow
// going stale. No clock, no randomness, no network: the same hello/batch
// orders stream always produces the same orders.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gates (flow quality) ----
// The single strongest sequence signal in the dev window is concentration:
// when the largest buyer already owns more than ~22% of all buy SOL, the
// "accumulation" is usually one wallet painting the tape and follow-through
// is poor. Tier A therefore demands a genuinely distributed buyer sequence.
const MIN_UNIQUE_BUYERS = 4;
const MIN_BUYS = 5;
const MAX_AGE_SLOTS = 300; // ~2 minutes after creation
const MAX_TOP_BUYER_SHARE = 0.22;
const MAX_WASH_SHARE = 0.3; // share of buyers who already sold some
const MAX_SELL_TO_BUY_SOL = 0.3;
const MIN_MULT = 1.12; // price vs creation price
const MAX_MULT = 2.0;
const MIN_REAL_SOL = 2.5; // so the 1%-of-reserve cap allows a real stake
const RECENT_N = 8;
const MIN_RECENT_BUYS = 5;

// ---- guardrail pacing ----
// The final window is 6 hours (~54k slots) and ranking requires round trips
// on at least 20 coins. Tier A alone may not reach that in 6 hours, so if
// the round-trip pace falls behind a 24-per-window target, a smaller-stake
// tier B relaxes only the concentration cap (never the wash/creator vetoes).
const WINDOW_SLOTS = 54000;
const TARGET_ROUND_TRIPS = 24;
const TIER_B_TOP_SHARE = 0.27;
const TIER_B_STAKE_SOL = 0.03;

// ---- sizing ----
const MIN_STAKE_SOL = 0.025;
const BASE_STAKE_SOL = 0.04;
const MAX_STAKE_SOL = 0.13;

// ---- exits ----
// Follow-through on these coins is brief: bank a modest gain, trail tightly,
// and leave quickly when the sequence flips or goes quiet.
const TAKE_PROFIT_MULT = 1.25;
const TRAIL_ARM_MULT = 1.15;
const TRAIL_GIVEBACK = 0.88; // sell if price <= 88% of peak once armed
const STOP_MULT = 0.85;
const MAX_HOLD_SLOTS = 600;
const STALE_BUY_SLOTS = 150; // no buy for this long while held -> leave
const REVERSAL_N = 6;

interface RecentTrade {
  isBuy: boolean;
  sol: number;
  user: string;
  slot: number;
}

interface MintFlow {
  createdSlot: number;
  creator: string;
  createPrice: number;
  price: number;
  peakPrice: number;
  buyerSol: Map<string, number>;
  sellers: Set<string>;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  recent: RecentTrade[];
  lastBuySlot: number;
  lastTradeSlot: number;
  traded: boolean; // we already bought this mint once
  entrySlot: number;
  entryPrice: number;
  sellSent: boolean;
}

const flows = new Map<string, MintFlow>();
let firstSlot = -1;
let roundTripsStarted = 0;

function priceOf(virtualQuote: string, virtualToken: string): number {
  const q = Number(BigInt(virtualQuote));
  const t = Number(BigInt(virtualToken));
  return t > 0 ? q / t : 0;
}

function flowScore(f: MintFlow): number {
  // 0..~1.4, higher = more organic-looking sequence.
  let top = 0;
  for (const v of f.buyerSol.values()) if (v > top) top = v;
  const topShare = f.buySol > 0 ? top / f.buySol : 1;
  let wash = 0;
  for (const u of f.buyerSol.keys()) if (f.sellers.has(u)) wash++;
  const washShare = f.buyerSol.size > 0 ? wash / f.buyerSol.size : 1;
  const breadth = Math.min(f.buyerSol.size, 24) / 24;
  const recentBuys = f.recent.filter((r) => r.isBuy).length;
  const recentShare = f.recent.length > 0 ? recentBuys / f.recent.length : 0;
  return (
    0.45 * breadth +
    0.3 * (1 - topShare) +
    0.25 * (1 - washShare) +
    0.3 * recentShare +
    0.15 * Math.max(0, 1 - f.sellSol / Math.max(f.buySol, 1e-9))
  );
}

function entryOk(f: MintFlow, slot: number, realSol: number, maxTopShare: number): boolean {
  if (f.traded || f.creatorSold) return false;
  if (slot - f.createdSlot > MAX_AGE_SLOTS) return false;
  if (f.buyerSol.size < MIN_UNIQUE_BUYERS || f.buys < MIN_BUYS) return false;
  if (realSol < MIN_REAL_SOL) return false;
  const mult = f.createPrice > 0 ? f.price / f.createPrice : 0;
  if (mult < MIN_MULT || mult > MAX_MULT) return false;
  let top = 0;
  for (const v of f.buyerSol.values()) if (v > top) top = v;
  if (f.buySol <= 0 || top / f.buySol > maxTopShare) return false;
  let wash = 0;
  for (const u of f.buyerSol.keys()) if (f.sellers.has(u)) wash++;
  if (wash / f.buyerSol.size > MAX_WASH_SHARE) return false;
  if (f.sellSol > MAX_SELL_TO_BUY_SOL * f.buySol) return false;
  const recent = f.recent.slice(-RECENT_N);
  const recentBuys = recent.filter((r) => r.isBuy);
  if (recentBuys.length < MIN_RECENT_BUYS) return false;
  const rBuySol = recentBuys.reduce((a, r) => a + r.sol, 0);
  const rSellSol = recent.filter((r) => !r.isBuy).reduce((a, r) => a + r.sol, 0);
  if (rBuySol < 2 * rSellSol) return false;
  // The newest event in the sequence should itself be a buy: we join a live
  // accumulation sequence, not the pause after it.
  const last = f.recent[f.recent.length - 1];
  if (!last || !last.isBuy || last.slot !== slot) return false;
  return true;
}

function exitReason(f: MintFlow, slot: number): string | null {
  if (f.entryPrice <= 0) return null;
  const mult = f.price / f.entryPrice;
  if (f.creatorSold) return 'creator-sell';
  if (mult >= TAKE_PROFIT_MULT) return 'take-profit';
  if (f.peakPrice >= TRAIL_ARM_MULT * f.entryPrice && f.price <= TRAIL_GIVEBACK * f.peakPrice)
    return 'trailing';
  if (mult <= STOP_MULT) return 'stop';
  // Flow reversal: the recent trade order flips to sell-dominated.
  const recent = f.recent.slice(-REVERSAL_N);
  if (recent.length >= REVERSAL_N && slot - f.entrySlot >= 12) {
    const sells = recent.filter((r) => !r.isBuy);
    const buySol = recent.filter((r) => r.isBuy).reduce((a, r) => a + r.sol, 0);
    const sellSol = sells.reduce((a, r) => a + r.sol, 0);
    if (sells.length >= 4 && sellSol > 1.2 * buySol) return 'flow-reversal';
    const last3 = recent.slice(-3);
    if (last3.every((r) => !r.isBuy) && mult < 1.15) return 'three-sells';
  }
  if (slot - f.lastBuySlot > STALE_BUY_SLOTS && slot - f.entrySlot > STALE_BUY_SLOTS)
    return 'stale-flow';
  if (slot - f.entrySlot > MAX_HOLD_SLOTS) return 'max-hold';
  return null;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Record our own fills first so entry price / traded flags are exact.
  for (const fill of batch.fills) {
    const f = flows.get(fill.mint);
    if (!f || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const tokens = Number(BigInt(fill.token_amount));
      const quote = Number(BigInt(fill.quote_lamports));
      if (tokens > 0) {
        f.entryPrice = quote / tokens;
        f.entrySlot = slot;
        f.peakPrice = Math.max(f.peakPrice, f.price);
      }
    } else {
      f.sellSent = false;
    }
  }

  // Replay this slot's events in chain order into the per-mint flow state.
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!flows.has(e.mint)) {
        const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
        flows.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          createPrice: p,
          price: p,
          peakPrice: p,
          buyerSol: new Map(),
          sellers: new Set(),
          buys: 0,
          sells: 0,
          buySol: 0,
          sellSol: 0,
          creatorSold: false,
          recent: [],
          lastBuySlot: e.slot,
          lastTradeSlot: e.slot,
          traded: false,
          entrySlot: -1,
          entryPrice: 0,
          sellSent: false,
        });
      }
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    let f = flows.get(e.mint);
    if (!f) {
      // First seen mid-life (no create in window): age unknown, never enter,
      // but keep price so a held position could still be managed.
      const p = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      f = {
        createdSlot: e.slot - MAX_AGE_SLOTS - 1,
        creator: e.creator,
        createPrice: p,
        price: p,
        peakPrice: p,
        buyerSol: new Map(),
        sellers: new Set(),
        buys: 0,
        sells: 0,
        buySol: 0,
        sellSol: 0,
        creatorSold: false,
        recent: [],
        lastBuySlot: e.slot,
        lastTradeSlot: e.slot,
        traded: true,
        entrySlot: -1,
        entryPrice: 0,
        sellSent: false,
      };
      flows.set(e.mint, f);
    }
    const sol = Number(BigInt(e.quote_amount)) / SOL;
    f.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    if (f.price > f.peakPrice) f.peakPrice = f.price;
    f.lastTradeSlot = e.slot;
    if (e.is_buy) {
      f.buys++;
      f.buySol += sol;
      f.buyerSol.set(e.user, (f.buyerSol.get(e.user) ?? 0) + sol);
      f.lastBuySlot = e.slot;
    } else {
      f.sells++;
      f.sellSol += sol;
      f.sellers.add(e.user);
      if (e.user === f.creator) f.creatorSold = true;
    }
    f.recent.push({ isBuy: e.is_buy, sol, user: e.user, slot: e.slot });
    if (f.recent.length > 24) f.recent.splice(0, f.recent.length - 24);
    touched.add(e.mint);
  }

  // Marks refresh held curves even in slots with no event for them.
  for (const m of batch.marks) {
    const f = flows.get(m.mint);
    if (!f) continue;
    const p = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    if (p > 0) {
      f.price = p;
      if (p > f.peakPrice) f.peakPrice = p;
    }
  }

  const maxOrders = state.hello.caps.max_orders_per_batch;
  const tx = state.txFeeLamports();

  // Exits first: freeing a slot matters more than opening a new coin.
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    const f = flows.get(mint);
    if (!f || f.sellSent) continue;
    if (f.entryPrice <= 0 && holding.cost_lamports > 0n && holding.token_amount > 0n) {
      f.entryPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (f.entrySlot < 0) f.entrySlot = slot;
    }
    if (!exitReason(f, slot)) continue;
    f.sellSent = true;
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: 3000,
    });
  }

  // Entries: rank this slot's qualifying sequences by flow score.
  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
  let free = state.freeCashLamports();
  // Pace check: are we on track for the 20-coin round-trip guardrail?
  const elapsed = slot - firstSlot;
  const paceTarget = (TARGET_ROUND_TRIPS * Math.min(elapsed, WINDOW_SLOTS)) / WINDOW_SLOTS;
  const behindPace = elapsed > 4000 && roundTripsStarted < paceTarget;
  const candidates: { mint: string; score: number; realSol: number; tierB: boolean }[] = [];
  for (const mint of touched) {
    const f = flows.get(mint)!;
    if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (entryOk(f, slot, realSol, MAX_TOP_BUYER_SHARE)) {
      candidates.push({ mint, score: flowScore(f), realSol, tierB: false });
    } else if (behindPace && entryOk(f, slot, realSol, TIER_B_TOP_SHARE)) {
      candidates.push({ mint, score: flowScore(f) - 1, realSol, tierB: true });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (orders.length >= maxOrders || slotsFree <= 0) break;
    const cap = state.maxBuyLamports(c.mint);
    const wantedSol = c.tierB
      ? TIER_B_STAKE_SOL
      : Math.min(MAX_STAKE_SOL, BASE_STAKE_SOL + 0.07 * c.score);
    const wanted = BigInt(Math.round(wantedSol * SOL));
    const amount = wanted < cap ? wanted : cap;
    if (amount < BigInt(Math.round(MIN_STAKE_SOL * SOL))) continue;
    if (free < amount + tx) continue;
    const f = flows.get(c.mint)!;
    f.traded = true;
    roundTripsStarted++;
    f.entrySlot = slot;
    f.entryPrice = f.price;
    f.peakPrice = Math.max(f.peakPrice, f.price);
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: 2500 });
    free -= amount + tx;
    slotsFree--;
  }

  return orders;
}

await runBot({ onBatch });
