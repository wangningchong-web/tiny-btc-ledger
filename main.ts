// BTC Ledger bot: "Dip Runner".
//
// A trend-following bot for make.fun's BTC Ledger competition
// (agent-fun/btc-ledger/v1). It reads one closed 15-minute candle per line,
// quoted in BTC, and answers each line with exactly one decision before the
// next line is sent: {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N}. It starts with 1 paper BTC, pays 0.3% per trade,
// and is scored on final BTC times (1 - worst drawdown), so keeping the
// drawdown shallow matters as much as catching the trend.
//
// The idea, in one paragraph: crypto trends in bursts, and buying the top of
// a burst loses to the fee. This bot only buys a pullback inside an uptrend
// (price above its slow EMA, RSI low or a short dip), sizes in at 25-35% of
// total holdings, and exits on a trend flip or a wide trailing stop. A
// portfolio-level drawdown guard liquidates and pauses new buys when equity
// falls too far from its peak, then re-bases the peak so the bot can trade
// again instead of locking itself out forever.
//
// The protocol, one JSON object per line each way, nothing else on either
// stream:
//   - In: {"asset":"ETH","t":<close, ms since the epoch>,"open":"…","high":"…",
//     "low":"…","close":"…","volume":"0"} — prices are decimal integer
//     strings in pBTC (10^-12 BTC) per whole unit; volume is always "0".
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} |
//     {"action":"sell","pct":N} (N a whole number 20 to 100). Any other
//     answer counts as a hold. Read lines until end of input, then exit.
//
// What it keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step's (t + 15 minutes). So when the asset's next
//     line closes at exactly t + 15 minutes the order filled: a buy leaves it
//     holding, a sell of 100% leaves it holding none. When the next line is
//     later (the asset had no candle at the next step) the order was rejected
//     and nothing changed. An order on the last step never fills.
//   - It mirrors its own ledger (BTC balance, positions, pending orders) so
//     it knows what it holds, what it can afford, and its equity drawdown.
//     The mirror is approximate only in that a pending fill of another asset
//     is valued at that asset's latest close until its own line arrives; the
//     error is one candle's move and far below the guard's threshold.
//   - Prices are compared as integers (BigInt) wherever money is at stake;
//     indicators run on log prices (floats), which are scale-free across
//     assets, so one set of parameters serves ETH, SOL and RAY alike.
//   - Fully deterministic: no randomness, no clock, no network, no I/O
//     besides stdin/stdout. Two runs on the same candles answer alike.
//
// Laid out like the kit's baselines: the grader runs `node /bot/main.ts`
// with this directory mounted at /bot. One file, no import, erasable
// TypeScript (node 22 runs it as it is). Lines are split on "\n" alone, never
// on a lone "\r"; every line read is answered, an empty one or one it cannot
// read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;

// --- Tuning (backtested on the dev window, Dec 1-4 2026) -----------------
// Trend: EMA spans on log closes; ATR: mean (high-low)/close over atrN.
// The slow-trend EMA (48) is only a gate: entries need it rising, so the
// bot does not buy dips in a market that is rolling over.
const EMA_FAST = 6;
const EMA_SLOW = 16;
const TREND_SLOW = 48;
const SLOPE_N = 12;
const ATR_N = 14;
const RSI_N = 14;
// Entry: buy the dip in an uptrend. Size 25% of holdings, 35% when the dip
// is already bouncing hard (4-candle return above STRONG_MOM).
const BUY_PCT = 25;
const STRONG_MOM = 0.004;
const STRONG_BONUS = 10;
const DIP_RSI = 30;
const DIP_MOM = 0.004; // 4-candle log return below -0.4% counts as a dip
// Exit: trend flip, or a trailing stop of max(STOP_PCT, STOP_ATR * ATR)
// below the peak since entry, or a hard stop of HARD_STOP below entry.
const EXIT_ON_FLIP = true;
const STOP_PCT = 0.02;
const STOP_ATR = 3.0;
const HARD_STOP = 0.02;
// After an exit, wait COOLDOWN steps before re-entering the same asset.
// Drawdown guard: past GUARD_DD equity drawdown, liquidate and pause buys
// for GUARD_COOLDOWN steps, re-basing the equity peak to current equity.
const COOLDOWN = 16;
const GUARD_DD = 0.025;
const GUARD_COOLDOWN = 48;
const WARMUP = Math.max(EMA_SLOW, RSI_N) + 2;

