/** Reads a solo ladder (SoloLadder.sol, "you vs the market") straight from Base. */
import { type Address, getAddress } from "viem";
import { SoloLadderAbi } from "../abi/SoloLadder";
import { client } from "./chain";
import { type Meta, metaOf, poolAbi, priceFromSqrt } from "./leagueRead";

export const RESULTS = ["—", "Won", "Lost", "Tie", "Void"] as const;
const TWAP = 1800;

export type SoloStock = {
  id: number;
  token: Address;
  pool: Address;
  usdcIsToken0: boolean;
  meta: Meta;
  price?: number;
  move30?: number; // last 30 minutes, ticks
  liveTick?: number; // 30-minute TWAP tick now, in the stock's direction
  markTick: number; // TWAP tick at the start of the round being played (when marked)
  pot: bigint;
};

export type SoloEntry = {
  id: number;
  player: Address;
  firstRound: number;
  lastRound: number;
  released: boolean;
  picks: number[];
  holdings: bigint[];
  wins: number;
  losses: number;
  rounds: { round: number; result: number; move: number; market: number }[];
};

export type Ladder = {
  address: Address;
  name: string;
  start: number;
  roundLength: number;
  currentRound: number;
  roundsSettled: number;
  settleDue: boolean;
  live: number;
  stocks: SoloStock[];
  /** The round the marks belong to, when they are exact; live estimates need them. */
  markedRound?: number;
  mine?: SoloEntry;
  /** The run shown on the page: ?entry=N, else the connected wallet's live run. */
  shown?: SoloEntry;
  /** Every run so far, newest first (at most 30). */
  runs: { id: number; player: Address; firstRound: number; lastRound: number; released: boolean }[];
  loadedAt: number;
};

const S = (address: Address) => ({ address, abi: SoloLadderAbi }) as const;

export async function readLadder(address: Address, me?: Address, entryId?: number): Promise<Ladder> {
  const L = S(address);
  const [name, start, roundLength, currentRound, roundsSettled, settleDue, live, stockCount, pots, markedBoundary, hasMarks, marksExact, myLive, entryCount] =
    await client.multicall({
      allowFailure: false,
      contracts: [
        { ...L, functionName: "name" },
        { ...L, functionName: "start" },
        { ...L, functionName: "roundLength" },
        { ...L, functionName: "currentRound" },
        { ...L, functionName: "roundsSettled" },
        { ...L, functionName: "settleDue" },
        { ...L, functionName: "liveEntries" },
        { ...L, functionName: "stockCount" },
        { ...L, functionName: "pots" },
        { ...L, functionName: "markedBoundary" },
        { ...L, functionName: "hasMarks" },
        { ...L, functionName: "marksExact" },
        { ...L, functionName: "liveEntryOf", args: [me ?? "0x0000000000000000000000000000000000000000"] },
        { ...L, functionName: "entryCount" },
      ],
    });
  const n = Number(stockCount);
  const ids = [...Array(n).keys()];
  const meta = await client.multicall({
    allowFailure: false,
    contracts: ids.flatMap((i) => [
      { ...L, functionName: "stockAt", args: [BigInt(i)] },
      { ...L, functionName: "markTick", args: [BigInt(i)] },
    ] as const),
  });
  const base = ids.map((i) => {
    const s = meta[i * 2] as { token: Address; pool: Address; usdcIsToken0: boolean };
    return { id: i, token: s.token, pool: s.pool, usdcIsToken0: s.usdcIsToken0, meta: metaOf(s.token), markTick: Number(meta[i * 2 + 1]), pot: pots[i] };
  });
  const px = await client.multicall({
    allowFailure: true,
    contracts: base.flatMap((s) => [
      { address: s.pool, abi: poolAbi, functionName: "slot0" },
      { address: s.pool, abi: poolAbi, functionName: "observe", args: [[TWAP, 0]] },
      { address: s.pool, abi: poolAbi, functionName: "observe", args: [[TWAP, TWAP - 1, 1, 0]] },
    ] as const),
  });
  const stocks: SoloStock[] = base.map((s, i) => {
    const s0 = px[i * 3];
    const tw = px[i * 3 + 1];
    const mv = px[i * 3 + 2];
    const dir = (t: number) => (s.usdcIsToken0 ? -t : t);
    let liveTick: number | undefined;
    let move30: number | undefined;
    if (tw.status === "success") {
      const c = (tw.result as readonly [readonly bigint[], readonly bigint[]])[0];
      const d = c[1] - c[0];
      let t = d / BigInt(TWAP);
      if (d < 0n && d % BigInt(TWAP) !== 0n) t -= 1n;
      liveTick = dir(Number(t));
    }
    if (mv.status === "success") {
      const c = (mv.result as readonly [readonly bigint[], readonly bigint[]])[0];
      move30 = dir(Number(c[3] - c[2])) - dir(Number(c[1] - c[0]));
    }
    return {
      ...s,
      price: s0.status === "success" ? priceFromSqrt((s0.result as readonly [bigint, number])[0], s.usdcIsToken0) : undefined,
      liveTick, move30,
    };
  });

  let mine: SoloEntry | undefined;
  const [hasLive, myId] = myLive as readonly [boolean, bigint];
  if (me && hasLive) mine = await readEntry(address, Number(myId), n, Number(roundsSettled));
  const count = Number(entryCount);
  const shownId = entryId !== undefined && entryId >= 0 && entryId < count ? entryId : undefined;
  const shown = shownId === undefined ? mine : shownId === mine?.id ? mine : await readEntry(address, shownId, n, Number(roundsSettled));

  const runIds = [...Array(Math.min(count, 30)).keys()].map((k) => count - 1 - k);
  const runReads = runIds.length
    ? await client.multicall({ allowFailure: false, contracts: runIds.map((i) => ({ ...L, functionName: "entryAt", args: [BigInt(i)] }) as const) })
    : [];
  const runs = runReads.map((r, k) => {
    const e = r as { player: Address; firstRound: number; lastRound: number; released: boolean };
    return { id: runIds[k], player: getAddress(e.player), firstRound: Number(e.firstRound), lastRound: Number(e.lastRound), released: e.released };
  });

  return {
    address, name: name as string, start: Number(start), roundLength: Number(roundLength), currentRound: Number(currentRound),
    roundsSettled: Number(roundsSettled), settleDue: settleDue as boolean, live: (live as readonly bigint[]).length, stocks,
    markedRound: hasMarks && marksExact ? Number(markedBoundary) : undefined,
    mine, shown, runs, loadedAt: Math.floor(Date.now() / 1000),
  };
}

