// Live dry run of solo play (you vs the market) against real Base mainnet state, without
// spending anything. Like live-dry-run.mjs it uses eth_simulateV1: SoloLadder is deployed inside
// the simulation, three test players get USDC through a state override, and the simulation moves
// time forward between blocks. Every buy, TWAP read and share transfer runs against the real
// Coinbase stock tokens and the real Aerodrome pools at a pinned block.
//
// Prices don't move by themselves inside a simulation, so an outside buyer (SimWhale, dry-run
// only) pushes one stock up in each round. Everything else is the real market at that block.
//
//   node tools/live-dry-run-solo.mjs       (after `forge build` in contracts/)
//
// Output: a readable log and evidence/dry-run-solo-<block>.json.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  encodeAbiParameters, encodeDeployData, encodeFunctionData, decodeFunctionResult, decodeEventLog,
  getContractAddress, keccak256, toHex, formatUnits, parseAbi,
} from "viem";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const RPC = process.env.BASE_RPC || "https://mainnet.base.org";
const FACTORY = "0xde8bEbCeeAC160DeC0C09C2286a1d29a564ee997";
const art = (file, name) => JSON.parse(readFileSync(join(root, "contracts/out", file, `${name}.json`), "utf8"));
const Solo = art("SoloLadder.sol", "SoloLadder");
const Whale = art("SimWhale.sol", "SimWhale");
const list = JSON.parse(readFileSync(join(root, "contracts/script/stocks.base.json"), "utf8"));
const USDC = list.usdc;
const symbolOf = Object.fromEntries(list.stocks.map((s) => [s.token.toLowerCase(), s.symbol]));
const erc20 = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const factoryAbi = parseAbi(["function stocks() view returns (address[] tokens, address[] pools)"]);

const DEPLOYER = "0x7e57000000000000000000000000000000000001";
const PLAYERS = [
  { name: "Ada", wallet: "0x7e57000000000000000000000000000000000a11", picks: ["NVDA", "TSLA"] },
  { name: "Ben", wallet: "0x7e57000000000000000000000000000000000b0b", picks: ["MSTR"] },
  { name: "Cy", wallet: "0x7e57000000000000000000000000000000000ca7", picks: ["HOOD", "PLTR", "AMD"] },
];
const PER_PICK = 20n * 10n ** 6n; // $20 a stock
const ROUNDS = 2;
const ROUND = 3600; // the Quick ladder's round length
const PUMPS = [
  { round: 1, symbol: "HOOD", usdc: 25_000n * 10n ** 6n },
  { round: 2, symbol: "MSTR", usdc: 25_000n * 10n ** 6n },
];
const RESULT = ["none", "won", "lost", "tie", "void"];

const ladderAddr = getContractAddress({ from: DEPLOYER, nonce: 0n });
const whaleAddr = getContractAddress({ from: DEPLOYER, nonce: 1n });

async function rpc(method, params) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }).then((r) => r.json()).catch((e) => ({ error: { message: String(e) } }));
    if (!res.error) return res.result;
    if (attempt === 2) throw new Error(`${method}: ${res.error.message}`);
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const usdcSlot = (who) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, 9n]));
const call = (from, to, abi, functionName, args = [], label) =>
  ({ from, to, data: encodeFunctionData({ abi, functionName, args }), gas: toHex(15_000_000), label, abi, functionName });
const solo = (from, fn, args, label) => call(from, ladderAddr, Solo.abi, fn, args, label);

async function simulate(blockNumber, blocks) {
  const strip = (b) => ({ ...b, calls: b.calls.map(({ label, abi, functionName, ...c }) => c) });
  return rpc("eth_simulateV1", [{ blockStateCalls: blocks.map(strip), validation: false, traceTransfers: false }, blockNumber]);
}

function check(blocks, results) {
  results.forEach((r, bi) => r.calls.forEach((c, ci) => {
    if (c.status !== "0x1") throw new Error(`${blocks[bi].calls[ci].label} failed: ${c.error?.message || c.returnData}`);
  }));
}

function view(blocks, results, label) {
  for (let bi = 0; bi < blocks.length; bi++) {
    const ci = blocks[bi].calls.findIndex((c) => c.label === label);
    if (ci >= 0) {
      const c = blocks[bi].calls[ci];
      return decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data: results[bi].calls[ci].returnData });
    }
  }
}

const fmtShares = (x) => formatUnits(x, 8);
const fmtUsd = (x) => formatUnits(x, 6);

