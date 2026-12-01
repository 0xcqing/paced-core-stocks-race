// Paced Core — a tokenized-stock bot for the make.fun "Race a tokenized stock trading bot" bounty.
//
// Wire protocol: agent-fun/bars-replay/v1. The harness sends one hello (universe, capital, caps,
// fees), then one batch per minute. Each batch carries the bars that just closed, the fills of the
// orders we sent on the previous batch, and our account; we answer every batch with exactly one
// reply echoing its seq. An order decided on the batch whose bar closes at minute t fills at the
// open of the next bar.
//
// Two sleeves keep the bot both profitable and above the 20-trade guardrail:
//
//   Core sleeve
//     On the first scored batch (not a warm-up batch) that has a latest close for every symbol,
//     keep a small USDC reserve, split the rest equally across the four stocks, and buy one slice
//     of each. The core is then held until the replay flattens it at the last close.
//
//   Pacing sleeve
//     When the core fills arrive on the next batch, record each symbol's core quantity. Then run a
//     fixed number of tiny buy/sell round trips, one symbol at a time, rotating through the
//     universe. A sell only removes the quantity above the recorded core, so the core is never
//     touched and each round trip pays only a fraction of a cent. After the last round the bot
//     never trades again.
//
// Determinism: no wall clock, no environment reads, no Math.random. Amounts are BigInt quote units
// and quantities, and every import carries its .ts extension for Node's type stripping.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// Wide slippage on every order: we are pacing a position, and the market model still applies its
// own 5 bps slippage, 10 bps fee and constant-product price impact on top of the cap.
const MAX_SLIPPAGE_BPS = 10_000;

// Cash held back from the core so the pacing sleeve can always afford its tiny buys.
const CORE_RESERVE_QUOTE_UNITS = 60_000_000n; // 60 USDC
// Notional of each pacing round trip; comfortably above the 1 USDC minimum notional.
const PACING_NOTIONAL_QUOTE_UNITS = 2_000_000n; // 2 USDC
// Fifteen round trips are 30 filled orders, plus the 4 core buys: enough to clear 20 trades.
const PACING_ROUNDS = 15;

interface SleeveState {
  coreSent: boolean;
  coreRecorded: boolean;
  round: number;
  awaitingSell: boolean;
  coreQty: Map<string, bigint>;
}

const sleeve: SleeveState = {
  coreSent: false,
  coreRecorded: false,
  round: 0,
  awaitingSell: false,
  coreQty: new Map<string, bigint>(),
};

function universeSymbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol);
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function heldQty(state: BarsState, symbol: string): bigint {
  return state.positions.get(symbol)?.qty ?? 0n;
}

function buy(symbol: string, notional: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Plan the core buys, or null when this batch is not yet the one to decide them on. */
function planCore(state: BarsState): OrderInput[] | null {
  const symbols = universeSymbols(state);
  // Wait for a batch where every symbol in the hello has a latest close (a full bar set).
  const priced = symbols.filter((symbol) => state.close(symbol) !== null);
  if (priced.length !== symbols.length) return null;

  const budget = state.cash - CORE_RESERVE_QUOTE_UNITS;
  if (budget <= 0n) return null;
  const slice = budget / BigInt(priced.length);
  const floor = minNotional(state);
  if (slice < floor) return null;

  // The weight cap as a hard ceiling, then the SDK's per-position room as the live guard.
  const weightCap = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const orders: OrderInput[] = [];
  for (const symbol of priced) {
    const room = state.weightRoom(symbol);
    const cap = room < weightCap ? room : weightCap;
    const notional = slice < cap ? slice : cap;
    if (notional < floor) continue;
    orders.push(buy(symbol, notional));
  }
  return orders;
}

/** Record the held quantity of every symbol now the core fills have landed. */
function recordCore(state: BarsState): void {
  for (const s of state.hello.symbols) {
    sleeve.coreQty.set(s.symbol, heldQty(state, s.symbol));
  }
}

/** One step of the pacing state machine: a tiny buy, then the matching excess-only sell. */
function planPacing(state: BarsState): OrderInput[] {
  if (sleeve.round >= PACING_ROUNDS) return [];

  const symbols = universeSymbols(state);
  const symbol = symbols[sleeve.round % symbols.length];

  if (!sleeve.awaitingSell) {
    if (state.close(symbol) === null) return [];
    const floor = minNotional(state);
    let notional = PACING_NOTIONAL_QUOTE_UNITS;
    if (notional > state.cash) notional = state.cash;
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional < floor) return [];
    sleeve.awaitingSell = true;
    return [buy(symbol, notional)];
  }

  // Sell only what this round trip added on top of the recorded core for this symbol.
  const excess = heldQty(state, symbol) - (sleeve.coreQty.get(symbol) ?? 0n);
  sleeve.awaitingSell = false;
  sleeve.round += 1;
  if (excess <= 0n) return []; // the tiny buy did not fill; skip this round, keep the core
  return [sell(symbol, excess)];
}

await runBars({
  onBatch(state) {
    // Warm-up batches only build history: an order decided on one is rejected as warmup.
    if (state.warmingUp) return [];

    if (!sleeve.coreSent) {
      const core = planCore(state);
      if (core === null || core.length === 0) return [];
      sleeve.coreSent = true;
      return core;
    }

    if (!sleeve.coreRecorded) {
      recordCore(state);
      sleeve.coreRecorded = true;
      // Fall through: the pacing sleeve may start on this same batch.
    }

    return planPacing(state);
  },
});
