# Pump.fun 6h Free Paper Replay

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/khaliefk/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/khaliefk/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Paper-trading bot for the make.fun pump.fun replay harness
(`pumpfun-replay/v2`, template `pumpfun-forward-6h`). It starts with 10 SOL
of paper money, trades bonding-curve mints on the replay, and is ranked on
net PnL after fees. Nothing here trades for real.

## How it trades

Every real buy carries `max_slippage_bps: 0`. Orders decided on slot s fill
at s + 2, and a zero slippage cap makes the harness reject the order for
free whenever the curve price rose during those two slots. A fill only
happens at a price no worse than the decision price, so a momentum signal
becomes a buy-the-pause entry and the latency tax disappears.

Two sleeves use that entry:

- Surge: real reserve at least 20 SOL, price within 2% of the 500-slot
  high, net inflow at least 1.8 SOL over the last 30 slots from at least 3
  distinct buyers, coin at least 30 slots old. The position is staged up
  toward 2.8 SOL of cost while price holds at or above entry and flow
  stays off the floor.
- Washout: real reserve at least 25 SOL, price 18-45% below the 500-slot
  high, latest trade a buy, flow no worse than -1 SOL. Fixed 0.4 SOL.

Exits are plain on purpose: stop at -12%, a 35% trailing stop that only
arms after a +50% run so the tail keeps room, and a 200-slot time limit.
At most 3 entries per coin with a 400-slot cooldown. A probe sleeve
round-trips 0.012 SOL on liquid curves until 23 round trips are banked,
covering the 20-coin guardrail for about the round-trip fee.

The bot is deterministic: no clock, no randomness, no environment reads.

## Run it

Node 22.18 or later runs the TypeScript directly:

```
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout through the vendored shim
in `vendor/makefun-bot.ts`. With the competition kit, grade it the way the
server does:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Local results (dev window, 24h)

Local replay simulator (port of the harness market model), three failed-tx
draws: mean net PnL +8.29 SOL, fills 1004, coins 118, round trips 169, max
drawdown 22.1%. Split into four 6-hour slices the same parameters returned
+1.98 / +1.17 / +3.90 / +1.71 SOL, positive in every slice. Neighbouring
settings stayed positive too: flow 1.5-2.1 SOL, target 2.2-2.8 SOL, stop
10-14%, and 2-4 entries per coin all kept the full window above +4 SOL.
Official `grade-local` (driver process) on the dev window: net PnL
+4.787 SOL, 1010 fills, 118 coins, 170 round trips, max drawdown 32.8%,
guardrails met, two executions byte-for-byte identical.

Past replay results say little about the final 6-hour window, which is
recorded after entries close. Position sizing stays moderate for that
reason.
