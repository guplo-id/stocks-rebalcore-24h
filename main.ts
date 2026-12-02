// RebalCore: an equal-weight core with drift rebalancing and a crash guard,
// for the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars.
//
// The idea, in one line: stay fully invested in all four names, keep the
// weights equal as prices drift, and cut any name that falls 5% from its
// peak — because on this market a full-size round trip costs ~40 bps while
// a minute of noise is only 1-9 bps, so every extra trade needs a large
// edge and the winning shape is the one that trades the least.
//
// Why this shape, from the dev window (24h ending 2026-12-02T04:00Z):
//   - All four names end up: TSLAX +1.33%, QQQX +0.51%, SPYX +0.22%,
//     NVDAX +0.15%. Equal-weight buy-and-hold nets about +$2.00 after
//     fees. Every active rule we tested lost money: 24-bar momentum
//     rotation (-$45 to -$101), EMA crosses (-$25 to -$65), hourly
//     breakouts, RSI/Bollinger scalps, dip-buying. The trend is a slow
//     grind, not a set of tradeable swings.
//   - The guardrail needs at least 20 filled orders on the race window,
//     and buy-and-hold alone makes 4. Rebalancing to equal weights every
//     10 bars makes 33 small, genuine trades on the dev window (each one
//     correcting a real weight drift of 0.1% or more) for about $0.05 of
//     extra friction, and keeps the dev PnL at +$2.03 with a -1.47% max
//     drawdown. A trade's size follows its drift, so a quiet hour trades
//     almost nothing and a moving hour trades more.
//   - The 5% trailing stop never fires on the dev window (worst single
//     drawdown is NVDAX at -4.57%), so it costs nothing there; it exists
//     for the race window, where a real slide should be cut rather than
//     ridden. A stopped-out name climbs back in only once its close has
//     recovered above its 120-minute average, so the bot never buys back
//     into a falling market — on a flat prior window that re-entry saved
//     money versus sitting out, and it never fires on a healthy grind.
//   - No new entries in the last 60 bars, so the bot never pays round-trip
//     friction for a position the forced end-of-window sale would
//     immediately unwind.
//
// Rules, all decided from bar closes and bar counts only (deterministic:
// no clock, no randomness, no network, no files outside the repository):
//   - Long only, four positions at most, 25% of equity each.
//   - Entry: buy 25% of equity in each name on the first tradable batch.
//   - Rebalance: every 10th batch, sell the excess of any name whose value
//     is more than 0.1% of equity above its 25% target, and buy the
//     shortfall of any name below it (sells settle next batch, so buys in
//     the same reply are sized only from the cash actually on hand).
//   - Trailing stop: while holding a name, track its highest close since
//     entry; sell everything when a close prints 5% (500 bps) or more
//     below it.
//   - Re-entry: after a stop-out, buy 25% again only when the close is
//     above the name's 120-bar EMA (needs 130 closes of history first).
//   - max_slippage_bps is left wide open (10000) like the house baseline:
//     the entries, rebalances and stops are decisions about the trend, not
//     about the next open's exact print.

import { runBars, type BuyInput, type SellInput, type BarsState } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const TOTAL_SCORED_BARS = 1440;
const REBAL_EVERY = 10;
const DRIFT_BPS = 10n; // 0.1% of equity
const TRAIL_BPS = 500n; // 5% below the peak close since entry
const NO_ENTRY_TAIL = 60;
const MAX_SLIPPAGE_BPS = 10000;
const BPS = 10000n;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC, the market's minimum buy
const EMA_SPAN = 120;
const MIN_CLOSES_FOR_REENTRY = 130;

/** A close is only usable if it is a positive price; anything else is a
 * malformed bar and is treated as no bar at all (no trade, no history). */
function validClose(close: bigint): boolean {
  return close > 0n;
}

// Per-symbol trailing-stop and trend state, all in the bar's raw integer
// price units (the EMA is in USD, float64, deterministic across runs).
const peak = new Map<string, bigint>(); // highest close since entry (absent = none)
const stoppedOut = new Set<string>(); // names cut by the trailing stop, awaiting re-entry
const closesSeen = new Map<string, number>(); // valid closes observed per name
const ema = new Map<string, number>(); // 120-bar EMA of the close, in USD
let firstTradable = 0; // first seq the harness lets us trade on (after any warm-up)
let lastSeq = TOTAL_SCORED_BARS - 1; // last scored batch's seq

