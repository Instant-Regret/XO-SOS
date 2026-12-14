"use client";

import { useEffect, useMemo, useState } from "react";

import { api, type RouterOutputs } from "~/trpc/react";

import type { ScheduleEvent } from "./types";

// Award competition for the teams pinned on the schedule: at each of a pinned
// team's events, who else has a record for Impact, Engineering Inspiration and
// Excellence in Engineering. Ranked by the server's score (wins weighted by
// level and recency); Hall of Fame teams can't win Impact and are listed
// apart.

type Records = RouterOutputs["frc"]["awardContenders"];
type Rec = Records["teams"][number];
type Kind = "impact" | "ei" | "eie";

const KINDS: { kind: Kind; label: string; short: string }[] = [
  { kind: "impact", label: "Impact", short: "Impact" },
  { kind: "ei", label: "Engineering Inspiration", short: "EI" },
  { kind: "eie", label: "Excellence in Engineering", short: "EiE" },
];
const SHOW = 5;

const LEVEL: Record<string, string> = {
  event: "",
  dcmp: "DCMP",
  cmp: "CMP",
  cmpf: "CMP fin.",
};
const yy = (y: number) => `'${String(y).slice(2)}`;
const eventCode = (key: string) => key.replace(/^\d{4}/, "").toUpperCase();

function winChips(r: Rec["impact"]) {
  return r.wins.map(
    (w) => `${yy(w.year)}${LEVEL[w.level] ? " " + LEVEL[w.level] : ""}`,
  );
}
function winTitle(
  n: number,
  nick: string | null,
  kind: string,
  r: Rec["impact"],
) {
  const lines = r.wins.map(
    (w) =>
      `${w.year} ${eventCode(w.event)}${LEVEL[w.level] ? ` (${LEVEL[w.level]})` : ""}`,
  );
  return `${n}${nick ? ` ${nick}` : ""} · ${kind} score ${r.score}\n${lines.join("\n")}`;
}

function weekLabel(ev: ScheduleEvent) {
  if (ev.week != null) return `Week ${ev.week + 1}`;
  if (ev.startDate) {
    const d = new Date(ev.startDate);
    if (!Number.isNaN(d.getTime()))
      return d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      });
  }
  return null;
}

