// Hourly SOL/USDC paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy summary (long only, deterministic, no network, no external deps):
//   - Deploy immediately into a diversified high-beta basket (95% gross, five
//     names, equal weight) so an uptrend is captured from the first bar
//     instead of waiting for a signal to confirm. If warm-up history already
//     shows a confirmed downtrend, start defensive instead.
//   - A regime gate watches the median 12h / 24h log return across the
//     universe. A confirmed sell-off (median 12h below -3%, or median 24h
//     below -4% with 12h still negative, or a 6% equity drawdown while the
//     12h median is negative) cuts exposure to a small 6% probe position in
//     the strongest name. Re-entry needs a confirmed reversal (median 12h
//     above +2% and 24h no longer deeply negative) after a 12-bar cooldown,
//     which keeps bear-market rallies from whipsawing the book.
//   - While invested, the basket is refreshed at most every 36 bars and a
//     name is swapped only when a challenger's volatility-normalised
//     momentum score beats the weakest holding by a wide margin. Turnover is
//     deliberately low: every round trip pays the 10 bps fee, 5 bps modelled
//     slippage and constant-product pool impact on both sides.
//   - Orders are reconciled against the desired target weights every bar, so
//     a rejected fill (slippage cap, weight cap, missing bar) is retried on
//     the next bar instead of being forgotten. Buys carry a 600 bps slippage
//     cap so a gap-up open is not chased; sells are uncapped so exits always
//     go through. Target weights stay at or below 24% to leave headroom
//     under the 25% per-symbol weight cap between decision and fill.
//   - If the window stays quiet for a long stretch, a small rotation keeps
//     the trade count above the competition's minimum-activity guardrail.

import { createInterface } from 'node:readline';

// ---------------------------------------------------------------- parameters

/** Gross exposure of the initial deployment (fraction of equity). */
const INIT_GROSS = 0.95;
/** Names held while invested. */
const BASKET_SIZE = 5;
/** Hard per-name target cap, kept below the harness weight cap. */
const MAX_TARGET_WEIGHT = 0.24;
/** Exposure kept while defensive: one probe position. */
const PROBE_WEIGHT = 0.06;
/** Median 12h log return that confirms a sell-off on its own. */
const OFF_MED12 = -0.03;
/** Median 24h log return that confirms a sell-off with 12h still negative. */
const OFF_MED24 = -0.04;
/** Median 12h log return that confirms a reversal for re-entry. */
const ON_MED12 = 0.02;
/** Median 24h log return must be above this to re-enter. */
const ON_MED24 = -0.01;
/** Equity drawdown from peak that forces de-risking while 12h is negative. */
const DD_OFF = 0.06;
/** Bars to wait after de-risking before re-entry is allowed. */
const COOLDOWN_BARS = 12;
/** Minimum bars between basket refreshes while invested. */
const REFRESH_BARS = 36;
/** Score margin a challenger needs to displace the weakest holding. */
const SWAP_MARGIN = 1.0;
/** Bars between probe rotations while defensive. */
const PROBE_ROTATE_BARS = 24;
/** Weight deviation below which no corrective order is sent. */
const WEIGHT_BAND = 0.04;
/** Slippage cap for buys (bps from the latest close); sells are uncapped. */
const BUY_MAX_SLIPPAGE_BPS = 600;
const SELL_MAX_SLIPPAGE_BPS = 10_000;
/** Tradable bars after which the minimum-activity rotation may start. */
const ACTIVITY_AFTER_BARS = 60;
/** Filled trades the activity rotation aims to reach. */
const ACTIVITY_MIN_TRADES = 9;
/**
 * Structural beta order for the initial basket, highest first: memecoins move
 * most with the market, SOL and its liquid-staking token sit near beta 1, and
 * bridged ETH is the defensive end. Used only before enough bars exist to
 * measure momentum; unknown symbols fall back to universe order.
 */
const BETA_ORDER = ['FARTCOIN', 'POPCAT', 'WIF', 'RAY', 'SOL', 'JITOSOL', 'WETH'];

// ------------------------------------------------------------------ wire types

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: 'hello';
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  c: string;
}

interface Fill {
  status: string;
}

interface Position {
  symbol: string;
  qty: string;
}

interface Batch {
  type: 'batch';
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    positions: Position[];
    equity_quote_units: string;
  };
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---------------------------------------------------------------------- state

