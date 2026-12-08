// check-live: checks the README's claims against Base mainnet and the live app, and prints
// PASS or FAIL for each one. It only reads: no wallet, no key, no transactions.
//
//   node tools/check-live.mjs           print the results
//   node tools/check-live.mjs --save    also write them to evidence/check-live.json
//
// Env: BASE_RPC (default https://mainnet.base.org), SITE (default https://hostile.nerom.site)

import { readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, http, parseAbi, formatEther, formatUnits } from "viem";
import { base } from "viem/chains";

const RPC = process.env.BASE_RPC || "https://mainnet.base.org";
const SITE = (process.env.SITE || "https://hostile.nerom.site").replace(/\/$/, "");
const root = new URL("..", import.meta.url);
const deployments = JSON.parse(readFileSync(new URL("evidence/deployments.base.json", root)));
const FACTORY = deployments.contracts.LeagueFactory.address;
const COINS = deployments.contracts.LeagueCoins.address;
const KEEPER = "0x0c686564cbfef521ed290Ce2237C3D3aeE291655";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const pub = createPublicClient({ chain: base, transport: http(RPC) });

const factoryAbi = parseAbi([
  "function usdc() view returns (address)",
  "function stocks() view returns (address[] tokens, address[] pools)",
  "function leagues() view returns (address[])",
]);
const poolAbi = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);
const leagueAbi = parseAbi([
  "function name() view returns (string)",
  "function phase() view returns (uint8)",
  "function weeksSettled() view returns (uint256)",
]);
const coinsAbi = parseAbi(["function coinOf(address league) view returns (address)"]);
const PHASES = ["lobby", "drafting", "season", "finished"];

const results = [];
const pass = (claim, detail) => results.push({ ok: true, claim, detail });
const fail = (claim, detail) => results.push({ ok: false, claim, detail });
const info = (claim, detail) => results.push({ ok: null, claim, detail });
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

async function check(claim, fn) {
  try {
    await fn();
  } catch (e) {
    fail(claim, (e.shortMessage || e.message || String(e)).split("\n")[0]);
  }
}

// 1. The contracts are on Base mainnet, from the recorded deploy transactions.
for (const [name, c] of Object.entries(deployments.contracts)) {
  await check(`${name} is deployed on Base mainnet`, async () => {
    const [code, receipt] = await Promise.all([
      pub.getCode({ address: c.address }),
      pub.getTransactionReceipt({ hash: c.tx }),
    ]);
    if (!code || code === "0x") return fail(`${name} is deployed on Base mainnet`, `no code at ${c.address}`);
    if (receipt.status !== "success" || !same(receipt.contractAddress ?? "", c.address))
      return fail(`${name} is deployed on Base mainnet`, `deploy tx ${c.tx} does not create ${c.address}`);
    pass(`${name} is deployed on Base mainnet`, `${c.address}, block ${receipt.blockNumber}`);
  });
}

// 2. Their source is verified (Sourcify exact match).
for (const [name, c] of Object.entries(deployments.contracts)) {
  await check(`${name} source is verified on Sourcify`, async () => {
    const r = await fetch(`https://sourcify.dev/server/v2/contract/8453/${c.address}`);
    const j = await r.json();
    const m = j.match || j.runtimeMatch;
    if (m === "exact_match" || m === "match") pass(`${name} source is verified on Sourcify`, `${m} (runtime ${j.runtimeMatch}, creation ${j.creationMatch})`);
    else fail(`${name} source is verified on Sourcify`, `Sourcify says ${JSON.stringify(m ?? j.message ?? r.status)}`);
  });
}

// 3. The factory offers 25 stocks, each with a real stock/USDC pool that has a 30-minute price history.
await check("The draft list is 25 stocks, each with a live Aerodrome stock/USDC pool and a 30-min TWAP", async () => {
  const claim = "The draft list is 25 stocks, each with a live Aerodrome stock/USDC pool and a 30-min TWAP";
  const [usdc, [tokens, pools]] = await Promise.all([
    pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "usdc" }),
    pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "stocks" }),
  ]);
  if (!same(usdc, USDC)) return fail(claim, `factory USDC is ${usdc}`);
  if (tokens.length !== 25) return fail(claim, `factory lists ${tokens.length} stocks`);
  const calls = pools.flatMap((p) => [
    { address: p, abi: poolAbi, functionName: "token0" },
    { address: p, abi: poolAbi, functionName: "token1" },
    { address: p, abi: poolAbi, functionName: "observe", args: [[1800, 0]] },
  ]);
  const out = await pub.multicall({ contracts: calls });
  const bad = [];
  tokens.forEach((t, i) => {
    const [t0, t1, obs] = out.slice(i * 3, i * 3 + 3);
    const pair = [t0.result, t1.result].filter(Boolean);
    const isPair = pair.length === 2 && pair.some((a) => same(a, t)) && pair.some((a) => same(a, USDC));
    if (!isPair || obs.status !== "success") bad.push(`${t} (${!isPair ? "not stock/USDC" : "no 30-min history"})`);
  });
  if (bad.length) fail(claim, `${bad.length} bad: ${bad.join(", ")}`);
  else pass(claim, "25 of 25 pools trade the stock against USDC and answer observe([1800, 0])");
});

