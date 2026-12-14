// Six-hour paper sprint bot for pump.fun bonding curves.
//
// What the dev window taught this design: chasing a coin that has already
// ripped buys the top, and a coin whose creator has sold never recovers.
// The entries that paid were quiet ones -- a coin at least ~15 minutes old,
// holding a few SOL of real reserves, price roughly flat for five minutes
// while buy flow quietly ran at twice the sell flow. Accumulation, not
// excitement. So the bot runs two tiers:
//
//   Big tier (at most 3 of the 5 position slots): accumulation entries,
//   sized up with adds only while the position is green and still rising,
//   then held patiently -- a wide stop, a trailing exit that arms late,
//   and hours of room, because the payoff is a few large winners.
//   Small tier (the remaining slots): minimum-size, fast-cycling trades
//   on merely-decent coins, purely so the 20-coin round-trip guardrail
//   is met inside six hours without forcing the big tier to churn.
//
// Everything is deterministic: decisions read only the batch stream, ties
// break on the mint address, and no clock or randomness is consulted.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- big-tier entry: quiet accumulation ----
const MIN_AGE_SLOTS = 4200; // coin must have survived its first ~15 min
const MIN_REAL_SOL = 5;
const MAX_REAL_SOL = 30; // richer curves are late-stage and dump-prone
const FLAT_BAND = 0.15; // |price change| over 1500 slots stays inside this
const FLOW1500_RATIO = 2; // buys at least twice sells over 1500 slots
const FLOW1500_BUY_MIN = 0.5; // SOL of buys over that window
const FLOW300_BUY_MIN = 0.25;
const FLOW300_RATIO = 0.7;
const WHALE_SHARE_MAX = 0.55;

// ---- sizing ----
const BIG_SLOTS = 3;
const FIRST_BUY_CAP_SOL = 0.45;
const POSITION_CAP_SOL = 1.3;
const DEPLOYED_CAP_SOL = 7;
const SMALL_BUY_SOL = 0.015; // above the 0.01 round-trip floor, barely
const MIN_BUY_SOL = 0.012;
const MAX_ADDS = 6;
const ADD_COOLDOWN_SLOTS = 30;
const MAX_ENTRIES_PER_MINT = 2;
const REENTRY_COOLDOWN_SLOTS = 600;

// ---- exits, big tier: patient, let winners pay for the losers ----
const BIG_STOP = 0.77;
const BIG_LOCK = 2.5;
const BIG_TRAIL_ARM = 1.35;
const BIG_TRAIL_GIVEBACK = 0.8;
const BIG_HOLD_SOFT = 16800; // ~1 hour without progress: recycle
const BIG_HOLD_HARD = 42000; // ~2.5 hours is long enough

// ---- exits, small tier: cycle fast, the slot is the scarce resource ----
const SMALL_STOP = 0.9;
const SMALL_LOCK = 1.12;
const SMALL_TRAIL_ARM = 1.08;
const SMALL_TRAIL_GIVEBACK = 0.95;
const SMALL_STALE = 500;
const SMALL_HOLD_SOFT = 1400;
const SMALL_HOLD_HARD = 2800;

const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 3000;

interface Tick {
  slot: number;
  price: number;
}

interface Flow {
  slot: number;
  buy: number;
  sell: number;
  user: string;
}

type Tier = 'big' | 'small';

interface Track {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  ticks: Tick[];
  flow: Flow[];
  creatorSold: boolean;
  entries: number;
  adds: number;
  tier: Tier;
  lastBuySlot: number;
  lastExitSlot: number;
  entrySlot: number;
  peakRatio: number;
}

const tracks = new Map<string, Track>();
const boughtMints = new Set<string>();
let firstBatchSlot = -1;
let lastPruneSlot = -1;

function trackFor(mint: string, slot: number): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      ticks: [],
      flow: [],
      creatorSold: false,
      entries: 0,
      adds: 0,
      tier: 'big',
      lastBuySlot: -1_000_000,
      lastExitSlot: -1_000_000,
      entrySlot: -1,
      peakRatio: 0,
    };
    tracks.set(mint, t);
  }
  return t;
}

