// Fast-curve breadth scalper for pump.fun bonding curves.
//
// What the dev window taught draft 1 (it churned hundreds of coins, paid
// over 1 SOL in curve fees, and finished well under cash): on these curves
// the median coin dies, slow grinds die almost always, and the coins that
// pay are the ones that move *fast* shortly after creation with buyers
// overwhelming sellers. So this version is picky and quick:
//
//  - Strong sleeve: a young curve (minutes old, not hours) whose price is
//    up at least ~60% over roughly the last 120 slots, with real SOL
//    already in the curve and buy volume dominating sell volume. Stake is
//    the harness size cap (1% of real reserve), so position size scales
//    with proven liquidity and a single rug costs a fraction of a SOL.
//    Exit at +30%, or -40%, or on a trailing giveback, or when it goes
//    stale: winners on pump.fun peak and dump fast, so banking +30%
//    beats riding for graduation.
//  - Breadth sleeve: smaller stakes in moderately strong movers. This
//    keeps turnover across many distinct mints (the guardrail asks for
//    round trips on at least 20 coins in a 6-hour final window, where
//    strong signals alone may be too rare) without letting mediocre
//    coins crowd out strong ones. If distinct round trips fall behind
//    the pace a 6-hour window needs, the breadth bar lowers in steps.
//
// Deterministic: decisions depend only on batch contents and slot
// numbers. No clock, no environment, no Math.random.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

type Tier = 'strong' | 'breadth';

interface TierParams {
  minMomentum: number;
  maxMomentum: number;
  maxBuyers: number;
  minRealSol: number;
  maxAgeSlots: number;
  maxTrades: number;
  minBuyers: number;
  buySellRatio: number;
  maxStakeSol: number;
  takeProfit: number;
  stopLoss: number;
  timeStopSlots: number;
}

const STRONG: TierParams = {
  minMomentum: 0.6,
  maxMomentum: 3,
  maxBuyers: 30,
  minRealSol: 6,
  maxAgeSlots: 600,
  maxTrades: 40,
  minBuyers: 2,
  buySellRatio: 2,
  maxStakeSol: 0.55,
  takeProfit: 0.3,
  stopLoss: -0.4,
  timeStopSlots: 3000,
};

const BREADTH: TierParams = {
  minMomentum: 0.3,
  maxMomentum: 3,
  maxBuyers: 40,
  minRealSol: 5,
  maxAgeSlots: 900,
  maxTrades: 60,
  minBuyers: 3,
  buySellRatio: 2,
  maxStakeSol: 0.03,
  takeProfit: 0.18,
  stopLoss: -0.2,
  timeStopSlots: 1200,
};

// Last-resort breadth bar, used only when distinct round trips are far
// behind the pace the guardrail needs.
const BREADTH_LATE: TierParams = {
  ...BREADTH,
  minMomentum: 0.05,
  minRealSol: 2.5,
  maxAgeSlots: 3000,
  maxStakeSol: 0.025,
  takeProfit: 0.15,
  stopLoss: -0.18,
};

const MAX_REAL_SOL = 60; // past this, graduation is near and upside is capped
const MOMENTUM_SLOTS = 120;
const MIN_STAKE_SOL = 0.02;
const TRAIL_ARM = 0.4;
const TRAIL_GIVEBACK = 0.2;
const STALE_SLOTS = 2500;
const COOLDOWN_SLOTS = 600;
const BUY_SLIPPAGE_BPS = 1500; // fast curves move during the 2-slot latency
const SELL_SLIPPAGE_BPS = 2500; // exits should fill even into a dump
const CASH_RESERVE_SOL = 2;

interface MintInfo {
  createdSlot: number | null;
  trades: number;
  buyers: Set<string>;
  samples: { slot: number; price: number }[];
  buySolWindow: number;
  sellSolWindow: number;
  windowStartSlot: number;
  lastTradeSlot: number;
  entries: number;
  lastExitSlot: number;
}