export function AwardRivals({
  districtKey,
  events,
  pinnedTeams,
  colorByTeam,
  onTogglePin,
}: {
  districtKey: string;
  events: ScheduleEvent[];
  pinnedTeams: Set<number>;
  colorByTeam: Map<number, string>;
  onTogglePin: (n: number) => void;
}) {
  // Collapsible, remembered per browser: the panel takes room from the
  // schedule columns below it.
  const [open, setOpen] = useState(true);
  useEffect(() => {
    setOpen(localStorage.getItem("xosos-award-panel") !== "0");
  }, []);
  const toggle = () =>
    setOpen((o) => {
      localStorage.setItem("xosos-award-panel", o ? "0" : "1");
      return !o;
    });
  const q = api.frc.awardContenders.useQuery(
    { districtKey },
    { enabled: pinnedTeams.size > 0 && open, staleTime: 10 * 60_000 },
  );
  const byTeam = useMemo(
    () => new Map((q.data?.teams ?? []).map((t) => [t.number, t] as const)),
    [q.data],
  );
  const nickByTeam = useMemo(() => {
    const m = new Map<number, string | null>();
    for (const ev of events)
      for (const r of ev.roster) m.set(r.number, r.nickname);
    return m;
  }, [events]);

  if (pinnedTeams.size === 0) return null;
  const pins = [...pinnedTeams].sort((a, b) => a - b);

  return (
    <section className={`aw-panel${open ? "" : " aw-panel-closed"}`}>
      <div className="aw-bar">
        <button type="button" className="aw-toggle" onClick={toggle}>
          {open ? "▾" : "▸"} Award competition
        </button>
        {open && (
          <span className="aw-explain">
            Impact, Engineering Inspiration and Excellence in Engineering rivals
            at each pinned team&apos;s events, ranked by wins of that award
            since {q.data?.from ?? 2022} (recent and DCMP / Championship wins
            count most). Click a team to pin it.
          </span>
        )}
      </div>
      {!open ? null : (
        <>
          {q.isLoading && (
            <div className="aw-empty">Loading award history…</div>
          )}
          {q.error && (
            <div className="aw-empty">Couldn&apos;t load award history.</div>
          )}
          {q.data &&
            pins.map((team) => {
              const teamEvents = events.filter((ev) =>
                ev.roster.some((r) => r.number === team),
              );
              const mine = byTeam.get(team);
              return (
                <div
                  className="aw-team"
                  key={team}
                  style={
                    { "--pin": colorByTeam.get(team) } as React.CSSProperties
                  }
                >
                  <div className="aw-team-head">
                    <span className="aw-team-num">{team}</span>
                    <span className="aw-team-nick">
                      {nickByTeam.get(team) ?? ""}
                    </span>
                    {mine?.hof && (
                      <span className="aw-hof-tag">Hall of Fame</span>
                    )}
                  </div>
                  {teamEvents.length === 0 && (
                    <div className="aw-empty">No events on this schedule.</div>
                  )}
                  <div className="aw-events">
                    {teamEvents.map((ev) => (
                      <EventCard
                        key={ev.key}
                        ev={ev}
                        team={team}
                        byTeam={byTeam}
                        onTogglePin={onTogglePin}
                        pinnedTeams={pinnedTeams}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
        </>
      )}
    </section>
  );
}

function EventCard({
  ev,
  team,
  byTeam,
  onTogglePin,
  pinnedTeams,
}: {
  ev: ScheduleEvent;
  team: number;
  byTeam: Map<number, Rec>;
  onTogglePin: (n: number) => void;
  pinnedTeams: Set<number>;
}) {
  const week = weekLabel(ev);
  return (
    <article className="aw-card">
      <header className="aw-card-head">
        <span className="aw-card-code">{eventCode(ev.key)}</span>
        {week && <span className="aw-card-week">{week}</span>}
        <span className="aw-card-size">{ev.roster.length} teams</span>
      </header>
      {KINDS.map(({ kind, label, short }) => {
        const hof: number[] = [];
        const ranked: { n: number; nick: string | null; r: Rec["impact"] }[] =
          [];
        for (const row of ev.roster) {
          const rec = byTeam.get(row.number);
          if (!rec) continue;
          if (kind === "impact" && rec.hof) {
            hof.push(row.number);
            continue;
          }
          if (rec[kind].score > 0)
            ranked.push({ n: row.number, nick: row.nickname, r: rec[kind] });
        }
        ranked.sort((a, b) => b.r.score - a.r.score || a.n - b.n);
        const selfIdx = ranked.findIndex((x) => x.n === team);
        const selfHof = kind === "impact" && hof.includes(team);
        const shown = ranked.slice(0, SHOW);
        const selfBelow = selfIdx >= SHOW ? ranked[selfIdx] : null;
        const status = selfHof
          ? "Hall of Fame: can't win"
          : selfIdx >= 0
            ? `#${selfIdx + 1} of ${ranked.length}`
            : ranked.length
              ? `no record · ${ranked.length} with one`
              : "nobody has a record";
        const row = (x: (typeof ranked)[number], i: number) => {
          const self = x.n === team;
          const pinned = pinnedTeams.has(x.n);
          return (
            <button
              type="button"
              key={x.n}
              className={`aw-row${self ? " aw-self" : ""}${pinned && !self ? " aw-pinned" : ""}`}
              title={winTitle(x.n, x.nick, label, x.r)}
              onClick={() => onTogglePin(x.n)}
            >
              <span className="aw-rank">{i + 1}</span>
              <span className="aw-num">{x.n}</span>
              <span className="aw-score">{x.r.score.toFixed(1)}</span>
              <span className="aw-wins">{winChips(x.r).join(" · ")}</span>
            </button>
          );
        };
        return (
          <div className="aw-block" key={kind}>
            <div className="aw-kind" title={label}>
              <span className="aw-kind-name">{short}</span>
              <span
                className={`aw-status${selfIdx === 0 ? " aw-status-top" : ""}`}
              >
                {status}
              </span>
            </div>
            {shown.map(row)}
            {selfBelow && (
              <>
                <div className="aw-gap">⋯</div>
                {row(selfBelow, selfIdx)}
              </>
            )}
            {ranked.length > SHOW && !selfBelow && (
              <div className="aw-more">
                +{ranked.length - SHOW} more with a record
              </div>
            )}
            {hof.length > 0 && (
              <div
                className="aw-hof"
                title="Hall of Fame teams can't win Impact again"
              >
                Hall of Fame (can&apos;t win):{" "}
                {hof.sort((a, b) => a - b).join(", ")}
              </div>
            )}
          </div>
        );
      })}
    </article>
  );
}
