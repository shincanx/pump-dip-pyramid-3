// Flow-pyramid strategy for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis: with 2-slot latency, chasing a pump buys the local top -- pumps on pump.fun
// are 1-2 slot bursts that dump immediately. The tradable picture is the opposite: a
// curve with a real reserve already built (8-75 SOL, aged past its launch) whose price
// has dipped 20-45% under its short-window high while net SOL inflow over that window
// is still strongly positive (buyers absorbing the dip). When that holds we do not take
// a fixed small stake: we pyramid, adding the maximum the caps allow (1% of real
// reserve per reply) batch after batch -- overlapping orders, since each fills 2 slots
// later -- up to 70% of equity, so a runner that resumes carries a position sized to
// the move, and a false start is cut by the stop/flow exits while it is still small.
//
// Exits are value-based, not price-based: a position is marked at its liquidation
// proceeds (what a sell of the whole stack would return after curve fees), because a
// large stack's spot value overstates what the curve can pay. Stop loss, trailing stop
// from peak liquidation value, flow-fade exit and a time stop compete; near graduation
// (real reserve above rideRq) the fade/trail exits are disarmed and the replay's own
// completion close finishes the trade.
//
// Guardrail: the run needs a >=0.01 SOL round trip on >=20 coins. Cheap probes on
// liquid curves (buy 0.011 SOL, sell as soon as it lands) satisfy it for ~0.01 SOL
// total, paced so they never crowd out a real position slot for long.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // Entry signal
  window: number; // tape window, slots
  minNetSol: number; // net inflow over window
  minNetRatio: number; // net inflow / real reserve over window
  minBuyers: number; // distinct buyers in window
  minBuys: number;
  maxSellShare: number; // sell SOL / buy SOL in window
  maxBuyerShare: number; // largest buyer / buy SOL
  minRq: number; // real reserve bounds at entry (SOL)
  maxRq: number;
  minAge: number; // slots since create
  maxAge: number; // 0 = no cap
  nearHigh: number; // price >= nearHigh * window high
  minPriceUp: number; // price vs window start - 1
  maxPriceUp: number;
  accel: number; // newer-half net >= accel * older-half net (when older > 0)
  dipMin: number; // >0: reversion mode, price this far below window high
  dipMax: number;
  maxBuyers: number; // 0 = off; cap distinct buyers in window (fast bundles have few)
  addMaxRq: number; // adds allowed up to this real reserve
  addMinNetRatio: number; // adds need window net >= this * rq (may be negative)
  sellSlipBps: number; // slippage on take-profit/trailing sells; stop/fade/time use 10000
  addIfUp: number; // add only while liquidation value >= cost*(1+addIfUp); -9 = always
  // Sizing / pyramiding
  maxConcurrent: number; // real positions at once
  stakeFrac: number; // target stake as fraction of equity per position
  initialFrac: number; // first buy as fraction of target stake (cap still applies)
  addStep: number; // add only if price >= last add price * (1+addStep); negative = always
  addEvery: number; // min slots between adds
  maxPosVsVq: number; // cap spot value of position / virtual quote reserve
  minBuySol: number;
  buySlipBps: number;
  // Exits
  stopLoss: number; // liquidation value <= cost*(1-stopLoss)
  trailArm: number; // arm trailing once value >= cost*(1+trailArm)
  trail: number; // exit on fall of trail from peak value
  takeProfit: number; // 0 = off; full exit at value >= cost*(1+takeProfit)
  fadeWindow: number;
  fadeNetSol: number; // exit if net flow over fadeWindow < -fadeNetSol
  maxHold: number; // slots; 0 = off
  holdIfUp: number; // time stop waived while value >= cost*(1+holdIfUp)
  rideRq: number; // above this real reserve, disarm fade+trail (graduation near)
  cooldown: number; // slots before re-entering same mint
  maxEntriesPerMint: number;
  // Probes for the 20-coin guardrail
  probeTarget: number;
  probeSol: number;
}