interface HeldInfo {
  entrySlot: number;
  tier: Tier;
  peakValueRatio: number;
  sellPending: boolean;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, HeldInfo>();
const pendingBuyTier = new Map<string, Tier>();
const roundTripped = new Set<string>();
let firstSlot = -1;
let startCashSol = 0;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (!m) {
    m = {
      createdSlot: null,
      trades: 0,
      buyers: new Set(),
      samples: [],
      buySolWindow: 0,
      sellSolWindow: 0,
      windowStartSlot: 0,
      lastTradeSlot: -1,
      entries: 0,
      lastExitSlot: -1_000_000,
    };
    mints.set(mint, m);
  }
  return m;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number((vQuote * 1_000_000n) / vToken);
}

/** Estimated SOL received selling `tokens` into the curve, after curve fees. */
function sellValueSol(tokens: bigint, vQuote: bigint, vToken: bigint, feeBps: number): number {
  if (tokens <= 0n || vToken <= 0n) return 0;
  const gross = (vQuote * tokens) / (vToken + tokens);
  return (Number(gross) / SOL) * (1 - feeBps / 10000);
}

await runBot({
  onHello(state) {
    startCashSol = Number(state.cash) / SOL;
  },
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const elapsed = slot - firstSlot;
    const feeBps =
      state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;

    const tradedThisBatch = new Set<string>();
    for (const e of batch.events) {
      tradedThisBatch.add(e.mint);
      const m = info(e.mint);
      if (e.event === 'CreateEvent') {
        m.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        m.trades += 1;
        m.lastTradeSlot = e.slot;
        if (slot - m.windowStartSlot > MOMENTUM_SLOTS) {
          m.windowStartSlot = slot;
          m.buySolWindow = 0;
          m.sellSolWindow = 0;
        }
        const amt = Number(BigInt(e.quote_amount)) / SOL;
        if (e.is_buy) {
          m.buySolWindow += amt;
          if (m.buyers.size < 96) m.buyers.add(e.user);
        } else {
          m.sellSolWindow += amt;
        }
        const curve = state.curves.get(e.mint);
        if (curve && curve.real_quote_reserves > 500_000_000n) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          const last = m.samples[m.samples.length - 1];
          if (!last || slot - last.slot >= 10) m.samples.push({ slot, price: p });
          while (m.samples.length > 80) m.samples.shift();
        }
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        const tier = pendingBuyTier.get(f.mint) ?? 'breadth';
        pendingBuyTier.delete(f.mint);
        if (f.status === 'filled') {
          held.set(f.mint, { entrySlot: slot, tier, peakValueRatio: 1, sellPending: false });
          info(f.mint).entries += 1;
        }
      } else {
        const h = held.get(f.mint);
        if (h) h.sellPending = false;
        if (f.status === 'filled') {
          roundTripped.add(f.mint);
          info(f.mint).lastExitSlot = slot;
          if (!state.positions.has(f.mint)) held.delete(f.mint);
        }
      }
    }

    const orders: OrderInput[] = [];
    const maxOrders = Math.min(state.hello.caps.max_orders_per_batch, 10);

    // ---- exits first ---------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h =
        held.get(mint) ??
        ({ entrySlot: slot, tier: 'breadth', peakValueRatio: 1, sellPending: false } as HeldInfo);
      held.set(mint, h);
      if (h.sellPending) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const value = sellValueSol(
        pos.token_amount,
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        feeBps,
      );
      const ratio = value / costSol;
      if (ratio > h.peakValueRatio) h.peakValueRatio = ratio;
      const gain = ratio - 1;
      const p = h.tier === 'strong' ? STRONG : BREADTH;
      const shouldSell =
        gain >= p.takeProfit ||
        gain <= p.stopLoss ||
        (h.peakValueRatio - 1 >= TRAIL_ARM && ratio <= h.peakValueRatio * (1 - TRAIL_GIVEBACK)) ||
        (slot - h.entrySlot >= p.timeStopSlots && gain < 0.05) ||
        slot - info(mint).lastTradeSlot > STALE_SLOTS;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.sellPending = true;
      }
    }

    // ---- entries --------------------------------------------------------
    // Pace check for the distinct-mints guardrail: a 6-hour window is
    // roughly 100k slots, so aim for ~24 distinct round trips by ~85k.
    const paceBehind = elapsed > 20000 && roundTripped.size < elapsed / 4500;
    const paceFarBehind =
      (elapsed > 45000 && roundTripped.size < 14) ||
      (elapsed > 70000 && roundTripped.size < 20);
    const breadth = paceFarBehind ? BREADTH_LATE : BREADTH;

    const cashSol = Number(state.freeCashLamports()) / SOL;
    const brake = startCashSol > 0 && cashSol < startCashSol * 0.88 ? 0.5 : 1;

    let committed = state.committedPositionCount();
    const candidates: { mint: string; tier: Tier; score: number; stake: bigint }[] = [];
    for (const mint of tradedThisBatch) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (state.positions.has(mint) || pendingBuyTier.has(mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol > MAX_REAL_SOL) continue;
      const m = mints.get(mint);
      if (!m || m.trades < 3 || m.entries >= 2) continue;
      if (slot - m.lastExitSlot < COOLDOWN_SLOTS) continue;
      const age = m.createdSlot === null ? Number.MAX_SAFE_INTEGER : slot - m.createdSlot;

      const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let past: number | null = null;
      for (let i = m.samples.length - 1; i >= 0; i--) {
        if (slot - m.samples[i].slot >= MOMENTUM_SLOTS / 2) {
          past = m.samples[i].price;
          break;
        }
      }
      if (past === null || past <= 0) continue;
      const momentum = nowPrice / past - 1;

      const fits = (p: TierParams): boolean =>
        realSol >= p.minRealSol &&
        age <= p.maxAgeSlots &&
        m.trades <= p.maxTrades &&
        m.buyers.size >= p.minBuyers &&
        m.buyers.size <= p.maxBuyers &&
        momentum >= p.minMomentum &&
        momentum <= p.maxMomentum &&
        m.buySolWindow >= m.sellSolWindow * p.buySellRatio;

      let tier: Tier | null = null;
      if (fits(STRONG)) tier = 'strong';
      else if (fits(breadth)) tier = 'breadth';
      if (tier === null) continue;
      const p = tier === 'strong' ? STRONG : breadth;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const stakeSol = Math.min(p.maxStakeSol * brake, capSol);
      if (stakeSol < MIN_STAKE_SOL) continue;
      const fresh = roundTripped.has(mint) ? 0 : 1;
      const score =
        (tier === 'strong' ? 100 : 0) + fresh * 10 + Math.min(momentum, 1.5) * 4 +
        Math.min(realSol, 30) / 100;
      candidates.push({ mint, tier, score, stake: BigInt(Math.floor(stakeSol * SOL)) });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const reserve = BigInt(Math.floor(CASH_RESERVE_SOL * SOL));
    for (const c of candidates) {
      if (committed >= state.hello.caps.max_open_positions) break;
      if (orders.length >= maxOrders) break;
      // Breadth coins are guardrail insurance, not alpha: they only
      // trade when distinct round trips are behind pace, and never take
      // the last slot a strong signal might need.
      if (c.tier === 'breadth' && !paceBehind) continue;
      if (
        c.tier === 'breadth' &&
        committed >= state.hello.caps.max_open_positions - 1
      ) {
        continue;
      }
      if (free < c.stake + tx || free - c.stake < reserve) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: c.stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingBuyTier.set(c.mint, c.tier);
      free -= c.stake + tx;
      committed += 1;
    }

    if (batch.seq % 2000 === 1999) {
      for (const [mint, m] of mints) {
        if (!state.positions.has(mint) && slot - m.lastTradeSlot > 20000) mints.delete(mint);
      }
    }
    return orders;
  },
});
