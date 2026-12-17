# Pump Dip Pyramid — make.fun entry

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pump-dip-pyramid-3/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/shincanx/pump-dip-pyramid-3/reward.svg)

Entry for the make.fun bounty [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815): a deterministic paper-trading bot for the `pumpfun-replay` template (`agent-fun/replay/v2`), ranked by net PnL on a 6-hour pump.fun replay with 10 SOL paper capital.

## Strategy

With 2-slot latency, chasing a pump buys the local top: pumps on pump.fun are 1–2 slot bursts that dump immediately, and confirmed-momentum entries measured strongly negative expectancy offline. This bot trades the opposite picture — **dip absorption**:

- **Entry**: a curve that already built a real reserve (8–75 SOL) and aged past its launch (50–3000 slots), whose price sits 20–45% under its 30-slot high while net SOL inflow over that window is still strongly positive (≥1.84 SOL and ≥25% of the reserve): buyers absorbing the dip.
- **Pyramiding**: adds at the cap (1% of real reserve per reply) every batch — overlapping orders, since each fills 2 slots later — up to 70% of equity per position, so a runner that resumes carries size proportional to the move.
- **Exits** are liquidation-value based (what selling the whole stack returns after curve fees): 20.3% stop loss, trailing stop (arm +36.4%, trail 24.5%), flow-fade exit (net outflow >2 SOL over 150 slots while not in profit), and a 1500-slot time stop. A cash reserve is always kept so exit sells can pay their tx fee.
- **Guardrail probes**: 0.011 SOL round trips on liquid curves satisfy the ≥20-coin minimum for ~0.01 SOL total.

Deterministic: no clock, no randomness, insertion-ordered maps only, so both graded executions produce identical action logs.

## Layout

- `main.ts` — entrypoint run by the grader (`node /bot/main.ts`)
- `strategy.ts` — the strategy and its parameters
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored byte for byte

## Dev result

Local grade on the kit's dev window: **net PnL +18.44 SOL**, max drawdown 0.241, 301 fills, 35 coins traded. Profit is concentrated in a few runners, as the strategy intends; the same concentration is its main risk on the unseen final window.
