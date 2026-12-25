// Sharpe Climb Desk — plain-JavaScript trading bot (no dependencies).
// Reads one JSON object from stdin, writes {"orders":[...]} to stdout.
//
// Strategy:
//   1. Sharpe signal   — mean log-return / return volatility (annualised),
//                        squashed with tanh so extreme readings stay bounded.
//   2. EMA trend       — fast EMA (12) vs slow EMA (26); only trade with trend.
//   3. Volatility targeting / inverse-volatility sizing — target ~15%
//      annualised volatility: exposure = clamp(0.15 / realisedVol, 0, 1),
//      scaled by signal strength. Calmer markets get bigger positions,
//      wilder markets automatically get smaller ones.
//   4. Drawdown stop   — if price is >=15% below its recent peak, exit fully;
//      >=10% below peak halves the target exposure.
//
// Input is tolerant about field names and wrapping, e.g. any of:
//   {"symbol":"BTC","cash":10000,"position":0,"candles":[{"close":100}, ...]}
//   {"state":{"ticker":"AAPL","cashBalance":5000,
//             "position":{"quantity":10},"prices":[100,101,102, ...]}}
// Candles may be numbers, {close|c|price} objects, or OHLCV arrays.
// Output: {"orders":[{"symbol":"BTC","side":"buy","quantity":0.25}]}
// Long-only, market orders, rebalances only outside a 2%-of-equity band.

function num(v) {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}
function firstNum(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const k of keys) {
    const n = num(obj[k]);
    if (n !== null) return n;
  }
  return null;
}
function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

function unwrap(input) {
  if (!input || typeof input !== "object") return input;
  for (const key of ["input", "state", "observation", "marketState"]) {
    const inner = input[key];
    if (inner && typeof inner === "object" && !Array.isArray(inner)) {
      return Object.assign({}, input, inner);
    }
  }
  return input;
}

function extractCloses(input) {
  const sources = [
    input.candles, input.prices, input.history, input.ohlcv, input.bars,
    input.series, input.closes,
    input.data && (input.data.candles || input.data.prices),
    input.market && (input.market.candles || input.market.prices),
  ];
  for (const src of sources) {
    if (!Array.isArray(src) || src.length === 0) continue;
    const closes = [];
    for (const item of src) {
      let c = num(item);
      if (c === null && Array.isArray(item)) c = num(item[4]) ?? num(item[item.length - 1]);
      if (c === null && item && typeof item === "object") {
        c = firstNum(item, ["close", "c", "price", "last", "value"]);
      }
      if (c !== null && c > 0) closes.push(c);
    }
    if (closes.length > 0) return closes;
  }
  const single = firstNum(input, ["price", "close", "lastPrice"]);
  return single !== null && single > 0 ? [single] : [];
}

function extractSymbol(input) {
  const s = input.symbol || input.ticker || input.asset || input.instrument ||
    (input.position && typeof input.position === "object" && input.position.symbol) ||
    (Array.isArray(input.candles) && input.candles[0] && input.candles[0].symbol) ||
    (Array.isArray(input.holdings) && input.holdings[0] && input.holdings[0].symbol);
  return typeof s === "string" && s.trim() ? s.trim() : "ASSET";
}

function extractPositionQty(input, symbol) {
  const p = input.position ?? input.holdings ?? input.shares ?? input.quantity;
  const direct = num(p);
  if (direct !== null) return direct;
  if (Array.isArray(p)) {
    for (const h of p) {
      if (h && typeof h === "object" &&
          (h.symbol === symbol || h.ticker === symbol || p.length === 1)) {
        const q = firstNum(h, ["quantity", "qty", "shares", "size", "amount", "units"]);
        if (q !== null) return q;
      }
    }
    return 0;
  }
  if (p && typeof p === "object") {
    const q = firstNum(p, ["quantity", "qty", "shares", "size", "amount", "units", "position"]);
    if (q !== null) return q;
    const bySymbol = num(p[symbol]);
    if (bySymbol !== null) return bySymbol;
    if (p[symbol] && typeof p[symbol] === "object") {
      const q2 = firstNum(p[symbol], ["quantity", "qty", "shares", "size", "amount"]);
      if (q2 !== null) return q2;
    }
  }
  return 0;
}