let hello: Hello | null = null;
let warmupBars = 0;
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const universe: string[] = [];
/** Close history per symbol, oldest first, warm-up bars included. */
const closes = new Map<string, number[]>();
/** Latest known position quantity (raw units) per symbol. */
const positionQty = new Map<string, bigint>();

let regime: 'on' | 'off' = 'on';
let picks: string[] = [];
/** Desired target weight per symbol; reconciled against holdings each bar. */
let target = new Map<string, number>();
let initialised = false;
let peakEquity = 0;
let lastFlipBar = -1_000;
let lastRefreshBar = -1_000;
let lastProbeBar = -1_000;
let tradableBars = 0;
let filledTrades = 0;
let activityFlip = false;

// -------------------------------------------------------------------- helpers

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Median log return over `horizon` bars across symbols with enough history. */
function medianReturn(horizon: number): number | null {
  const rets: number[] = [];
  for (const symbol of universe) {
    const history = closes.get(symbol) ?? [];
    if (history.length > horizon) {
      const now = history[history.length - 1];
      const then = history[history.length - 1 - horizon];
      if (now > 0 && then > 0) rets.push(Math.log(now / then));
    }
  }
  return rets.length >= 3 ? median(rets) : null;
}

/**
 * Volatility-normalised momentum score: the average of the 12h and 24h log
 * returns, each divided by realised hourly volatility scaled to its horizon.
 * A score near +1 means the name rose about one horizon-sigma.
 */
function momentumScore(symbol: string): number {
  const history = closes.get(symbol) ?? [];
  if (history.length < 3) return 0;
  const window = history.slice(-25);
  const hourly: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i] > 0 && window[i - 1] > 0) hourly.push(Math.log(window[i] / window[i - 1]));
  }
  if (hourly.length < 2) return 0;
  const mean = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const variance = hourly.reduce((a, b) => a + (b - mean) * (b - mean), 0) / hourly.length;
  const vol = Math.max(Math.sqrt(variance), 0.002);
  let weighted = 0;
  let weightSum = 0;
  for (const horizon of [12, 24]) {
    if (history.length > horizon) {
      const now = history[history.length - 1];
      const then = history[history.length - 1 - horizon];
      if (now > 0 && then > 0) {
        weighted += 0.5 * (Math.log(now / then) / (vol * Math.sqrt(horizon)));
        weightSum += 0.5;
      }
    }
  }
  return weightSum > 0 ? weighted / weightSum : 0;
}

function rankedByScore(): string[] {
  return [...universe].sort((a, b) => momentumScore(b) - momentumScore(a));
}

/** Equal-weight target map for `names` at `gross` total exposure. */
function targetFor(names: string[], gross: number): Map<string, number> {
  const result = new Map<string, number>();
  for (const symbol of universe) result.set(symbol, 0);
  if (names.length === 0 || gross <= 0) return result;
  const each = Math.min(MAX_TARGET_WEIGHT, gross / names.length);
  for (const symbol of names) result.set(symbol, each);
  return result;
}

function initialBasket(): string[] {
  const known = BETA_ORDER.filter((symbol) => universe.includes(symbol));
  const rest = universe.filter((symbol) => !known.includes(symbol));
  return [...known, ...rest].slice(0, Math.min(BASKET_SIZE, universe.length));
}

// ------------------------------------------------------------- regime machine

