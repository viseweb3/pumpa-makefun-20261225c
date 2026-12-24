// SPDX-License-Identifier: MIT
// Pump.fun 6H paper sprint bot (10 SOL paper, ranked by net PnL).
//
// Most new coins die; the ones that run usually show it early. This bot
// only buys a young coin after broad, fast, mostly one-way demand: many
// buys from many different buyers, real SOL in the curve, sell volume
// well behind buy volume, demand still arriving, and a price already up
// from first sight but not yet multiplied. It risks a small slice per
// coin (bigger only for the strongest signatures, always inside the
// harness size cap), never re-enters a coin, and caps total entries so
// the 20-round-trip guardrail is met without spraying the whole window.
// If entries are still short of the guardrail deep into the window, the
// entry signature relaxes step by step rather than finishing
// non-compliant.
//
// Exits are quick because pump moves are fast: bank +25%, cut -8%,
// trail 15% under the peak once up 40%, leave a stall, hard time stop,
// and bail when sellers take over the tape while underwater.
// Deterministic: no clock, no randomness, no network. Paper money only.
import { LAMPORTS_PER_SOL, runBot, type BuyInput, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry signature: broad demand, early, not yet extended.
const MAX_AGE_SLOTS = 2500;
const MIN_BUYS = 15;
const MIN_BUYERS = 10;
const MIN_BUY_VOL = 2 * SOL;
const MAX_SELL_SHARE = 0.8;
const MIN_REAL_QUOTE = 1.5 * SOL;
const MIN_PRICE_RATIO = 1.15;
const MAX_PRICE_RATIO = 2.2;
const RECENT_BUY_SLOTS = 40;

// Sizing: small fixed slices, bigger only for the strongest signatures.
const STAKE_STRONG = 0.18 * SOL;
const STAKE_MID = 0.14 * SOL;
const STAKE_BASE = 0.1 * SOL;
const MIN_STAKE = 0.025 * SOL;
const MAX_ENTRIES = 30;
const GUARDRAIL_COINS = 20;

// Exits.
const TAKE_PROFIT = 1.25;
const STOP_LOSS = 0.92;
const TRAIL_ARM = 1.4;
const TRAIL_DROP = 0.85;
const STALL_SLOTS = 1800;
const STALL_MAX_RATIO = 1.1;
const HARD_TIME_SLOTS = 3600;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 2500;

interface Coin {
  born: number;
  firstPrice: number | null;
  buys: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  lastBuySlot: number;
  done: boolean;
  entrySlot: number | null;
  entryPrice: number | null;
  peakPrice: number | null;
}

const coins = new Map<string, Coin>();
let entries = 0;
let firstSlot: number | null = null;

function curvePrice(state: any, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function stakeFor(coin: Coin): bigint {
  if (coin.buyVol >= 4 * SOL && coin.buyers.size >= 18) return BigInt(Math.round(STAKE_STRONG));
  if (coin.buyVol >= 2.5 * SOL && coin.buyers.size >= 12) return BigInt(Math.round(STAKE_MID));
  return BigInt(Math.round(STAKE_BASE));
}

/** 0 = strict signature; rises late in the window if entries lag the guardrail. */
function relaxLevel(slot: number): number {
  if (firstSlot === null || entries >= GUARDRAIL_COINS + 4) return 0;
  const elapsed = slot - firstSlot;
  if (elapsed > 30000 && entries < GUARDRAIL_COINS) return 2;
  if (elapsed > 18000 && entries < GUARDRAIL_COINS - 6) return 1;
  return 0;
}

function wantsEntry(state: any, mint: string, coin: Coin, price: number | null): boolean {
  if (coin.done || state.positions.has(mint) || entries >= MAX_ENTRIES) return false;
  const relax = relaxLevel(state.slot);
  if (state.slot - coin.born > MAX_AGE_SLOTS * (relax + 1)) return false;
  if (coin.buys < MIN_BUYS - relax * 4 || coin.buyers.size < MIN_BUYERS - relax * 3) return false;
  if (coin.buyVol < MIN_BUY_VOL / (relax + 1)) return false;
  if (coin.sellVol > MAX_SELL_SHARE * coin.buyVol) return false;
  if (state.slot - coin.lastBuySlot > RECENT_BUY_SLOTS * (relax + 1)) return false;
  const curve = state.curves.get(mint);
  if (!curve || curve.complete || Number(curve.real_quote_reserves) < MIN_REAL_QUOTE / (relax + 1)) return false;
  if (!coin.firstPrice || price === null) return false;
  const ratio = price / coin.firstPrice;
  return ratio >= MIN_PRICE_RATIO - relax * 0.05 && ratio <= MAX_PRICE_RATIO + relax * 0.4;
}

function wantsExit(state: any, coin: Coin, price: number | null): boolean {
  if (coin.entryPrice === null || price === null) return false;
  if (coin.peakPrice === null || price > coin.peakPrice) coin.peakPrice = price;
  const ratio = price / coin.entryPrice;
  const held = state.slot - (coin.entrySlot ?? state.slot);
  if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS) return true;
  if (coin.peakPrice >= TRAIL_ARM * coin.entryPrice && price <= TRAIL_DROP * coin.peakPrice) return true;
  if (held >= HARD_TIME_SLOTS) return true;
  if (held >= STALL_SLOTS && ratio < STALL_MAX_RATIO) return true;
  if (coin.sellVol > 0.8 * coin.buyVol && ratio < 1.0) return true;
  return false;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = state.slot;
    const touched: string[] = [];
    for (const e of batch.events) {
      const price = curvePrice(state, e.mint);
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          born: state.slot, firstPrice: price, buys: 0, buyVol: 0, sellVol: 0,
          buyers: new Set(), lastBuySlot: -1e9, done: false,
          entrySlot: null, entryPrice: null, peakPrice: null,
        };
        coins.set(e.mint, coin);
      }
      if (e.event === 'CreateEvent') {
        coin.born = state.slot;
        if (price) coin.firstPrice = price;
      } else if (e.event === 'TradeEvent') {
        const amount = Number(e.quote_amount || e.sol_amount || 0);
        if (e.is_buy) {
          coin.buys += 1;
          coin.buyVol += amount;
          coin.buyers.add(e.user);
          coin.lastBuySlot = state.slot;
        } else {
          coin.sellVol += amount;
        }
      } else if (e.event === 'CompleteEvent') {
        coin.done = true;
      }
      if (!touched.includes(e.mint)) touched.push(e.mint);
    }

    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: OrderInput[] = [];

    // Exits first: freeing a slot matters more than a new entry.
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      if (!coin) continue;
      if (wantsExit(state, coin, curvePrice(state, mint))) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        coin.done = true;
        slots += 1;
      }
    }

    // Entries, strongest demand first among this batch's touched coins.
    const candidates = touched
      .map((mint) => ({ mint, coin: coins.get(mint)!, price: curvePrice(state, mint) }))
      .filter((c) => wantsEntry(state, c.mint, c.coin, c.price))
      .sort((a, b) => b.coin.buyVol - a.coin.buyVol || (a.mint < b.mint ? -1 : 1));

    for (const { mint, coin, price } of candidates) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const want = stakeFor(coin);
      const amount = want < cap ? want : cap;
      if (amount < BigInt(Math.round(MIN_STAKE)) || free < amount + tx) continue;
      const buy: BuyInput = { side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS };
      orders.push(buy);
      coin.entrySlot = state.slot;
      coin.entryPrice = price;
      coin.peakPrice = price;
      coin.done = true; // one shot per coin, win or lose
      entries += 1;
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