// Keep only the widest lookback we use, so hot coins stay bounded.
function pruneTrack(t: Track, slot: number): void {
  const cutoff = slot - 3000;
  let i = 0;
  while (i < t.ticks.length && t.ticks[i].slot < cutoff) i++;
  if (i > 0) t.ticks.splice(0, i);
  let j = 0;
  while (j < t.flow.length && t.flow[j].slot < cutoff) j++;
  if (j > 0) t.flow.splice(0, j);
}

function priceAt(t: Track, targetSlot: number): number | null {
  const ticks = t.ticks;
  if (ticks.length === 0 || ticks[0].slot > targetSlot) return null;
  let lo = 0;
  let hi = ticks.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ticks[mid].slot <= targetSlot) lo = mid;
    else hi = mid - 1;
  }
  return ticks[lo].price;
}

interface FlowSum {
  buy: number;
  sell: number;
  buys: number;
  buyers: number;
  biggestBuy: number;
}

function flowSince(t: Track, fromSlot: number): FlowSum {
  let buy = 0;
  let sell = 0;
  let buys = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (let i = t.flow.length - 1; i >= 0; i--) {
    const f = t.flow[i];
    if (f.slot < fromSlot) break;
    buy += f.buy;
    sell += f.sell;
    if (f.buy > 0) {
      buys++;
      buyers.add(f.user);
      if (f.buy > biggestBuy) biggestBuy = f.buy;
    }
  }
  return { buy, sell, buys, buyers: buyers.size, biggestBuy };
}

// How far behind the distinct-coin pace we are, 0 to 1. Big-tier standards
// relax as this rises; the small tier exists so it rarely has to.
function paceLag(slot: number): number {
  if (firstBatchSlot < 0) return 0;
  const elapsed = slot - firstBatchSlot;
  if (elapsed < 6000) return 0;
  const expected = (elapsed / 40000) * 24;
  if (expected <= 0) return 0;
  return Math.max(0, Math.min(1, 1 - boughtMints.size / expected));
}

// Judge a coin for the big tier. Returns a ranking score or null.
function judgeBig(state: BotState, t: Track, slot: number, loose: number): number | null {
  if (t.creatorSold) return null;
  const curve = state.curves.get(t.mint);
  if (curve === undefined || curve.complete) return null;
  const created = t.createdSlot ?? curve.created_slot;
  if (created === null || slot - created < MIN_AGE_SLOTS * (1 - 0.5 * loose)) return null;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realSol < MIN_REAL_SOL * (1 - 0.4 * loose) || realSol > MAX_REAL_SOL) return null;
  if (slot - t.firstSlot < 60 || t.trades < 10 || t.ticks.length === 0) return null;

  const now = t.ticks[t.ticks.length - 1].price;
  const p1500 = priceAt(t, slot - 1500);
  const p300 = priceAt(t, slot - 300);
  const p75 = priceAt(t, slot - 75);
  if (p1500 === null || p300 === null || p75 === null) return null;
  if (Math.abs(now / p1500 - 1) > FLAT_BAND * (1 + loose)) return null;
  if (now / p300 - 1 < 0) return null;
  const rise75 = now / p75 - 1;
  if (rise75 < -0.02) return null;

  const flow1500 = flowSince(t, slot - 1500);
  if (flow1500.buy < FLOW1500_RATIO * (1 - 0.5 * loose) * Math.max(flow1500.sell, 0.01)) return null;
  if (flow1500.buy < FLOW1500_BUY_MIN) return null;

  const flow300 = flowSince(t, slot - 300);
  if (flow300.buy < FLOW300_BUY_MIN * (1 - 0.6 * loose)) return null;
  if (flow300.buy < FLOW300_RATIO * (1 - 0.45 * loose) * Math.max(flow300.sell, 0.01)) return null;
  if (flow300.buys < 3 || flow300.buyers < 2) return null;
  if (flow300.biggestBuy > WHALE_SHARE_MAX * flow300.buy) return null;
  const recent = flowSince(t, slot - 60);
  if (recent.sell > 0.8 * Math.max(recent.buy, 0.01) && loose < 0.7) return null;

  const ratio = flow300.buy / Math.max(flow300.sell, 0.05);
  return (
    (realSol >= 8 && realSol <= 25 ? 1 : 0) +
    Math.min(rise75, 0.6) +
    Math.min(flow300.buyers, 20) * 0.05 +
    Math.min(ratio, 6) * 0.15 +
    Math.min(flow300.buy, 8) * 0.05
  );
}

