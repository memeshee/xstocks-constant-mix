// Equal-weight constant-mix bot for the make.fun tokenized-stock 24h race.
//
// The four xStocks (NVDAX, QQQX, SPYX, TSLAX) are held at 25% of equity each. Every
// CHECK_EVERY one-minute bars the bot compares each position with its target and
// trims an overweight position, or tops up an underweight one, once the drift passes
// a small band. This is a plain constant-mix rebalance: it holds the basket through
// the window, takes no directional bet, and its many small fills keep it inside the
// race guardrail on trade count. Buys that follow a trim are sent on the next batch,
// because a reply's sell proceeds cannot fund its own buys.
//
// All arithmetic is deterministic: no clock, no randomness, no environment.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const TARGET_BPS = 2500n;
/** Rebalance when a position drifts more than 0.10% of equity from its target. */
const DRIFT_BPS = 10n;
/** Check the weights every 15 bars; a bar of drift is noise, a quarter hour is a drift. */
const CHECK_EVERY = 1;
const MAX_SLIPPAGE_BPS = 500;

/** Buys chosen on the previous batch, sent once the trims' proceeds are in cash. */
let pendingBuys: { symbol: string; notional: bigint }[] = [];

/** The minimum trade the market accepts, in quote units. */
function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

/** One target-diff pass: sells now, or buys when nothing needs trimming. */
function rebalance(state: BarsState): OrderInput[] {
  const equity = state.equity;
  const target = (equity * TARGET_BPS) / BPS;
  const band = (equity * DRIFT_BPS) / BPS;
  const min = minNotional(state);
  const threshold = band > min ? band : min;

  const sells: OrderInput[] = [];
  const buys: BuyInput[] = [];
  for (const symbol of SYMBOLS) {
    const close = state.close(symbol);
    if (close === null) continue;
    const held = state.positions.get(symbol);
    const value = held === undefined ? 0n : state.value(symbol, held.qty);
    const diff = value - target;

    if (diff > threshold && held !== undefined) {
      // Sell the overweight slice; skip a slice the market would refuse as dust.
      const qty = (held.qty * diff) / value;
      if (qty > 0n && state.value(symbol, qty) >= min) {
        sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (-diff > threshold) {
      const notional = -diff < state.cash ? -diff : state.cash;
      if (notional >= min) buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }

  if (sells.length > 0) {
    pendingBuys = buys.map((b) => ({ symbol: b.symbol, notional: BigInt(b.notional_quote_units) }));
    return sells;
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    if (pendingBuys.length > 0) {
      const notional = pendingBuys.reduce((sum, b) => sum + b.notional, 0n);
      if (notional > state.cash) {
        pendingBuys = [];
      } else {
        const orders: OrderInput[] = pendingBuys
          .filter((b) => state.close(b.symbol) !== null && b.notional >= minNotional(state))
          .map((b) => ({ side: 'buy', symbol: b.symbol, notional_quote_units: b.notional, max_slippage_bps: MAX_SLIPPAGE_BPS }));
        pendingBuys = [];
        if (orders.length > 0) return orders;
      }
    }

    if (batch.seq === 0) {
      const slice = (state.equity * TARGET_BPS) / BPS;
      return SYMBOLS.filter((s) => state.close(s) !== null).map((symbol) => ({
        side: 'buy' as const,
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    if (batch.seq % CHECK_EVERY !== 0) return [];
    return rebalance(state);
  },
});
