import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAccount, useReadContract } from "wagmi";
import { type Address, erc20Abi } from "viem";
import { SoloLadderAbi } from "../abi/SoloLadder";
import { SOLO, type SoloKey, USDC, basescan } from "../lib/chain";
import { type Ladder, RESULTS, liveRound, readLadder, roundEnd, roundStart } from "../lib/solo";
import { money, shares, short, tickPct, usd } from "../lib/format";
import { TxButton } from "../components/Tx";
import { Countdown, StockIcon } from "../components/Stock";
import { Mascot, moodOf } from "../components/Mascot";
import { at } from "../components/Reveal";

const MAX_PICKS = 3;
const AMOUNTS = [5, 10, 25];

function useNow() {
  const [now, setNow] = useState(Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** "You vs the market": play alone against the average move of every stock on the board. */
export function SoloPage() {
  const [params, setParams] = useSearchParams();
  const key: SoloKey = params.get("ladder") === "daily" ? "daily" : "quick";
  const ladder = SOLO[key];
  const { address: me } = useAccount();
  const entryParam = params.get("entry");
  const entryId = entryParam !== null && /^\d+$/.test(entryParam) ? Number(entryParam) : undefined;
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["solo", ladder.address, me, entryId],
    queryFn: () => readLadder(ladder.address as Address, me, entryId),
    refetchInterval: 15_000,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["solo", ladder.address] });
  const now = useNow();

  return (
    <div className="solo">
      <section className="block solo-head">
        <span className="kicker">Play solo</span>
        <h1 className="display-md">You vs the market</h1>
        <p className="lede-sm">No friends needed. Pick up to three stocks and beat the average move of all of them.</p>
        <ol className="solo-rules">
          <li style={at(0)}><b>Pick 1 to 3 stocks and an amount.</b> We buy the real shares for you on Aerodrome, at once.</li>
          <li style={at(1)}><b>Each round, your stocks race the market.</b> The market is the average move of every stock on the board. Beat it and you take up to 10% of each holding from that stock's pot. Trail it and 10% of each holding goes into the pot.</li>
          <li style={at(2)}><b>After your last round, your shares come home.</b> They go straight back to your wallet. Nobody can hold them back.</li>
        </ol>
        <div className="seg solo-tabs" role="tablist">
          {(Object.keys(SOLO) as SoloKey[]).map((k) => (
            <button key={k} role="tab" aria-selected={k === key} className={k === key ? "on" : ""} onClick={() => setParams(k === "quick" ? {} : { ladder: k })}>
              {SOLO[k].label} · {SOLO[k].round}
            </button>
          ))}
        </div>
      </section>

      {q.isLoading ? (
        <p className="muted">Reading the ladder from Base…</p>
      ) : q.error || !q.data ? (
        <p className="tx-error">Could not load the ladder: {(q.error as Error)?.message}</p>
      ) : (
        <>
          <RoundBar L={q.data} now={now} refresh={refresh} />
          {q.data.shown && <MyRun L={q.data} now={now} me={me} />}
          {!q.data.mine && entryId === undefined && <Enter L={q.data} me={me} now={now} refresh={refresh} />}
          <Runs L={q.data} ladderKey={key} shownId={q.data.shown?.id} />
          <Pots L={q.data} />
        </>
      )}
    </div>
  );
}

// ───────────── The clock ─────────────

function RoundBar({ L, now, refresh }: { L: Ladder; now: number; refresh: () => void }) {
  const r = Math.max(L.currentRound, 0);
  const due = now >= roundEnd(L, L.roundsSettled);
  return (
    <section className="solo-bar">
      <span className="chip chip-white chip-live"><i /> Round {r + 1}</span>
      <span className="muted">ends in <Countdown to={roundEnd(L, r)} now={now} /></span>
      <span className="muted">{L.live} {L.live === 1 ? "player" : "players"} in play</span>
      <a className="muted small" href={basescan("address", L.address)} target="_blank" rel="noreferrer">Ladder contract ↗</a>
      {due && L.live > 0 && (
        <div className="solo-settle">
          <TxButton label="Settle the round" kind="ghost" request={() => ({ address: L.address, abi: SoloLadderAbi, functionName: "settle", args: [200n] })} onDone={refresh} />
          <span className="muted small">Anyone can do this. A bot normally does. A round settled too late is void and no shares move.</span>
        </div>
      )}
    </section>
  );
}