// Judge a coin for the small tier: merely decent, never creator-sold,
// never a coin we already own a round trip on.
function judgeSmall(state: BotState, t: Track, slot: number): number | null {
  if (t.creatorSold || boughtMints.has(t.mint)) return null;
  const curve = state.curves.get(t.mint);
  if (curve === undefined || curve.complete) return null;
  const created = t.createdSlot ?? curve.created_slot;
  if (created === null || slot - created < 400) return null;
  const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realSol < 1.5 || realSol > 45) return null;
  if (t.ticks.length === 0) return null;
  const flow1500 = flowSince(t, slot - 1500);
  if (flow1500.buy < 0.9 * Math.max(flow1500.sell, 0.01) || flow1500.buy < 0.2) return null;
  const now = t.ticks[t.ticks.length - 1].price;
  const p1500 = priceAt(t, slot - 1500);
  if (p1500 === null || Math.abs(now / p1500 - 1) > 0.5) return null;
  return flow1500.buy / Math.max(flow1500.sell, 0.05);
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function deployedSol(state: BotState): number {
  let total = 0;
  for (const h of state.positions.values()) total += Number(h.cost_lamports) / LAMPORTS;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') total += Number(p.order.quote_lamports) / LAMPORTS;
  }
  return total;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstBatchSlot < 0) firstBatchSlot = slot;
  const orders: OrderInput[] = [];

  const tradedThisBatch = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, slot);
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vq > 0 && vt > 0) t.ticks.push({ slot: e.slot, price: vq / vt });
      const sol = Number(e.quote_amount) / LAMPORTS;
      t.flow.push({
        slot: e.slot,
        buy: e.is_buy ? sol : 0,
        sell: e.is_buy ? 0 : sol,
        user: e.user,
      });
      if (!e.is_buy && e.user === e.creator) t.creatorSold = true;
      t.trades++;
      t.lastTradeSlot = e.slot;
      tradedThisBatch.add(e.mint);
      if (t.ticks.length > 5000 || t.flow.length > 5000) pruneTrack(t, slot);
    } else if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, slot);
      t.createdSlot = e.slot;
    }
  }

  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtMints.add(f.mint);
    }
  }

  if (slot - lastPruneSlot > 5000) {
    lastPruneSlot = slot;
    for (const [mint, t] of tracks) {
      if (!state.positions.has(mint) && slot - t.lastTradeSlot > 20000) tracks.delete(mint);
    }
  }

  // ---- exits first ----
  for (const [mint, holding] of state.positions) {
    const t = tracks.get(mint);
    const curve = state.curves.get(mint);
    if (t === undefined || curve === undefined || curve.complete) continue;
    if (pendingSide(state, mint, 'sell')) continue;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0 || holding.token_amount === 0n) continue;
    const ratio = vq / vt / (Number(holding.cost_lamports) / Number(holding.token_amount));
    if (ratio > t.peakRatio) t.peakRatio = ratio;
    const heldSlots = t.entrySlot >= 0 ? slot - t.entrySlot : 0;

    let leave = false;
    if (t.tier === 'big') {
      if (ratio <= BIG_STOP) leave = true;
      else if (ratio >= BIG_LOCK) leave = true;
      else if (t.peakRatio >= BIG_TRAIL_ARM && ratio <= t.peakRatio * BIG_TRAIL_GIVEBACK) leave = true;
      else if (heldSlots > BIG_HOLD_HARD) leave = true;
      else if (heldSlots > BIG_HOLD_SOFT && ratio < 1.03) leave = true;
    } else {
      if (ratio <= SMALL_STOP) leave = true;
      else if (ratio >= SMALL_LOCK) leave = true;
      else if (t.peakRatio >= SMALL_TRAIL_ARM && ratio <= t.peakRatio * SMALL_TRAIL_GIVEBACK) leave = true;
      else if (slot - t.lastTradeSlot > SMALL_STALE && ratio < 1.15) leave = true;
      else if (heldSlots > SMALL_HOLD_HARD) leave = true;
      else if (heldSlots > SMALL_HOLD_SOFT && ratio < 1.0) leave = true;
    }

    if (leave) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      t.lastExitSlot = slot;
      t.peakRatio = 0;
      t.entrySlot = -1;
      t.adds = 0;
    }
  }

  const loose = paceLag(slot);
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
  let deployed = deployedSol(state);

  // ---- adds: press a big position only while green and still rising ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= 14) break;
    const t = tracks.get(mint);
    if (t === undefined || t.tier !== 'big' || !tradedThisBatch.has(mint)) continue;
    if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
    if (orders.some((o) => o.mint === mint)) continue;
    if (t.adds >= MAX_ADDS || slot - t.lastBuySlot < ADD_COOLDOWN_SLOTS) continue;
    const costSol = Number(holding.cost_lamports) / LAMPORTS;
    if (costSol >= POSITION_CAP_SOL) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || t.ticks.length === 0) continue;
    const price = t.ticks[t.ticks.length - 1].price;
    const ratio = price / (Number(holding.cost_lamports) / Number(holding.token_amount));
    if (ratio < 1.02 || ratio > 1.7) continue;
    const p75 = priceAt(t, slot - 75);
    if (p75 === null || price / p75 - 1 < 0.01) continue;
    const flow300 = flowSince(t, slot - 300);
    if (flow300.buy < 2 * Math.max(flow300.sell, 0.01)) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const sizeSol = Math.min(capSol, POSITION_CAP_SOL - costSol, DEPLOYED_CAP_SOL - deployed);
    if (sizeSol < MIN_BUY_SOL || sizeSol > freeCashSol - 0.01) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    t.adds++;
    t.lastBuySlot = slot;
    deployed += sizeSol;
  }

  // ---- fresh entries ----
  const committed = state.committedPositionCount();
  let openSlots = state.hello.caps.max_open_positions - committed;
  let bigOpen = 0;
  for (const mint of state.positions.keys()) {
    if (tracks.get(mint)?.tier === 'big') bigOpen++;
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && tracks.get(p.order.mint)?.tier === 'big') bigOpen++;
  }

  if (openSlots > 0 && deployed < DEPLOYED_CAP_SOL) {
    const candidates: { mint: string; score: number }[] = [];
    for (const mint of tradedThisBatch) {
      if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      const t = tracks.get(mint);
      if (t === undefined) continue;
      if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - t.lastExitSlot < REENTRY_COOLDOWN_SLOTS) continue;
      const score = judgeBig(state, t, slot, loose);
      if (score !== null) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const c of candidates) {
      if (openSlots <= 0 || orders.length >= 14 || deployed >= DEPLOYED_CAP_SOL) break;
      const t = tracks.get(c.mint);
      if (t === undefined) continue;
      const isBig = bigOpen < BIG_SLOTS;
      const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
      const sizeSol = isBig
        ? Math.min(capSol, FIRST_BUY_CAP_SOL, DEPLOYED_CAP_SOL - deployed)
        : Math.min(capSol, SMALL_BUY_SOL);
      if (sizeSol < MIN_BUY_SOL || sizeSol > freeCashSol - 0.01) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      t.entries++;
      t.adds = 0;
      t.tier = isBig ? 'big' : 'small';
      t.lastBuySlot = slot;
      t.entrySlot = slot;
      t.peakRatio = 0;
      deployed += sizeSol;
      openSlots--;
      if (isBig) bigOpen++;
    }
  }

  // ---- small-tier filler for the distinct-coin guardrail ----
  const elapsed = slot - firstBatchSlot;
  if (openSlots > 0 && boughtMints.size < 24 && elapsed > 1200) {
    const candidates: { mint: string; score: number }[] = [];
    for (const mint of tradedThisBatch) {
      if (state.positions.has(mint) || pendingSide(state, mint, 'buy')) continue;
      if (orders.some((o) => o.mint === mint)) continue;
      const t = tracks.get(mint);
      if (t === undefined) continue;
      const score = judgeSmall(state, t, slot);
      if (score !== null) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (openSlots <= 0 || orders.length >= 14) break;
      const t = tracks.get(c.mint);
      if (t === undefined) continue;
      const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
      const sizeSol = Math.min(capSol, SMALL_BUY_SOL);
      if (sizeSol < MIN_BUY_SOL || sizeSol > freeCashSol - 0.01) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      t.entries++;
      t.adds = 0;
      t.tier = 'small';
      t.lastBuySlot = slot;
      t.entrySlot = slot;
      t.peakRatio = 0;
      openSlots--;
    }
  }

  return orders;
}

await runBot({ onBatch });
// end of entry
// patience first, size second, exits always