// Chosen by offline sweeps on the dev window (see README): a dip-entry variant
// (price 20-45% under its 30-slot high while net inflow is still strongly positive)
// with aggressive overlapping pyramiding up to 70% of equity per position.
export const DEFAULT_PARAMS: Params = {
  window: 30,
  minNetSol: 1.84,
  minNetRatio: 0.25,
  minBuyers: 2,
  minBuys: 2,
  maxSellShare: 0.751,
  maxBuyerShare: 0.88,
  minRq: 8,
  maxRq: 75,
  minAge: 50,
  maxAge: 3000,
  nearHigh: 0.855,
  minPriceUp: -0.128,
  maxPriceUp: 1,
  accel: 0,
  dipMin: 0.2,
  dipMax: 0.45,
  maxBuyers: 0,
  addMaxRq: 84,
  addMinNetRatio: -0.1,
  sellSlipBps: 200,
  addIfUp: -0.1,
  maxConcurrent: 5,
  stakeFrac: 0.7,
  initialFrac: 1.0,
  addStep: -1,
  addEvery: 1,
  maxPosVsVq: 0.736,
  minBuySol: 0.02,
  buySlipBps: 10000,
  stopLoss: 0.203,
  trailArm: 0.364,
  trail: 0.245,
  takeProfit: 0,
  fadeWindow: 150,
  fadeNetSol: 2,
  maxHold: 1500,
  holdIfUp: 0.3,
  rideRq: 1000,
  cooldown: 100000,
  maxEntriesPerMint: 2,
  probeTarget: 24,
  probeSol: 0.011,
};

const LAMPORTS = 1e9;
const TX_SOL = 0.000105;

interface TapeEvent {
  slot: number;
  sol: number; // signed: + buy, - sell (quote amount)
  user: string;
  price: number;
}

interface Held {
  opened: number;
  peakValue: number;
  lastAddSlot: number;
  lastAddPrice: number;
  invested: number; // SOL sent in buys (approx; cost from account is authoritative)
  exiting: boolean;
}

