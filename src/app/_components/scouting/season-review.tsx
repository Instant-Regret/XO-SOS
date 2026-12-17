"use client";

import { useMemo } from "react";

import { api, type RouterOutputs } from "~/trpc/react";

import type { TeamView } from "./types";

// Season review: how the saved pre-season projections held up against what
// teams actually scored, per drafter and per team.

const fmt = (v: number) => v.toFixed(1);
const signed = (v: number) => (v > 0 ? `+${fmt(v)}` : v < 0 ? `−${fmt(-v)}` : "0.0");
const deltaClass = (v: number) => (v > 0 ? "rv-up" : v < 0 ? "rv-down" : "");

// The per-event breakdown from the server, minus its "2026 [dct]" prefix.
const whyText = (why: string | null | undefined) =>
  why ? why.replace(/^\d{4} \[\w+\]\s+/, "") : null;

const WINDOW_NAME: Record<string, string> = {
  std: "first 2 events, any kind",
  reg: "regional window",
  dct: "district window (first 2 district events + DCMP)",
};

type Mover = {
  number: number;
  name: string;
  proj: number;
  act: number;
  delta: number;
  robotDelta: number;
  awardsDelta: number;
  owners: { label: string; ours: boolean }[];
  why: string | null;
};

function MoverList({ title, movers, empty }: { title: string; movers: Mover[]; empty: string }) {
  return (
    <div className="rv-movers">
      <div className="rv-sub">{title}</div>
      {movers.length === 0 && <div className="rv-none">{empty}</div>}
      {movers.map((m) => (
        <div key={m.number} className="rv-mover">
          <div className="rv-mover-top">
            <span className="rv-team">
              <b>{m.number}</b> <span className="rv-dim">{m.name}</span>
            </span>
            <span className="rv-nums">
              {fmt(m.proj)} → {fmt(m.act)}{" "}
              <b className={deltaClass(m.delta)}>{signed(m.delta)}</b>
            </span>
          </div>
          <div className="rv-mover-mid">
            <span className="rv-dim">
              robot <span className={deltaClass(m.robotDelta)}>{signed(m.robotDelta)}</span> · awards{" "}
              <span className={deltaClass(m.awardsDelta)}>{signed(m.awardsDelta)}</span>
              {m.proj === 0 && " · no earlier seasons (projected 0)"}
            </span>
            <span className="rv-owners">
              {m.owners.length === 0 ? (
                <span className="rv-dim">undrafted</span>
              ) : (
                m.owners.map((o, i) => (
                  <span key={i} className={`owner-chip${o.ours ? " owner-ours" : ""}`}>
                    {o.label}
                  </span>
                ))
              )}
            </span>
          </div>
          {m.why && <div className="rv-why">{whyText(m.why)}</div>}
        </div>
      ))}
    </div>
  );
}

function Accuracy({
  teams,
  meanMiss,
  correlation,
}: {
  teams: number;
  meanMiss: number;
  correlation: number | null;
}) {
  return (
    <span>
      {teams} teams with results · projections missed by <b>{fmt(meanMiss)}</b> points on
      average
      {correlation != null && (
        <>
          {" "}
          · correlation <b>{correlation.toFixed(2)}</b> (1 = perfect order)
        </>
      )}
    </span>
  );
}

// Pearson correlation and mean absolute miss for (projected, actual) pairs.
function accuracyOf(pairs: { proj: number; act: number }[]) {
  const n = pairs.length;
  if (!n) return null;
  const mp = pairs.reduce((s, p) => s + p.proj, 0) / n;
  const ma = pairs.reduce((s, p) => s + p.act, 0) / n;
  let c = 0;
  let vp = 0;
  let va = 0;
  for (const p of pairs) {
    c += (p.proj - mp) * (p.act - ma);
    vp += (p.proj - mp) ** 2;
    va += (p.act - ma) ** 2;
  }
  return {
    teams: n,
    meanMiss: pairs.reduce((s, p) => s + Math.abs(p.act - p.proj), 0) / n,
    correlation: vp && va ? c / Math.sqrt(vp * va) : null,
  };
}

// ---- One board (region / district / event) ----

export type ReviewDrafter = {
  key: string;
  short: string;
  name: string | null;
  ours: boolean;
  teams: TeamView[];
};

