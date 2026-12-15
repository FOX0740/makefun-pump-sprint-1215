# Pump.fun 6H Paper Sprint — momentum + liquidity filter bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/FOX0740/makefun-pump-sprint-1215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/FOX0740/makefun-pump-sprint-1215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
(referral code `89k0z65b`). Paper money only — no real funds are traded.

## Strategy

A deterministic TypeScript bot (`main.ts`, Node 22, vendored SDK shim in
`vendor/makefun-bot.ts`) for the `pumpfun-replay` / `agent-fun/replay/v2`
protocol: 10 SOL paper capital, at most 5 open positions, orders capped at
1% of a curve's real SOL reserve.

**Entries** — one shot per coin, only when demand is already proven:

- Real SOL reserve in a mid range (enough liquidity to exit, not so mature
  that the easy multiple is gone), coin younger than ~1 hour.
- At least 12 trades from at least 8 distinct buyers.
- Recent flow: buy volume at least 1.6× sell volume over the last 25 trades,
  at least 5 distinct recent buyers, and no single whale buy dominating
  (>45% of recent buy volume is rejected).
- Momentum: price up 15%–250% versus a few minutes ago, under 6× its first
  seen price, and no more than 18% below its recent peak (no falling knives,
  no parabolic chases).
- Candidates are scored (momentum, flow ratio, buyer breadth, reserve fit,
  buy volume) and the best fill the free slots. Stake is 0.10–0.30 SOL
  scaled by score, always within the reserve cap and at least 0.02 SOL.

**Exits** — fast recycling so slots turn over many times in 6 hours:

- Take profit at +85%, stop loss at −20% (marked on a constant-product
  estimate net of curve fees). Winners are rare and carry the book, so
  they are given room to run.
- Trailing give-back: once peak PnL reaches +30%, exit if it falls to 60%
  of that peak.
- Time stops: ~16 minutes if the trade has not reached +8%, ~40 minutes
  regardless.
- Flow collapse (recent sell volume >2.2× buy volume) or liquidity drain
  (real reserve down >35% from entry while underwater).

**Guardrails** — the competition requires a ≥0.01 SOL round trip on at
least 20 coins and ≤50% drawdown. Stakes clear the round-trip floor by
design, and if completed round trips fall behind the pace a 6-hour window
needs, entry filters loosen progressively (never below a basic liquidity +
net-buy-flow floor). New entries stop late in the window once the
round-trip count is safely met. Small stakes (≤0.30 SOL of 10 SOL) keep
drawdown far from the limit.

The bot is fully deterministic: no clock, no randomness, no network, no
environment reads — two executions produce byte-identical action logs.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

## License

MIT — see [LICENSE](LICENSE).