async function readEntry(address: Address, id: number, nStocks: number, roundsSettled: number): Promise<SoloEntry> {
  const L = S(address);
  const [e, wins, losses] = await client.multicall({
    allowFailure: false,
    contracts: [
      { ...L, functionName: "entryAt", args: [BigInt(id)] },
      { ...L, functionName: "wins", args: [BigInt(id)] },
      { ...L, functionName: "losses", args: [BigInt(id)] },
    ],
  });
  const entry = e as { player: Address; firstRound: number; lastRound: number; released: boolean; picks: readonly number[] };
  const picks = entry.picks.map(Number).filter((p) => p < nStocks);
  const played: number[] = [];
  for (let r = entry.firstRound; r <= Math.min(entry.lastRound, roundsSettled - 1); r++) played.push(r);
  const reads = await client.multicall({
    allowFailure: false,
    contracts: [
      ...picks.map((p) => ({ ...L, functionName: "holding", args: [BigInt(id), BigInt(p)] }) as const),
      ...played.flatMap((r) => [
        { ...L, functionName: "entryResult", args: [BigInt(id), BigInt(r)] },
        { ...L, functionName: "entryMove", args: [BigInt(id), BigInt(r)] },
        { ...L, functionName: "marketMove", args: [BigInt(r)] },
      ] as const),
    ],
  });
  const holdings = picks.map((_, i) => reads[i] as bigint);
  const rounds = played.map((r, k) => {
    const o = picks.length + k * 3;
    return { round: r, result: Number(reads[o]), move: Number(reads[o + 1]), market: Number(reads[o + 2]) };
  });
  return {
    id, player: getAddress(entry.player), firstRound: Number(entry.firstRound), lastRound: Number(entry.lastRound), released: entry.released,
    picks, holdings, wins: Number(wins), losses: Number(losses), rounds,
  };
}

/** This round so far: the average move of the picks against the average move of every stock,
 *  from the same 30-minute TWAP the contract uses. An estimate until the round is settled. */
export function liveRound(L: Ladder, picks: number[]) {
  if (L.markedRound === undefined) return undefined;
  const moves = L.stocks.map((s) => (s.liveTick === undefined ? undefined : s.liveTick - s.markTick));
  if (moves.some((m) => m === undefined)) return undefined;
  const all = moves as number[];
  const market = all.reduce((a, b) => a + b, 0) / all.length;
  const mine = picks.reduce((a, p) => a + all[p], 0) / picks.length;
  return { round: L.markedRound, mine, market };
}

export const roundStart = (L: Ladder, r: number) => L.start + r * L.roundLength;
export const roundEnd = (L: Ladder, r: number) => L.start + (r + 1) * L.roundLength;
