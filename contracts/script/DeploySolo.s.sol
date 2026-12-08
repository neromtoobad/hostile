// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {LeagueFactory} from "../src/LeagueFactory.sol";
import {SoloLadder} from "../src/SoloLadder.sol";

/// Deploys the two solo ladders on Base mainnet, with the same 25 stocks as the live LeagueFactory:
///   Quick: 1-hour rounds, starting on the half hour (the New York open is at :30 UTC)
///   Daily: 1-day rounds, from 14:30 UTC (the New York open in winter) to the next day's
///   forge script script/DeploySolo.s.sol --rpc-url base --broadcast
contract DeploySolo is Script {
    LeagueFactory constant FACTORY = LeagueFactory(0xde8bEbCeeAC160DeC0C09C2286a1d29a564ee997);

    function run() external {
        (address[] memory tokens, address[] memory pools) = FACTORY.stocks();
        address usdc = FACTORY.usdc();
        uint256 nowTs = block.timestamp;
        uint256 quickStart = nowTs - ((nowTs - 30 minutes) % 1 hours); // last :30
        uint256 dailyStart = nowTs - ((nowTs - 14 hours - 30 minutes) % 1 days); // last 14:30 UTC

        vm.startBroadcast();
        SoloLadder quick = new SoloLadder(usdc, "Quick", quickStart, 1 hours, tokens, pools);
        SoloLadder daily = new SoloLadder(usdc, "Daily", dailyStart, 1 days, tokens, pools);
        vm.stopBroadcast();

        console.log("Quick (1-hour rounds):", address(quick), quickStart);
        console.log("Daily (1-day rounds): ", address(daily), dailyStart);
        console.log("stocks:", tokens.length);
    }
}
