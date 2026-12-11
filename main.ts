// BTC Ledger bot: trend-following per asset with an exact mirror ledger.
//
// Strategy (see STRATEGY.md): buy 30% of total holdings when an asset's
// 2-hour momentum is above +1% and its 8-hour momentum is positive; sell the
// whole position when 2-hour momentum falls below -0.8%, or the price drops
// 2% under the entry fill, or 2% under the peak since entry. No new buys in
// the last 24 steps. Trades are rare on purpose: every trade pays 0.3%, and
// the score is final BTC times (1 - worst drawdown), so churn and deep
// drawdowns are both punished.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit.
//     Each 15-minute step sends one line per asset in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100). Any other answer counts as a hold.
//   - Read lines until end of input, then exit. Deterministic: no randomness,
//     no clock, no network; the same lines always give the same answers.
//   - A position is never sold on the line it filled: a buy that filled this
//     line has not had a candle to move yet, and selling it at once would pay
//     two fees for a zero-candle hold.
//
// Mirror ledger (all amounts exact BigInt, as the rules count them):
//   - BTC balance starts at 1,000,000,000,000 pBTC. A position is a quantity
//     in 10^-12 units of the asset.
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, i.e. when the next line for the asset arrives at exactly
//     t + 15 minutes. Otherwise it was rejected (no candle next step) and
//     nothing changed. An order on the last step never fills.
//   - Buy N%: spend = floor(E * N / 100), E = BTC balance + positions valued
//     at their latest closes. Rejected when the spend is more than the BTC
//     balance less the spend of buys still waiting to fill. Fill quantity =
//     floor(floor(spend * 9970 / 10000) * 10^12 / open); the BTC balance falls
//     by the spend at the fill, and a fill whose quantity floors to 0 takes
//     no BTC.
//   - Sell 100% sells the whole position: proceeds =
//     floor(value(qty, open) * 9970 / 10000), value(q, p) = floor(q * p / 10^12).
//   - The bot never sells what it does not hold and never buys what it
//     already holds (a pending buy counts as held).

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const BUY_PCT = 30;
const FAST_N = 8; // 2 hours of 15-minute candles
const SLOW_N = 32; // 8 hours of 15-minute candles
const FAST_BUY = 0.01; // +1.0% over 2h
const FAST_SELL = -0.008; // -0.8% over 2h
const STOP_LOSS = 0.02; // 2% under the entry fill open
const TRAIL = 0.02; // 2% under the peak close since entry
const LAST_BUY_STEP = 264; // no new buys in the last 24 steps of 288
const HOLD = { action: 'hold' } as const;

interface AssetView {
  qty: bigint; // position in 10^-12 units, 0 when flat
  pending: { side: 'buy' | 'sell'; t: number; val: bigint } | null;
  closes: bigint[]; // closes seen, oldest first
  latestClose: bigint;
  entryOpen: bigint; // open the current position filled at, 0 when flat
  peakSinceEntry: bigint; // highest close since entry, 0 when flat
}

const views = new Map<string, AssetView>();
let btcBalance: bigint = START_PBTC;
let step = 0;
let lastT = -1;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { qty: 0n, pending: null, closes: [], latestClose: 0n, entryOpen: 0n, peakSinceEntry: 0n };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance + every position valued at its latest close. */
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const v of views.values()) {
    if (v.qty > 0n) e += (v.qty * v.latestClose) / 1_000_000_000_000n;
  }
  return e;
}

/** Spend of buys still waiting to fill (their BTC is still in the balance). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.val;
  }
  return s;
}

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

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tNum = t as number;
  if (lastT === -1 || tNum !== lastT) {
    if (lastT !== -1) step += 1;
    lastT = tNum;
  }
  const v = view(asset as string);
  const openB = BigInt(open);
  const closeB = BigInt(close);

  // Apply the fill of the order decided on this asset's previous line: it
  // filled at this candle's open only when this is the very next step.
  // filledBuy marks a buy that filled on this line, so the exit check below
  // does not sell a position that has not had a candle to move yet.
  const p = v.pending;
  v.pending = null;
  let filledBuy = false;
  if (p !== null && tNum === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const qty = ((p.val * 9970n) / 10000n) * 1_000_000_000_000n / openB;
      if (qty > 0n) {
        btcBalance -= p.val;
        v.qty += qty;
        v.entryOpen = openB;
        v.peakSinceEntry = openB;
        filledBuy = true;
      }
      // A fill whose quantity floors to 0 is rejected and takes no BTC.
    } else {
      const proceeds = ((p.val * openB) / 1_000_000_000_000n) * 9970n / 10000n;
      btcBalance += proceeds;
      v.qty -= p.val;
      if (v.qty === 0n) {
        v.entryOpen = 0n;
        v.peakSinceEntry = 0n;
      }
    }
  }

  v.latestClose = closeB;
  v.closes.push(closeB);
  if (v.qty > 0n && closeB > v.peakSinceEntry) v.peakSinceEntry = closeB;

  // No decision on the last step: an order there never fills.
  if (step >= 287) return HOLD;

  const held = v.qty > 0n || (v.pending !== null && v.pending.side === 'buy');
  // Momentum needs a full slow window of closes behind this one.
  if (v.closes.length < SLOW_N + 1) return HOLD;
  const n = v.closes.length;
  const fastMom = Number(closeB) / Number(v.closes[n - 1 - FAST_N]) - 1;
  const slowMom = Number(closeB) / Number(v.closes[n - 1 - SLOW_N]) - 1;

  if (v.qty > 0n) {
    // Exit: trend reversed, stop-loss under the entry fill, or trailing stop
    // under the peak since entry. Sells the whole position. Never on the
    // line the position filled (filledBuy): selling at once would pay two
    // fees for a zero-candle hold.
    const belowEntry = Number(closeB) < Number(v.entryOpen) * (1 - STOP_LOSS);
    const belowPeak = Number(closeB) < Number(v.peakSinceEntry) * (1 - TRAIL);
    if (!filledBuy && (fastMom < FAST_SELL || belowEntry || belowPeak)) {
      v.pending = { side: 'sell', t: tNum, val: v.qty };
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  if (!held && step < LAST_BUY_STEP && fastMom > FAST_BUY && slowMom > 0) {
    const spend = (totalHoldings() * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= btcBalance - pendingBuySpend()) {
      v.pending = { side: 'buy', t: tNum, val: spend };
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
