// Solana 1H paper sprint bot: close to buy-and-hold, deviate only on evidence.
//
// The prize bar is the equal-weight buy-and-hold baseline on an unseen
// 72-bar window, so the structure is deliberately conservative about
// deviation: start near-fully invested across the whole universe (a
// structurally under-invested or defensively tilted book cannot catch
// buy-and-hold in an up window), then trade only when the evidence is
// strong. Every round trip costs roughly 30 bps in fees and slippage
// plus pool impact, and hourly momentum is mostly noise, so there is no
// scheduled rebalancing back to fixed weights -- that sells winners,
// buys losers, and pays fees for the privilege. Instead:
//
//   - Exposure is event-driven. At bar 8 and then every 12 bars a broad
//     regime signal (median 6/12/24h returns and breadth) sets a target
//     exposure between 30% and 98.5%. Orders go out only when the target
//     differs from the current exposure by more than 8 points, and only
//     the delta trades: weakest names are sold first, strongest names
//     with weight-cap room are bought first.
//   - A single name in a genuine crash (down 7% in 3h, or 5% in 1h with
//     a negative 6h trend) is sold in full and benched for 18 bars; the
//     cash waits for the next regime check instead of being redeployed
//     into the same tape by reflex. A winner that has run past the
//     weight cap, or given back 10% from its peak after a 12% gain, is
//     trimmed, never chased.
//   - One momentum swap per check, only on strong dispersion: the
//     weakest name funds a 4.5% add to the strongest when their scores
//     differ by more than 6 points and their 12h signs disagree. Sell
//     proceeds cannot fund a same-bar buy, so the buy leg is staged to
//     the next bar.
//   - Guardrail insurance: the cold start is seven buys; if fills are
//     still short of the 8-trade minimum late in the window, a small
//     weakest-to-strongest swap registers the missing trades.
//
// Protocol: agent-fun/bars-replay/v1, spoken directly -- one JSON line
// per hello / batch / done message on stdin, exactly one reply line of
// orders per batch on stdout, echoing the batch seq. Orders decided on
// a bar fill at the next bar's open. Long or flat only, at most 23.5%
// of equity per symbol (inside the 25% harness cap, so a gap at the
// fill open cannot push a buy over the cap and get it rejected).
// Fully deterministic: no clock, no environment, no randomness, ties
// broken by symbol name. The bot writes no files.

import { createInterface } from 'node:readline';

// Cold-start weights (sum 0.915, scaled to the chosen cold exposure):
// a slight quality tilt toward the deeper pools, but every name held,
// so the book starts within a few points of buy-and-hold in any tape.
const COLD_WEIGHTS: Record<string, number> = {
  WETH: 0.15,
  SOL: 0.15,
  JITOSOL: 0.135,
  RAY: 0.125,
  FARTCOIN: 0.12,
  WIF: 0.12,
  POPCAT: 0.115,
};
const COLD_EXPOSURE = 0.94;
const MAX_WEIGHT = 0.235;
const MIN_TRADE_USD = 100;
const EXPOSURE_THRESHOLD = 0.08; // trade only on an 8+ point exposure gap
const MAX_EXPOSURE_STEP = 0.3; // largest single-check exposure change
const BENCH_BARS = 18;

