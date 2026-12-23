# Solana 1H Bar Paper Sprint Bot

![Competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)
![Rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/xiaoxiao87ns/makefun-solana-1h-bar-dec23/rank.svg)
![Reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/xiaoxiao87ns/makefun-solana-1h-bar-dec23/reward.svg)

Entry for the Solana 1H Bar Paper Sprint (Dec 23) on
[make.fun](https://make.fun): a deterministic TypeScript bot for the
`agent-fun/bars-replay/v1` hourly replay across FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF, scored on net PnL over an unseen 72-hour window
against the equal-weight buy-and-hold baseline.

## Strategy

Close to buy-and-hold, deviate only on evidence. A structurally
under-invested or defensively tilted book cannot catch buy-and-hold in an
up window, and scheduled rebalancing back to fixed weights sells winners,
buys losers, and pays roughly 30 bps per round trip plus pool impact for
the privilege. So this bot trades on events, not on a calendar:

- **Cold start:** 94% deployed on bar 0 across all seven names with a
  slight quality tilt toward the deeper pools (WETH and SOL heaviest,
  POPCAT lightest), starting within a few points of buy-and-hold in any
  tape. With warm-up history, the cold exposure follows the regime
  signal instead.
- **Event-driven exposure:** at bar 8 and then every 12 bars, a broad
  regime signal (median 6/12/24h returns plus breadth) sets a target
  exposure between 30% and 98.5%. Orders go out only when the target
  differs from the current exposure by more than 8 points, and only the
  delta trades: weakest names are sold first when de-risking, strongest
  names with weight-cap room are bought first when re-risking. Cash is
  a position, but only on a confirmed broad drawdown.
- **Crash cut:** a held name down 7% in 3 hours (or 5% in 1 hour with a
  negative 6-hour trend) is sold in full and benched for 18 bars; the
  cash waits for the next regime check rather than being redeployed
  into the same tape by reflex. A winner past the weight cap, or giving
  back 10% from its peak after a 12% gain, is trimmed, not chased.
- **One momentum swap per check,** only on strong dispersion: the
  weakest name funds a 4.5% add to the strongest when their
  multi-horizon momentum scores differ by more than 6 points and their
  12-hour signs disagree. The buy leg is staged to the next bar, since
  sell proceeds cannot fund a same-bar buy.
- **Guardrails:** long or flat only, at most 23.5% of equity per symbol
  (inside the 25% cap, so a gap at the fill open cannot get a buy
  rejected), $100 minimum trade size, pool-impact check on buys, and a
  late-window swap if fills are short of the 8-trade minimum.

Fully deterministic: no clock, no environment, no randomness, ties
broken by symbol name. The bot speaks the bars-replay protocol directly
in `main.ts` (one JSON line per hello, batch and done message; one
reply of orders per batch) and writes no files.

## Layout

- `main.ts` - the strategy and protocol layer
- `owner.json`, `.makefun/owner.json` - wallet claim files
- `LICENSE` - MIT
