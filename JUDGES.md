# Hostile for judges

Hostile is a fantasy stock league on Base. Every draft pick is a real Coinbase stock token bought on Aerodrome, and each week the loser hands 10% of every share they hold to the winner.

## Verify in 2 minutes (no wallet, no sign-in)

| Do this | You see |
|---|---|
| `git clone --recursive https://github.com/neromtoobad/hostile && cd hostile/tools && npm ci && npm run check` | PASS or FAIL for each claim, read live from Base mainnet: both contracts deployed from the recorded transactions, both source-verified on Sourcify, 25 stock/USDC pools with a 30-minute price history, the Stonks Exchange contracts, the app, the share card. It also prints how many leagues exist and what the keeper has sent. The last run is saved in [evidence/check-live.json](evidence/check-live.json) |
| Open [hostile.nerom.site](https://hostile.nerom.site) | The 25 draftable stocks with prices read live from their Aerodrome pools. Each mascot hops or sulks with its stock's real 30-minute move |
| Open [LeagueFactory on BaseScan](https://basescan.org/address/0xde8bEbCeeAC160DeC0C09C2286a1d29a564ee997#internaltx) | Every league ever created (each one is its own contract) |
| Open [evidence/dry-run-58992480.json](evidence/dry-run-58992480.json) | A full season played against real Base mainnet state: 8 real stock buys, a league coin launched on the real Stonks Exchange launcher, 4 weekly 10% slices, a champion |
| `cd contracts && forge test` | 25 passing tests |

## The questions we'd ask, answered with code

**1. Can a player pump a stock to win the week?**
- Scores come from each pool's 30-minute average price (TWAP) at the exact end of the week, not from the price when someone settles: `contracts/src/League.sol:377`, `contracts/src/lib/PoolPrice.sol:24`.
- A draft buy is refused while the price is off its TWAP (`League.sol:267`) or if the buy itself would move the price too far (`League.sol:283`).
- Only the 25 most liquid stocks can be drafted (pools over $100K; `contracts/script/stocks.base.json`). A $5K buy moves NVDA about 0.03%.

**2. Who can take the money?**
- No one. Shares only leave a league through the game rules: the 10% slice to the week's winner (`League.sol:387`), the season end, when every manager's bag goes home and the champion takes the treasury (`:405`), and claims of shares held for a blocked wallet (`:438`).
- USDC only leaves to refund a manager who leaves before the draft (`League.sol:176`) or to pay the pool being bought from, capped at that buy's budget (`:290`).
- The factory owner can only change the stock list that new leagues copy (`contracts/src/LeagueFactory.sol:45`). Existing leagues keep theirs.
- `settleWeek` (`League.sol:331`) and `autopick` (`:220`) have no access check. The keeper bot calls them, and so can any player.

**3. Has a real league been played on mainnet?**
- `npm run check` answers this live: it lists every league the factory has created, its phase and its settled weeks.
- Before the first one, the proof was the dry run above: the real contracts, the real stock tokens and the real Stonks Exchange, simulated at one Base block with no money moved.

**4. What happens if Coinbase blocks a winner's wallet?**
- The league can't stall. The shares are held for that wallet (`League.sol:430`) and can be claimed to any other wallet (`:438`).
- If Coinbase blocks the league contract itself, its shares wait until Coinbase unblocks it. The README's Trust model says so.

## Where the rest is

- What's real, what's simulated, and the full claims table with `file:line`: [README](README.md).
- What is not built yet: [README → Not built yet](README.md#not-built-yet).
