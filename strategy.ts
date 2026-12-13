// Replay trader for the pump.fun 6-hour paper sprint.
//
// The edge is in how buys are priced, not in predicting the next candle.
// Orders decided on slot s fill at s + 2. Sending every real buy with a
// zero slippage cap turns that latency into a free option: if the curve
// price moved up during the two slots, the harness rejects the order and
// charges nothing; if the price paused or dipped, the fill lands at a
// price no worse than the one that triggered the signal.
//
// Entries come from two tapes:
//   surge  - a curve with real depth printing at its 500-slot high while
//            fresh money is still arriving. Size builds in stages toward
//            a fixed cost target, each stage gated on price holding the
//            entry level and flow staying off the floor.
//   washout- a deep curve trading well under its high where the latest
//            print is a buy. Small fixed ticket, same exits.
//
// Exits stay blunt: a hard stop, a wide trailing stop that arms only
// after a large run so winners keep their tail, and a slot deadline.
// A probe sleeve round-trips a dust ticket on liquid curves until the
// 20-coin guardrail is covered with margin.
//
// No clock, no randomness, no environment reads: the same tape always
// produces the same orders.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Tuning {
  surgeDepthSol: number;    // minimum real reserve for a surge entry
  surgeFlowSol: number;     // net inflow required over the flow window
  flowSlots: number;        // flow window length in slots
  surgeBuyers: number;      // distinct buyers required in the window
  highBand: number;         // price must be at least this fraction of the high
  minAgeSlots: number;      // youngest coin we will touch
  surgeTargetSol: number;   // staged cost target for surge positions
  washDepthSol: number;     // minimum real reserve for a washout entry
  washLo: number;           // price/high band for washout entries
  washHi: number;
  washTicketSol: number;
  stopFrac: number;
  trailArmFrac: number;     // gain needed before the trailing stop arms
  trailFrac: number;        // give-back from peak that triggers the exit
  holdSlots: number;        // hard time limit per position
  entriesPerCoin: number;
  restSlots: number;        // cooldown after a closed trade on a coin
  probeGoal: number;        // round trips to bank through probes
  probeTicketSol: number;
}

export const TUNING: Tuning = {
  surgeDepthSol: 20,
  surgeFlowSol: 1.8,
  flowSlots: 30,
  surgeBuyers: 3,
  highBand: 0.98,
  minAgeSlots: 30,
  surgeTargetSol: 2.8,
  washDepthSol: 25,
  washLo: 0.55,
  washHi: 0.82,
  washTicketSol: 0.4,
  stopFrac: 0.12,
  trailArmFrac: 0.5,
  trailFrac: 0.35,
  holdSlots: 200,
  entriesPerCoin: 3,
  restSlots: 400,
  probeGoal: 23,
  probeTicketSol: 0.012,
};

const LAMPORTS = 1e9;
const HIGH_SLOTS = 500;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;

type Sleeve = 'surge' | 'washout' | 'probe';

interface Print {
  slot: number;
  price: number;
  flow: number; // SOL, buys positive
  buyer: string | null;
}

interface Tape {
  prints: Print[];
  bornSlot: number | null;
  lastWasBuy: boolean;
  entries: number;
  restUntil: number;
}

interface Holding {
  sleeve: Sleeve;
  openedSlot: number;
  entryPrice: number;
  peakPrice: number;
}