async function main() {
  const latest = await rpc("eth_getBlockByNumber", ["latest", false]);
  const base = { number: latest.number, time: Number(latest.timestamp) };
  const out = await rpc("eth_call", [{ to: FACTORY, data: encodeFunctionData({ abi: factoryAbi, functionName: "stocks" }) }, base.number]);
  const [tokens, pools] = decodeFunctionResult({ abi: factoryAbi, functionName: "stocks", data: out });
  const stocks = tokens.map((t, i) => ({ token: t, pool: pools[i], symbol: symbolOf[t.toLowerCase()] ?? t }));
  const idOf = (s) => stocks.findIndex((x) => x.symbol === s);
  const sym = (id) => stocks[Number(id)].symbol;
  console.log(`Base mainnet block ${Number(base.number)} (${new Date(base.time * 1000).toISOString()}), ${stocks.length} stocks from the live LeagueFactory`);

  const t0 = base.time + 2; // round 0 starts here
  const at = (round, extra) => toHex(t0 + round * ROUND + extra);
  const overrides = {
    [DEPLOYER]: { balance: toHex(10n ** 18n) },
    [whaleAddr]: { balance: toHex(10n ** 18n) },
    [USDC]: { stateDiff: Object.fromEntries([
      ...PLAYERS.map((p) => [usdcSlot(p.wallet), toHex(1_000n * 10n ** 6n, { size: 32 })]),
      [usdcSlot(whaleAddr), toHex(100_000n * 10n ** 6n, { size: 32 })],
    ]) },
  };
  for (const p of PLAYERS) overrides[p.wallet] = { balance: toHex(10n ** 18n) };

  const b1 = { blockOverrides: { time: at(0, 0) }, stateOverrides: overrides, calls: [
    { from: DEPLOYER, data: encodeDeployData({ abi: Solo.abi, bytecode: Solo.bytecode.object,
      args: [USDC, "Quick", BigInt(t0), BigInt(ROUND), stocks.map((s) => s.token), stocks.map((s) => s.pool)] }), gas: toHex(25_000_000), label: "deploy SoloLadder (Quick, 1-hour rounds)" },
    { from: DEPLOYER, data: Whale.bytecode.object, gas: toHex(2_000_000), label: "deploy SimWhale (dry-run only)" },
  ] };
  const b2 = { blockOverrides: { time: at(0, 600) }, calls: [] };
  for (const p of PLAYERS) {
    b2.calls.push(call(p.wallet, USDC, erc20, "approve", [ladderAddr, PER_PICK * BigInt(p.picks.length)], `approve ${p.name}`));
    b2.calls.push(solo(p.wallet, "enter", [p.picks.map(idOf), PER_PICK, p.picks.map(() => 0n), ROUNDS], `${p.name} enters with ${p.picks.join(" + ")}`));
  }
  const blocks = [b1, b2, { blockOverrides: { time: at(1, 300) }, calls: [solo(DEPLOYER, "settle", [5n], "settle round 0 (marks the start of round 1)")] }];
  for (const pump of PUMPS) {
    const s = stocks[idOf(pump.symbol)];
    blocks.push({ blockOverrides: { time: at(pump.round, 600) }, calls: [
      call(whaleAddr, whaleAddr, Whale.abi, "buy", [s.pool, USDC, pump.usdc], `round ${pump.round}: outside buyer spends $${fmtUsd(pump.usdc)} on ${pump.symbol}`)] });
    blocks.push({ blockOverrides: { time: at(pump.round + 1, 300) }, calls: [solo(DEPLOYER, "settle", [5n], `settle round ${pump.round}`)] });
  }
  const last = blocks[blocks.length - 1];
  last.calls.push(solo(DEPLOYER, "pots", [], "view pots"));
  for (const [i, p] of PLAYERS.entries()) for (const s of p.picks) last.calls.push(call(p.wallet, stocks[idOf(s)].token, erc20, "balanceOf", [p.wallet], `bal ${i} ${s}`));

  const res = await simulate(base.number, blocks);
  check(blocks, res);

  const events = [];
  for (const b of res) for (const c of b.calls) for (const log of c.logs || []) {
    if (log.address.toLowerCase() !== ladderAddr.toLowerCase()) continue;
    try { events.push(decodeEventLog({ abi: Solo.abi, data: log.data, topics: log.topics })); } catch {}
  }
  const who = (entryId) => PLAYERS[Number(entryId)].name;
  const record = {
    network: "base-mainnet (simulated with eth_simulateV1)", pinnedBlock: Number(base.number), pinnedTime: new Date(base.time * 1000).toISOString(),
    ladder: { name: "Quick", roundLengthSeconds: ROUND, stocks: stocks.length },
    players: PLAYERS.map((p) => ({ name: p.name, wallet: p.wallet, picks: p.picks, usdcPerPick: fmtUsd(PER_PICK), rounds: ROUNDS })),
    pumps: PUMPS.map((p) => ({ round: p.round, stock: p.symbol, usdc: fmtUsd(p.usdc), note: "SimWhale, dry-run only: prices don't move by themselves in a simulation" })),
    buys: [], rounds: [], intoPot: [], fromPot: [], released: [], potsAfter: {}, walletsAfter: [], gas: {},
  };
  for (const e of events) {
    const a = e.args;
    if (e.eventName === "Bought") record.buys.push({ player: who(a.entryId), stock: sym(a.stockId), usdcIn: fmtUsd(a.usdcIn), shares: fmtShares(a.sharesOut), pricePerShare: (Number(a.usdcIn) / 1e6 / (Number(a.sharesOut) / 1e8)).toFixed(2) });
    if (e.eventName === "RoundSettled") record.rounds.push({ round: Number(a.round), marketMoveTicks: Number(a.marketMove), players: Number(a.players), winners: Number(a.winners), losers: Number(a.losers), void: a.void_, entries: [] });
    if (e.eventName === "EntryScored") {
      const r = record.rounds.find((x) => x.round === Number(a.round));
      const row = { player: who(a.entryId), moveTicks: Number(a.move), result: RESULT[Number(a.result)] };
      if (r) r.entries.push(row); else record.rounds.push({ round: Number(a.round), entries: [row] });
    }
    if (e.eventName === "IntoPot") record.intoPot.push({ round: Number(a.round), player: who(a.entryId), stock: sym(a.stockId), shares: fmtShares(a.amount) });
    if (e.eventName === "FromPot") record.fromPot.push({ round: Number(a.round), player: who(a.entryId), stock: sym(a.stockId), shares: fmtShares(a.amount) });
    if (e.eventName === "Released") record.released.push({ player: who(a.entryId), stock: sym(a.stockId), to: a.to, shares: fmtShares(a.amount), delivered: a.delivered });
  }
  // RoundSettled is emitted after the EntryScored rows of its round; fold them together.
  const byRound = new Map();
  for (const r of record.rounds) byRound.set(r.round, { ...(byRound.get(r.round) || {}), ...r, entries: [...(byRound.get(r.round)?.entries || []), ...(r.entries || [])] });
  record.rounds = [...byRound.values()].sort((a, b) => a.round - b.round);
  view(blocks, res, "view pots").forEach((amt, i) => { if (amt > 0n) record.potsAfter[sym(i)] = fmtShares(amt); });
  for (const [i, p] of PLAYERS.entries()) for (const s of p.picks) record.walletsAfter.push({ player: p.name, stock: s, shares: fmtShares(view(blocks, res, `bal ${i} ${s}`)) });
  blocks.forEach((b, bi) => b.calls.forEach((c, ci) => { if (c.label && !c.label.startsWith("bal") && !c.label.startsWith("view") && !c.label.startsWith("approve")) record.gas[c.label] = Number(res[bi].calls[ci].gasUsed); }));

  console.log("\nEntries (each pick is a real Aerodrome buy):");
  for (const b of record.buys) console.log(`  ${b.player.padEnd(4)} ${b.stock.padEnd(5)} $${b.usdcIn} → ${b.shares} shares (~$${b.pricePerShare}/share)`);
  for (const r of record.rounds) {
    if (!r.entries.length) continue;
    console.log(`\nRound ${r.round}: market ${r.marketMoveTicks >= 0 ? "+" : ""}${r.marketMoveTicks} ticks${r.void ? " (void)" : ""}`);
    for (const e of r.entries) console.log(`  ${e.player.padEnd(4)} ${e.moveTicks >= 0 ? "+" : ""}${e.moveTicks} → ${e.result}`);
  }
  console.log("\nInto the pots (losers' 10%):");
  for (const x of record.intoPot) console.log(`  round ${x.round}: ${x.player} ${x.shares} ${x.stock}`);
  console.log("Out of the pots (winners, up to 10%):");
  for (const x of record.fromPot) console.log(`  round ${x.round}: ${x.player} ${x.shares} ${x.stock}`);
  console.log("\nWallets after the last round (real B20 transfers home):");
  for (const w of record.walletsAfter) console.log(`  ${w.player.padEnd(4)} ${w.stock.padEnd(5)} ${w.shares}`);
  console.log("Pots left for future winners:", JSON.stringify(record.potsAfter));
  console.log("\nGas used:", Object.entries(record.gas).map(([k, v]) => `${k}=${v}`).join(", "));

  mkdirSync(join(root, "evidence"), { recursive: true });
  const file = join(root, "evidence", `dry-run-solo-${Number(base.number)}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  console.log(`\nSaved ${file.replace(root + "/", "")}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