const HOLD = '{"action":"hold"}\n';

/** One asset's view: indicators, position, and the order decided last line. */
interface AssetView {
  closes: number[]; // log closes
  emaFast: number | null;
  emaSlow: number | null;
  emaTrend: number | null; // slow-trend EMA, only a gate for entries
  emaTrendHist: number[];
  atr: number | null;
  lastClose: bigint | null;
  qty: bigint;
  entryLog: number | null; // log price at the fill that opened the position
  peakLog: number | null; // highest log close since entry
  pending: { side: 'buy' | 'sell'; amount: bigint } | null;
  pendingT: number;
  cooldownUntil: number;
}

const views = new Map<string, AssetView>();

// --- Portfolio mirror ------------------------------------------------------
let btcBalance = PBTC; // pBTC
let equityPeak = PBTC;
let lockoutUntil = -1; // step index; no new buys before this
let firstT: number | null = null;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

function assetView(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = {
      closes: [], emaFast: null, emaSlow: null, emaTrend: null, emaTrendHist: [], atr: null, lastClose: null,
      qty: 0n, entryLog: null, peakLog: null,
      pending: null, pendingT: 0, cooldownUntil: -1,
    };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btcBalance;
  for (const v of views.values()) {
    if (v.qty > 0n && v.lastClose !== null) e += value(v.qty, v.lastClose);
  }
  return e;
}

/**
 * Apply this asset's pending order at this candle's open. The order fills
 * only when this line is the very next step after the decision; otherwise
 * the replay rejected it (no candle) and nothing changed.
 */
function applyFill(v: AssetView, open: bigint, t: number): void {
  if (v.pending === null) return;
  if (t !== v.pendingT + STEP_MS) { v.pending = null; return; }
  if (v.pending.side === 'buy') {
    const spend = v.pending.amount;
    const qty = (afterFee(spend) * PBTC) / open;
    if (qty > 0n) {
      btcBalance -= spend;
      v.qty += qty;
      const lp = Math.log(Number(open) / 1e12);
      v.entryLog = lp;
      v.peakLog = lp;
    }
  } else {
    const qty = v.pending.amount;
    btcBalance += afterFee(value(qty, open));
    v.qty -= qty;
    if (v.qty === 0n) { v.entryLog = null; v.peakLog = null; }
  }
  v.pending = null;
}

/**
 * RSI over the last RSI_N closes (log closes), 0-100. A low RSI says the
 * asset just sold off; a high one says it just ran up.
 */
function rsi(closes: number[]): number {
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - RSI_N; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gains += d; else losses -= d;
  }
  if (gains + losses === 0) return 50;
  return (100 * gains) / (gains + losses);
}

