# Pump.fun 6h Paper Sprint — Sharpest Trading Bot

![bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Muhsafsla3/pump-fun-6h-paper-sprint-sharpest-20261211/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Muhsafsla3/pump-fun-6h-paper-sprint-sharpest-20261211/reward.svg)

Entry for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) bounty on make.fun (referral: q57gty39).

## Strategy

A disciplined momentum bot for the `pumpfun-replay/v2` harness (10 SOL paper
capital, max 5 open positions, deterministic — no clock, no randomness, no
network):

- **Entry** — only young coins (created within ~3,000 slots) with proven
  demand (real SOL reserve 4–65 SOL), positive recent buy pressure over a
  ~150-slot window (buy volume above sell volume, several distinct buyers),
  and moderate price momentum that is not parabolic. One filled entry per
  coin; stake targets 0.4 SOL, capped by the per-batch 1%-of-reserve limit
  and free cash.
- **Exit** — sell the whole position in one order (saving tx fees) on
  take profit +40%, stop loss −25%, a trailing stop (arms at +20%, exits on
  an 18% fall from the peak), or a ~6,000-slot time stop for positions that
  never worked.
- **Guardrails** — if fewer than 20 coins have round-tripped past ~55% of
  the assumed ~54,000-slot window, entry filters relax and small 0.05 SOL
  filler stakes top the count up. New entries halt if equity drops more
  than 35% from starting capital, and everything is sold near the end of
  the window so round trips are recorded.

Run by the grader as `node main.ts`; the vendored SDK in
`vendor/makefun-bot.ts` speaks the harness protocol over stdin/stdout.