// ───────────── Entering ─────────────

function Enter({ L, me, now, refresh }: { L: Ladder; me?: Address; now: number; refresh: () => void }) {
  const [picks, setPicks] = useState<number[]>([]);
  const [per, setPer] = useState(10);
  const [custom, setCustom] = useState("");
  const [rounds, setRounds] = useState(3);
  const [filter, setFilter] = useState("");

  const perUsd = custom ? Number(custom) : per;
  const perRaw = Number.isFinite(perUsd) && perUsd > 0 ? BigInt(Math.round(perUsd * 1e6)) : 0n;
  const total = perRaw * BigInt(picks.length);
  const okAmount = perRaw >= 100_000n && total <= 1000_000_000n;

  const allowance = useReadContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: me ? [me, L.address] : undefined, query: { enabled: !!me } });
  const balance = useReadContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: me ? [me] : undefined, query: { enabled: !!me } });
  const approved = total > 0n && (allowance.data ?? 0n) >= total;
  const enough = (balance.data ?? 0n) >= total;
  const full = L.live >= 50;

  const first = L.currentRound + 1;
  const last = first + rounds - 1;
  const list = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return L.stocks.filter((s) => !f || s.meta.symbol.toLowerCase().includes(f) || s.meta.name.toLowerCase().includes(f));
  }, [L.stocks, filter]);

  const toggle = (id: number) =>
    setPicks((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= MAX_PICKS ? p : [...p, id]));

  const minShares = () =>
    picks.map((id) => {
      const price = L.stocks[id].price;
      return price ? BigInt(Math.floor((perUsd / price) * 1e8 * 0.97)) : 0n;
    });

  return (
    <section className="block">
      <div className="block-head">
        <h2 className="display-sm">Pick your stocks</h2>
        <span className="muted">{picks.length}/{MAX_PICKS} picked</span>
      </div>
      <input className="search" placeholder="Find a stock" value={filter} onChange={(e) => setFilter(e.target.value)} />
      <div className="board">
        {list.map((s) => {
          const on = picks.includes(s.id);
          const blocked = !on && picks.length >= MAX_PICKS;
          return (
            <button key={s.id} type="button" className={`card solo-card ${on ? "picked" : ""} ${blocked ? "taken" : ""}`} style={at(s.id)} onClick={() => toggle(s.id)} aria-pressed={on}>
              <div className="card-stage"><Mascot symbol={s.meta.symbol} mood={moodOf(s.move30)} height={96} /></div>
              <div className="card-top">
                <StockIcon meta={s.meta} size={30} />
                <div>
                  <b>{s.meta.symbol}</b>
                  <span className="muted card-name">{s.meta.name}</span>
                </div>
              </div>
              <div className="card-price">{money(s.price)}</div>
              <span className={`small ${s.move30 === undefined ? "muted" : s.move30 >= 0 ? "up" : "down"}`}>
                {s.move30 === undefined ? "no recent trades" : `${tickPct(s.move30)} last 30 min`}
              </span>
              <span className="solo-pick">{on ? "Picked ✓" : "Pick"}</span>
            </button>
          );
        })}
      </div>

      <div className="form solo-form">
        <label>Amount per stock
          <div className="seg">
            {AMOUNTS.map((a) => (
              <button key={a} type="button" className={!custom && per === a ? "on" : ""} onClick={() => { setPer(a); setCustom(""); }}>${a}</button>
            ))}
            <input className="seg-input" inputMode="decimal" placeholder="Other $" value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, ""))} />
          </div>
          <small>From $0.10 a stock, up to $1,000 for the whole entry.</small>
        </label>
        <label>How many rounds
          <div className="seg">
            {[1, 3, 5, 10].map((n) => (
              <button key={n} type="button" className={rounds === n ? "on" : ""} onClick={() => setRounds(n)}>{n}</button>
            ))}
          </div>
          <small>
            Your first round starts in <Countdown to={roundStart(L, first)} now={now} />. Your last round ends{" "}
            {new Date(roundEnd(L, last) * 1000).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}.
          </small>
        </label>

        <div className="solo-sum">
          {picks.length === 0 ? (
            <span className="muted">Pick at least one stock above.</span>
          ) : (
            <span>
              {picks.map((id) => L.stocks[id].meta.symbol).join(" + ")} · {usd(perRaw)} each · <b>{usd(total)} in all</b> · {rounds} {rounds === 1 ? "round" : "rounds"}
            </span>
          )}
        </div>

        {full && <p className="tx-error">The ladder has 50 players. Try again after the next round.</p>}
        {me && picks.length > 0 && !enough && <p className="tx-error">You need {usd(total)} USDC on Base.</p>}
        {!okAmount && picks.length > 0 && <p className="tx-error">Pick between $0.10 a stock and $1,000 in all.</p>}
        {!approved ? (
          <TxButton
            label={total > 0n ? `1. Allow ${usd(total)} USDC` : "1. Allow USDC"}
            disabled={!picks.length || !okAmount || !enough || full}
            request={() => ({ address: USDC, abi: erc20Abi, functionName: "approve", args: [L.address, total] })}
            onDone={() => allowance.refetch()}
          />
        ) : (
          <TxButton
            label={`2. Buy the shares and enter`}
            busyLabel="Buying…"
            disabled={!picks.length || !okAmount || !enough || full}
            request={() => ({ address: L.address, abi: SoloLadderAbi, functionName: "enter", args: [picks, perRaw, minShares(), rounds] })}
            onDone={refresh}
          />
        )}
        <p className="muted small">
          The buy stops if a price sits more than about 1.5% off its 30-minute average, or if your buy would move it more
          than about 3%. That way nobody can pump a stock just before you buy it.
        </p>
      </div>
    </section>
  );
}