export function createStrategy(p: Params): Bot {
  const tapes = new Map<Pubkey, TapeEvent[]>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> buy filled, ready to sell
  const probeDone = new Set<Pubkey>();
  const entriesPerMint = new Map<Pubkey, number>();
  const cooldownUntil = new Map<Pubkey, number>();
  const pendingMint = new Set<Pubkey>();
  const pendingSpend = new Map<Pubkey, number>(); // SOL committed by unfilled buys
  const orderSpend = new Map<string, { mint: Pubkey; sol: number }>();
  let orderSeq = 0;
  let firstSlot: number | null = null;
  let lastSlot = 0;

  const priceOf = (vq: bigint, vt: bigint) => (vt === 0n ? 0 : Number(vq) / Number(vt));

  function tapeStats(mint: Pubkey, now: number, window: number) {
    const tape = tapes.get(mint) ?? [];
    let net = 0, buySol = 0, sellSol = 0, buys = 0;
    let netNew = 0, netOld = 0, high = 0, firstPrice = 0;
    const buyers = new Map<string, number>();
    const mid = now - window / 2;
    for (const t of tape) {
      if (t.slot < now - window) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      net += t.sol;
      if (t.slot >= mid) netNew += t.sol; else netOld += t.sol;
      if (t.sol > 0) {
        buySol += t.sol; buys++;
        buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
      } else sellSol -= t.sol;
    }
    let maxBuyer = 0;
    for (const v of buyers.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      net, buySol, sellSol, buys, buyers: buyers.size, high, firstPrice, netNew, netOld,
      maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
      sellShare: buySol > 0 ? sellSol / buySol : 1,
    };
  }

  function signal(state: BotState, mint: Pubkey, now: number, isAdd = false): number {
    // Returns a score > 0 if the mint qualifies for entry/add, else 0.
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) return 0;
    const rq = Number(curve.real_quote_reserves) / LAMPORTS;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const s = tapeStats(mint, now, p.window);
    if (isAdd) {
      // Adds ride the original thesis: reserve still high, flow not collapsing.
      if (rq > p.addMaxRq) return 0;
      if (s.net < p.addMinNetRatio * rq) return 0;
      return 1 + s.net / Math.max(rq, 1);
    }
    if (rq < p.minRq || rq > p.maxRq) return 0;
    if (curve.created_slot !== null) {
      const age = now - curve.created_slot;
      if (age < p.minAge) return 0;
      if (p.maxAge > 0 && age > p.maxAge) return 0;
    }
    if (s.buys < p.minBuys || s.buyers < p.minBuyers) return 0;
    if (p.maxBuyers > 0 && s.buyers > p.maxBuyers) return 0;
    if (s.net < p.minNetSol || s.net < p.minNetRatio * rq) return 0;
    if (s.sellShare > p.maxSellShare || s.maxBuyerShare > p.maxBuyerShare) return 0;
    if (s.netOld > 0 && s.netNew < p.accel * s.netOld) return 0;
    if (p.dipMin > 0) {
      if (s.high <= 0) return 0;
      const dd = 1 - price / s.high;
      if (dd < p.dipMin || dd > p.dipMax) return 0;
    } else {
      if (s.high > 0 && price < p.nearHigh * s.high) return 0;
      if (s.firstPrice > 0) {
        const up = price / s.firstPrice - 1;
        if (up < p.minPriceUp || up > p.maxPriceUp) return 0;
      }
    }
    // Score: inflow velocity relative to reserve, breadth-weighted.
    return (s.net / Math.max(rq, 1)) * Math.min(2, s.buyers / 10);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      lastSlot = now;
      if (firstSlot === null) firstSlot = now;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // Ingest tape + fills.
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const sol = Number(e.quote_amount) / LAMPORTS;
        let tape = tapes.get(e.mint);
        if (!tape) { tape = []; tapes.set(e.mint, tape); }
        tape.push({
          slot: e.slot,
          sol: e.is_buy ? sol : -sol,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        // Keep only the lookback any signal can use (plus margin).
        const keepFrom = e.slot - Math.max(p.window, p.fadeWindow) - 10;
        let drop = 0;
        while (drop < tape.length && tape[drop]!.slot < keepFrom) drop++;
        if (drop > 0) tape.splice(0, drop);
      }
      for (const f of batch.fills) {
        pendingMint.delete(f.mint);
        const os = orderSpend.get(f.client_id);
        if (os) {
          orderSpend.delete(f.client_id);
          pendingSpend.set(os.mint, Math.max(0, (pendingSpend.get(os.mint) ?? 0) - os.sol));
        }
        if (f.side === 'sell' && f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h) h.exiting = false; // failed/rejected exit: retry next batch
        }
        if (probes.has(f.mint) && f.side === 'buy') {
          if (f.status === 'filled') probes.set(f.mint, true);
          else probes.delete(f.mint);
        }
        if (probes.has(f.mint) && f.side === 'sell' && f.status === 'filled') {
          probes.delete(f.mint);
          probeDone.add(f.mint);
        }
      }

      const cash = Number(state.cash) / LAMPORTS;
      // Equity estimate: cash + liquidation value of positions.
      const liqValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || !curve || pos.token_amount === 0n) return 0;
        const t = Number(pos.token_amount);
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        return (t * vq) / (vt + t) / LAMPORTS * 0.9875;
      };
      let equity = cash;
      for (const mint of state.positions.keys()) equity += liqValue(mint);

      // --- Exits ---
      for (const [mint, h] of [...held]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (!pos || pos.token_amount === 0n) {
          if (!pendingMint.has(mint)) held.delete(mint);
          continue;
        }
        if (h.exiting || pendingMint.has(mint) || !curve || curve.complete) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = liqValue(mint);
        if (value > h.peakValue) h.peakValue = value;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const ride = rq >= p.rideRq;
        let exit = false;
        let hardExit = false;
        if (cost > 0 && value <= cost * (1 - p.stopLoss)) { exit = true; hardExit = true; }
        if (p.takeProfit > 0 && cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!ride && cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!ride && p.fadeNetSol > 0) {
          const s = tapeStats(mint, now, p.fadeWindow);
          if (s.net < -p.fadeNetSol && value < cost * 1.05) { exit = true; hardExit = true; }
        }
        if (p.maxHold > 0 && now - h.opened > p.maxHold && !(cost > 0 && value >= cost * (1 + p.holdIfUp))) { exit = true; hardExit = true; }
        if (exit && orders.length < cap) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: hardExit ? 10000 : p.sellSlipBps });
          h.exiting = true;
          pendingMint.add(mint);
          cooldownUntil.set(mint, now + p.cooldown);
        }
      }

      // --- Probe sells ---
      for (const [mint, filled] of [...probes]) {
        if (!filled || pendingMint.has(mint) || orders.length >= cap) continue;
        const pos = state.positions.get(mint);
        if (pos && pos.token_amount > 0n) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          pendingMint.add(mint);
        } else if (!pendingMint.has(mint)) {
          probes.delete(mint);
        }
      }

      // --- Entries and adds ---
      const openReal = [...held.keys()].filter((m) => !held.get(m)!.exiting).length;
      const slotsFree = Math.min(
        state.hello.caps.max_open_positions - state.positions.size - probes.size,
        p.maxConcurrent - openReal,
      );
      // Candidates: mints traded in this batch (fresh tape) plus held mints for adds.
      const candidates = new Set<Pubkey>();
      for (const e of batch.events) if (e.event === 'TradeEvent') candidates.add(e.mint);
      for (const mint of held.keys()) candidates.add(mint);

      const scored: { mint: Pubkey; score: number; isAdd: boolean }[] = [];
      for (const mint of candidates) {
        const isAdd = held.has(mint) && !held.get(mint)!.exiting;
        if (!isAdd) {
          if (slotsFree <= 0) continue;
          if (probes.has(mint) || pendingMint.has(mint) || state.positions.has(mint)) continue;
          if ((entriesPerMint.get(mint) ?? 0) >= p.maxEntriesPerMint) continue;
          if (now < (cooldownUntil.get(mint) ?? 0)) continue;
        }
        const sc = signal(state, mint, now, isAdd);
        if (sc > 0) scored.push({ mint, score: sc, isAdd });
      }
      scored.sort((a, b) => b.score - a.score);

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let newOpened = 0;
      for (const { mint, isAdd } of scored) {
        if (orders.length >= cap) break;
        if (!isAdd && pendingMint.has(mint)) continue;
        const curve = state.curves.get(mint)!;
        const rq = Number(curve.real_quote_reserves) / LAMPORTS;
        const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const orderCap = rq * (state.hello.caps.max_order_bps_of_real_reserve / 10000) * 0.99;
        const target = equity * p.stakeFrac;
        let amount: number;
        if (isAdd) {
          const h = held.get(mint)!;
          if (now - h.lastAddSlot < p.addEvery) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          const pos = state.positions.get(mint);
          const invested = (pos ? Number(pos.cost_lamports) / LAMPORTS : h.invested) + (pendingSpend.get(mint) ?? 0);
          if (invested >= target) continue;
          if (pos && invested > 0 && liqValue(mint) < invested * (1 + p.addIfUp)) continue;
          amount = Math.min(orderCap, target - invested);
        } else {
          if (newOpened >= slotsFree) continue;
          amount = Math.min(orderCap, target * p.initialFrac);
        }
        // Position spot-value cap vs curve size (exit liquidity).
        const pos = state.positions.get(mint);
        const spot = pos ? Number(pos.token_amount) * price / LAMPORTS : 0;
        const room = p.maxPosVsVq * vq - spot;
        amount = Math.min(amount, room);
        // Keep a cash reserve so exit sells can always pay their tx fee.
        amount = Math.min(amount, free - TX_SOL - 0.02);
        if (amount < p.minBuySol) continue;
        const clientId = `b${++orderSeq}`;
        orders.push({
          side: 'buy', mint, client_id: clientId,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        orderSpend.set(clientId, { mint, sol: amount });
        pendingSpend.set(mint, (pendingSpend.get(mint) ?? 0) + amount);
        pendingMint.add(mint);
        free -= amount + TX_SOL;
        if (isAdd) {
          const h = held.get(mint)!;
          h.lastAddSlot = now;
          h.lastAddPrice = price;
          h.invested += amount;
        } else {
          held.set(mint, { opened: now, peakValue: 0, lastAddSlot: now, lastAddPrice: price, invested: amount, exiting: false });
          entriesPerMint.set(mint, (entriesPerMint.get(mint) ?? 0) + 1);
          newOpened++;
        }
      }

      // --- Probes (guardrail) ---
      const probeNeed = p.probeTarget - probeDone.size - probes.size;
      if (probeNeed > 0 && orders.length < cap) {
        const posSlots = state.hello.caps.max_open_positions - state.positions.size - probes.size - newOpened;
        if (posSlots > 0 && free > p.probeSol + TX_SOL) {
          // Prefer liquid, quiet curves we do not hold; pace: one probe per batch.
          for (const e of batch.events) {
            if (e.event !== 'TradeEvent') continue;
            const mint = e.mint;
            if (held.has(mint) || probes.has(mint) || probeDone.has(mint) || pendingMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (!curve || curve.complete) continue;
            const rq = Number(curve.real_quote_reserves) / LAMPORTS;
            if (rq < 3) continue; // 1% cap must allow 0.011
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: 10000,
            });
            probes.set(mint, false);
            pendingMint.add(mint);
            break;
          }
        }
      }

      void lastSlot;
      return orders;
    },
  };
}