// 4. LeagueCoins points at the real Stonks Exchange contracts.
await check("Stonks Exchange launcher and fee locker exist on Base", async () => {
  const c = deployments.contracts.LeagueCoins;
  const [a, b] = await Promise.all([pub.getCode({ address: c.stonksLauncher }), pub.getCode({ address: c.stonksFeeLocker })]);
  if (a && a !== "0x" && b && b !== "0x") pass("Stonks Exchange launcher and fee locker exist on Base", `${c.stonksLauncher}, ${c.stonksFeeLocker}`);
  else fail("Stonks Exchange launcher and fee locker exist on Base", "no code at one of them");
});

// 5. Leagues on mainnet (state, not a claim: the README says how many have been played).
await check("Leagues created by the factory", async () => {
  const leagues = await pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "leagues" });
  if (!leagues.length) return info("Leagues created by the factory", "0 so far");
  const rows = [];
  for (const l of leagues) {
    const [name, phase, settled, coin] = await Promise.all([
      pub.readContract({ address: l, abi: leagueAbi, functionName: "name" }),
      pub.readContract({ address: l, abi: leagueAbi, functionName: "phase" }),
      pub.readContract({ address: l, abi: leagueAbi, functionName: "weeksSettled" }),
      pub.readContract({ address: COINS, abi: coinsAbi, functionName: "coinOf", args: [l] }),
    ]);
    const hasCoin = !/^0x0{40}$/i.test(coin);
    rows.push(`"${name}" ${l}: ${PHASES[phase] ?? phase}, ${settled} weeks settled${hasCoin ? `, coin ${coin}` : ""}`);
  }
  info("Leagues created by the factory", `${leagues.length}: ${rows.join("; ")}`);
});

// 5b. The solo ladders ("you vs the market"): same stocks and pools as the factory, and their state.
const soloAbi = parseAbi([
  "function name() view returns (string)",
  "function roundLength() view returns (uint256)",
  "function stockCount() view returns (uint256)",
  "function stockAt(uint256 id) view returns ((address token, address pool, bool usdcIsToken0))",
  "function currentRound() view returns (uint256)",
  "function roundsSettled() view returns (uint256)",
  "function entryCount() view returns (uint256)",
  "function liveEntries() view returns (uint256[])",
  "function pots() view returns (uint256[])",
]);
for (const [name, c] of Object.entries(deployments.contracts).filter(([n]) => n.startsWith("SoloLadder"))) {
  const claim = `${name} plays the same 25 stocks and pools as the factory`;
  await check(claim, async () => {
    const [[tokens, pools], n, len] = await Promise.all([
      pub.readContract({ address: FACTORY, abi: factoryAbi, functionName: "stocks" }),
      pub.readContract({ address: c.address, abi: soloAbi, functionName: "stockCount" }),
      pub.readContract({ address: c.address, abi: soloAbi, functionName: "roundLength" }),
    ]);
    const stocks = await pub.multicall({
      allowFailure: false,
      contracts: [...Array(Number(n)).keys()].map((i) => ({ address: c.address, abi: soloAbi, functionName: "stockAt", args: [BigInt(i)] })),
    });
    const match = stocks.length === tokens.length && stocks.every((s, i) => same(s.token, tokens[i]) && same(s.pool, pools[i]));
    (match ? pass : fail)(claim, `${stocks.length} stocks, ${match ? "all match" : "they differ"}; rounds of ${Number(len) / 3600} h`);
  });
  await check(`${name} state`, async () => {
    const r = (fn) => pub.readContract({ address: c.address, abi: soloAbi, functionName: fn });
    const [round, settled, entries, live, pots] = await Promise.all([r("currentRound"), r("roundsSettled"), r("entryCount"), r("liveEntries"), r("pots")]);
    const filled = pots.filter((p) => p > 0n).length;
    info(`${name} state`, `round ${round}, ${settled} rounds settled, ${entries} entries ever, ${live.length} playing now, ${filled} pots holding shares`);
  });
}

