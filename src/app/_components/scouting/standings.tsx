"use client";

import { useMemo } from "react";

import type { SlffState } from "./draft-bar";
import { RegionReview, SeasonReviewAll } from "./season-review";
import type { TeamView } from "./types";

// Who is "winning" the draft on paper: each drafter's picks summed by XVAL,
// the expected points a team scores over the season. This is a projection
// from the board's numbers, not SLFF's actual scoring.

type Entry = {
  key: string;
  short: string;
  name: string | null;
  ours: boolean;
  teams: TeamView[];
  // Picked team numbers that aren't on this board, so they have no XVAL.
  missing: number[];
};

type Ranked = Entry & {
  xVal: number;
  xRobot: number;
  xAwards: number;
};

const fmt = (v: number) => v.toFixed(1);

// Drafters and their picks: from the linked SLFF draft when there is one
// (the real draft), else from the picks set by hand on a region board.
function buildEntries({
  teams,
  slffState,
  canPick,
  drafters,
}: {
  teams: TeamView[];
  slffState: SlffState | null;
  canPick: boolean;
  drafters: string[];
}): { entries: Entry[]; source: "slff" | "manual" } | null {
  if (slffState) {
    const byNumber = new Map(teams.map((t) => [t.number, t]));
    const entries = new Map<number, Entry>();
    for (const t of [...slffState.teams].sort((a, b) => a.slot - b.slot)) {
      entries.set(t.teamId, {
        key: `slff-${t.teamId}`,
        short: t.short,
        name: t.name !== t.short ? t.name : null,
        ours: t.teamId === slffState.ourTeamId,
        teams: [],
        missing: [],
      });
    }
    for (const p of slffState.picks) {
      if (p.number == null) continue;
      const e = entries.get(p.teamId);
      if (!e) continue;
      const row = byNumber.get(p.number);
      if (row) e.teams.push(row);
      else e.missing.push(p.number);
    }
    return { entries: [...entries.values()], source: "slff" };
  }

  if (!canPick) return null;

  const entries = new Map<string, Entry>();
  const entryFor = (key: string, short: string, ours: boolean) => {
    let e = entries.get(key);
    if (!e) {
      e = { key, short, name: null, ours, teams: [], missing: [] };
      entries.set(key, e);
    }
    return e;
  };
  entryFor("ours", "Us", true);
  for (const d of drafters) entryFor(`by-${d}`, d, false);
  for (const t of teams) {
    if (t.pickStatus === "ours") entryFor("ours", "Us", true).teams.push(t);
    else if (t.pickStatus === "taken") {
      const by = t.pickedBy ?? "Unknown";
      entryFor(`by-${by}`, by, false).teams.push(t);
    }
  }
  return { entries: [...entries.values()], source: "manual" };
}

