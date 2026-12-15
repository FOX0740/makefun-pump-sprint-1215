// Pump.fun 6H Paper Sprint — original paper-trading strategy bot.
//
// Idea in one line: only ride coins that already proved demand (real SOL in
// the curve, many distinct buyers, buy flow dominating sell flow, price
// trending up but not yet parabolic), size modestly against the 1%-of-reserve
// order cap, and leave quickly on take-profit / stop-loss / trailing
// give-back / time / flow-collapse. One shot per coin, at most five open
// positions, deterministic: no clock, no randomness, insertion-ordered maps.
//
// Guardrail awareness: the competition wants a >=0.01 SOL round trip on at
// least 20 coins with <=50% drawdown. Stakes are always >=0.02 SOL, exits
// recycle slots fast, and if completed round trips fall behind the pace a
// 6-hour window needs, entry filters loosen progressively (never below a
// basic liquidity + net-buy-flow floor).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL); // 1e9 lamports, as a float for ratios
const WINDOW_SLOTS = 54_000; // ~6h at ~0.4s/slot; only used for pacing

// ---- entry filters (strict tier; loosened by urgency, see below) ----
const MIN_RESERVE_SOL = 1.5; // real SOL already in the curve
const MAX_RESERVE_SOL = 90; // past this the easy multiple is usually gone
const MIN_TRADES = 12;
const MIN_BUYERS = 8;
const MIN_FLOW_RATIO = 1.6; // recent buy SOL / recent sell SOL
const MIN_MOMENTUM = 0.15; // price gain vs ~a few minutes ago
const MAX_MOMENTUM = 2.5; // already up >250% recently: too late to chase
const MAX_FROM_FIRST = 6; // price vs first seen price
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 9_000; // ~1h: stale curves rarely restart cleanly
const MAX_WHALE_SHARE = 0.45; // biggest recent buy / recent buy volume
const MAX_PULLBACK = 0.18; // price may sit at most 18% under its recent peak

// ---- sizing / exits ----
const BASE_STAKE_SOL = 0.1;
const MAX_STAKE_SOL = 0.3;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 round-trip floor
const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 2_500; // exits must fill; price protection is secondary
const TAKE_PROFIT = 0.85; // winners are rare and carry the book: let them run
const STOP_LOSS = -0.2;
const TRAIL_ARM = 0.3; // trailing exit arms once peak PnL reaches +30%
const TRAIL_KEEP = 0.6; // ...and fires when PnL falls to 60% of that peak
const SOFT_TIME_SLOTS = 2_400; // ~16 min: leave if it has not worked
const SOFT_TIME_MIN_PNL = 0.08;
const HARD_TIME_SLOTS = 6_000; // ~40 min: leave regardless, recycle the slot

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  firstPrice: number;
  peakPrice: number;
  trades: number;
  buyers: Set<string>;
  recent: RecentTrade[]; // last ~40 trades, oldest first
  samples: { slot: number; price: number }[]; // sparse price history
  lastSlot: number;
  attempted: boolean; // one shot per coin
}

interface OpenTrade {
  entrySlot: number;
  entryReserveSol: number;
  peakPnl: number;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const open = new Map<string, OpenTrade>();
const buyPending = new Set<string>();
const roundTripMints = new Set<string>();
const boughtMints = new Set<string>();
let firstSlot: number | null = null;
let batchCount = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated SOL received selling `tokens` into the curve, before tx fee. */
function markValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t); // constant-product output
  return (gross * 0.9875) / SOL; // ~1.25% protocol+creator fee haircut
}

