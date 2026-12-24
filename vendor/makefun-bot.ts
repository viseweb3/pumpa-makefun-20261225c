// SPDX-License-Identifier: MIT
// Minimal client for the agent-fun/replay/v2 protocol: newline-delimited
// JSON on stdin (hello, batch..., done), one reply per batch on stdout
// echoing its seq. Maintains curve reserves from events and marks, the
// account snapshot (cash and positions) from each batch, and orders in
// flight (sent, not yet reported in a batch's fills) so sizing helpers
// can account for them. u64 values travel as decimal strings.
import { createInterface } from 'node:readline';

export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface BuyInput {
  side: 'buy';
  mint: string;
  quote_lamports: bigint;
  max_slippage_bps: number;
}
export interface SellInput {
  side: 'sell';
  mint: string;
  token_amount: bigint;
  max_slippage_bps: number;
}
export type OrderInput = BuyInput | SellInput;

export interface Curve {
  complete: boolean;
  virtual_quote_reserves: bigint;
  virtual_token_reserves: bigint;
  real_quote_reserves: bigint;
  real_token_reserves: bigint;
}
export interface Position {
  mint: string;
  token_amount: bigint;
  cost_lamports: bigint;
}

const big = (v: unknown): bigint => (v === undefined || v === null ? 0n : BigInt(v as string));

export class BotState {
  hello: any = null;
  slot = 0;
  curves = new Map<string, Curve>();
  positions = new Map<string, Position>();
  cashLamports = 0n;
  pending = new Map<string, OrderInput>();

  txFeeLamports(): bigint {
    return big(this.hello?.fees?.base_fee_lamports) + big(this.hello?.fees?.priority_fee_lamports);
  }
  freeCashLamports(): bigint {
    let free = this.cashLamports;
    for (const order of this.pending.values()) {
      if (order.side === 'buy') free -= order.quote_lamports + this.txFeeLamports();
    }
    return free;
  }
  committedPositionCount(): number {
    const mints = new Set<string>(this.positions.keys());
    for (const order of this.pending.values()) {
      if (order.side === 'buy') mints.add(order.mint);
    }
    return mints.size;
  }
  maxBuyLamports(mint: string): bigint {
    const curve = this.curves.get(mint);
    if (!curve || curve.complete) return 0n;
    const bps = BigInt(this.hello?.caps?.max_order_bps_of_real_reserve ?? 0);
    return (curve.real_quote_reserves * bps) / 10_000n;
  }
}

function curveFor(state: BotState, mint: string): Curve {
  let curve = state.curves.get(mint);
  if (!curve) {
    curve = {
      complete: false,
      virtual_quote_reserves: 0n,
      virtual_token_reserves: 0n,
      real_quote_reserves: 0n,
      real_token_reserves: 0n,
    };
    state.curves.set(mint, curve);
  }
  return curve;
}

function applyBatch(state: BotState, batch: any): void {
  state.slot = batch.slot;
  for (const e of batch.events ?? []) {
    const curve = curveFor(state, e.mint);
    if (e.event === 'CreateEvent') {
      curve.virtual_quote_reserves = big(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
      curve.virtual_token_reserves = big(e.virtual_token_reserves);
      curve.real_quote_reserves = 0n;
      curve.real_token_reserves = big(e.real_token_reserves);
    } else if (e.event === 'TradeEvent') {
      curve.virtual_quote_reserves = big(e.virtual_quote_reserves ?? e.virtual_sol_reserves);
      curve.virtual_token_reserves = big(e.virtual_token_reserves);
      curve.real_quote_reserves = big(e.real_quote_reserves ?? e.real_sol_reserves);
      curve.real_token_reserves = big(e.real_token_reserves);
    } else if (e.event === 'CompleteEvent') {
      curve.complete = true;
    }
  }
  for (const mark of batch.marks ?? []) {
    const curve = curveFor(state, mark.mint);
    curve.virtual_quote_reserves = big(mark.virtual_quote_reserves);
    curve.virtual_token_reserves = big(mark.virtual_token_reserves);
    curve.real_quote_reserves = big(mark.real_quote_reserves);
    curve.real_token_reserves = big(mark.real_token_reserves);
  }
  for (const fill of batch.fills ?? []) {
    state.pending.delete(fill.client_id);
  }
  if (batch.account) {
    state.cashLamports = big(batch.account.cash_lamports);
    state.positions.clear();
    for (const p of batch.account.positions ?? []) {
      state.positions.set(p.mint, {
        mint: p.mint,
        token_amount: big(p.token_amount),
        cost_lamports: big(p.cost_lamports),
      });
    }
  }
}

export async function runBot(bot: {
  onBatch: (state: BotState, batch: any) => OrderInput[];
}): Promise<void> {
  const state = new BotState();
  let counter = 0;
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      state.hello = msg;
      state.cashLamports = big(msg.capital?.lamports);
    } else if (msg.type === 'batch') {
      applyBatch(state, msg);
      const orders = bot.onBatch(state, msg) ?? [];
      const wire = orders.map((order) => {
        const client_id = 'o' + ++counter;
        state.pending.set(client_id, order);
        return order.side === 'buy'
          ? {
              side: 'buy',
              client_id,
              mint: order.mint,
              quote_lamports: order.quote_lamports.toString(),
              max_slippage_bps: order.max_slippage_bps,
            }
          : {
              side: 'sell',
              client_id,
              mint: order.mint,
              token_amount: order.token_amount.toString(),
              max_slippage_bps: order.max_slippage_bps,
            };
      });
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders: wire }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}