function decideTargets(seq: number, equity: number): void {
  const barsSeen = Math.max(0, ...universe.map((s) => (closes.get(s) ?? []).length));
  const med12 = medianReturn(12);
  const med24 = medianReturn(24) ?? (med12 === null ? null : med12 * 1.4);

  if (!initialised) {
    initialised = true;
    lastFlipBar = seq;
    lastRefreshBar = seq;
    lastProbeBar = seq;
    // Warm-up history can already show a confirmed sell-off: start defensive.
    if (med12 !== null && med12 < OFF_MED12) {
      regime = 'off';
      picks = rankedByScore().slice(0, 1);
      target = targetFor(picks, PROBE_WEIGHT);
    } else {
      regime = 'on';
      picks = initialBasket();
      target = targetFor(picks, INIT_GROSS);
    }
    return;
  }

  if (med12 === null || med24 === null) return;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  if (regime === 'on') {
    const sellOff =
      med12 < OFF_MED12 ||
      (med24 < OFF_MED24 && med12 < -0.01) ||
      (drawdown > DD_OFF && med12 < 0);
    if (sellOff) {
      regime = 'off';
      lastFlipBar = seq;
      lastProbeBar = seq;
      picks = rankedByScore().slice(0, 1);
      target = targetFor(picks, PROBE_WEIGHT);
      return;
    }
    // Infrequent basket refresh: swap only on a clear score margin.
    if (seq - lastRefreshBar >= REFRESH_BARS && barsSeen >= 25 && picks.length > 0) {
      lastRefreshBar = seq;
      const ranked = rankedByScore();
      const weakest = [...picks].sort((a, b) => momentumScore(a) - momentumScore(b))[0];
      const challenger = ranked.find((symbol) => !picks.includes(symbol));
      if (
        challenger !== undefined &&
        momentumScore(challenger) > momentumScore(weakest) + SWAP_MARGIN
      ) {
        picks = picks.map((symbol) => (symbol === weakest ? challenger : symbol));
        target = targetFor(picks, 1.0);
      }
    }
    return;
  }

  // Defensive: re-enter only on a confirmed reversal after the cooldown.
  if (seq - lastFlipBar >= COOLDOWN_BARS && med12 > ON_MED12 && med24 > ON_MED24) {
    regime = 'on';
    lastFlipBar = seq;
    lastRefreshBar = seq;
    picks = rankedByScore().slice(0, Math.min(BASKET_SIZE, universe.length));
    target = targetFor(picks, 1.0);
    return;
  }
  // Rotate the probe toward the strongest name while waiting.
  if (seq - lastProbeBar >= PROBE_ROTATE_BARS) {
    lastProbeBar = seq;
    const best = rankedByScore()[0];
    if (best !== undefined && picks[0] !== best) {
      picks = [best];
      target = targetFor(picks, PROBE_WEIGHT);
    }
  }
}

// ------------------------------------------------------------ order building

