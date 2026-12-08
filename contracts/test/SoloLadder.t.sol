// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {SoloLadder} from "../src/SoloLadder.sol";
import {MockToken} from "./mocks/MockToken.sol";
import {MockPool} from "./mocks/MockPool.sol";

/// Unit tests for solo play (you vs the market) on local mocks. The mainnet path is checked by
/// tools/live-dry-run-solo.mjs against real Base state.
contract SoloLadderTest is Test {
    uint256 constant N_STOCKS = 8;
    uint256 constant ROUND = 1 hours;
    uint256 constant PER_PICK = 10e6; // $10 a stock

    MockToken usdc;
    MockToken[] stockTokens;
    MockPool[] pools;
    SoloLadder ladder;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockToken("USDC", 6);
        address[] memory tokens = new address[](N_STOCKS);
        address[] memory poolAddrs = new address[](N_STOCKS);
        for (uint256 i; i < N_STOCKS; i++) {
            MockToken t = new MockToken(string.concat("STK", vm.toString(i)), 8);
            MockPool p = new MockPool(address(usdc), address(t), i % 2 == 0, int24(int256(50_000 + i * 100)), 1e18);
            t.mint(address(p), 1e18);
            stockTokens.push(t);
            pools.push(p);
            tokens[i] = address(t);
            poolAddrs[i] = address(p);
        }
        ladder = new SoloLadder(address(usdc), "Quick", block.timestamp, ROUND, tokens, poolAddrs);
        address[3] memory people = [alice, bob, carol];
        for (uint256 i; i < 3; i++) {
            usdc.mint(people[i], 1_000e6);
            vm.prank(people[i]);
            usdc.approve(address(ladder), type(uint256).max);
        }
    }

    // ───────────── helpers ─────────────

    function _picks(uint8 a) internal pure returns (uint8[] memory p) {
        p = new uint8[](1);
        p[0] = a;
    }

    function _picks(uint8 a, uint8 b) internal pure returns (uint8[] memory p) {
        p = new uint8[](2);
        (p[0], p[1]) = (a, b);
    }

    function _enter(address who, uint8[] memory picks, uint8 rounds) internal returns (uint256 id) {
        vm.prank(who);
        id = ladder.enter(picks, PER_PICK, new uint256[](picks.length), rounds);
    }

    function _tickOf(uint256 stockId) internal view returns (int24) {
        int24 t = pools[stockId].tick();
        return pools[stockId].usdcIsToken0() ? -t : t;
    }

    /// Moves a stock's price by `delta` ticks (+100 ≈ +1%).
    function _move(uint256 stockId, int24 delta) internal {
        pools[stockId].setStockTick(_tickOf(stockId) + delta);
    }

    /// Goes to just after the end of round `r` and settles everything that is due.
    function _settleThrough(uint256 r) internal {
        vm.warp(ladder.roundEnd(r) + 1 minutes);
        ladder.settle(50);
    }

    // ───────────── entering ─────────────

    function test_enter_buys_each_pick_at_once_and_starts_next_round() public {
        vm.warp(block.timestamp + 10 minutes); // mid round 0
        uint256 id = _enter(alice, _picks(1, 2), 3);
        SoloLadder.Entry memory e = ladder.entryAt(id);
        assertEq(e.player, alice);
        assertEq(e.firstRound, 1, "plays from the next round");
        assertEq(e.lastRound, 3);
        assertEq(usdc.balanceOf(alice), 1_000e6 - 2 * PER_PICK);
        assertEq(ladder.holding(id, 1), PER_PICK, "mock pool pays 1 share unit per USDC unit");
        assertEq(stockTokens[1].balanceOf(address(ladder)), PER_PICK, "the ladder holds the real tokens");
        (bool live, uint256 liveId) = ladder.liveEntryOf(alice);
        assertTrue(live);
        assertEq(liveId, id);
    }

    function test_enter_rejects_bad_choices() public {
        vm.startPrank(alice);
        vm.expectRevert("Solo: same stock twice");
        ladder.enter(_picks(1, 1), PER_PICK, new uint256[](2), 1);
        vm.expectRevert("Solo: 1 to 10 rounds");
        ladder.enter(_picks(1), PER_PICK, new uint256[](1), 11);
        vm.expectRevert("Solo: amount");
        ladder.enter(_picks(1), 1, new uint256[](1), 1);
        uint8[] memory four = new uint8[](4);
        (four[0], four[1], four[2], four[3]) = (0, 1, 2, 3);
        vm.expectRevert("Solo: pick 1 to 3 stocks");
        ladder.enter(four, PER_PICK, new uint256[](4), 1);
        ladder.enter(_picks(1), PER_PICK, new uint256[](1), 1);
        vm.expectRevert("Solo: you already have a live entry");
        ladder.enter(_picks(2), PER_PICK, new uint256[](1), 1);
        vm.stopPrank();
    }

    function test_buy_refused_while_price_is_off_its_twap() public {
        vm.warp(block.timestamp + 40 minutes);
        _move(3, 500); // a sudden 5% jump the 30-min TWAP hasn't caught up with
        vm.prank(alice);
        vm.expectRevert("Solo: price off its TWAP, try later");
        ladder.enter(_picks(3), PER_PICK, new uint256[](1), 1);
    }

    function test_settle_waits_for_the_round_to_end() public {
        vm.expectRevert("Solo: round not over");
        ladder.settle(1);
    }

    // ───────────── rounds ─────────────

    function test_losing_to_the_market_puts_ten_percent_in_the_pot() public {
        uint256 id = _enter(alice, _picks(1), 1); // plays round 1
        _settleThrough(0); // marks the start of round 1
        _move(1, -400); // alice's stock falls 4% while the rest hold still
        _settleThrough(1);
        assertEq(uint256(ladder.entryResult(id, 1)), uint256(SoloLadder.Result.Lost));
        assertEq(ladder.pot(1), PER_PICK / 10, "10% of alice's shares went into the pot");
        assertEq(ladder.marketMove(1), -400 / 8, "market = average move of all 8 stocks");
        assertEq(ladder.entryMove(id, 1), -400);
        // Her entry was one round long, so the other 90% went home.
        assertEq(stockTokens[1].balanceOf(alice), PER_PICK - PER_PICK / 10);
        (bool live,) = ladder.liveEntryOf(alice);
        assertFalse(live);
    }

    function test_beating_the_market_takes_from_the_pot_shared_by_holdings() public {
        // Round 1: alice loses with stock 1 and fills the stock-1 pot.
        _enter(alice, _picks(1), 1);
        _settleThrough(0);
        _move(1, -400);
        _settleThrough(1);
        uint256 potBefore = ladder.pot(1);
        assertEq(potBefore, 1e6);

        // Round 3: bob ($10) and carol ($30 in three stocks incl. stock 1) both beat the market.
        uint256 b = _enter(bob, _picks(1), 1);
        vm.prank(carol);
        uint8[] memory three = new uint8[](3);
        (three[0], three[1], three[2]) = (1, 2, 3);
        uint256 c = ladder.enter(three, PER_PICK, new uint256[](3), 1);
        _settleThrough(2); // marks the start of round 3
        _move(1, 400);
        _move(2, 200);
        _move(3, 200);
        _settleThrough(3);

        assertEq(uint256(ladder.entryResult(b, 3)), uint256(SoloLadder.Result.Won));
        assertEq(uint256(ladder.entryResult(c, 3)), uint256(SoloLadder.Result.Won));
        // Each wants 10% of its 10e6 stock-1 shares = 1e6; the pot (1e6) is split by holdings,
        // 50/50, so each takes 0.5e6.
        assertEq(stockTokens[1].balanceOf(bob), PER_PICK + 0.5e6);
        assertEq(stockTokens[1].balanceOf(carol), PER_PICK + 0.5e6);
        assertEq(ladder.pot(1), 0);
        // Stocks 2 and 3 had empty pots: carol keeps exactly what she bought.
        assertEq(stockTokens[2].balanceOf(carol), PER_PICK);
    }

    function test_a_winner_takes_at_most_ten_percent() public {
        // Fill the stock-1 pot with 3 losses of alice's.
        _enter(alice, _picks(1), 3);
        _settleThrough(0);
        for (uint256 r = 1; r <= 3; r++) {
            _move(1, -400);
            _settleThrough(r);
        }
        uint256 potBefore = ladder.pot(1);
        assertGt(potBefore, PER_PICK / 10);

        uint256 b = _enter(bob, _picks(1), 1);
        _settleThrough(4);
        _move(1, 600);
        _settleThrough(5);
        assertEq(uint256(ladder.entryResult(b, 5)), uint256(SoloLadder.Result.Won));
        assertEq(stockTokens[1].balanceOf(bob), PER_PICK + PER_PICK / 10, "capped at 10%");
        assertEq(ladder.pot(1), potBefore - PER_PICK / 10, "the rest waits for the next winner");
    }

    function test_tie_moves_nothing() public {
        uint256 id = _enter(alice, _picks(1), 1);
        _settleThrough(0);
        _settleThrough(1); // no price moved: alice's move 0 = market 0
        assertEq(uint256(ladder.entryResult(id, 1)), uint256(SoloLadder.Result.Tie));
        assertEq(stockTokens[1].balanceOf(alice), PER_PICK);
        assertEq(ladder.pot(1), 0);
    }

    function test_score_uses_price_at_round_end_not_settle_time() public {
        uint256 id = _enter(alice, _picks(1), 1);
        _settleThrough(0);
        _move(1, 400); // up during round 1
        vm.warp(ladder.roundEnd(1) + 20 minutes);
        _move(1, -1200); // crashes after the round ended, before anyone settles
        vm.warp(ladder.roundEnd(1) + 25 minutes);
        ladder.settle(1);
        assertEq(uint256(ladder.entryResult(id, 1)), uint256(SoloLadder.Result.Won), "round-end TWAP counts");
    }

    function test_settle_far_too_late_voids_the_round() public {
        uint256 id = _enter(alice, _picks(1), 1);
        _settleThrough(0);
        _move(1, -400);
        // Real pools keep a limited price history; settle long after it runs out.
        for (uint256 i; i < N_STOCKS; i++) pools[i].setHistoryLimit(1 days);
        vm.warp(ladder.roundEnd(1) + 3 days);
        ladder.settle(1);
        assertEq(uint256(ladder.entryResult(id, 1)), uint256(SoloLadder.Result.Void));
        assertEq(stockTokens[1].balanceOf(alice), PER_PICK, "nothing moved, everything went home");
        assertEq(ladder.pot(1), 0);
    }

    function test_a_start_price_read_too_late_voids_the_next_round() public {
        uint256 id = _enter(alice, _picks(1), 1); // plays round 1
        for (uint256 i; i < N_STOCKS; i++) pools[i].setHistoryLimit(1 days);
        vm.warp(ladder.roundEnd(0) + 2 days); // round 0 settled far too late: round 1's start is unknown
        _move(1, -400);
        ladder.settle(1);
        assertFalse(ladder.marksExact());
        vm.warp(ladder.roundEnd(1) + 1 minutes);
        ladder.settle(50);
        // Many rounds have passed by now; alice's round 1 is void, nothing moved.
        assertEq(uint256(ladder.entryResult(id, 1)), uint256(SoloLadder.Result.Void));
        assertEq(stockTokens[1].balanceOf(alice), PER_PICK);
    }

    function test_rounds_nobody_plays_are_skipped_and_new_players_start_clean() public {
        vm.warp(ladder.roundEnd(20) + 1 minutes);
        ladder.settle(50);
        assertEq(ladder.roundsSettled(), 21);
        uint256 id = _enter(alice, _picks(1), 1); // plays round 22
        _settleThrough(21);
        _move(1, -400);
        _settleThrough(22);
        assertEq(uint256(ladder.entryResult(id, 22)), uint256(SoloLadder.Result.Lost));
    }

    function test_blocked_wallet_is_owed_and_claims_to_another_wallet() public {
        _enter(alice, _picks(1), 1);
        _settleThrough(0);
        stockTokens[1].setBlocked(alice, true);
        _settleThrough(1);
        assertEq(stockTokens[1].balanceOf(alice), 0);
        assertEq(ladder.owed(alice, address(stockTokens[1])), PER_PICK);
        address fresh = makeAddr("fresh");
        vm.prank(alice);
        ladder.claim(address(stockTokens[1]), fresh);
        assertEq(stockTokens[1].balanceOf(fresh), PER_PICK);
    }

    function test_after_going_home_a_player_can_enter_again() public {
        _enter(alice, _picks(1), 1);
        _settleThrough(0);
        _settleThrough(1);
        uint256 again = _enter(alice, _picks(4), 2);
        assertEq(ladder.entryAt(again).firstRound, 3, "entered during round 2, plays from round 3");
        assertEq(ladder.liveEntries().length, 1);
    }

    function test_swap_callback_only_from_the_active_pool() public {
        vm.expectRevert("Solo: not the active pool");
        ladder.uniswapV3SwapCallback(1, 0, "");
    }
}
