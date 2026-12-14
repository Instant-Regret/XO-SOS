"use client";

import { useMemo, useState } from "react";

import { api, type RouterOutputs } from "~/trpc/react";

import { BannerSvg } from "./icons";
import type { ScheduleEvent } from "./types";

type TeamBanners = RouterOutputs["frc"]["awardBanners"]["teams"][number];

const LEVEL: Record<string, string> = { event: "", dcmp: " DCMP", cmp: " CMP" };
const bannerList = (bs: TeamBanners["impact"]) =>
  bs
    .map((b) => `'${String(b.year).slice(2)}${LEVEL[b.level] ?? ""}`)
    .join(", ");

// Impact (blue) and Engineering Inspiration (orange) banners since 2022, as
// tiny icons with a count. Hall of Fame teams can't win Impact again, so they
// get a grey "HOF" mark instead of an Impact threat.
function RosterBanners({ b }: { b: TeamBanners | undefined }) {
  if (!b) return null;
  const parts: string[] = [];
  if (b.hof) parts.push("Hall of Fame (can't win Impact)");
  if (b.impact.length) parts.push(`Impact: ${bannerList(b.impact)}`);
  if (b.ei.length) parts.push(`EI: ${bannerList(b.ei)}`);
  return (
    <span className="roster-aw" title={parts.join("\n")}>
      {b.hof ? (
        <span className="roster-aw-b roster-aw-hof">HOF</span>
      ) : (
        b.impact.length > 0 && (
          <span className="roster-aw-b award-impact">
            <BannerSvg width={8} height={10} />
            {b.impact.length > 1 && b.impact.length}
          </span>
        )
      )}
      {b.ei.length > 0 && (
        <span className="roster-aw-b award-ei">
          <BannerSvg width={8} height={10} />
          {b.ei.length > 1 && b.ei.length}
        </span>
      )}
    </span>
  );
}

function eventCode(key: string) {
  return key.replace(/^\d{4}/, "").toUpperCase();
}

// TBA `week` is 0-indexed (0 → "Week 1"); it's null for championships and
// offseason events, where we fall back to the start date if we have one.
function weekLabel(ev: ScheduleEvent): string | null {
  if (ev.week != null) return `Week ${ev.week + 1}`;
  if (ev.startDate) {
    const d = new Date(ev.startDate);
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
      });
    }
  }
  return null;
}

