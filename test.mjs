// Local protocol + behaviour tests for main.ts. Run: node test.mjs
// A tiny in-process harness speaks agent-fun/bars-replay/v1 to the bot:
// orders decided on a batch fill at the next batch's price with the modelled
// fee and slippage, positions are flattened at the end, and every reply is
// checked for shape, seq echo and order validity.

import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const PRICE_SCALE = 6;
const QTY_SCALE = 6;
const QUOTE_SCALE = 6;
const FEE_BPS = 10;
const SLIP_BPS = 5;

function hello(warmupBars) {
  const message = {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: SYMBOLS.map((symbol) => ({
      symbol,
      mint: 'So11111111111111111111111111111111111111112',
      price_scale: PRICE_SCALE,
      qty_scale: QTY_SCALE,
    })),
    capital: { quote: 'USDC', quote_scale: QUOTE_SCALE, quote_units: '10000000000' },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: FEE_BPS, slippage_bps: SLIP_BPS, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
  if (warmupBars > 0) message.warmup_bars = warmupBars;
  return message;
}

/** Run the bot over a price path: prices[bar] is a map symbol -> price. */
async function runBot(prices, warmupBars = 0) {
  const child = spawn(process.execPath, [join(here, 'main.ts')], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on('close', resolve));

  let cash = 10_000;
  const positions = new Map(SYMBOLS.map((s) => [s, 0])); // units
  let pending = [];
  let trades = 0;
  const replies = [];
  const equityPath = [];

  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  send(hello(warmupBars));

  // Replies arrive asynchronously; collect them line by line as we go.
  const replyQueue = [];
  let buffer = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.trim() !== '') replyQueue.push(JSON.parse(line));
    }
  });
  const nextReply = async () => {
    for (let i = 0; i < 200 && replyQueue.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(replyQueue.length > 0, 'bot did not reply');
    return replyQueue.shift();
  };

  for (let seq = 0; seq < prices.length; seq++) {
    const priceNow = prices[seq];
    const fills = [];
    for (const order of pending) {
      const price = priceNow[order.symbol];
      if (order.side === 'buy') {
        const notional = Number(BigInt(order.notional_quote_units)) / 10 ** QUOTE_SCALE;
        const spend = Math.min(notional, cash);
        if (spend < 1) continue;
        const fillPrice = price * (1 + SLIP_BPS / 10_000);
        const qty = (spend * (1 - FEE_BPS / 10_000)) / fillPrice;
        positions.set(order.symbol, positions.get(order.symbol) + qty);
        cash -= spend;
        trades += 1;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
      } else {
        const qtyWanted = Number(BigInt(order.qty)) / 10 ** QTY_SCALE;
        const qty = Math.min(qtyWanted, positions.get(order.symbol));
        if (qty <= 0) continue;
        const fillPrice = price * (1 - SLIP_BPS / 10_000);
        const proceeds = qty * fillPrice * (1 - FEE_BPS / 10_000);
        positions.set(order.symbol, positions.get(order.symbol) - qty);
        cash += proceeds;
        trades += 1;
        fills.push({ client_id: order.client_id, symbol: order.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: seq, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
      }
    }
    pending = [];
    const equity = cash + SYMBOLS.reduce((sum, s) => sum + positions.get(s) * priceNow[s], 0);
    equityPath.push(equity);
    send({
      type: 'batch',
      seq,
      t: seq * 3_600_000,
      bars: SYMBOLS.map((symbol) => ({
        symbol,
        t: seq * 3_600_000,
        o: String(Math.round(priceNow[symbol] * 10 ** PRICE_SCALE)),
        h: String(Math.round(priceNow[symbol] * 10 ** PRICE_SCALE)),
        l: String(Math.round(priceNow[symbol] * 10 ** PRICE_SCALE)),
        c: String(Math.round(priceNow[symbol] * 10 ** PRICE_SCALE)),
        v: null,
        o_depth: ['3000000000000'],
        c_depth: ['3000000000000'],
      })),
      fills,
      account: {
        cash_quote_units: String(Math.round(cash * 10 ** QUOTE_SCALE)),
        positions: SYMBOLS.filter((s) => positions.get(s) > 0).map((symbol) => ({
          symbol,
          qty: String(Math.round(positions.get(symbol) * 10 ** QTY_SCALE)),
          cost_quote_units: '0',
        })),
        equity_quote_units: String(Math.round(equity * 10 ** QUOTE_SCALE)),
      },
    });
    const reply = await nextReply();
    assert.equal(reply.type, 'reply');
    assert.equal(reply.seq, seq, 'reply must echo seq');
    assert.ok(Array.isArray(reply.orders));
    assert.ok(reply.orders.length <= 16, 'too many orders');
    for (const order of reply.orders) {
      assert.ok(SYMBOLS.includes(order.symbol));
      assert.match(order.client_id, /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/);
      if (order.side === 'buy') assert.match(order.notional_quote_units, /^[0-9]+$/);
      else assert.match(order.qty, /^[0-9]+$/);
    }
    replies.push(reply);
    pending = reply.orders;
  }
  send({ type: 'done', seq: prices.length, reason: 'end_of_data', account: { cash_quote_units: '0', positions: [], equity_quote_units: '0' } });
  child.stdin.end();
  const code = await exited;
  assert.equal(code, 0, `bot exited with ${code}: ${stderr}`);

  const last = prices[prices.length - 1];
  let finalEquity = cash;
  for (const symbol of SYMBOLS) {
    const qty = positions.get(symbol);
    if (qty > 0) {
      finalEquity += qty * last[symbol] * (1 - SLIP_BPS / 10_000) * (1 - FEE_BPS / 10_000);
      trades += 1;
    }
  }
  return { replies, trades, finalEquity, equityPath, stdout };
}

function path(bars, hourlyReturn) {
  const base = { FARTCOIN: 0.13, JITOSOL: 133, POPCAT: 0.043, RAY: 1.79, SOL: 102, WETH: 2357, WIF: 0.184 };
  const beta = { FARTCOIN: 1.4, JITOSOL: 1.0, POPCAT: 1.24, RAY: 1.09, SOL: 1.0, WETH: 0.73, WIF: 1.23 };
  const prices = [];
  const current = { ...base };
  for (let bar = 0; bar < bars; bar++) {
    prices.push({ ...current });
    const r = typeof hourlyReturn === 'function' ? hourlyReturn(bar) : hourlyReturn;
    for (const symbol of SYMBOLS) current[symbol] *= Math.exp(r * beta[symbol]);
  }
  return prices;
}

const buyHold = (prices) => {
  // Equal-weight buy and hold from the first bar, same fee/slippage model.
  const first = prices[0];
  const last = prices[prices.length - 1];
  let equity = 0;
  for (const symbol of SYMBOLS) {
    const qty = ((10_000 / SYMBOLS.length) * (1 - FEE_BPS / 10_000)) / (first[symbol] * (1 + SLIP_BPS / 10_000));
    equity += qty * last[symbol] * (1 - SLIP_BPS / 10_000) * (1 - FEE_BPS / 10_000);
  }
  return equity;
};

// 1. Flat market: deploys, stays invested, clears the minimum-trade guardrail.
{
  const prices = path(72, 0);
  const result = await runBot(prices);
  assert.ok(result.replies[0].orders.length >= 5, 'initial deployment buys the basket');
  assert.ok(result.trades >= 8, `flat market trades ${result.trades} < 8`);
  assert.ok(result.finalEquity > 9_900, `flat market equity ${result.finalEquity}`);
  console.log(`flat: equity ${result.finalEquity.toFixed(2)} trades ${result.trades}`);
}

// 2. Steady uptrend: captures most of the move and beats equal-weight hold
//    through the higher-beta basket.
{
  const prices = path(72, 0.0015);
  const result = await runBot(prices);
  const hold = buyHold(prices);
  assert.ok(result.finalEquity > 10_500, `uptrend equity ${result.finalEquity}`);
  assert.ok(result.finalEquity > hold, `uptrend ${result.finalEquity} should beat hold ${hold}`);
  console.log(`uptrend: equity ${result.finalEquity.toFixed(2)} hold ${hold.toFixed(2)} trades ${result.trades}`);
}

// 3. Crash then flat: the regime gate de-risks and loses far less than hold.
{
  const prices = path(96, (bar) => (bar < 36 ? -0.004 : 0));
  const result = await runBot(prices);
  const hold = buyHold(prices);
  assert.ok(result.finalEquity > hold + 300, `crash ${result.finalEquity} vs hold ${hold}`);
  const sells = result.replies.flatMap((r) => r.orders).filter((o) => o.side === 'sell');
  assert.ok(sells.length >= 3, 'crash should trigger de-risking sells');
  console.log(`crash: equity ${result.finalEquity.toFixed(2)} hold ${hold.toFixed(2)} trades ${result.trades}`);
}

// 4. Crash, recovery: re-enters after the confirmed reversal.
{
  const prices = path(120, (bar) => (bar < 30 ? -0.004 : bar < 45 ? 0 : 0.003));
  const result = await runBot(prices);
  const lateBuys = result.replies.slice(50).flatMap((r) => r.orders).filter((o) => o.side === 'buy');
  assert.ok(lateBuys.length >= 3, 'recovery should trigger re-entry buys');
  console.log(`recovery: equity ${result.finalEquity.toFixed(2)} trades ${result.trades}`);
}

// 5. Warm-up downtrend: no orders during warm-up, starts defensive.
{
  const prices = path(72, -0.004);
  const result = await runBot(prices, 24);
  for (let seq = 0; seq < 24; seq++) {
    assert.equal(result.replies[seq].orders.length, 0, `warm-up bar ${seq} must not trade`);
  }
  const firstOrders = result.replies[24].orders;
  const deployed = firstOrders
    .filter((o) => o.side === 'buy')
    .reduce((sum, o) => sum + Number(BigInt(o.notional_quote_units)) / 10 ** QUOTE_SCALE, 0);
  assert.ok(deployed < 1_500, `warm-up downtrend should start defensive, deployed ${deployed}`);
  console.log(`warmup-down: first deployment ${deployed.toFixed(2)} equity ${result.finalEquity.toFixed(2)}`);
}

// 6. Determinism: identical input produces identical replies.
{
  const prices = path(72, (bar) => Math.sin(bar / 7) * 0.002);
  const a = await runBot(prices);
  const b = await runBot(prices);
  assert.equal(JSON.stringify(a.replies), JSON.stringify(b.replies));
  console.log('determinism: identical replies across runs');
}

console.log('all tests passed');