export function StandingsPage({
  teams,
  slffState,
  canPick,
  drafters,
  boardLabel,
  loading,
  year,
}: {
  year: number;
  teams: TeamView[];
  slffState: SlffState | null;
  canPick: boolean;
  drafters: string[];
  boardLabel: string | null;
  loading: boolean;
}) {
  const built = useMemo(
    () => buildEntries({ teams, slffState, canPick, drafters }),
    [teams, slffState, canPick, drafters],
  );

  const ranked = useMemo<Ranked[]>(() => {
    if (!built) return [];
    return built.entries
      .map((e) => ({
        ...e,
        teams: [...e.teams].sort((a, b) => b.xVal - a.xVal),
        xVal: e.teams.reduce((s, t) => s + t.xVal, 0),
        xRobot: e.teams.reduce((s, t) => s + t.xRobot, 0),
        xAwards: e.teams.reduce((s, t) => s + t.xAwards, 0),
      }))
      .sort((a, b) => b.xVal - a.xVal || a.short.localeCompare(b.short));
  }, [built]);

  // SLFF's official points per FRC team (the draft pool's scores).
  const slffPoints = useMemo(() => {
    if (!slffState) return null;
    const m = new Map<number, number>();
    for (const p of slffState.pool) if (p.number != null && p.score != null) m.set(p.number, p.score);
    return m;
  }, [slffState]);

  const reviewDrafters = useMemo(
    () =>
      ranked.map((e) => ({ key: e.key, short: e.short, name: e.name, ours: e.ours, teams: e.teams })),
    [ranked],
  );

  if (!boardLabel) return <SeasonReviewAll year={year} />;
  if (loading) return <div className="empty">Loading standings…</div>;
  if (!built) {
    return (
      <div className="empty">
        Link this board to its SLFF draft to see standings.
      </div>
    );
  }

  const pickCount = ranked.reduce(
    (s, e) => s + e.teams.length + e.missing.length,
    0,
  );
  if (pickCount === 0) {
    return <div className="empty">No picks yet for {boardLabel}.</div>;
  }

  const leader = ranked[0]!.xVal;
  const maxPicks = Math.max(...ranked.map((e) => e.teams.length + e.missing.length));

  return (
    <div className="standings">
      <div className="schedule-head">
        <span className="region-chip region-chip-lg">{boardLabel}</span>
        <span className="region-block-count">
          {ranked.length} drafter{ranked.length !== 1 ? "s" : ""} · {pickCount}{" "}
          pick{pickCount !== 1 ? "s" : ""} ·{" "}
          {built.source === "slff" ? "from the SLFF draft" : "from picks set on this board"}
        </span>
      </div>
      <p className="standings-note">
        Projected total is the sum of each drafted team&apos;s XVAL (its
        expected points for the season). Teams not drafted yet count for
        nothing, so a drafter with fewer picks trails until they catch up.
      </p>
      <div className="board-scroll">
        <div className="st-board">
          <div className="st-head">
            <div>#</div>
            <div>Drafter</div>
            <div className="st-num">Picks</div>
            <div className="st-num">XROBOT</div>
            <div className="st-num">XAWARDS</div>
            <div className="st-num">Per pick</div>
            <div className="st-num">Behind</div>
            <div className="st-num">Projected</div>
          </div>
          {ranked.map((e, i) => {
            const picks = e.teams.length + e.missing.length;
            const behind = leader - e.xVal;
            return (
              <div key={e.key} className={`st-row${e.ours ? " st-ours" : ""}`}>
                <div className="st-rank">{i + 1}</div>
                <div className="st-who">
                  <span className="st-short">{e.short}</span>
                  {e.ours && <span className="owner-chip owner-ours">US</span>}
                  {e.name && <span className="st-name">{e.name}</span>}
                </div>
                <div
                  className={`st-num${picks < maxPicks ? " st-short-picks" : ""}`}
                  title={
                    picks < maxPicks
                      ? `${maxPicks - picks} pick${maxPicks - picks !== 1 ? "s" : ""} behind the most-drafted`
                      : undefined
                  }
                >
                  {picks}
                </div>
                <div className="st-num">{fmt(e.xRobot)}</div>
                <div className="st-num">{fmt(e.xAwards)}</div>
                <div className="st-num">{picks ? fmt(e.xVal / picks) : "—"}</div>
                <div className="st-num st-dim">{behind > 0 ? `−${fmt(behind)}` : "—"}</div>
                <div className="st-total">
                  <div className="xval-num">{fmt(e.xVal)}</div>
                  <div className="st-bar">
                    <div
                      className="st-bar-fill"
                      style={{ width: `${leader > 0 ? (e.xVal / leader) * 100 : 0}%` }}
                    />
                  </div>
                </div>
                {(e.teams.length > 0 || e.missing.length > 0) && (
                  <div className="st-teams">
                    {e.teams.map((t) => (
                      <span
                        key={t.number}
                        className="st-team"
                        title={`${t.number} ${t.name}\nXROBOT ${fmt(t.xRobot)} · XAWARDS ${fmt(t.xAwards)}`}
                      >
                        <b>{t.number}</b> {fmt(t.xVal)}
                      </span>
                    ))}
                    {e.missing.map((n) => (
                      <span
                        key={n}
                        className="st-team st-team-missing"
                        title="Not on this board, so it has no XVAL here"
                      >
                        <b>{n}</b> ?
                      </span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <RegionReview
        year={year}
        drafters={reviewDrafters}
        boardTeams={teams}
        slffPoints={slffPoints}
      />
    </div>
  );
}