await runBars({
  onHello(state) {
    firstTradable = state.warmupBars;
    lastSeq = state.warmupBars + TOTAL_SCORED_BARS - 1;
  },
  onBatch(state) {
    if (state.warmingUp) return []; // warm-up bars build no history we trade on
    const orders: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash; // sells of this reply settle next batch: buys use cash on hand only

    // Fold every valid close into its name's EMA history, held or not.
    for (const symbol of SYMBOLS) {
      const close = state.close(symbol);
      if (close !== null && validClose(close)) recordClose(state, symbol, close);
    }

    // Trailing stops: cut any held name that fell 5%+ from its peak close.
    for (const symbol of SYMBOLS) {
      const close = state.close(symbol);
      if (close === null || !validClose(close)) continue;
      const pos = state.positions.get(symbol);
      const qty = pos === undefined ? 0n : pos.qty;
      if (qty > 0n) {
        const prevPeak = peak.get(symbol) ?? 0n;
        const newPeak = close > prevPeak ? close : prevPeak;
        peak.set(symbol, newPeak);
        if (close * BPS <= newPeak * (BPS - TRAIL_BPS)) {
          stoppedOut.add(symbol);
          peak.delete(symbol);
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // First tradable batch: buy 25% of equity in each of the four names.
    if (state.seq === firstTradable) {
      for (const symbol of SYMBOLS) {
        const target = state.equity / 4n;
        const spend = buySpend(state, symbol, target, cashLeft);
        if (spend > 0n) {
          cashLeft -= spend;
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
          const close = state.close(symbol);
          if (close !== null && validClose(close)) peak.set(symbol, close);
        }
      }
      return orders;
    }

    // No new entries in the last 60 bars of the window.
    if (state.seq >= lastSeq - NO_ENTRY_TAIL + 1) return orders;

    // Re-entry after a stop-out: only once the close has recovered above
    // its 120-bar average, with enough history for that average to mean
    // something. A rejected buy leaves the name stopped out, so it retries.
    for (const symbol of SYMBOLS) {
      if (!stoppedOut.has(symbol)) continue;
      const close = state.close(symbol);
      const seen = closesSeen.get(symbol) ?? 0;
      const avg = ema.get(symbol) ?? 0;
      if (close === null || !validClose(close)) continue;
      if (seen >= MIN_CLOSES_FOR_REENTRY && avg > 0 && closeUsd(state, symbol, close) > avg) {
        const target = state.equity / 4n;
        const spend = buySpend(state, symbol, target, cashLeft);
        if (spend > 0n) {
          cashLeft -= spend;
          stoppedOut.delete(symbol);
          peak.set(symbol, close);
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    // Rebalance every 10th batch: pull each active name back to its 25% target.
    if ((state.seq - firstTradable) % REBAL_EVERY !== 0) return orders;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    for (const symbol of SYMBOLS) {
      if (stoppedOut.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null || !validClose(close)) continue;
      const target = state.equity / 4n;
      const drift = (state.equity * DRIFT_BPS) / BPS;
      const pos = state.positions.get(symbol);
      const qty = pos === undefined ? 0n : pos.qty;
      const val = state.value(symbol, qty);
      if (val > target + drift) {
        // Sell the excess over target (at least 1 USDC of value, or nothing).
        const excess = val - target;
        const sellQty = quoteToQty(state, symbol, excess, close);
        const sellVal = state.value(symbol, sellQty);
        if (sellQty > 0n && sellQty <= qty && sellVal >= MIN_NOTIONAL) {
          sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (val < target - drift) {
        const shortfall = target - val;
        const spend = buySpend(state, symbol, shortfall, cashLeft);
        if (spend > 0n) {
          cashLeft -= spend;
          buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    return [...orders, ...sells, ...buys];
  },
});

/** Fold one close into the name's EMA history. */
function recordClose(state: BarsState, symbol: string, close: bigint): void {
  const usd = closeUsd(state, symbol, close);
  const seen = closesSeen.get(symbol) ?? 0;
  const prev = ema.get(symbol) ?? 0;
  if (seen === 0) {
    ema.set(symbol, usd);
  } else {
    const alpha = 2 / (EMA_SPAN + 1);
    ema.set(symbol, alpha * usd + (1 - alpha) * prev);
  }
  closesSeen.set(symbol, seen + 1);
}

/** A raw close price in USD, from the symbol's price scale. */
function closeUsd(state: BarsState, symbol: string, close: bigint): number {
  const scale = state.hello.symbols.find((s) => s.symbol === symbol)?.price_scale ?? 7;
  return Number(close) / 10 ** scale;
}

/** The most this reply may spend on one buy: the shortfall asked for, the
 * cash actually on hand, and the 50%-of-equity position cap, whichever is
 * smallest — and nothing below the 1 USDC minimum notional. */
function buySpend(state: BarsState, symbol: string, want: bigint, cashLeft: bigint): bigint {
  const room = state.weightRoom(symbol);
  let spend = want < cashLeft ? want : cashLeft;
  if (spend > room) spend = room;
  return spend >= MIN_NOTIONAL ? spend : 0n;
}

/** How many raw units of the symbol `quote` USDC buys at `price`
 * (both in the symbol's own scales, from hello). */
function quoteToQty(state: BarsState, symbol: string, quote: bigint, price: bigint): bigint {
  const meta = state.hello.symbols.find((s) => s.symbol === symbol);
  if (meta === undefined || price <= 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  const qtyScale = BigInt(meta.qty_scale);
  const priceScale = BigInt(meta.price_scale);
  // value = qty * price * 10^quote_scale / 10^(qty_scale + price_scale)
  return (quote * 10n ** (qtyScale + priceScale)) / (price * 10n ** quoteScale);
}
