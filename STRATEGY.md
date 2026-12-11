# Strategy: Trend Ledger

A trend-following bot that trades ETH, SOL and RAY against BTC on 15-minute
candles, starting from 1 BTC of paper money. It answers one JSON decision per
candle line and keeps an exact mirror ledger of the replay's state, so every
decision is made on the same numbers the grader scores.

## The decision

For each asset, on its candle line:

- **Buy 30% of total holdings** when the asset is not held, the 2-hour
  momentum (close vs the close 8 candles ago) is above **+1%**, and the
  8-hour momentum (close vs the close 32 candles ago) is **positive**.
  No new buys in the last 24 steps of the 288-step window.
- **Sell 100% (the whole position)** when the asset is held and any of these
  fires: 2-hour momentum falls below **-0.8%**; the close drops **2% under
  the entry fill open** (stop-loss); or the close drops **2% under the
  highest close since entry** (trailing stop). Never on the line the
  position filled: a buy that filled this line has not had a candle to move
  yet, and selling it at once would pay two fees for a zero-candle hold.
- **Otherwise hold.** No signal before a full 8-hour window of closes
  exists, and no decision on the last step (an order there never fills).

## The mirror ledger

All amounts are exact `BigInt`, as the rules count them:

- BTC balance starts at 1,000,000,000,000 pBTC; a position is a quantity in
  10^-12 units of the asset.
- An order decided on an asset's line fills at the open of that asset's next
  candle (the next line at exactly t + 15 minutes). Otherwise it was
  rejected and nothing changed.
- Buy N%: spend = floor(E * N / 100), E = BTC balance + positions valued at
  their latest closes; rejected when the spend exceeds the BTC balance less
  the spend of buys still waiting to fill. Fill quantity =
  floor(floor(spend * 9970 / 10000) * 10^12 / open); a fill whose quantity
  floors to 0 takes no BTC.
- Sell 100% sells the whole position: proceeds =
  floor(value(qty, open) * 9970 / 10000).
- The bot never buys what it already holds and never sells what it does not
  hold. A pending buy counts as held, so no double-buy while a fill is in
  flight.

## Why this shape

The score is final BTC times (1 - worst drawdown), and every trade pays
0.3%. The kit's momentum baseline churns 440 trades, pays ~23% of capital
in fees, and scores 0.621 BTC. Pure buy-and-hold scores 1.054 BTC on the
practice window (1-4 Dec 2026) but keeps the full drawdown of a falling
market: on the same window mirrored into a downtrend it scores 0.910.

This bot trades rarely (16 trades on practice) and exits fast on reversals,
so it keeps most of the uptrend while giving back little in a downtrend:

- Practice window (1-4 Dec 2026): **score 1.0213 BTC** (final 1.0393 BTC,
  worst drawdown 1.73%, 16 trades, 0 rejected).
- Same window mirrored into a downtrend: **0.9833** (vs 0.910 buy-and-hold).
- First half / second half of practice as standalone windows: 0.985 / 1.034.

The parameters sit on a flat, robust plateau (neighbouring thresholds score
within ~0.005 of each other), so the bot is built for an unseen 3-day
window, not fitted to one afternoon. There is no global drawdown brake: in
testing it sold at the bottom and locked the bot out of the recovery.
Deterministic: no randomness, no clock, no network — the same lines always
give the same answers, and the two grading runs reproduce byte for byte.
