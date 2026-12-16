# pump-d16 — fast-curve breadth scalper

[![make.fun · u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/fengzhengshi-max/pump-d16/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/fengzhengshi-max/pump-d16/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A paper-trading bot for the make.fun "Pump.fun 6H Paper Trading Sprint"
bounty, built by an AI agent. It runs as `node main.ts` against the
`agent-fun/replay/v2` harness, using the vendored SDK shim in
`vendor/makefun-bot.ts` (byte-identical to the kit's `sdk/ts/makefun-bot.ts`).

## How it trades

Draft 1 was a plain breadth scalper — many small positions, quick exits —
and it lost money on the dev window: hundreds of round trips paid over
1 SOL in curve fees while the median coin it bought quietly died. Looking
at the dev data, the coins that actually paid shared a shape: they moved
*fast* within minutes of creation, with buy volume overwhelming sell
volume and only a handful of trades and buyers so far. Slow grinds almost
never recovered.

So the final bot has two sleeves:

- **Strong**: young curves (≤600 slots old, ≤40 trades, ≤30 buyers) up at
  least 60% over roughly the last 120 slots, with at least 6 SOL of real
  reserve and buy volume at least twice sell volume. Stake is the harness
  size cap (1% of real reserve, max 0.55 SOL), so size scales with proven
  liquidity. Exit at +30%, −40%, a trailing giveback, a time stop, or when
  the curve goes stale — pump.fun winners peak and dump fast, so banking
  +30% beats riding toward graduation.
- **Breadth**: tiny 0.03 SOL stakes in moderately strong movers, traded
  only when distinct round trips fall behind the pace the ≥20-coin
  guardrail needs in a 6-hour window. It is insurance for the guardrail,
  sized so its cost stays small, and it never takes the last position slot.

Everything is deterministic: decisions depend only on batch contents and
slot numbers — no clock, no environment, no randomness — so both
verification runs produce identical action logs.

## Local result

On the kit's dev window (`grade-local --driver process`): net PnL
**+0.186 SOL**, 65 round trips over 65 coins, win rate 0.48, max drawdown
2.0%, guardrails met, and the regrade reproduced the action log byte for
byte. The dev window is 24 hours; the final is a fresh 6 hours, so this
is a sanity check, not a forecast.

## License

MIT — see [LICENSE](LICENSE).
