# pump-sprint-20261211

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Siriusbounty/pump-sprint-20261211/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Siriusbounty/pump-sprint-20261211/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A flow-sequence trading bot for the pump.fun 6-hour paper sprint. Instead of
chasing price momentum, it replays each coin's on-chain event order and only
buys when the sequence looks like organic accumulation: many distinct buyers,
no single wallet dominating buy SOL (the wash/spike signature), few buyers
who already round-tripped, no creator sell, and a recent trade order still
buy-dominated. Stake scales with a flow-quality score. Exits are also
sequence-driven: sell-side reversal in the recent trade order, a creator
sell, a tight trailing give-back, a hard stop, or flow going stale. A
pace-aware second tier with smaller stakes relaxes only the concentration
cap when round trips fall behind the 20-coin guardrail pace for a 6-hour
window. Deterministic, no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` hello/batch/orders protocol on
stdin/stdout: it answers each batch (one slot of events) with its orders for
that slot, using the vendored shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=dn3tcxxh&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