function trackEvents(batch: Batch): string[] {
  const touched: string[] = [];
  for (const e of batch.events) {
    let coin = coins.get(e.mint);
    if (coin === undefined) {
      coin = {
        createdSlot: null,
        firstPrice: 0,
        peakPrice: 0,
        trades: 0,
        buyers: new Set(),
        recent: [],
        samples: [],
        lastSlot: e.slot,
        attempted: false,
      };
      coins.set(e.mint, coin);
    }
    coin.lastSlot = e.slot;
    if (e.event === 'CreateEvent') {
      coin.createdSlot = e.slot;
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0 && coin.firstPrice === 0) coin.firstPrice = p;
    } else if (e.event === 'TradeEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      coin.trades += 1;
      if (p > 0) {
        if (coin.firstPrice === 0) coin.firstPrice = p;
        if (p > coin.peakPrice) coin.peakPrice = p;
        const last = coin.samples[coin.samples.length - 1];
        if (last === undefined || e.slot - last.slot >= 25) {
          coin.samples.push({ slot: e.slot, price: p });
          if (coin.samples.length > 240) coin.samples.splice(0, coin.samples.length - 240);
        }
      }
      if (e.is_buy) coin.buyers.add(e.user);
      coin.recent.push({
        slot: e.slot,
        isBuy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
      });
      if (coin.recent.length > 40) coin.recent.splice(0, coin.recent.length - 40);
      touched.push(e.mint);
    }
  }
  return touched;
}

function trackFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      buyPending.delete(f.mint);
      if (f.status === 'filled' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        boughtMints.add(f.mint);
        if (!open.has(f.mint)) {
          open.set(f.mint, {
            entrySlot: f.slot,
            entryReserveSol: 0,
            peakPnl: 0,
            sellPending: false,
          });
        }
      }
    } else {
      const trade = open.get(f.mint);
      if (f.status === 'filled') {
        if (boughtMints.has(f.mint)) roundTripMints.add(f.mint);
        open.delete(f.mint);
      } else if (trade !== undefined) {
        trade.sellPending = false; // rejected/failed: may retry next batch
      }
    }
  }
}

/** 0 = strict filters, 1 = fully loosened. Rises when round trips lag pace. */
function urgency(slot: number): number {
  if (firstSlot === null) return 0;
  const elapsed = Math.min(1, Math.max(0, (slot - firstSlot) / WINDOW_SLOTS));
  const done = roundTripMints.size + open.size;
  const target = 30 * elapsed; // aim to finish comfortably past 20
  if (done >= target) return 0;
  return Math.min(1, (target - done) / 12);
}

interface Candidate {
  mint: string;
  score: number;
  stakeSol: number;
}

