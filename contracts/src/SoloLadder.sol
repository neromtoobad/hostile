// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IClPool} from "./interfaces/IClPool.sol";
import {PoolPrice} from "./lib/PoolPrice.sol";
import {TokenTransfer} from "./lib/TokenTransfer.sol";

/// @title Hostile solo: you vs the market
/// @notice Play alone. Pick 1 to 3 stocks; each pick is a real stock token bought on Aerodrome
/// right away and held here for you. Rounds run on a fixed clock for everyone. Each round, your
/// stocks' average move is compared with the average move of every stock on the list, both read
/// from each pool's 30-minute onchain price history (TWAP):
///   - Lose to the market: 10% of each of your holdings goes into that stock's pot.
///   - Beat the market: you take up to 10% more of each holding from that stock's pot, shared
///     between the round's winners in proportion to what they hold.
///   - Tie: nothing moves.
/// When your last round is settled, everything you hold goes to your wallet.
/// @dev No owner. No one can set a price, move shares, take the pots or pause. Anyone can settle.
contract SoloLadder {
    using TokenTransfer for address;

    struct Stock {
        address token; // Coinbase B20 stock token (8 decimals)
        address pool; // Aerodrome Slipstream stock/USDC pool
        bool usdcIsToken0;
    }

    struct Entry {
        address player;
        uint32 firstRound; // the first round this entry plays (the one after it was made)
        uint32 lastRound;
        bool released; // shares sent home
        uint8[] picks;
    }

    enum Result {
        None, // not played (yet)
        Won,
        Lost,
        Tie,
        Void // a price could not be read for the exact round boundary, so nothing moved
    }

    uint256 public constant SLICE_BPS = 1000; // 10% of each holding, lost or won per round
    uint32 public constant TWAP_WINDOW = 30 minutes;
    int24 public constant MAX_SPOT_GAP = 150; // ticks (~1.5%): refuse to buy while price is off its TWAP
    int24 public constant MAX_FILL_GAP = 300; // ticks (~3%): refuse a buy that moves price this far
    uint256 public constant MAX_PICKS = 3;
    uint256 public constant MAX_ROUNDS = 10;
    uint256 public constant MAX_LIVE = 50; // live entries at once, so a settle always fits in a block
    uint256 public constant MIN_PER_PICK = 1e5; // $0.10
    uint256 public constant MAX_ENTRY = 1_000e6; // $1,000 per entry

    address public immutable usdc;
    uint256 public immutable start; // when round 0 begins
    uint256 public immutable roundLength; // seconds
    string public name;

    Stock[] internal _stocks;
    Entry[] internal _entries;
    mapping(uint256 => mapping(uint256 => uint256)) public holding; // entry => stock id => tokens
    mapping(address => uint256) internal _liveEntryPlusOne; // one live entry per wallet
    uint256[] internal _live; // entries not yet released
    mapping(uint256 => uint256) internal _livePosPlusOne;

    /// @notice Shares lost by players, waiting for future winners. Per stock id.
    mapping(uint256 => uint256) public pot;

    uint256 public roundsSettled;
    mapping(uint256 => int24) public markTick; // stock id => TWAP tick at boundary `markedBoundary`
    uint256 public markedBoundary;
    bool public hasMarks;
    bool public marksExact; // false when the marks are today's price, not the boundary's

    mapping(uint256 => int256) public marketMove; // round => average move of every stock (ticks)
    mapping(uint256 => mapping(uint256 => int256)) public entryMove; // entry => round => average move of its picks
    mapping(uint256 => mapping(uint256 => Result)) public entryResult; // entry => round => result
    mapping(uint256 => uint256) public wins; // entry => rounds won
    mapping(uint256 => uint256) public losses; // entry => rounds lost

    /// @notice Shares that could not be delivered (for example the wallet is on the token's
    /// blocklist). The owner can claim them to any wallet later.
    mapping(address => mapping(address => uint256)) public owed; // wallet => token => amount

    uint256 private _lock = 1;
    address private _swapPool;
    uint256 private _swapBudget;

    event Entered(uint256 indexed entryId, address indexed player, uint8[] picks, uint256 usdcPerPick, uint256 firstRound, uint256 lastRound);
    event Bought(uint256 indexed entryId, uint256 indexed stockId, uint256 usdcIn, uint256 sharesOut);
    event RoundSettled(uint256 indexed round, int256 marketMove, uint256 players, uint256 winners, uint256 losers, bool void_);
    event RoundSkipped(uint256 indexed round);
    event EntryScored(uint256 indexed round, uint256 indexed entryId, int256 move, Result result);
    event IntoPot(uint256 indexed round, uint256 indexed entryId, uint256 indexed stockId, uint256 amount);
    event FromPot(uint256 indexed round, uint256 indexed entryId, uint256 indexed stockId, uint256 amount);
    event Released(uint256 indexed entryId, uint256 indexed stockId, address to, uint256 amount, bool delivered);
    event Owed(address indexed wallet, address indexed token, uint256 amount);
    event Claimed(address indexed wallet, address indexed token, address to, uint256 amount);

    modifier nonReentrant() {
        require(_lock == 1, "Solo: busy");
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(
        address usdc_,
        string memory name_,
        uint256 start_,
        uint256 roundLength_,
        address[] memory tokens,
        address[] memory pools
    ) {
        require(tokens.length == pools.length && tokens.length > 0 && tokens.length <= 255, "Solo: stocks");
        require(roundLength_ >= 1 hours, "Solo: round too short");
        usdc = usdc_;
        name = name_;
        start = start_;
        roundLength = roundLength_;
        for (uint256 i; i < tokens.length; i++) {
            // Check onchain that each pool really trades this stock against USDC.
            address t0 = IClPool(pools[i]).token0();
            address t1 = IClPool(pools[i]).token1();
            bool usdcIs0 = t0 == usdc_ && t1 == tokens[i];
            require(usdcIs0 || (t1 == usdc_ && t0 == tokens[i]), "Solo: pool is not stock/USDC");
            _stocks.push(Stock(tokens[i], pools[i], usdcIs0));
        }
    }

    // ───────────────────────────── Playing ─────────────────────────────

    /// @notice Buy 1 to 3 different stocks with `usdcPerPick` USDC each and play `rounds` rounds,
    /// starting with the next round. `minShares[i]` protects each buy from a bad price.
    function enter(uint8[] calldata picks, uint256 usdcPerPick, uint256[] calldata minShares, uint8 rounds)
        external
        nonReentrant
        returns (uint256 entryId)
    {
        uint256 n = picks.length;
        require(_liveEntryPlusOne[msg.sender] == 0, "Solo: you already have a live entry");
        require(n >= 1 && n <= MAX_PICKS && minShares.length == n, "Solo: pick 1 to 3 stocks");
        require(rounds >= 1 && rounds <= MAX_ROUNDS, "Solo: 1 to 10 rounds");
        require(usdcPerPick >= MIN_PER_PICK && usdcPerPick * n <= MAX_ENTRY, "Solo: amount");
        require(_live.length < MAX_LIVE, "Solo: ladder is full, try after the next round");
        for (uint256 i; i < n; i++) {
            require(picks[i] < _stocks.length, "Solo: no such stock");
            for (uint256 j; j < i; j++) require(picks[i] != picks[j], "Solo: same stock twice");
        }

        usdc.safeTransferFrom(msg.sender, address(this), usdcPerPick * n);
        uint32 first = uint32(currentRound() + 1);
        entryId = _entries.length;
        _entries.push(Entry(msg.sender, first, first + rounds - 1, false, picks));
        for (uint256 i; i < n; i++) {
            uint256 bought = _buy(picks[i], usdcPerPick);
            require(bought >= minShares[i], "Solo: below minShares");
            holding[entryId][picks[i]] = bought;
            emit Bought(entryId, picks[i], usdcPerPick, bought);
        }
        _liveEntryPlusOne[msg.sender] = entryId + 1;
        _live.push(entryId);
        _livePosPlusOne[entryId] = _live.length;
        emit Entered(entryId, msg.sender, picks, usdcPerPick, first, first + rounds - 1);
    }

    /// @notice Anyone can settle rounds once they have ended. Settles up to `maxRounds` rounds in
    /// order; rounds nobody played are skipped cheaply.
    function settle(uint256 maxRounds) external nonReentrant {
        uint256 done;
        while (done < maxRounds && block.timestamp >= roundEnd(roundsSettled)) {
            _settleRound(roundsSettled);
            roundsSettled++;
            done++;
        }
        require(done > 0, "Solo: round not over");
    }

    function _settleRound(uint256 r) internal {
        (uint256[] memory ids, uint256 players, bool nextNeedsStart) = _playersOf(r);
        if (players == 0 && !nextNeedsStart) {
            hasMarks = false; // nobody needs prices for this boundary: skip it cheaply
            emit RoundSkipped(r);
            return;
        }

        (int24[] memory endTick, bool exact) = _endTicks(r);
        bool haveStart = hasMarks && marksExact && markedBoundary == r;
        if (players == 0) {
            emit RoundSkipped(r);
        } else if (!haveStart || !exact) {
            _voidRound(r, ids, players);
        } else {
            int256 marketSum;
            for (uint256 i; i < endTick.length; i++) marketSum += int256(endTick[i]) - int256(markTick[i]);
            marketMove[r] = marketSum / int256(endTick.length);
            _score(r, ids, players, endTick, marketSum, endTick.length);
        }

        // This round's end prices are the next round's start prices.
        for (uint256 i; i < endTick.length; i++) markTick[i] = endTick[i];
        markedBoundary = r + 1;
        hasMarks = true;
        marksExact = exact;

        // Entries whose last round this was go home.
        for (uint256 p; p < players; p++) {
            if (_entries[ids[p]].lastRound == r) _release(ids[p]);
        }
    }

    /// @dev The live entries that play round `r`, and whether any entry starts with round `r + 1`.
    function _playersOf(uint256 r) internal view returns (uint256[] memory ids, uint256 players, bool nextNeedsStart) {
        uint256 liveCount = _live.length;
        ids = new uint256[](liveCount);
        for (uint256 i; i < liveCount; i++) {
            uint256 id = _live[i];
            uint256 first = _entries[id].firstRound;
            if (first <= r) ids[players++] = id;
            else if (first == r + 1) nextNeedsStart = true;
        }
    }

    /// @dev Every stock's 30-minute TWAP tick at the exact end of round `r`. When a pool's history
    /// no longer reaches back that far, today's TWAP is used and `exact` is false.
    function _endTicks(uint256 r) internal view returns (int24[] memory endTick, bool exact) {
        uint256 nStocks = _stocks.length;
        endTick = new int24[](nStocks);
        exact = true;
        uint32 ago = uint32(block.timestamp - roundEnd(r));
        for (uint256 i; i < nStocks; i++) {
            Stock memory s = _stocks[i];
            (bool ok, int24 t) = PoolPrice.tryTwapTick(s.pool, TWAP_WINDOW, ago);
            if (!ok) {
                exact = false;
                t = PoolPrice.twapTick(s.pool, TWAP_WINDOW, 0);
            }
            endTick[i] = PoolPrice.stockTick(t, s.usdcIsToken0);
        }
    }

    /// @dev A round whose start or end price can't be read exactly: nothing moves for anyone.
    function _voidRound(uint256 r, uint256[] memory ids, uint256 players) internal {
        for (uint256 p; p < players; p++) {
            entryResult[ids[p]][r] = Result.Void;
            emit EntryScored(r, ids[p], 0, Result.Void);
        }
        emit RoundSettled(r, 0, players, 0, 0, true);
    }

    /// @dev Losers pay 10% of each holding into that stock's pot first; then each winner takes up
    /// to 10% of each holding from that pot, shared by what the winners hold of that stock.
    function _score(uint256 r, uint256[] memory ids, uint256 players, int24[] memory endTick, int256 marketSum, uint256 nStocks)
        internal
    {
        Result[] memory res = new Result[](players);
        uint256[] memory winHold = new uint256[](nStocks);
        uint256 winners;
        uint256 losers;
        for (uint256 p; p < players; p++) {
            res[p] = _judge(r, ids[p], endTick, marketSum, winHold);
            if (res[p] == Result.Won) winners++;
            else if (res[p] == Result.Lost) losers++;
        }
        if (winners > 0) _payWinners(r, ids, res, winHold);
        emit RoundSettled(r, marketMove[r], players, winners, losers, false);
    }

    /// @dev Scores one entry for round `r`. A loser's slices go into the pots here; a winner's
    /// holdings are added to `winHold` so the pots can be shared out afterwards.
    function _judge(uint256 r, uint256 id, int24[] memory endTick, int256 marketSum, uint256[] memory winHold)
        internal
        returns (Result result)
    {
        uint8[] storage picks = _entries[id].picks;
        int256 sum;
        for (uint256 k; k < picks.length; k++) sum += int256(endTick[picks[k]]) - int256(markTick[picks[k]]);
        entryMove[id][r] = sum / int256(picks.length);
        // Beat the market when (your average move) > (the market's average move), compared
        // exactly with cross-multiplication.
        int256 mine = sum * int256(endTick.length);
        int256 theirs = marketSum * int256(picks.length);
        if (mine > theirs) {
            result = Result.Won;
            wins[id]++;
            for (uint256 k; k < picks.length; k++) winHold[picks[k]] += holding[id][picks[k]];
        } else if (mine == theirs) {
            result = Result.Tie;
        } else {
            result = Result.Lost;
            losses[id]++;
            _payIntoPots(r, id);
        }
        entryResult[id][r] = result;
        emit EntryScored(r, id, entryMove[id][r], result);
    }

    function _payIntoPots(uint256 r, uint256 id) internal {
        uint8[] storage picks = _entries[id].picks;
        for (uint256 k; k < picks.length; k++) {
            uint256 s = picks[k];
            uint256 slice = (holding[id][s] * SLICE_BPS) / 10_000;
            if (slice == 0) continue;
            holding[id][s] -= slice;
            pot[s] += slice;
            emit IntoPot(r, id, s, slice);
        }
    }

    function _payWinners(uint256 r, uint256[] memory ids, Result[] memory res, uint256[] memory winHold) internal {
        uint256[] memory potBefore = new uint256[](winHold.length);
        for (uint256 i; i < winHold.length; i++) potBefore[i] = pot[i];
        for (uint256 p; p < res.length; p++) {
            if (res[p] != Result.Won) continue;
            uint256 id = ids[p];
            uint8[] storage picks = _entries[id].picks;
            for (uint256 k; k < picks.length; k++) {
                uint256 s = picks[k];
                uint256 h = holding[id][s];
                if (h == 0 || potBefore[s] == 0) continue;
                uint256 want = (h * SLICE_BPS) / 10_000;
                uint256 share = (potBefore[s] * h) / winHold[s];
                uint256 take = want < share ? want : share;
                if (take == 0) continue;
                holding[id][s] = h + take;
                pot[s] -= take;
                emit FromPot(r, id, s, take);
            }
        }
    }

    function _release(uint256 id) internal {
        Entry storage e = _entries[id];
        e.released = true;
        address to = e.player;
        for (uint256 k; k < e.picks.length; k++) {
            uint256 s = e.picks[k];
            uint256 amount = holding[id][s];
            if (amount == 0) continue;
            holding[id][s] = 0;
            bool delivered = _sendOrOwe(_stocks[s].token, to, amount);
            emit Released(id, s, to, amount, delivered);
        }
        _liveEntryPlusOne[to] = 0;
        uint256 pos = _livePosPlusOne[id] - 1;
        uint256 last = _live[_live.length - 1];
        _live[pos] = last;
        _livePosPlusOne[last] = pos + 1;
        _live.pop();
        delete _livePosPlusOne[id];
    }

    /// @dev Buys `stockId` with `usdcIn` straight from its Slipstream pool. Refuses when the spot
    /// price is far from the 30-minute TWAP (someone is pushing the price) or when the buy itself
    /// would move the price too far. Same guards as League._buy.
    function _buy(uint256 stockId, uint256 usdcIn) internal returns (uint256 bought) {
        Stock memory s = _stocks[stockId];
        int24 twap = PoolPrice.stockTick(PoolPrice.twapTick(s.pool, TWAP_WINDOW, 0), s.usdcIsToken0);
        int24 spot = PoolPrice.stockTick(PoolPrice.spotTick(s.pool), s.usdcIsToken0);
        require(_abs(spot - twap) <= MAX_SPOT_GAP, "Solo: price off its TWAP, try later");

        uint256 before = s.token.balanceOf(address(this));
        _swapPool = s.pool;
        _swapBudget = usdcIn;
        IClPool(s.pool).swap(
            address(this),
            s.usdcIsToken0,
            int256(usdcIn),
            s.usdcIsToken0 ? PoolPrice.MIN_SQRT_PRICE_PLUS_ONE : PoolPrice.MAX_SQRT_PRICE_MINUS_ONE,
            ""
        );
        require(_swapBudget == 0, "Solo: swap not paid");
        _swapPool = address(0);

        int24 after_ = PoolPrice.stockTick(PoolPrice.spotTick(s.pool), s.usdcIsToken0);
        require(after_ - twap <= MAX_FILL_GAP, "Solo: buy moves price too much");
        bought = s.token.balanceOf(address(this)) - before;
        require(bought > 0, "Solo: bought nothing");
    }

    /// @notice Slipstream pays out first, then calls this to collect the USDC.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        require(msg.sender == _swapPool && msg.sender != address(0), "Solo: not the active pool");
        uint256 owe = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        require(owe <= _swapBudget, "Solo: pool asked too much");
        _swapBudget = 0;
        usdc.safeTransfer(msg.sender, owe);
    }

    function _sendOrOwe(address token, address to, uint256 amount) internal returns (bool) {
        if (token.tryTransfer(to, amount)) return true;
        owed[to][token] += amount;
        emit Owed(to, token, amount);
        return false;
    }

    /// @notice Collect shares that could not be delivered earlier, to any wallet you choose.
    function claim(address token, address to) external nonReentrant {
        uint256 amount = owed[msg.sender][token];
        require(amount > 0, "Solo: nothing owed");
        owed[msg.sender][token] = 0;
        token.safeTransfer(to, amount);
        emit Claimed(msg.sender, token, to, amount);
    }

    // ───────────────────────────── Views ─────────────────────────────

    function currentRound() public view returns (uint256) {
        if (block.timestamp < start) return 0;
        return (block.timestamp - start) / roundLength;
    }

    function roundStart(uint256 r) public view returns (uint256) {
        return start + r * roundLength;
    }

    function roundEnd(uint256 r) public view returns (uint256) {
        return start + (r + 1) * roundLength;
    }

    /// @notice True when at least one round has ended and is waiting to be settled.
    function settleDue() external view returns (bool) {
        return block.timestamp >= roundEnd(roundsSettled);
    }

    function stockCount() external view returns (uint256) {
        return _stocks.length;
    }

    function stockAt(uint256 id) external view returns (Stock memory) {
        return _stocks[id];
    }

    function entryCount() external view returns (uint256) {
        return _entries.length;
    }

    function entryAt(uint256 id) external view returns (Entry memory) {
        return _entries[id];
    }

    /// @return live whether `who` has an entry that hasn't gone home yet, and its id
    function liveEntryOf(address who) external view returns (bool live, uint256 entryId) {
        uint256 e = _liveEntryPlusOne[who];
        return (e != 0, e == 0 ? 0 : e - 1);
    }

    function liveEntries() external view returns (uint256[] memory) {
        return _live;
    }

    function pots() external view returns (uint256[] memory amounts) {
        amounts = new uint256[](_stocks.length);
        for (uint256 i; i < amounts.length; i++) amounts[i] = pot[i];
    }

    function _abs(int24 x) private pure returns (int24) {
        return x < 0 ? -x : x;
    }
}