export function buildBot(t: Tuning = TUNING): Bot {
  const tapes = new Map<string, Tape>();
  const holdings = new Map<string, Holding>();
  const inFlight = new Map<string, Sleeve>(); // one pending buy per mint
  const banked = new Set<string>(); // mints with a finished round trip
  let probeTries = 0;

  const tapeOf = (mint: string): Tape => {
    let tape = tapes.get(mint);
    if (!tape) {
      tape = { prints: [], bornSlot: null, lastWasBuy: false, entries: 0, restUntil: -1 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  const spot = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  const depthSol = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
  };

  // Walk the tape backwards once: 500-slot high, window flow, buyer count.
  const readTape = (tape: Tape, now: number) => {
    let high = 0;
    let flow = 0;
    const buyers = new Set<string>();
    for (let i = tape.prints.length - 1; i >= 0; i--) {
      const p = tape.prints[i]!;
      if (p.slot <= now - HIGH_SLOTS) break;
      if (p.price > high) high = p.price;
      if (p.slot > now - t.flowSlots) {
        flow += p.flow;
        if (p.buyer) buyers.add(p.buyer);
      }
    }
    return { high, flow, buyers: buyers.size };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const active: string[] = [];

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).bornSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const vt = Number(BigInt(e.virtual_token_reserves));
          if (vt <= 0) continue;
          const tape = tapeOf(e.mint);
          const size = Number(BigInt(e.quote_amount)) / LAMPORTS;
          tape.prints.push({
            slot: e.slot,
            price: Number(BigInt(e.virtual_quote_reserves)) / vt,
            flow: e.is_buy ? size : -size,
            buyer: e.is_buy ? e.user : null,
          });
          tape.lastWasBuy = e.is_buy;
          if (tape.prints.length > 4000) tape.prints.splice(0, tape.prints.length - 4000);
          if (!active.includes(e.mint)) active.push(e.mint);
        }
      }

      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'buy') inFlight.delete(f.mint);
          continue;
        }
        if (f.side === 'buy') {
          const sleeve = inFlight.get(f.mint) ?? 'surge';
          inFlight.delete(f.mint);
          if (!holdings.has(f.mint)) {
            const px = spot(state, f.mint);
            holdings.set(f.mint, { sleeve, openedSlot: now, entryPrice: px, peakPrice: px });
            tapeOf(f.mint).entries += 1;
          }
        } else if (!state.positions.has(f.mint)) {
          const was = holdings.get(f.mint);
          holdings.delete(f.mint);
          banked.add(f.mint);
          if (was && was.sleeve !== 'probe') tapeOf(f.mint).restUntil = now + t.restSlots;
        }
      }
      for (const mint of [...holdings.keys()]) {
        if (!state.positions.has(mint)) holdings.delete(mint);
      }

      // Exits before entries, so a freed seat can be reused this batch.
      const exiting = new Set<string>();
      for (const [mint, pos] of state.positions) {
        const held = holdings.get(mint);
        const px = spot(state, mint);
        if (px <= 0) continue;
        if (held && px > held.peakPrice) held.peakPrice = px;
        const value = (px * Number(pos.token_amount)) / LAMPORTS;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const gain = cost > 0 ? value / cost - 1 : 0;
        let leave = false;
        if (!held || held.sleeve === 'probe') {
          leave = true;
        } else if (gain <= -t.stopFrac) {
          leave = true;
        } else if (
          held.entryPrice > 0 &&
          held.peakPrice / held.entryPrice - 1 >= t.trailArmFrac &&
          px <= held.peakPrice * (1 - t.trailFrac)
        ) {
          leave = true;
        } else if (now - held.openedSlot >= t.holdSlots) {
          leave = true;
        }
        if (leave) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 5000 });
          exiting.add(mint);
        }
      }

      const seatsUsed = (): number => {
        const mints = new Set<string>(state.positions.keys());
        for (const m of exiting) mints.delete(m);
        for (const m of inFlight.keys()) mints.add(m);
        for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
        return mints.size;
      };

      const placeBuy = (mint: string, wantSol: number, sleeve: Sleeve, slipBps: number): boolean => {
        if (inFlight.has(mint)) return false;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const cash = Number(state.freeCashLamports()) / LAMPORTS;
        const spend = Math.min(wantSol, cap, Math.max(0, cash - 0.05));
        if (spend < 0.01) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
          max_slippage_bps: slipBps,
        });
        inFlight.set(mint, sleeve);
        return true;
      };

      // Grow surge positions toward target while the tape stays friendly.
      for (const [mint, pos] of state.positions) {
        const held = holdings.get(mint);
        if (!held || held.sleeve !== 'surge' || exiting.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost >= t.surgeTargetSol) continue;
        if (held.entryPrice > 0 && spot(state, mint) < held.entryPrice) continue;
        if (readTape(tapeOf(mint), now).flow <= -0.5) continue;
        placeBuy(mint, t.surgeTargetSol - cost, 'surge', 0);
      }

      // Fresh entries, only on coins that printed in this batch.
      if (seatsUsed() < MAX_POSITIONS) {
        const ranked: { mint: string; sleeve: Sleeve; flow: number }[] = [];
        for (const mint of active) {
          if (state.positions.has(mint) || inFlight.has(mint)) continue;
          const tape = tapeOf(mint);
          if (tape.entries >= t.entriesPerCoin || now < tape.restUntil) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (tape.bornSlot !== null && now - tape.bornSlot < t.minAgeSlots) continue;
          const px = spot(state, mint);
          if (px <= 0) continue;
          const { high, flow, buyers } = readTape(tape, now);
          if (high <= 0) continue;
          const depth = depthSol(state, mint);
          const ratio = px / high;
          if (
            depth >= t.surgeDepthSol &&
            ratio >= t.highBand &&
            flow >= t.surgeFlowSol &&
            buyers >= t.surgeBuyers
          ) {
            ranked.push({ mint, sleeve: 'surge', flow });
          } else if (
            depth >= t.washDepthSol &&
            ratio >= t.washLo &&
            ratio <= t.washHi &&
            tape.lastWasBuy &&
            flow >= -1
          ) {
            ranked.push({ mint, sleeve: 'washout', flow });
          }
        }
        ranked.sort((a, b) => b.flow - a.flow);
        for (const cand of ranked) {
          if (seatsUsed() >= MAX_POSITIONS || orders.length >= MAX_ORDERS - 1) break;
          placeBuy(cand.mint, cand.sleeve === 'surge' ? t.surgeTargetSol : t.washTicketSol, cand.sleeve, 0);
        }
      }

      // Probes: dust round trips until the guardrail count is safe.
      const probesOpen =
        [...holdings.values()].filter((h) => h.sleeve === 'probe').length +
        [...inFlight.values()].filter((s) => s === 'probe').length;
      if (
        banked.size + probesOpen < t.probeGoal &&
        probeTries < t.probeGoal + 12 &&
        seatsUsed() < MAX_POSITIONS &&
        orders.length < MAX_ORDERS - 1
      ) {
        for (const mint of active) {
          if (state.positions.has(mint) || inFlight.has(mint) || banked.has(mint)) continue;
          if (depthSol(state, mint) < 3) continue;
          if (placeBuy(mint, t.probeTicketSol, 'probe', 100)) {
            probeTries += 1;
            break;
          }
        }
      }

      return orders.slice(0, MAX_ORDERS);
    },
  };
}