function extractCash(input) {
  return firstNum(input, ["cash", "cashBalance", "availableCash", "balance", "buyingPower"]) ??
    firstNum(input.account, ["cash", "cashBalance", "availableCash", "balance", "buyingPower"]) ??
    firstNum(input.portfolio, ["cash", "cashBalance", "availableCash", "balance"]);
}
function extractEquity(input) {
  return firstNum(input, ["equity", "portfolioValue", "accountValue", "netWorth", "totalValue"]) ??
    firstNum(input.account, ["equity", "portfolioValue", "accountValue", "netWorth"]) ??
    firstNum(input.portfolio, ["equity", "portfolioValue", "totalValue"]);
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function decide(rawInput) {
  const input = unwrap(rawInput);
  if (!input || typeof input !== "object") return [];
  const closes = extractCloses(input);
  if (closes.length < 8) return []; // not enough history to judge Sharpe/vol
  const price = closes[closes.length - 1];
  const symbol = extractSymbol(input);
  const currentQty = extractPositionQty(input, symbol);
  const cash = extractCash(input);
  let equity = extractEquity(input);
  if (equity === null || equity <= 0) {
    equity = (cash !== null ? cash : 0) + currentQty * price;
  }
  if (!(equity > 0)) return [];

  // Log returns, realised volatility and Sharpe ratio (annualised, 252 bars).
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) /
    Math.max(1, rets.length - 1);
  const sd = Math.sqrt(variance);
  const annualiser = Math.sqrt(252);
  const realisedVol = sd * annualiser;
  const sharpe = sd > 0 ? (mean / sd) * annualiser : 0;

  // Signals in [-1, 1]: Sharpe quality + EMA trend direction.
  const sharpeSignal = Math.tanh(sharpe / 2);
  const fast = ema(closes, Math.min(12, closes.length));
  const slow = ema(closes, Math.min(26, closes.length));
  const trendSignal = Math.tanh(((fast - slow) / price) * 40);
  const signal = 0.55 * sharpeSignal + 0.45 * trendSignal;

  // Inverse-volatility sizing toward a 15% annualised vol target.
  const volTargetExposure = clamp(0.15 / Math.max(realisedVol, 0.05), 0, 1);
  let desiredExposure = signal > 0 ? volTargetExposure * clamp(signal, 0, 1) : 0;

  // Drawdown stop versus the recent (<=60 bar) peak.
  const peak = Math.max(...closes.slice(-60));
  const drawdown = peak > 0 ? (peak - price) / peak : 0;
  if (drawdown >= 0.15) desiredExposure = 0;
  else if (drawdown >= 0.10) desiredExposure *= 0.5;

  const desiredQty = (equity * desiredExposure) / price;
  const delta = desiredQty - currentQty;

  // Rebalance band: ignore dust trades worth <2% of equity.
  if (Math.abs(delta) * price < equity * 0.02) return [];

  let side;
  let quantity;
  if (delta > 0) {
    side = "buy";
    quantity = delta;
    if (cash !== null) quantity = Math.min(quantity, Math.max(0, cash * 0.99) / price);
  } else {
    side = "sell";
    quantity = Math.min(-delta, Math.max(0, currentQty)); // long-only exit
  }
  quantity = Math.floor(quantity * 1e6) / 1e6;
  if (!(quantity > 0) || quantity * price < 1) return [];
  return [{ symbol, side, quantity }];
}

let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let orders = [];
  try {
    const text = raw.trim();
    if (text) orders = decide(JSON.parse(text));
  } catch (_) {
    orders = []; // malformed input: hold, never crash the desk
  }
  process.stdout.write(JSON.stringify({ orders }) + "\n");
});
