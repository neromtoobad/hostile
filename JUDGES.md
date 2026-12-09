# Hostile for judges

Hostile is a fantasy stock league on Base. Every draft pick is a real Coinbase stock token bought on Aerodrome, and each week the loser hands 10% of every share they hold to the winner. For people without a league, **Play solo** races your 1 to 3 stocks against the average move of all 25, with per-stock pots of real shares.

## Verify in 2 minutes (no wallet, no sign-in)

| Do this | You see |
|---|---|
| `git clone --recursive https://github.com/neromtoobad/hostile && cd hostile/tools && npm ci && npm run check` | PASS or FAIL for each claim, read live from Base mainnet: all four contracts (factory, league coins, two solo ladders) deployed from the recorded transactions and source-verified on Sourcify, the solo ladders using the same stocks and pools as the factory, 25 stock/USDC pools with a 30-minute price history, the Stonks Exchange contracts, the app, the share card. It also prints how many leagues exist and what the keeper has sent. The last run is saved in [evidence/check-live.json](evidence/check-live.json) |
| Open [hostile.nerom.site](https://hostile.nerom.site) | The 25 draftable stocks with prices read live from their Aerodrome pools. Each mascot hops or sulks with its stock's real 30-minute move |
| Open [LeagueFactory on BaseScan](https://basescan.org/address/0xde8bEbCeeAC160DeC0C09C2286a1d29a564ee997#internaltx) | Every league ever created (each one is its own contract) |
| Open [evidence/dry-run-58992480.json](evidence/dry-run-58992480.json) | A full season played against real Base mainnet state: 8 real stock buys, a league coin launched on the real Stonks Exchange launcher, 4 weekly 10% slices, a champion |
| Open [hostile.nerom.site/solo](https://hostile.nerom.site/solo) | The solo ladders read live from Base: round clock, players, pots |
| Open [hostile.nerom.site/solo?entry=0](https://hostile.nerom.site/solo?entry=0) or [evidence/solo-mainnet-run-0.json](evidence/solo-mainnet-run-0.json) | The first real solo run on mainnet: $5 of AAPL, three 1-hour rounds each settled by the keeper bot, all three won against the market, shares sent home. Every step has its Basescan link |
| Open [evidence/dry-run-solo-67545227.json](evidence/dry-run-solo-67545227.json) | Two solo rounds on real Base mainnet state: 6 real buys, an outside buyer pumping one stock each round, shares paid into and out of the pots, all sent home |
| `cd contracts && forge test` | 40 passing tests (15 of them for solo play) |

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

**4. In solo play, can someone pump a stock to beat the market?**
- Rounds are scored from each pool's 30-minute TWAP at the exact round end (`contracts/src/SoloLadder.sol:226`), and entry buys have the same guards as the draft (`:360`, `:376`).
- "The market" is the average of all 25 stocks, so pumping one stock you hold also lifts the market by a twenty-fifth of that move.
- It can still be done, at a cost. In the solo dry run an outside buyer spent $25,000 on HOOD, then on MSTR (only so prices would move at all in a simulation). On real pool state that moved HOOD's 30-minute average about 0.8% and MSTR's about 1.6%, and the player holding each one won that round. The pumper pays that price impact, and a win takes at most 10% of each holding, only from the pots of the stocks they hold.
- If prices can't be read exactly because a round was settled too late, the round is void and nothing moves (`:191`, `:243`).

**5. What happens if Coinbase blocks a winner's wallet?**
- The league can't stall. The shares are held for that wallet (`League.sol:430`) and can be claimed to any other wallet (`:438`). Solo ladders do the same (`SoloLadder.sol:390`, `:398`).
- If Coinbase blocks the league contract itself, its shares wait until Coinbase unblocks it. The README's Trust model says so.

## Where the rest is

- What's real, what's simulated, and the full claims table with `file:line`: [README](README.md).
- What is not built yet: [README → Not built yet](README.md#not-built-yet).