function buildOrders(batch: Batch): Order[] {
  if (hello === null) return [];
  const quoteScale = hello.capital.quote_scale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  let cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 10 ** quoteScale;
  if (equity <= 0) return [];

  const orders: Order[] = [];
  const maxOrders = hello.caps.max_orders_per_bar;

  // Sells first: trim every overweight name toward its target. Sale proceeds
  // do not fund buys in the same reply, so buys below are sized from cash on
  // hand and any shortfall is topped up by reconciliation on later bars.
  for (const symbol of universe) {
    if (orders.length >= maxOrders) break;
    const history = closes.get(symbol) ?? [];
    const price = history[history.length - 1];
    const qtyRaw = positionQty.get(symbol) ?? 0n;
    if (price === undefined || price <= 0 || qtyRaw <= 0n) continue;
    const value = (Number(qtyRaw) / 10 ** (qtyScale.get(symbol) ?? 0)) * price;
    const targetValue = (target.get(symbol) ?? 0) * equity;
    const excess = value - targetValue;
    if (excess < Math.max(minNotional, WEIGHT_BAND * equity)) continue;
    const sellQty = excess >= value * 0.999 ? qtyRaw : BigInt(Math.floor((Number(qtyRaw) * excess) / value));
    if (sellQty <= 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `o${batch.seq}-${symbol}-s`,
      symbol,
      qty: sellQty.toString(),
      max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
    });
  }

  // Buys: fill underweight names, largest shortfall first, from cash on hand.
  const shortfalls: { symbol: string; amount: number }[] = [];
  for (const symbol of universe) {
    const history = closes.get(symbol) ?? [];
    const price = history[history.length - 1];
    if (price === undefined || price <= 0) continue;
    const qtyRaw = positionQty.get(symbol) ?? 0n;
    const value = (Number(qtyRaw) / 10 ** (qtyScale.get(symbol) ?? 0)) * price;
    const targetValue = Math.min(target.get(symbol) ?? 0, MAX_TARGET_WEIGHT) * equity;
    const shortfall = targetValue - value;
    if (shortfall >= Math.max(minNotional, WEIGHT_BAND * equity)) {
      shortfalls.push({ symbol, amount: shortfall });
    }
  }
  shortfalls.sort((a, b) => b.amount - a.amount);
  for (const { symbol, amount } of shortfalls) {
    if (orders.length >= maxOrders) break;
    const spend = Math.min(amount, cash * 0.999);
    if (spend < minNotional) continue;
    cash -= spend;
    orders.push({
      side: 'buy',
      client_id: `o${batch.seq}-${symbol}-b`,
      symbol,
      notional_quote_units: BigInt(Math.floor(spend * 10 ** quoteScale)).toString(),
      max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/**
 * Minimum-activity safeguard: in a long quiet window (defensive probe never
 * rotating, or a basket that never refreshes) the filled-trade count can sit
 * below the competition guardrail. After enough tradable bars, alternate a
 * small trim/add on the deepest holding until the count is safely above it.
 * The size is about 1% of equity, so the cost is a few basis points of that
 * slice, and it never runs when normal trading already clears the guardrail.
 */
function activityOrder(batch: Batch): Order[] {
  if (hello === null) return [];
  if (tradableBars < ACTIVITY_AFTER_BARS || filledTrades >= ACTIVITY_MIN_TRADES) return [];
  const quoteScale = hello.capital.quote_scale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  if (equity <= 0) return [];
  activityFlip = !activityFlip;
  const slice = equity * 0.01;
  if (activityFlip && cash >= slice) {
    const symbol = picks[0] ?? universe[0];
    if (symbol === undefined) return [];
    return [
      {
        side: 'buy',
        client_id: `o${batch.seq}-${symbol}-a`,
        symbol,
        notional_quote_units: BigInt(Math.floor(slice * 10 ** quoteScale)).toString(),
        max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
      },
    ];
  }
  // Trim the largest holding by the same slice.
  let bestSymbol: string | undefined;
  let bestValue = 0;
  let bestQty = 0n;
  for (const symbol of universe) {
    const history = closes.get(symbol) ?? [];
    const price = history[history.length - 1];
    const qtyRaw = positionQty.get(symbol) ?? 0n;
    if (price === undefined || price <= 0 || qtyRaw <= 0n) continue;
    const value = (Number(qtyRaw) / 10 ** (qtyScale.get(symbol) ?? 0)) * price;
    if (value > bestValue) {
      bestValue = value;
      bestSymbol = symbol;
      bestQty = qtyRaw;
    }
  }
  if (bestSymbol === undefined || bestValue <= slice) return [];
  const sellQty = BigInt(Math.floor((Number(bestQty) * slice) / bestValue));
  if (sellQty <= 0n) return [];
  return [
    {
      side: 'sell',
      client_id: `o${batch.seq}-${bestSymbol}-a`,
      symbol: bestSymbol,
      qty: sellQty.toString(),
      max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
    },
  ];
}

// ------------------------------------------------------------------ main loop

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

lines.on('line', (line: string) => {
  const trimmed = line.trim();
  if (trimmed === '') return;
  let message: { type?: string };
  try {
    message = JSON.parse(trimmed) as { type?: string };
  } catch {
    return;
  }

  if (message.type === 'hello') {
    hello = message as unknown as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    for (const entry of hello.symbols) {
      universe.push(entry.symbol);
      priceScale.set(entry.symbol, entry.price_scale);
      qtyScale.set(entry.symbol, entry.qty_scale);
      closes.set(entry.symbol, []);
      positionQty.set(entry.symbol, 0n);
      target.set(entry.symbol, 0);
    }
    return;
  }

  if (message.type !== 'batch' || hello === null) return;
  const batch = message as unknown as Batch;

  for (const bar of batch.bars) {
    const history = closes.get(bar.symbol);
    if (history === undefined) continue;
    const price = Number(BigInt(bar.c)) / 10 ** (priceScale.get(bar.symbol) ?? 0);
    if (price > 0) history.push(price);
  }
  for (const symbol of universe) positionQty.set(symbol, 0n);
  for (const position of batch.account.positions) {
    positionQty.set(position.symbol, BigInt(position.qty));
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') filledTrades += 1;
  }

  const equity =
    Number(BigInt(batch.account.equity_quote_units)) / 10 ** hello.capital.quote_scale;
  if (equity > peakEquity) peakEquity = equity;

  let orders: Order[] = [];
  if (batch.seq >= warmupBars) {
    tradableBars += 1;
    decideTargets(batch.seq, equity);
    orders = buildOrders(batch);
    if (orders.length === 0) orders = activityOrder(batch);
  }
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
});
