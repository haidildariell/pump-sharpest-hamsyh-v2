// Pump.fun 6h paper sprint v2 — aggressive sizing + capital recycling.
//
// Recon lesson baked in: the paid ranks deploy hard and recycle — hundreds of
// fills, pyramid adds into winners, tight trailing exits — while a cautious
// small-position bot finishes below holding cash. The harness caps each reply's
// buys on one mint at 1% of its real SOL reserve, so size is built by adding at
// (near) the cap every few slots while momentum persists, not by one big order.
//
// Guards: per-position stop-loss, trailing exit on every position (no position
// without an exit plan), a portfolio drawdown halt that stops new entries, a
// per-mint cost ceiling, and a total-exposure ceiling. Deterministic: no clock,
// no environment, no randomness — decisions depend only on harness batches.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- sizing (the named gap this version attacks) ----
const ADD_INTERVAL_SLOTS = 8; // pyramid cadence while momentum holds
const CAP_FRACTION = 0.98; // spend ~the whole per-reply size cap each add
const MAX_POSITION_FRAC = 0.40; // one mint's cost ceiling vs equity
const MAX_EXPOSURE_FRAC = 0.94; // total position cost ceiling vs equity
const MIN_BUY_SOL = 0.02; // below this, fees eat the trade
const MIN_RESERVE_SOL = 2.5; // curve must have real depth before entry
const MAX_RESERVE_SOL = 76; // late curve: graduation risk, poor recycle value

// ---- exits ----
const STOP_LOSS = 0.82; // sell all below 82% of average cost
const TRAIL_TIGHT = 0.92; // peak gain > 25%: exit 8% off peak
const TRAIL_MID = 0.90; // peak gain > 100%: exit 10% off peak
const TRAIL_WIDE = 0.88; // peak gain > 300%: exit 12% off peak
const STAGNATION_SLOTS = 900; // recycle capital out of dead positions
const REENTRY_COOLDOWN = 30;

// ---- portfolio guard ----
const DD_HALT = 0.62; // equity below 62% of peak: no new entries or adds
const DD_RESUME = 0.76; // resume once equity recovers above 76% of peak

interface MintStats {
  price: number; // lamports per token unit, latest
  samples: { slot: number; price: number }[];
  buyFlow: number; // decayed SOL bought by the crowd
  sellFlow: number; // decayed SOL sold by the crowd
  trades: number; // decayed trade count
  buyers: Map<string, number>; // recent distinct buyers -> last slot
  lastSlot: number;
  createdSlot: number | null;
}

interface HeldMeta {
  entrySlot: number;
  peakPrice: number;
  peakSlot: number;
  lastAddSlot: number;
  lastAddPrice: number;
  dipAdds: number;
  tpLevel: number; // take-profit doublings already harvested
}

const stats = new Map<string, MintStats>();
const held = new Map<string, HeldMeta>();
const cooldownUntil = new Map<string, number>();
const distinctBought = new Set<string>();
let firstSlot: number | null = null;
let peakEquity = 0;
let halted = false;

function decayed(value: number, dtSlots: number, halfLife: number): number {
  if (dtSlots <= 0) return value;
  return value * Math.pow(0.5, dtSlots / halfLife);
}

function priceAgo(s: MintStats, slot: number, ago: number): number | null {
  const target = slot - ago;
  let best: number | null = null;
  for (const p of s.samples) {
    if (p.slot <= target) best = p.price;
    else break;
  }
  return best;
}