// ───────────── Your run ─────────────

function MyRun({ L, now, me }: { L: Ladder; now: number; me?: Address }) {
  const e = L.shown!;
  const yours = !!me && e.player.toLowerCase() === me.toLowerCase();
  const live = liveRound(L, e.picks);
  const showLive = live && live.round >= e.firstRound && live.round <= e.lastRound && live.round >= L.roundsSettled;
  const waiting = L.currentRound < e.firstRound;
  const worth = e.picks.reduce((a, id, i) => a + (L.stocks[id].price ?? 0) * (Number(e.holdings[i]) / 1e8), 0);
  const ahead = showLive ? live!.mine - live!.market : 0;

  return (
    <section className="block">
      <div className="block-head">
        <h2 className="display-sm">{yours ? "Your run" : `Run #${e.id + 1}`}</h2>
        <span className="muted">
          {!yours && <><a href={basescan("address", e.player)} target="_blank" rel="noreferrer">{short(e.player)}</a> · </>}
          {e.wins} won · {e.losses} lost · rounds {e.firstRound + 1} to {e.lastRound + 1}
        </span>
      </div>

      <div className="solo-run">
        <div className="solo-team">
          {e.picks.map((id, i) => {
            const s = L.stocks[id];
            return (
              <div key={id} className="card" style={at(i)}>
                <div className="card-stage"><Mascot symbol={s.meta.symbol} mood={showLive ? (ahead > 0 ? "up" : ahead < 0 ? "down" : "ready") : "ready"} height={104} /></div>
                <div className="card-top">
                  <StockIcon meta={s.meta} size={30} />
                  <div><b>{s.meta.symbol}</b><span className="muted card-name">{e.released ? "sent home" : `${shares(e.holdings[i])} shares`}</span></div>
                </div>
                {!e.released && <div className="card-price">{money(s.price !== undefined ? s.price * (Number(e.holdings[i]) / 1e8) : undefined)}</div>}
              </div>
            );
          })}
        </div>

        <div className="solo-now">
          {e.released ? (
            <>
              <span className="muted">Finished</span>
              <b className="solo-worth">{e.wins}–{e.losses}</b>
              <p>Every share went back to {yours ? "your" : "the player's"} wallet when the last round was settled.</p>
            </>
          ) : (
            <>
              <span className="muted">Worth now</span>
              <b className="solo-worth">{money(worth)}</b>
            </>
          )}
          {e.released ? null : waiting ? (
            <p>{yours ? "Your" : "The"} first round starts in <Countdown to={roundStart(L, e.firstRound)} now={now} />.</p>
          ) : showLive ? (
            <>
              <p>
                This round so far: {yours ? "your" : "their"} stocks <b className={live!.mine >= 0 ? "up" : "down"}>{tickPct(live!.mine)}</b>, the market{" "}
                <b className={live!.market >= 0 ? "up" : "down"}>{tickPct(live!.market)}</b>.
              </p>
              <p className="small muted">An estimate from the same 30-minute average prices the contract uses. The result counts when the round is settled.</p>
            </>
          ) : (
            <p className="muted small">Waiting for the last round to be settled.</p>
          )}
        </div>
      </div>

      {e.rounds.length > 0 && (
        <div className="solo-results">
          {e.rounds.map((r) => (
            <div key={r.round} className={`solo-result r-${RESULTS[r.result].toLowerCase()}`}>
              <b>Round {r.round + 1}</b>
              <span>{RESULTS[r.result]}</span>
              {r.result !== 4 && <span className="small muted">{yours ? "you" : "picks"} {tickPct(r.move)} · market {tickPct(r.market)}</span>}
              {r.result === 4 && <span className="small muted">settled too late, nothing moved</span>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ───────────── Runs ─────────────

function Runs({ L, ladderKey, shownId }: { L: Ladder; ladderKey: SoloKey; shownId?: number }) {
  if (L.runs.length === 0) return null;
  const link = (id: number) => `/solo?${ladderKey === "quick" ? "" : `ladder=${ladderKey}&`}entry=${id}`;
  return (
    <section className="block">
      <div className="block-head">
        <h2 className="display-sm">Runs</h2>
        <span className="muted">Every run on this ladder, read from Base. Open one to see its picks and results; no wallet needed.</span>
      </div>
      <div className="solo-pots">
        {L.runs.map((r) => (
          <Link key={r.id} to={link(r.id)} className={`chip ${r.id === shownId ? "chip-ink" : "chip-white"}`}>
            Run #{r.id + 1} · {short(r.player)} · rounds {r.firstRound + 1}–{r.lastRound + 1} · {r.released ? "finished" : "playing"}
          </Link>
        ))}
      </div>
    </section>
  );
}

// ───────────── Pots ─────────────

function Pots({ L }: { L: Ladder }) {
  const withPot = L.stocks.filter((s) => s.pot > 0n);
  return (
    <section className="block">
      <div className="block-head">
        <h2 className="display-sm">Pots</h2>
        <span className="muted">Shares paid in by players who trailed the market. Winners holding the same stock take from them.</span>
      </div>
      {withPot.length === 0 ? (
        <p className="muted">All pots are empty right now. The first players to trail the market fill them.</p>
      ) : (
        <div className="solo-pots">
          {withPot.map((s) => (
            <span key={s.id} className="chip chip-white"><StockIcon meta={s.meta} size={20} /> {shares(s.pot)} {s.meta.symbol} · {money(s.price !== undefined ? s.price * (Number(s.pot) / 1e8) : undefined)}</span>
          ))}
        </div>
      )}
    </section>
  );
}
