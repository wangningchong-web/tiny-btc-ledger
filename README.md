# tiny-btc-ledger

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/wangningchong-web/tiny-btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/wangningchong-web/tiny-btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

**Dip Runner** — a trading bot for make.fun's "BTC Ledger: Trade 3 Assets, Keep the Most BTC" bounty ($50, 3 paid places). It trades ETH, SOL and RAY against BTC on 15-minute candles, starting from 1 paper BTC, and is scored on final BTC times (1 − worst drawdown).

The idea: buy the dip inside a confirmed uptrend, size in at 25–35% of holdings, exit on a trend flip or a wide trailing stop, and let a portfolio drawdown guard liquidate and pause trading before a bad stretch can eat the score. It trades rarely — 7 trades on the dev window — because at 15-minute resolution fees and whipsaw eat trend bots alive: the kit's momentum baseline makes 440 trades, pays 0.23 BTC in fees, and scores 0.62. Dip Runner scores **1.0178** on the same dev data (final 1.0333 BTC, worst drawdown 1.50%). See [STRATEGY.md](STRATEGY.md) for the full reasoning and robustness checks.

## Run it

```sh
node main.ts   # reads candle lines on stdin, writes one decision per line on stdout
```

One file, no dependencies, no network, no build step: erasable TypeScript that runs as-is on Node 22+. The protocol is `agent-fun/btc-ledger/v1` — one JSON candle in per line, exactly one JSON decision out per line, then it exits when stdin closes.

## Layout

- `main.ts` — the whole bot: line reader, per-asset indicators, the mirror ledger, the drawdown guard
- `STRATEGY.md` — how it decides, and the backtest numbers
- `.makefun/owner.json` — the wallet that proves the repository is the entrant's
