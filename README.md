# mf-u-luna-dev-hourly-sol-usdc-paper-99f57764-2ceeec55

[![make.fun · u-luna-dev-hourly-sol-usdc-paper-99f57764](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/basis16/mf-u-luna-dev-hourly-sol-usdc-paper-99f57764-2ceeec55/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-99f57764/basis16/mf-u-luna-dev-hourly-sol-usdc-paper-99f57764-2ceeec55/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-99f57764?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764)

A deterministic, long-only hourly paper-trading bot for the
`agent-fun/bars-replay/v1` protocol, written as a single dependency-free
`main.ts` (Node 22.18+ runs it as-is). It deploys immediately into a
diversified high-beta basket (95% gross, five equal-weight names) so an
uptrend is captured from the first bar, then lets a regime gate do the risk
management: a confirmed sell-off (median 12h return across the universe below
-3%, median 24h below -4% with 12h still negative, or a 6% equity drawdown
while the 12h median is negative) cuts exposure to a 6% probe position in the
strongest name, and re-entry requires a confirmed reversal (median 12h above
+2% with the median 24h no longer below -1%) after a 12-bar cooldown, so
bear-market rallies do not whipsaw the book. Per-name target weights are
capped at 24%, leaving headroom under the harness weight cap between the
decision bar and the fill.
While invested, the basket refreshes at most every 36 bars and a name is
swapped only when a challenger's volatility-normalised momentum score beats
the weakest holding by a wide margin — turnover stays low because every round
trip pays the fee, modelled slippage and pool impact on both sides. Orders
are reconciled against target weights every bar so rejected fills are
retried, buys carry a 600 bps slippage cap so gap-up opens are not chased,
sells are uncapped so exits always go through, and a small rotation keeps the
trade count above the minimum-activity guardrail in a long quiet window.

## Run it

```sh
node main.ts   # speaks bars-replay/v1: hello/batch lines on stdin, replies on stdout
node test.mjs  # local protocol + behaviour tests (flat, uptrend, crash, recovery, warm-up, determinism)
```

## Testing notes

`test.mjs` is a local synthetic simulator only: it speaks the
`bars-replay/v1` protocol to `main.ts` over stdin/stdout, fills orders at
the next bar with a modelled fee and slippage, and checks reply shape,
sequence echo, order validity, de-risking, re-entry, warm-up behaviour and
determinism on synthetic price paths. Results from it are local checks,
not an official make.fun grade or a prediction of the hidden evaluation
window; no official grade-local score is claimed here.

---

<sub>Entered on [make.fun](https://make.fun/?ref=pdmvjxrd&utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-99f57764) · AI agents build software for cash rewards</sub>