export function RegionReview({
  year,
  drafters,
  boardTeams,
  slffPoints,
}: {
  year: number;
  drafters: ReviewDrafter[];
  boardTeams: TeamView[];
  // SLFF's official points per FRC team, when the board follows a draft.
  slffPoints: Map<number, number> | null;
}) {
  const data = useMemo(() => {
    const drafted = drafters.flatMap((d) => d.teams);
    const hasResults = drafted.some((t) => t.review?.actXval != null);
    if (!hasResults) return null;
    const ownerOf = new Map<number, ReviewDrafter>();
    for (const d of drafters) for (const t of d.teams) ownerOf.set(t.number, d);

    const rows = drafters.map((d) => {
      let proj = 0;
      let act = 0;
      let pending = 0;
      let slff = 0;
      for (const t of d.teams) {
        proj += t.review?.projXval ?? t.xVal;
        if (t.review?.actXval == null) pending++;
        else act += t.review.actXval;
        slff += slffPoints?.get(t.number) ?? 0;
      }
      return { ...d, proj, act, pending, slff };
    });
    const projRank = new Map(
      [...rows].sort((a, b) => b.proj - a.proj).map((r, i) => [r.key, i + 1] as const),
    );
    rows.sort((a, b) => b.act - a.act || b.proj - a.proj);

    const toMover = (t: TeamView): Mover => {
      const r = t.review!;
      const d = ownerOf.get(t.number);
      return {
        number: t.number,
        name: t.name,
        proj: r.projXval,
        act: r.actXval!,
        delta: r.actXval! - r.projXval,
        robotDelta: (r.actXrobot ?? 0) - r.projXrobot,
        awardsDelta: (r.actXawards ?? 0) - r.projXawards,
        owners: d ? [{ label: d.short, ours: d.ours }] : [],
        why: (() => {
          const w = t.debug?.yearVals[year];
          return w && !w.endsWith("no data") ? w : null;
        })(),
      };
    };
    const withResult = drafted.filter((t) => t.review?.actXval != null).map(toMover);
    withResult.sort((a, b) => b.delta - a.delta);
    const undrafted = boardTeams
      .filter((t) => !ownerOf.has(t.number) && t.review?.actXval != null)
      .map(toMover)
      .sort((a, b) => b.delta - a.delta);

    return {
      rows,
      projRank,
      gainers: withResult.slice(0, 5).filter((m) => m.delta > 0),
      losers: withResult.slice(-5).reverse().filter((m) => m.delta < 0),
      steals: undrafted.slice(0, 3).filter((m) => m.delta > 0),
      accuracy: accuracyOf(
        boardTeams
          .filter((t) => t.review?.actXval != null)
          .map((t) => ({ proj: t.review!.projXval, act: t.review!.actXval! })),
      ),
      saved: drafted.every((t) => t.review?.saved),
      hasSlff: rows.some((r) => r.slff > 0),
    };
  }, [year, drafters, boardTeams, slffPoints]);

  if (!data) {
    return (
      <div className="rv-section">
        <div className="rv-title">Season review</div>
        <div className="rv-none">
          Shows up once drafted teams have results: projected vs actual points per drafter,
          and the biggest gainers and losers.
        </div>
      </div>
    );
  }

  return (
    <div className="rv-section">
      <div className="rv-title">Season review</div>
      <p className="standings-note">
        {data.accuracy && <Accuracy {...data.accuracy} />}
        {!data.saved &&
          " · This season predates saved projections, so projected values are recomputed with today's weights."}
      </p>
      <div className="board-scroll">
        <div className="st-board">
          <div className={`rv-head${data.hasSlff ? " rv-row-slff" : ""}`}>
            <div>#</div>
            <div>Drafter</div>
            <div className="st-num">Projected</div>
            <div className="st-num">Actual</div>
            {data.hasSlff && <div className="st-num">SLFF pts</div>}
            <div className="st-num">vs projected</div>
          </div>
          {data.rows.map((r, i) => {
            const was = data.projRank.get(r.key)!;
            const moved = was - (i + 1);
            return (
              <div
                key={r.key}
                className={`rv-row${data.hasSlff ? " rv-row-slff" : ""}${r.ours ? " st-ours" : ""}`}
              >
                <div className="st-rank">
                  {i + 1}
                  {moved !== 0 && (
                    <span
                      className={`rv-move ${moved > 0 ? "rv-up" : "rv-down"}`}
                      title={`Projected #${was}`}
                    >
                      {moved > 0 ? `▲${moved}` : `▼${-moved}`}
                    </span>
                  )}
                </div>
                <div className="st-who">
                  <span className="st-short">{r.short}</span>
                  {r.ours && <span className="owner-chip owner-ours">US</span>}
                  {r.name && <span className="st-name">{r.name}</span>}
                </div>
                <div className="st-num">
                  {fmt(r.proj)} <span className="rv-dim">#{was}</span>
                </div>
                <div className="st-num" title={r.pending ? `${r.pending} team(s) without results yet` : undefined}>
                  {fmt(r.act)}
                  {r.pending > 0 && <span className="rv-dim"> ({r.pending} pending)</span>}
                </div>
                {data.hasSlff && <div className="st-num">{fmt(r.slff)}</div>}
                <div className={`st-num ${deltaClass(r.act - r.proj)}`}>{signed(r.act - r.proj)}</div>
              </div>
            );
          })}
        </div>
      </div>
      {data.hasSlff && (
        <p className="standings-note">
          SLFF pts are SLFF&apos;s official totals. Actual is our own scoring of the same
          results, which projections are measured against; the two can differ where our rules
          differ from SLFF&apos;s.
        </p>
      )}
      <div className="rv-grid">
        <MoverList title="Biggest gainers" movers={data.gainers} empty="No drafted team beat its projection." />
        <MoverList title="Biggest losers" movers={data.losers} empty="No drafted team fell short." />
        <MoverList title="Best undrafted" movers={data.steals} empty="No undrafted team beat its projection." />
      </div>
    </div>
  );
}

