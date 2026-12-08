# Strategy: Dip Runner

A trend-following bot for make.fun's **BTC Ledger: Trade 3 Assets, Keep the
Most BTC** bounty. It trades ETH, SOL and RAY against BTC on 15-minute
candles, starting from 1 paper BTC, paying 0.3% per trade. The score is
final BTC times (1 − worst drawdown), so the strategy is built around two
equal goals: catch trends, and keep the drawdown shallow.

## The market, as the bot sees it

- One candle line per asset per 15-minute step, in the order ETH, SOL, RAY.
  Prices are quoted in BTC; only open and close ever fill or mark a
  position. High, low and volume are information only (volume is always 0).
- An order decided on a line fills at the open of that asset's *next*
  candle. The bot mirrors its own ledger (BTC balance, positions, pending
  orders) so it knows what it holds and what a new order would cost.
- Every trade must be at least 20% of total holdings. The bot never trades
  more than one position per asset at a time.

## How it decides

Per asset it keeps EMAs of the log close (fast 6, slow 16), a 14-candle
RSI, and a 14-candle ATR (mean (high−low)/close). A second, slower EMA
(48) is kept only as a gate: entries need it *rising*, so the bot does not
buy dips in a market that is rolling over. All indicators are
scale-free, so one set of parameters serves all three assets.

**Enter — buy the dip inside an uptrend.** All of these must hold:

1. The trend is up: fast EMA above slow EMA, and the close above the slow
   EMA.
2. The slow trend is rising: the 48-EMA is higher than 12 candles ago.
3. The asset just pulled back: RSI(14) below 30, or the last 4 candles
   fell more than 0.4% in log terms.
4. The bot is not in a drawdown-guard lockout, not in a post-exit cooldown
   for this asset, and past the 18-candle warm-up.

It buys 25% of total holdings, or 35% when the dip is already bouncing
hard (4-candle return above +0.4%). It checks affordability against its
mirror balance before answering, so a buy the replay would reject for
insufficient BTC is never sent.

Deliberately *not* required: the close above the fast EMA. A dip, by
definition, usually closes below the fast EMA; requiring it blocked most
entries in backtesting and cost more than it saved.

**Exit — sell 100% when any of these fires:**

1. Trend flip: fast EMA crosses below slow EMA.
2. Trailing stop: the close falls more than max(2%, 3 × ATR) below the
   highest close since entry.
3. Hard stop: the close falls more than 2% below the entry fill.

After an exit it waits 16 steps before re-entering the same asset.

**Drawdown guard — the part that protects the score.** The bot tracks its
own equity (BTC + positions at latest closes) against its peak. Past a
2.5% drawdown it liquidates the position on that line, pauses all new buys
for 48 steps, and re-bases the equity peak to current equity. Re-basing
matters: without it, flat equity sitting in cash would stay below the old
peak forever and the guard would never lift.

## Why this shape

The kit's momentum baseline buys every up candle and sells every down one:
440 trades on the dev window, 0.23 BTC paid in fees, final 0.79 BTC and a
21% drawdown — score 0.62. Fees and whipsaw eat trend bots alive at
15-minute resolution, so this bot trades rarely (7 trades on the dev
window), only buys pullbacks inside confirmed uptrends, and lets a wide
trailing stop ride the trend instead of flipping on every candle.

## Backtest (dev window, Dec 1–4 2026, 288 steps)

| Bot | Score | Final BTC | Worst drawdown | Trades | Fees |
| --- | --- | --- | --- | --- | --- |
| Hold (never trades) | 1.0000 | 1.0000 | 0.00% | 0 | 0 |
| Momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 | 0.2324 |
| Dip Runner (this bot) | 1.0178 | 1.0333 | 1.50% | 7 | 0.0076 |

(Hold scores 1.0000 but takes no prize: an entry with no filled trade
ranks below every entry that traded.)

Robustness checks on the same data, same parameters: on a mirror-image
downtrend the bot scores 0.9787 (it mostly sits in cash; momentum scores
0.56 there), and on three return-shuffled sideways copies it scores
0.98–1.02. No parameter was tuned to a single asset: all three trade on
the same rules.

## Limits

- The dev window trended up; the final window (Dec 11–14) may not. In a
  sustained downtrend the trend filter keeps the bot in cash and it
  finishes near 1.0 BTC — safe, not profitable.
- The mirror ledger estimates other assets' pending fills at their latest
  close until their own line arrives; the error is one candle's move, far
  below the guard's threshold.
- Deterministic: no randomness, no clock, no network. Two runs on the same
  candles answer every line alike.