function flowRatio(s: MintStats): number {
  const total = s.buyFlow + s.sellFlow;
  return total <= 0 ? 0.5 : s.buyFlow / total;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    // distinct-mint guardrail counts filled round trips, not attempted orders:
    // track it from fills so rejected/failed buys never inflate the count.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') distinctBought.add(f.mint);
    }

    // ---- ingest events into per-mint momentum stats ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!stats.has(e.mint)) {
          stats.set(e.mint, {
            price: 0, samples: [], buyFlow: 0, sellFlow: 0, trades: 0,
            buyers: new Map(), lastSlot: slot, createdSlot: slot,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let s = stats.get(e.mint);
      if (!s) {
        s = {
          price: 0, samples: [], buyFlow: 0, sellFlow: 0, trades: 0,
          buyers: new Map(), lastSlot: slot, createdSlot: null,
        };
        stats.set(e.mint, s);
      }
      const dt = slot - s.lastSlot;
      if (dt > 0) {
        s.buyFlow = decayed(s.buyFlow, dt, 90);
        s.sellFlow = decayed(s.sellFlow, dt, 90);
        s.trades = decayed(s.trades, dt, 90);
        s.lastSlot = slot;
      }
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) s.price = vq / vt;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        s.buyFlow += sol;
        s.buyers.set(e.user, slot);
      } else {
        s.sellFlow += sol;
      }
      s.trades += 1;
      touched.add(e.mint);
    }
    for (const mint of touched) {
      const s = stats.get(mint)!;
      const last = s.samples[s.samples.length - 1];
      if (!last || slot - last.slot >= 5) {
        s.samples.push({ slot, price: s.price });
        if (s.samples.length > 160) s.samples.splice(0, s.samples.length - 160);
      }
      if (s.buyers.size > 400) {
        for (const [u, at] of s.buyers) if (slot - at > 300) s.buyers.delete(u);
      }
    }
    // prune dead mints so memory stays bounded over 6 hours
    if (stats.size > 3500) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.lastSlot > 1500) stats.delete(mint);
      }
    }

    // ---- equity + drawdown guard ----
    let positionValue = 0;
    let positionCost = 0;
    for (const [mint, pos] of state.positions) {
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      let price = s?.price ?? 0;
      if (curve && curve.virtual_token_reserves > 0n) {
        price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      }
      positionValue += (Number(pos.token_amount) * price * 0.97) / SOL;
      positionCost += Number(pos.cost_lamports) / SOL;
      if (s && price > 0) s.price = price;
    }
    const equity = Number(state.cash) / SOL + positionValue;
    if (equity > peakEquity) peakEquity = equity;
    if (!halted && peakEquity > 0 && equity < peakEquity * DD_HALT) halted = true;
    if (halted && equity > peakEquity * DD_RESUME) halted = false;

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeCash = Number(state.freeCashLamports()) / SOL;

    // ---- exits first: every position carries its exit plan ----
    const exiting = new Set<string>();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || s.price <= 0 || curve?.complete) continue;
      let meta = held.get(mint);
      if (!meta) {
        meta = {
          entrySlot: slot, peakPrice: s.price, peakSlot: slot,
          lastAddSlot: slot, lastAddPrice: s.price, dipAdds: 0, tpLevel: 0,
        };
        held.set(mint, meta);
      }
      if (s.price > meta.peakPrice) {
        meta.peakPrice = s.price;
        meta.peakSlot = slot;
      }
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = s.price / avgCost;
      const peakGain = meta.peakPrice / avgCost;
      const offPeak = s.price / meta.peakPrice;
      const trail = peakGain > 4 ? TRAIL_WIDE : peakGain > 2 ? TRAIL_MID : TRAIL_TIGHT;

      let sellFrac = 0;
      if (gain < STOP_LOSS) sellFrac = 1;
      else if (peakGain > 1.25 && offPeak < trail) sellFrac = 1;
      else if (s.sellFlow > s.buyFlow * 1.9 && offPeak < 0.93 && gain < 1.6) sellFrac = 1;
      else if (slot - meta.entrySlot > STAGNATION_SLOTS && gain < 1.08 && slot - meta.peakSlot > 500) sellFrac = 1;
      else if (gain > 2.2 && meta.tpLevel < 1) sellFrac = 0.35;
      else if (gain > 4.4 && meta.tpLevel < 2) sellFrac = 0.35;

      if (sellFrac > 0) {
        const tokens = sellFrac >= 1
          ? pos.token_amount
          : (pos.token_amount * 35n) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2500 });
          if (sellFrac >= 1) {
            exiting.add(mint);
            held.delete(mint);
            cooldownUntil.set(mint, slot + REENTRY_COOLDOWN);
          } else {
            meta.tpLevel += 1;
          }
        }
      }
    }

    if (halted) return orders;

    // ---- pyramid adds into held winners ----
    const latePhase = elapsed > 48_000;
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (exiting.has(mint) || pendingMints.has(mint)) continue;
      const s = stats.get(mint);
      const meta = held.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !meta || !curve || curve.complete || s.price <= 0) continue;
      if (slot - meta.lastAddSlot < ADD_INTERVAL_SLOTS) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= equity * MAX_POSITION_FRAC) continue;
      if (positionCost >= equity * MAX_EXPOSURE_FRAC) break;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol > MAX_RESERVE_SOL) continue;
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = s.price / avgCost;
      const offPeak = s.price / meta.peakPrice;
      const ratio = flowRatio(s);
      const momentumAdd = s.price >= meta.lastAddPrice * 0.97 && ratio > 0.5 && offPeak > 0.9;
      const dipAdd =
        meta.dipAdds < 2 && offPeak > 0.84 && offPeak < 0.94 &&
        ratio > 0.62 && gain > 0.95;
      if (!momentumAdd && !dipAdd) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      let amount = Math.min(capSol * CAP_FRACTION, equity * MAX_POSITION_FRAC - costSol);
      if (dipAdd && !momentumAdd) amount *= 0.5;
      amount = Math.min(amount, freeCash - txSol);
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 1200,
      });
      freeCash -= amount + txSol;
      positionCost += amount;
      meta.lastAddSlot = slot;
      meta.lastAddPrice = s.price;
      if (dipAdd && !momentumAdd) meta.dipAdds += 1;
    }

    // ---- fresh entries: strongest momentum first, recycled cash goes here ----
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() + exiting.size;
    if (slotsFree > 0 && orders.length < maxOrders && positionCost < equity * MAX_EXPOSURE_FRAC) {
      const needDistinct = distinctBought.size < 34;
      const candidates: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const s = stats.get(mint)!;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || s.price <= 0) continue;
        const reserveSol = Number(curve.real_quote_reserves) / SOL;
        if (reserveSol < (needDistinct ? 1.2 : MIN_RESERVE_SOL) || reserveSol > MAX_RESERVE_SOL) continue;
        const pShort = priceAgo(s, slot, 45);
        const pMed = priceAgo(s, slot, 220);
        if (pShort === null || pShort <= 0) continue;
        const retShort = s.price / pShort - 1;
        const retMed = pMed && pMed > 0 ? s.price / pMed - 1 : retShort;
        const ratio = flowRatio(s);
        const crowd = Math.min(s.buyers.size, 60) / 60;
        const score =
          retShort * 3 + Math.min(retMed, 2) * 0.8 + (ratio - 0.5) * 1.2 +
          Math.min(s.buyFlow, 6) * 0.06 + crowd * 0.25 + Math.min(s.trades, 80) * 0.002;
        const bar = needDistinct ? 0.08 : 0.30;
        if (score < bar) continue;
        if (retShort < (needDistinct ? 0.0 : 0.03)) continue;
        if (ratio < 0.54) continue;
        if (s.buyFlow < 0.35) continue;
        if (latePhase && !needDistinct) continue;
        candidates.push({ mint, score });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (positionCost >= equity * MAX_EXPOSURE_FRAC) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const amount = Math.min(capSol * CAP_FRACTION, freeCash - txSol, equity * MAX_POSITION_FRAC);
        if (amount < MIN_BUY_SOL) continue;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 1200,
        });
        freeCash -= amount + txSol;
        positionCost += amount;
        slotsFree -= 1;
        const s = stats.get(c.mint)!;
        held.set(c.mint, {
          entrySlot: slot, peakPrice: s.price, peakSlot: slot,
          lastAddSlot: slot, lastAddPrice: s.price, dipAdds: 0, tpLevel: 0,
        });
      }
    }

    return orders;
  },
});