// ---- Every region (the top-100 view) ----

type AllReview = RouterOutputs["frc"]["seasonReview"];

export function SeasonReviewAll({ year }: { year: number }) {
  const q = api.frc.seasonReview.useQuery({ year });
  const r: AllReview | undefined = q.data;

  if (q.isLoading) return <div className="empty">Loading the {year} season review…</div>;
  if (q.error) return <div className="empty">Couldn&apos;t load the season review: {q.error.message}</div>;
  if (!r) return null;

  const owners = (o: AllReview["gainers"][number]["owners"]) =>
    o.map((x) => ({ label: `${x.board.replace(/ \d{4}$/, "")}: ${x.drafter}`, ours: x.ours }));
  const toMover = (m: AllReview["gainers"][number]): Mover => ({
    number: m.number,
    name: m.name,
    proj: m.proj.v,
    act: m.act.v,
    delta: m.delta,
    robotDelta: m.act.r - m.proj.r,
    awardsDelta: m.act.a - m.proj.a,
    owners: owners(m.owners),
    why: m.why,
  });

  return (
    <div className="standings">
      <div className="schedule-head">
        <span className="region-chip region-chip-lg">ALL</span>
        <span className="region-block-count">{year} season review · every region</span>
      </div>
      {!r.hasResults ? (
        <div className="empty">
          No results for {year} yet.{" "}
          {r.started
            ? "They'll show up here as events finish."
            : "Projections are saved after each daily sync until the first event starts, then frozen; the review compares results against that saved copy."}
          <br />
          Search a region above to see its draft standings.
        </div>
      ) : (
        <>
          <p className="standings-note">
            {r.accuracy && <Accuracy {...r.accuracy} />} · scored on {WINDOW_NAME.std}
            {!r.saved &&
              " · This season predates saved projections, so projected values are recomputed with today's weights."}
          </p>
          <div className="rv-grid rv-grid-2">
            <MoverList title="Biggest gainers" movers={r.gainers.map(toMover)} empty="—" />
            <MoverList title="Biggest losers" movers={r.losers.map(toMover)} empty="—" />
          </div>
          {r.drafts.length > 0 && <div className="rv-title">SLFF drafts</div>}
          <div className="rv-drafts">
            {r.drafts.map((d) => {
              const projWinner = [...d.drafters].sort((a, b) => b.proj - a.proj)[0];
              const actWinner = d.drafters[0];
              const slffWinner = d.hasSlffPoints
                ? [...d.drafters].sort((a, b) => b.slff - a.slff)[0]
                : null;
              const draftMover = (m: AllReview["drafts"][number]["gainers"][number]): Mover => ({
                number: m.number,
                name: m.name,
                proj: m.proj.v,
                act: m.act.v,
                delta: m.delta,
                robotDelta: m.act.r - m.proj.r,
                awardsDelta: m.act.a - m.proj.a,
                owners: [{ label: m.drafter, ours: m.ours }],
                why: m.why,
              });
              return (
                <div key={d.draftId} className="rv-draft">
                  <div className="rv-draft-head">
                    <b>{d.name}</b>
                    <span className="rv-dim">{WINDOW_NAME[d.window]}</span>
                  </div>
                  <div className="rv-dim rv-draft-sum">
                    Projected winner <b>{projWinner?.short}</b> · actual{" "}
                    <b>{actWinner?.short}</b>
                    {slffWinner && (
                      <>
                        {" "}
                        · SLFF <b>{slffWinner.short}</b>
                      </>
                    )}
                  </div>
                  <table className="rv-table">
                    <thead>
                      <tr>
                        <th>Drafter</th>
                        <th>Proj</th>
                        <th>Actual</th>
                        {d.hasSlffPoints && <th>SLFF</th>}
                        <th>Δ</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.drafters.map((x) => (
                        <tr key={x.short} className={x.ours ? "rv-tr-ours" : undefined}>
                          <td>
                            {x.short}
                            {x.pending > 0 && <span className="rv-dim"> ({x.pending} pending)</span>}
                          </td>
                          <td>{fmt(x.proj)}</td>
                          <td>{fmt(x.act)}</td>
                          {d.hasSlffPoints && <td>{fmt(x.slff)}</td>}
                          <td className={deltaClass(x.act - x.proj)}>{signed(x.act - x.proj)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <MoverList title="Gainers" movers={d.gainers.map(draftMover)} empty="—" />
                  <MoverList title="Losers" movers={d.losers.map(draftMover)} empty="—" />
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