export function SchedulePage({
  districtAbbr,
  districtKey,
  events,
  loading,
  pinnedTeams,
  colorByTeam,
  onTogglePin,
  onClearPins,
}: {
  districtAbbr: string | null;
  districtKey: string | null;
  events: ScheduleEvent[];
  loading?: boolean;
  // Pin state is lifted to the app so it's shared with the board and persists
  // across tab switches.
  pinnedTeams: Set<number>;
  colorByTeam: Map<number, string>;
  onTogglePin: (n: number) => void;
  onClearPins: () => void;
}) {
  const [hoverTeam, setHoverTeam] = useState<number | null>(null);
  const bannersQ = api.frc.awardBanners.useQuery(
    { districtKey: districtKey ?? "" },
    { enabled: !!districtKey, staleTime: 10 * 60_000 },
  );
  const banners = useMemo(
    () =>
      new Map((bannersQ.data?.teams ?? []).map((t) => [t.number, t] as const)),
    [bannersQ.data],
  );

  const orderedEvents = useMemo(() => {
    // Three tiers, each kept in week order (stable sort):
    //   0 — events containing a pinned team (pulled to the left)
    //   1 — regular district events
    //   2 — "away" events (mostly out-of-district guests), floated right
    // So pinning a team brings its events left, even away events, while
    // un-pinned away events stay on the right.
    const isHighGuest = (ev: ScheduleEvent) =>
      ev.roster.length > 0 &&
      ev.roster.filter((r) => !r.inDistrict).length / ev.roster.length > 0.5;
    const tier = (ev: ScheduleEvent) => {
      if (ev.roster.some((r) => pinnedTeams.has(r.number))) return 0;
      return isHighGuest(ev) ? 2 : 1;
    };
    return [...events].sort((a, b) => tier(a) - tier(b));
  }, [events, pinnedTeams]);

  if (!districtKey) {
    return (
      <div className="schedule">
        <div className="empty">
          Search a district above to view its schedule.
        </div>
      </div>
    );
  }
  if (loading) {
    return (
      <div className="schedule">
        <div className="empty">Loading schedule…</div>
      </div>
    );
  }
  if (events.length === 0) {
    return (
      <div className="schedule">
        <div className="empty">
          No events for {districtAbbr ?? districtKey}.
        </div>
      </div>
    );
  }

  return (
    <div className="schedule">
      <div className="schedule-head">
        <span className="region-chip region-chip-lg">
          {(districtAbbr ?? districtKey).toUpperCase()}
        </span>
        <span className="region-block-count">
          {events.length} event{events.length !== 1 ? "s" : ""}
        </span>
        {pinnedTeams.size > 0 && (
          <div className="schedule-pins">
            {[...pinnedTeams]
              .sort((a, b) => a - b)
              .map((n) => (
                <button
                  key={n}
                  className="schedule-pin-chip"
                  style={{ "--pin": colorByTeam.get(n) } as React.CSSProperties}
                  onClick={() => onTogglePin(n)}
                  title="Unpin"
                >
                  {n} ×
                </button>
              ))}
            <button className="clear-pins-btn" onClick={onClearPins}>
              Clear pins
            </button>
          </div>
        )}
      </div>
      <div
        className="event-columns"
        style={{
          gridTemplateColumns: `repeat(${orderedEvents.length}, minmax(160px, 1fr))`,
        }}
      >
        {orderedEvents.map((ev) => {
          const hasPinned = ev.roster.some((r) => pinnedTeams.has(r.number));
          const week = weekLabel(ev);
          // How crowded the event is for each award: teams here with a
          // banner (Hall of Fame teams don't count for Impact).
          const impactTeams = ev.roster.filter((r) => {
            const b = banners.get(r.number);
            return b && !b.hof && b.impact.length > 0;
          });
          const eiTeams = ev.roster.filter(
            (r) => (banners.get(r.number)?.ei.length ?? 0) > 0,
          );
          const who = (rs: typeof ev.roster, kind: "impact" | "ei") =>
            rs
              .map(
                (r) => `${r.number} (${banners.get(r.number)![kind].length})`,
              )
              .join(", ");
          return (
            <article
              className={`event-col${hasPinned ? " event-col-pinned" : ""}`}
              key={ev.key}
            >
              <header
                className={`event-head${bannersQ.data ? " event-head-aw" : ""}`}
              >
                <div className="event-head-text">
                  <div className="event-name">{eventCode(ev.key)}</div>
                  {week && <div className="event-week">{week}</div>}
                </div>
                {bannersQ.data && (
                  <div className="event-aw">
                    <span
                      className={`award-impact${impactTeams.length ? "" : " event-aw-zero"}`}
                      title={`${impactTeams.length} team${impactTeams.length === 1 ? "" : "s"} here with an Impact banner since ${bannersQ.data.from}${impactTeams.length ? `: ${who(impactTeams, "impact")}` : ""}`}
                    >
                      <BannerSvg width={8} height={10} />
                      {impactTeams.length}
                    </span>
                    <span
                      className={`award-ei${eiTeams.length ? "" : " event-aw-zero"}`}
                      title={`${eiTeams.length} team${eiTeams.length === 1 ? "" : "s"} here with an EI banner since ${bannersQ.data.from}${eiTeams.length ? `: ${who(eiTeams, "ei")}` : ""}`}
                    >
                      <BannerSvg width={8} height={10} />
                      {eiTeams.length}
                    </span>
                  </div>
                )}
              </header>
              <div className="event-roster">
                {ev.roster.map((row, i) => {
                  const isPinned = pinnedTeams.has(row.number);
                  const pinColor = colorByTeam.get(row.number);
                  const isHover = !isPinned && hoverTeam === row.number;
                  const dim =
                    (pinnedTeams.size > 0 || hoverTeam !== null) &&
                    !isPinned &&
                    !isHover;
                  const classes = ["roster-row"];
                  if (isHover) classes.push("roster-hover");
                  if (isPinned) classes.push("roster-pinned");
                  if (dim) classes.push("roster-dim");
                  if (!row.inDistrict) classes.push("roster-guest");
                  return (
                    <div
                      key={row.number}
                      className={classes.join(" ")}
                      style={
                        isPinned
                          ? ({ "--pin": pinColor } as React.CSSProperties)
                          : undefined
                      }
                      onMouseEnter={() => setHoverTeam(row.number)}
                      onMouseLeave={() => setHoverTeam(null)}
                      onClick={() => onTogglePin(row.number)}
                    >
                      <span className="roster-rank">{i + 1}</span>
                      <span className="roster-tag">{row.number}</span>
                      <RosterBanners b={banners.get(row.number)} />
                      {!row.inDistrict && (
                        <span className="roster-guest-chip">G</span>
                      )}
                      <span className="roster-pick" />
                    </div>
                  );
                })}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
