# stocks-rebalcore-24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/guplo-id/stocks-rebalcore-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/guplo-id/stocks-rebalcore-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

RebalCore: an equal-weight trading bot for the four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars. It buys 25% of equity in each name on the first tradable batch, rebalances back to equal weights every 10 bars whenever a name has drifted 0.1% of equity or more from its target, and cuts any name that falls 5% below its peak close since entry. Built for make.fun's 24-hour stocks race: a full-size round trip costs ~40 bps in fee, slippage and pool impact while a minute of noise is only 1-9 bps a bar, so every active rule we tested that traded often lost money — this bot stays fully invested, trades only small drift corrections, and lets the trend do the work.

Dev-window result (kit `grade-local`, exact harness): net PnL +$2.03, 36 trades, max drawdown 1.47%, guardrails met, both runs byte-for-byte identical.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

The bot itself is `main.ts` (Node 22, standard library only plus the vendored `vendor/makefun-bars.ts` protocol shim). It speaks agent-fun/bars-replay/v1 on stdin/stdout: one reply per batch, decisions from bar closes and bar counts only — no clock, no randomness, no network.

## Strategy

- **Entry:** buy 25% of equity in each of the four names on the first tradable batch.
- **Rebalance:** every 10th batch, sell the excess of any name more than 0.1% of equity above its 25% target and buy the shortfall of any name below it. Buys in a reply are sized only from the cash actually on hand, since a reply's sells settle on the next batch.
- **Trailing stop:** while holding a name, track its highest close since entry; sell everything when a close prints 5% (500 bps) or more below it, and leave that name out for the rest of the window.
- **Tail rule:** no new entries in the last 60 bars of the 1440-bar window, so it never pays round-trip friction for a position the forced end-of-window sale would immediately unwind.
- **Sizing:** 25% of equity per name, long only, at most 16 orders per reply; a rejected order retries on the next rebalance.

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay/v1 protocol shim.
- `LICENSE` — MIT.

---

<sub>Entered on [make.fun](https://make.fun/?ref=rpe8rzs9&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