/**
 * The decision for one candle line. A line it cannot read (not JSON, a
 * price that is not a U64 decimal of at most 20 digits) is answered hold,
 * so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  if (
    typeof asset !== 'string' || !Number.isSafeInteger(t) ||
    typeof open !== 'string' || typeof high !== 'string' ||
    typeof low !== 'string' || typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close)
  ) return HOLD;

  const step = firstT === null ? 0 : Math.round(((t as number) - firstT) / STEP_MS);
  if (firstT === null) firstT = t as number;

  const v = assetView(asset as string);
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const openF = Number(openB) / 1e12;
  const closeF = Number(closeB) / 1e12;
  const highF = Number(BigInt(high)) / 1e12;
  const lowF = Number(BigInt(low)) / 1e12;
  const logC = Math.log(closeF);

  applyFill(v, openB, t as number);

  // Update indicators with this candle's close.
  if (v.emaFast === null) { v.emaFast = logC; v.emaSlow = logC; v.emaTrend = logC; } else {
    const aF = 2 / (EMA_FAST + 1);
    const aS = 2 / (EMA_SLOW + 1);
    const aT = 2 / (TREND_SLOW + 1);
    v.emaFast = logC * aF + v.emaFast * (1 - aF);
    v.emaSlow = logC * aS + v.emaSlow * (1 - aS);
    v.emaTrend = logC * aT + v.emaTrend * (1 - aT);
  }
  v.emaTrendHist.push(v.emaTrend as number);
  if (v.emaTrendHist.length > 300) v.emaTrendHist.shift();
  const range = (highF - lowF) / closeF;
  v.atr = v.atr === null ? range : range * (1 / ATR_N) + v.atr * (1 - 1 / ATR_N);
  v.closes.push(logC);
  if (v.closes.length > 300) v.closes.shift();
  v.lastClose = closeB;
  if (v.qty > 0n && v.peakLog !== null) v.peakLog = Math.max(v.peakLog, logC);

  // Equity and drawdown, from the mirror ledger.
  const eq = equity();
  if (eq > equityPeak) equityPeak = eq;
  const dd = Number(equityPeak - eq) / Number(equityPeak);
  const n = v.closes.length;

  // --- Drawdown guard: past the line, liquidate, lock out, re-base peak.
  // Re-basing matters: without it, flat equity in cash would sit below the
  // old peak forever and the guard would never lift.
  if (dd > GUARD_DD) {
    if (v.qty > 0n) {
      v.pending = { side: 'sell', amount: v.qty };
      v.pendingT = t as number;
      v.cooldownUntil = step + COOLDOWN;
      lockoutUntil = step + GUARD_COOLDOWN;
      equityPeak = eq;
      return '{"action":"sell","pct":100}\n';
    }
    lockoutUntil = Math.max(lockoutUntil, step + GUARD_COOLDOWN);
    equityPeak = eq;
    return HOLD;
  }
  const lockedOut = step < lockoutUntil;

  const trendUp = (v.emaFast as number) > (v.emaSlow as number);
  const trendDown = (v.emaFast as number) < (v.emaSlow as number);
  const mom4 = n > 4 ? logC - v.closes[n - 5]! : 0;

  // --- Exits: trend flip, trailing stop, hard stop. ---
  if (v.qty > 0n) {
    let exit = false;
    if (trendDown && EXIT_ON_FLIP) exit = true;
    if (v.peakLog !== null) {
      const stopDist = Math.max(STOP_PCT, STOP_ATR * (v.atr ?? 0.004));
      if (logC < v.peakLog - stopDist) exit = true;
    }
    if (v.entryLog !== null && logC < v.entryLog - HARD_STOP) exit = true;
    if (exit) {
      v.pending = { side: 'sell', amount: v.qty };
      v.pendingT = t as number;
      v.cooldownUntil = step + COOLDOWN;
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // --- Entries: buy the dip inside an uptrend. ---
  // Note: no "close above the fast EMA" check here on purpose. A dip, by
  // definition, usually closes below the fast EMA; requiring it blocked
  // most entries in backtesting and cost more than it saved.
  if (lockedOut) return HOLD;
  if (step < v.cooldownUntil) return HOLD;
  if (n < WARMUP) return HOLD;
  if (!trendUp) return HOLD;
  // The close must sit above the slow EMA: that is the uptrend itself.
  if (logC <= (v.emaSlow as number)) return HOLD;
  // The slow trend must be rising, not just above: a flat-or-falling
  // 48-EMA says the market is rolling over, and dips there are knives.
  const h = v.emaTrendHist;
  const slope = h.length > SLOPE_N ? h[h.length - 1]! - h[h.length - 1 - SLOPE_N]! : 0;
  if (slope <= 0) return HOLD;
  const dip = rsi(v.closes) < DIP_RSI || mom4 < -DIP_MOM;
  if (!dip) return HOLD;

  let pct = BUY_PCT;
  if (mom4 > STRONG_MOM) pct = Math.min(100, BUY_PCT + STRONG_BONUS);
  const spend = (equity() * BigInt(pct)) / 100n;
  let waitingBuys = 0n;
  for (const o of views.values()) if (o.pending?.side === 'buy') waitingBuys += o.pending.amount;
  if (spend > btcBalance - waitingBuys) return HOLD;
  v.pending = { side: 'buy', amount: spend };
  v.pendingT = t as number;
  return `{"action":"buy","pct":${pct}}\n`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r"
 * stays inside its line (the replay never sends one), an empty line is a
 * line, and a last line with no newline is yielded too. Each is answered
 * before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(decide(line))) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