interface SymbolInfo {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  c: string;
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let symbols: SymbolInfo[] = [];
let warmupBars = 0;
let cashUsd = 0;
let equityUsd = 0;
const positions = new Map<string, { qty: bigint; costUsd: number }>();
const closes = new Map<string, number[]>(); // forward-filled close history
const latestClose = new Map<string, number>();
const latestDepthUsd = new Map<string, number[]>(); // pool depth per hop, USD
const ema = new Map<string, number>();
const peakWhileHeld = new Map<string, number>();
const benchedUntil = new Map<string, number>(); // seq before which no rebuy
let filledTrades = 0;
let orderCounter = 0;
let stagedBuys: { symbol: string; usd: number }[] | null = null;

function nextClientId(): string {
  orderCounter += 1;
  return `o${orderCounter}`;
}

function heldValueUsd(symbol: string): number {
  const pos = positions.get(symbol);
  const info = symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (!pos || !info || price === undefined) return 0;
  return (Number(pos.qty) / 10 ** info.qty_scale) * price;
}

function ret(symbol: string, hours: number): number {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return 0;
  const back = Math.min(hours, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - back] - 1;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Multi-horizon momentum plus trend versus a 12-bar EMA. No quality or
// volatility tilt: those are beta tilts that win in down tapes and lose
// by the same amount in up tapes, which is not an edge over buy-and-hold.
function score(symbol: string): number {
  const h = closes.get(symbol);
  if (!h || h.length === 0) return -Infinity;
  const price = h[h.length - 1];
  const trend = price / (ema.get(symbol) ?? price) - 1;
  return 0.35 * ret(symbol, 6) + 0.4 * ret(symbol, 12) + 0.25 * ret(symbol, 24) + 0.4 * trend;
}

function rankedSymbols(): string[] {
  return symbols
    .map((s) => s.symbol)
    .filter((s) => latestClose.has(s))
    .sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
}

function currentExposure(): number {
  if (equityUsd <= 0) return 0;
  let invested = 0;
  for (const s of symbols) invested += heldValueUsd(s.symbol);
  return invested / equityUsd;
}

// Broad-market regime -> target exposure. The signal blends median
// returns across horizons; breadth confirms. The defensive floor is
// 30%, reached only on a confirmed broad drawdown, because cash is the
// one position that reliably beats buy-and-hold in a falling window
// and reliably loses to it in a rising one.
function targetExposure(seq: number): number {
  const names = symbols.map((s) => s.symbol).filter((s) => latestClose.has(s));
  const med6 = median(names.map((s) => ret(s, 6)));
  const med12 = median(names.map((s) => ret(s, 12)));
  const med24 = median(names.map((s) => ret(s, 24)));
  const breadth = names.filter((s) => ret(s, 6) > 0).length;
  const signal = 0.5 * med12 + 0.3 * med24 + 0.2 * med6;

  let target: number;
  if (signal < -0.045 || (med6 < -0.035 && breadth <= 1)) target = 0.3;
  else if (signal < -0.02) target = 0.65;
  else if (signal < -0.008) target = 0.8;
  else if (signal < 0.004) target = 0.92;
  else target = 0.985;

  if (seq === 8) {
    // Early-window read: the move since the open is the freshest fact.
    const sinceOpen = median(
      names.map((s) => {
        const h = closes.get(s);
        return h && h.length > 0 ? h[h.length - 1] / h[0] - 1 : 0;
      }),
    );
    if (sinceOpen < -0.03 && breadth <= 2) target = Math.min(target, 0.6);
    if (sinceOpen > 0.02 && breadth >= 5) target = 0.985;
  }
  return target;
}

function buyOrder(symbol: string, usd: number, maxSlippageBps: number): Order | null {
  const micro = BigInt(Math.floor(usd * 1e6));
  if (micro < 1_000_000n) return null; // harness minimum notional: $1
  return {
    side: 'buy',
    client_id: nextClientId(),
    symbol,
    notional_quote_units: micro.toString(),
    max_slippage_bps: maxSlippageBps,
  };
}

// Sell a USD slice of a holding (the whole position when the slice
// covers it), as an exact quantity fraction in basis points.
function sellOrder(symbol: string, usd: number, maxSlippageBps: number): Order | null {
  const pos = positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const held = heldValueUsd(symbol);
  if (held <= 0) return null;
  let qty: bigint;
  if (usd >= held * 0.98) {
    qty = pos.qty;
  } else {
    const bps = BigInt(Math.max(1, Math.floor((usd / held) * 10_000)));
    qty = (pos.qty * bps) / 10_000n;
  }
  if (qty <= 0n) return null;
  return { side: 'sell', client_id: nextClientId(), symbol, qty: qty.toString(), max_slippage_bps: maxSlippageBps };
}

// Estimated pool impact of a trade, as a fraction: size over depth,
// summed over hops. Buys whose impact alone would eat the edge are
// skipped; the deepest names almost never trip this.
function impactFraction(symbol: string, usd: number): number {
  const depth = latestDepthUsd.get(symbol);
  if (!depth || depth.length === 0) return 0;
  return depth.reduce((sum, d) => sum + (d > 0 ? usd / d : 0), 0);
}

function coldStartOrders(seq: number): Order[] {
  // With warm-up history the regime signal is already readable, so the
  // cold exposure follows it; without one, deploy the fixed 94%.
  const exposure = warmupBars > 0 ? Math.min(0.97, Math.max(0.3, targetExposure(seq))) : COLD_EXPOSURE;
  const weightSum = Object.values(COLD_WEIGHTS).reduce((a, b) => a + b, 0);
  const orders: Order[] = [];
  for (const info of symbols) {
    const w = COLD_WEIGHTS[info.symbol];
    if (w === undefined || !latestClose.has(info.symbol)) continue;
    const order = buyOrder(info.symbol, (equityUsd * exposure * w) / weightSum, 450);
    if (order) orders.push(order);
  }
  return orders;
}

function crashCutOrders(seq: number): Order[] {
  const orders: Order[] = [];
  for (const info of symbols) {
    const symbol = info.symbol;
    const pos = positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const held = heldValueUsd(symbol);
    if (held < MIN_TRADE_USD) continue;
    const price = latestClose.get(symbol) ?? 0;

    const crashing = ret(symbol, 3) < -0.07 || (ret(symbol, 1) < -0.05 && ret(symbol, 6) < -0.02);
    if (crashing) {
      const order = sellOrder(symbol, held, 1000);
      if (order) orders.push(order);
      benchedUntil.set(symbol, seq + BENCH_BARS);
      peakWhileHeld.delete(symbol);
      continue;
    }
    if (equityUsd > 0 && held / equityUsd > 0.245) {
      // Ran through the weight cap: trim back toward 20% and let the
      // rest of the winner keep running.
      const order = sellOrder(symbol, held - equityUsd * 0.2, 700);
      if (order) orders.push(order);
      continue;
    }
    const unrealised = pos.costUsd > 0 ? held / pos.costUsd - 1 : 0;
    const peak = peakWhileHeld.get(symbol) ?? price;
    if (unrealised > 0.12 && price < peak * 0.9) {
      const order = sellOrder(symbol, held / 2, 700);
      if (order) orders.push(order);
      peakWhileHeld.set(symbol, price); // re-arm from here
    }
  }
  return orders;
}

function regimeCheckOrders(seq: number): Order[] {
  const ranked = rankedSymbols();
  const delta = targetExposure(seq) - currentExposure();

  if (delta < -EXPOSURE_THRESHOLD) {
    // De-risk: sell the weakest names first, at most 75% of each
    // holding, until the exposure gap is closed.
    let sellUsd = Math.min(-delta, MAX_EXPOSURE_STEP) * equityUsd;
    const orders: Order[] = [];
    for (const symbol of [...ranked].reverse()) {
      if (sellUsd < MIN_TRADE_USD) break;
      const held = heldValueUsd(symbol);
      if (held < MIN_TRADE_USD) continue;
      const slice = Math.min(sellUsd, held * 0.75);
      if (slice < MIN_TRADE_USD) continue;
      const order = sellOrder(symbol, slice, 700);
      if (order) {
        orders.push(order);
        sellUsd -= slice;
      }
    }
    return orders;
  }

  if (delta > EXPOSURE_THRESHOLD) {
    // Re-risk: buy the strongest names that still have weight-cap
    // room, skipping benched names and impact-heavy trades.
    let buyUsd = Math.min(delta, MAX_EXPOSURE_STEP) * equityUsd;
    let cashLeft = cashUsd;
    const orders: Order[] = [];
    for (const symbol of ranked) {
      if (buyUsd < MIN_TRADE_USD || cashLeft < MIN_TRADE_USD) break;
      if ((benchedUntil.get(symbol) ?? -1) > seq) continue;
      const room = MAX_WEIGHT * equityUsd - heldValueUsd(symbol);
      const usd = Math.min(buyUsd, room, cashLeft);
      if (usd < MIN_TRADE_USD) continue;
      if (impactFraction(symbol, usd) > 0.006) continue;
      const order = buyOrder(symbol, usd, 450);
      if (order) {
        orders.push(order);
        buyUsd -= usd;
        cashLeft -= usd;
      }
    }
    return orders;
  }

  // Exposure is close enough: the only trade worth paying for is a
  // strong-dispersion momentum swap, weakest funding strongest.
  const top = ranked[0];
  const bottom = ranked[ranked.length - 1];
  if (
    top !== undefined &&
    bottom !== undefined &&
    top !== bottom &&
    score(top) - score(bottom) > 0.06 &&
    ret(bottom, 12) < 0 &&
    ret(top, 12) > 0 &&
    equityUsd > 0 &&
    heldValueUsd(bottom) / equityUsd > 0.06 &&
    heldValueUsd(top) / equityUsd < 0.2 &&
    (benchedUntil.get(top) ?? -1) <= seq
  ) {
    const usd = equityUsd * 0.045;
    const order = sellOrder(bottom, usd, 700);
    if (order) {
      stagedBuys = [{ symbol: top, usd }];
      return [order];
    }
  }
  return [];
}

function guardrailSwapOrders(): Order[] {
  const ranked = rankedSymbols();
  const top = ranked[0];
  const bottom = ranked[ranked.length - 1];
  if (top === undefined || bottom === undefined || top === bottom || equityUsd <= 0) return [];
  if (heldValueUsd(bottom) < MIN_TRADE_USD) return [];
  if (heldValueUsd(top) / equityUsd >= 0.21) return [];
  const usd = equityUsd * 0.04;
  const order = sellOrder(bottom, usd, 700);
  if (!order) return [];
  stagedBuys = [{ symbol: top, usd }];
  return [order];
}

function decide(seq: number): Order[] {
  const rel = seq - warmupBars;
  if (rel < 0) return []; // warm-up bar: history only, orders would be rejected
  if (rel === 0) return coldStartOrders(seq);

  if (stagedBuys !== null) {
    const buys = stagedBuys;
    stagedBuys = null;
    const orders: Order[] = [];
    let cashLeft = cashUsd;
    for (const buy of buys) {
      // The staged buy was decided yesterday's bar ago: if the name has
      // started crashing since, or was benched, keep the cash instead.
      if (ret(buy.symbol, 3) < -0.07 || (benchedUntil.get(buy.symbol) ?? -1) > seq) continue;
      const room = MAX_WEIGHT * equityUsd - heldValueUsd(buy.symbol);
      const usd = Math.min(buy.usd, room, cashLeft);
      if (usd < MIN_TRADE_USD) continue;
      const order = buyOrder(buy.symbol, usd, 450);
      if (order) {
        orders.push(order);
        cashLeft -= usd;
      }
    }
    if (orders.length > 0) return orders;
  }

  const cuts = crashCutOrders(seq);
  if (cuts.length > 0) return cuts;

  // Regime checks at bar 8, then every 12 bars.
  if (rel === 8 || (rel >= 20 && (rel - 20) % 12 === 0)) {
    return regimeCheckOrders(seq);
  }

  // Guardrail insurance for the 8-trade minimum.
  if ((rel === 42 && filledTrades < 9) || (rel === 60 && filledTrades < 8)) {
    return guardrailSwapOrders();
  }
  return [];
}

function applyBatch(batch: {
  seq: number;
  bars: Bar[];
  fills: { status: string }[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
}): void {
  filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
  cashUsd = Number(BigInt(batch.account.cash_quote_units)) / 1e6;
  equityUsd = Number(BigInt(batch.account.equity_quote_units)) / 1e6;
  positions.clear();
  for (const p of batch.account.positions) {
    positions.set(p.symbol, { qty: BigInt(p.qty), costUsd: Number(BigInt(p.cost_quote_units)) / 1e6 });
  }
  for (const bar of batch.bars) {
    const info = symbols.find((s) => s.symbol === bar.symbol);
    if (!info) continue;
    latestClose.set(bar.symbol, Number(BigInt(bar.c)) / 10 ** info.price_scale);
    latestDepthUsd.set(bar.symbol, bar.c_depth.map((d) => Number(BigInt(d)) / 1e6));
  }
  // Forward-fill every known close so return horizons stay aligned in
  // bars even if a symbol misses a batch.
  for (const info of symbols) {
    const price = latestClose.get(info.symbol);
    if (price === undefined) continue;
    const h = closes.get(info.symbol) ?? [];
    h.push(price);
    if (h.length > 160) h.shift();
    closes.set(info.symbol, h);
    const prevEma = ema.get(info.symbol);
    ema.set(info.symbol, prevEma === undefined ? price : prevEma + (2 / 13) * (price - prevEma));
    if (positions.has(info.symbol)) {
      peakWhileHeld.set(info.symbol, Math.max(peakWhileHeld.get(info.symbol) ?? price, price));
    } else {
      peakWhileHeld.delete(info.symbol);
    }
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as {
    type: string;
    seq?: number;
    symbols?: SymbolInfo[];
    warmup_bars?: number;
    bars?: Bar[];
    fills?: { status: string }[];
    account?: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
  };
  if (msg.type === 'hello') {
    symbols = msg.symbols ?? [];
    warmupBars = msg.warmup_bars ?? 0;
  } else if (msg.type === 'batch' && msg.seq !== undefined && msg.bars && msg.fills && msg.account) {
    applyBatch({ seq: msg.seq, bars: msg.bars, fills: msg.fills, account: msg.account });
    const orders = decide(msg.seq).slice(0, 16);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