function evaluate(state: BotState, mint: string, slot: number, urg: number): Candidate | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (coin === undefined || curve === undefined || curve.complete) return null;
  if (coin.attempted || open.has(mint) || buyPending.has(mint)) return null;
  if (coin.createdSlot === null) return null;

  const age = slot - coin.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;

  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  const minReserve = MIN_RESERVE_SOL * (1 - 0.45 * urg);
  if (reserveSol < minReserve || reserveSol > MAX_RESERVE_SOL) return null;
  if (coin.trades < MIN_TRADES - Math.floor(5 * urg)) return null;
  if (coin.buyers.size < MIN_BUYERS - Math.floor(3 * urg)) return null;

  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || coin.firstPrice <= 0) return null;
  if (price / coin.firstPrice > MAX_FROM_FIRST) return null;
  if (coin.peakPrice > 0 && price < coin.peakPrice * (1 - MAX_PULLBACK - 0.07 * urg)) return null;

  // Recent flow: last 25 trades.
  const recent = coin.recent.slice(-25);
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let biggestBuy = 0;
  const recentBuyers = new Set<string>();
  for (const t of recent) {
    if (t.isBuy) {
      buyVol += t.sol;
      buys += 1;
      if (t.sol > biggestBuy) biggestBuy = t.sol;
      recentBuyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  if (buys < 7 || buyVol <= 0) return null;
  const flowRatio = buyVol / Math.max(sellVol, 0.01);
  if (flowRatio < MIN_FLOW_RATIO - 0.45 * urg) return null;
  if (biggestBuy / buyVol > MAX_WHALE_SHARE + 0.1 * urg) return null;
  if (recentBuyers.size < 5) return null;

  // Momentum vs the sample closest to ~450 slots ago (at least 150 back).
  let base: number | null = null;
  for (const s of coin.samples) {
    if (slot - s.slot >= 150) base = s.price;
    if (slot - s.slot <= 450) break;
  }
  if (base === null || base <= 0) return null;
  const momentum = price / base - 1;
  if (momentum < MIN_MOMENTUM - 0.1 * urg || momentum > MAX_MOMENTUM) return null;

  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  if (capSol < MIN_STAKE_SOL) return null;

  // Score: momentum and flow dominate; breadth and a mid-size reserve help.
  const reserveFit = 1 - Math.min(1, Math.abs(Math.log10(Math.max(reserveSol, 0.1)) - 1) / 1.2);
  const score =
    Math.min(momentum, 1.2) * 2.2 +
    Math.min(flowRatio, 6) * 0.35 +
    Math.min(recentBuyers.size, 20) * 0.06 +
    reserveFit * 0.8 +
    Math.min(buyVol, 5) * 0.12;

  const stakeSol = Math.min(
    capSol,
    MAX_STAKE_SOL,
    BASE_STAKE_SOL + Math.max(0, score - 1.6) * 0.07,
  );
  if (stakeSol < MIN_STAKE_SOL) return null;
  return { mint, score, stakeSol };
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of open) {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (holding === undefined || holding.token_amount === 0n) continue;
    if (curve === undefined || curve.complete || trade.sellPending) continue;
    if (trade.entryReserveSol === 0) {
      trade.entryReserveSol = Number(curve.real_quote_reserves) / SOL;
    }
    const costSol = Number(holding.cost_lamports) / SOL;
    if (costSol <= 0) continue;
    const pnl = markValueSol(state, mint, holding.token_amount) / costSol - 1;
    if (pnl > trade.peakPnl) trade.peakPnl = pnl;
    const age = slot - trade.entrySlot;

    const coin = coins.get(mint);
    let flowCollapse = false;
    if (coin !== undefined && age > 150) {
      const recent = coin.recent.slice(-15);
      let b = 0;
      let s = 0;
      for (const t of recent) {
        if (t.isBuy) b += t.sol;
        else s += t.sol;
      }
      flowCollapse = s > 2.2 * Math.max(b, 0.01) && pnl < 0.15;
    }
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    const drain =
      trade.entryReserveSol > 0 &&
      reserveSol < trade.entryReserveSol * 0.65 &&
      pnl < 0;

    const shouldExit =
      pnl >= TAKE_PROFIT ||
      pnl <= STOP_LOSS ||
      (trade.peakPnl >= TRAIL_ARM && pnl <= trade.peakPnl * TRAIL_KEEP) ||
      (age >= SOFT_TIME_SLOTS && pnl < SOFT_TIME_MIN_PNL) ||
      age >= HARD_TIME_SLOTS ||
      flowCollapse ||
      drain;
    if (shouldExit) {
      trade.sellPending = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function prune(slot: number): void {
  if (batchCount % 500 !== 0) return;
  for (const [mint, coin] of coins) {
    if (open.has(mint) || buyPending.has(mint)) continue;
    if (slot - coin.lastSlot > 12_000) coins.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    batchCount += 1;
    if (firstSlot === null) firstSlot = batch.slot;
    trackFills(batch);
    const touched = trackEvents(batch);
    prune(batch.slot);

    const orders: OrderInput[] = exitOrders(state, batch.slot);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (orders.length >= maxOrders) return orders.slice(0, maxOrders);

    // Late in the window, stop opening new risk unless the round-trip
    // guardrail is still unmet.
    const elapsed = (batch.slot - firstSlot) / WINDOW_SLOTS;
    if (elapsed > 0.88 && roundTripMints.size + open.size >= 22) return orders;

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided this batch do not free a slot until they fill.
    if (slotsFree <= 0) return orders;

    const urg = urgency(batch.slot);
    const seen = new Set<string>();
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (seen.has(mint)) continue;
      seen.add(mint);
      const c = evaluate(state, mint, batch.slot, urg);
      if (c !== null) candidates.push(c);
    }
    candidates.sort((a, b) =>
      b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );

    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;
    for (const c of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      if (freeSol < c.stakeSol + txSol) continue;
      const coin = coins.get(c.mint);
      if (coin !== undefined) coin.attempted = true;
      buyPending.add(c.mint);
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.stakeSol * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      freeSol -= c.stakeSol + txSol;
      slotsFree -= 1;
    }
    return orders;
  },
});
