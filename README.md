# Pump.fun 6H Paper Sprint: Quiet Accumulation Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/hitomiinaraa/pump-paper-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/hitomiinaraa/pump-paper-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

## Strategy

A deterministic paper-trading bot for the pumpfun-replay template
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL). Paper
money only; no real funds are traded.

The design came from measuring the dev window rather than guessing.
Chasing coins that had already ripped bought the top, and any coin whose
creator had sold never recovered. The entries that paid were quiet ones:
a coin that survived its first minutes, held a few SOL of real reserves,
and sat roughly flat in price while buy flow ran at twice the sell flow.
So the bot runs two tiers:

- Big tier (at most 3 of the 5 position slots): quiet-accumulation
  entries only, never on a creator-sold coin. Positions are sized up
  with adds only while green and still rising, then held patiently with
  a wide stop and a late-arming trailing exit, so a few large winners
  pay for the losers.
- Small tier (the remaining slots): minimum-size, fast-cycling trades
  on merely-decent coins, so the 20-coin round-trip guardrail is met
  inside six hours without forcing the big tier to churn.

Entry standards relax automatically if the distinct-coin pace falls
behind. Decisions read only the batch stream, ties break on the mint
address, and no clock or randomness is consulted, so two executions
produce identical action logs.

## Run and grade

The entrypoint is `main.ts` at the repository root and runs on Node
22.18 or later with no build step and no dependencies; `vendor/`
holds the kit's bot shim. The bot speaks the replay protocol on
stdin/stdout and is driven by the harness, not run standalone.

To grade it locally, from the competition kit directory:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker

On the published dev window this entry finished with positive net PnL
after all fees, met the guardrails (at least 20 coins with a round
trip of 0.01 SOL or more, maximum drawdown well under 50%), and
reproduced byte for byte across the grader's two executions.