// 6. The keeper wallet (state: how many transactions it has sent, and its gas money).
await check("Keeper wallet", async () => {
  const [nonce, bal] = await Promise.all([pub.getTransactionCount({ address: KEEPER }), pub.getBalance({ address: KEEPER })]);
  info("Keeper wallet", `${KEEPER}: ${nonce} transactions sent, ${formatEther(bal)} ETH`);
});

// 7. The live app.
await check("The app is live", async () => {
  const r = await fetch(SITE, { redirect: "follow" });
  if (r.ok) pass("The app is live", `${SITE} → HTTP ${r.status}`);
  else fail("The app is live", `${SITE} → HTTP ${r.status}`);
});
await check("The share card function returns a PNG", async () => {
  const r = await fetch(`${SITE}/api/og`);
  const type = r.headers.get("content-type") || "";
  const size = (await r.arrayBuffer()).byteLength;
  if (r.ok && type.includes("image/png")) pass("The share card function returns a PNG", `${type}, ${size} bytes`);
  else fail("The share card function returns a PNG", `HTTP ${r.status}, ${type}`);
});
const ogImage = async (path) => {
  const r = await fetch(`${SITE}${path}`, { headers: { "user-agent": "Twitterbot/1.0" } });
  const m = (await r.text()).match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
  return m ? m[1].replace(/&amp;/g, "&") : null;
};
await check("Link-preview bots get tags, never the app: the site card, and a league card per league link", async () => {
  const claim = "Link-preview bots get tags, never the app: the site card, and a league card per league link";
  const home = await ogImage("/");
  // Any address works here: the tags only point at the card, which checks the league itself.
  const league = await ogImage(`/l/${FACTORY}`);
  const homeOk = home && (await fetch(home)).headers.get("content-type")?.includes("image/png");
  const leagueOk = league && league.includes(`/api/og?league=${FACTORY}`);
  (homeOk && leagueOk ? pass : fail)(claim, `/ → ${home}; /l/<league> → ${league}`);
});

// 8. The dry-run record in the repo has what the README says.
await check("Dry run record: 8 picks, 4 slices, a league coin and a champion", async () => {
  const d = JSON.parse(readFileSync(new URL("evidence/dry-run-58992480.json", root)));
  const ok = d.picks.length === 8 && d.slices.length === 4 && d.leagueCoin && d.champion;
  (ok ? pass : fail)("Dry run record: 8 picks, 4 slices, a league coin and a champion",
    `block ${d.pinnedBlock}: ${d.picks.length} picks, ${d.slices.length} slices, champion "${d.champion?.team}"`);
});

await check("Solo dry run record: 3 players, 6 real buys, 2 rounds scored, shares paid into and out of the pots, all sent home", async () => {
  const claim = "Solo dry run record: 3 players, 6 real buys, 2 rounds scored, shares paid into and out of the pots, all sent home";
  const d = JSON.parse(readFileSync(new URL("evidence/dry-run-solo-67545227.json", root)));
  const ok = d.buys.length === 6 && d.rounds.length === 2 && d.intoPot.length > 0 && d.fromPot.length > 0 && d.released.length === 6;
  (ok ? pass : fail)(claim, `block ${d.pinnedBlock}: ${d.buys.length} buys, ${d.rounds.length} rounds, ${d.intoPot.length} into pots, ${d.fromPot.length} out, ${d.released.length} holdings sent home`);
});
await check("The Play solo page is in the live app", async () => {
  const html = await (await fetch(`${SITE}/solo`)).text();
  const js = html.match(/assets\/index-[^"]+\.js/)?.[0];
  const ok = js && (await (await fetch(`${SITE}/${js}`)).text()).includes("You vs the market");
  (ok ? pass : fail)("The Play solo page is in the live app", `${SITE}/solo ${ok ? "serves the solo page" : "has no solo page"}`);
});

// Report.
const mark = (r) => (r.ok === true ? "PASS" : r.ok === false ? "FAIL" : "INFO");
const block = await pub.getBlockNumber();
console.log(`check-live · Base block ${block} · ${new Date().toISOString().slice(0, 16)}Z\n`);
for (const r of results) console.log(`${mark(r)}  ${r.claim}\n      ${r.detail}`);
const failed = results.filter((r) => r.ok === false).length;
const passed = results.filter((r) => r.ok === true).length;
console.log(`\n${passed} passed, ${failed} failed`);

if (process.argv.includes("--save")) {
  const file = new URL("evidence/check-live.json", root);
  writeFileSync(file, JSON.stringify({ checkedAt: new Date().toISOString(), block: Number(block), rpc: RPC, site: SITE, results }, null, 2) + "\n");
  console.log("saved evidence/check-live.json");
}
process.exit(failed ? 1 : 0);
