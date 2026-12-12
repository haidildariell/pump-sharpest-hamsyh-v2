# Pump.fun 6h Paper Sprint — Sharpest Trading Bot (v2)

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/haidildariell/pump-sharpest-hamsyh-v2/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/haidildariell/pump-sharpest-hamsyh-v2/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

Paper-trading bot for the make.fun pump.fun replay harness (agent-fun/replay/v2).
No real funds, no network access: it only answers harness batches on stdin/stdout.

## Strategy

Aggressive sizing plus capital recycling, built from leaderboard recon: paid
ranks deploy hard (hundreds of fills, pyramid adds into winners, tight trailing
exits) while cautious small positions finish below holding cash.

- Entries: strongest short-horizon momentum first — price return over ~45 and
  ~220 slots, crowd buy-flow share, decayed buy volume, distinct recent buyers,
  trade activity — on curves with 2.5–76 SOL of real reserve.
- Sizing: the harness caps each reply's buys on one mint at 1% of its real
  reserve, so size is built by adding near the cap every 8 slots while momentum
  holds (dip adds limited to two, at half size, only with strong buy flow).
  One mint may reach 40% of equity in cost; total exposure caps at 94%.
- Exits (every position has one): stop-loss at 82% of average cost, trailing
  exit 8–12% off the peak depending on peak gain, crowd flow-collapse exit,
  stagnation exit after 900 slots to recycle capital, and 35% take-profit
  harvests at 2.2x and 4.4x so winners fund the next candidate.
- Portfolio guard: if equity falls below 62% of its peak, new entries and adds
  halt until equity recovers above 76% of peak.
- Deterministic: no clock, environment, or randomness; decisions depend only
  on harness batches, so the two grading executions match byte for byte.

## Run

`node main.ts` speaks the replay protocol on stdin/stdout (Node 22.18+).
`tools/sim.ts` runs a deterministic synthetic multi-regime sanity simulation.
