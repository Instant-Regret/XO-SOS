import { z } from "zod";

import {
  cachedProcedure,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import {
  getActiveWeights,
  predict,
  priorScale,
  priorsFor,
  type Priors,
  type Weights4,
} from "~/server/lib/scoring-fit";
import { eventBreakdown } from "~/server/lib/scoring-sync";
import { awardBanners, AWARD_HISTORY_FROM } from "~/server/lib/award-contenders";
import { avatarFields, avatarsFor } from "~/server/lib/avatars";
import {
  awardsIn,
  projectionsFor,
  robotIn,
  seasonStarted,
  type ProjWindow,
  type WindowScores,
} from "~/server/lib/projection";
import { draftRosters, sheetDrafters } from "~/server/lib/slff";
import { type db as Db } from "~/server/db";

// ---- EPA season ----

/**
 * Which season's EPAs a `year` board should use: the year itself once
 * Statbotics has any data for it, else the most recent earlier season that
 * does (e.g. 2026 for a 2027 that hasn't kicked off). Resolved per season, not
 * per team, so a board never mixes years. null if nothing in the last 4.
 */
// Remembered per server instance for a few minutes: the answer only changes
// when Statbotics first publishes a season, and every board load asks it
// (one to five sequential queries otherwise).
const EPA_YEAR_TTL_MS = 10 * 60 * 1000;
const epaYearCache = new Map<number, { value: number | null; at: number }>();

async function resolveEpaYear(db: typeof Db, year: number): Promise<number | null> {
  const hit = epaYearCache.get(year);
  if (hit && Date.now() - hit.at < EPA_YEAR_TTL_MS) return hit.value;
  const value = await findEpaYear(db, year);
  epaYearCache.set(year, { value, at: Date.now() });
  return value;
}

async function findEpaYear(db: typeof Db, year: number): Promise<number | null> {
  for (let y = year; y >= year - 4; y--) {
    const hit = await db.teamEpa.findFirst({
      where: { epas: { some: { year: y } } },
      select: { id: true },
    });
    if (hit) return y;
  }
  return null;
}

function epaIn(
  epas: { year: number; epaUnitless: number }[],
  epaYear: number | null,
): number | null {
  if (epaYear == null) return null;
  return epas.find((e) => e.year === epaYear)?.epaUnitless ?? null;
}

// ---- Score columns (XVAL / XROBOT / XAWARDS / XSOS + per-year history) ----

type ScoreRow = {
  teamNumber: number;
  year: number;
  stdXrobot: number;
  stdXawards: number;
  stdXval: number;
  regXrobot: number;
  regXawards: number;
  regXval: number;
  dctXrobot: number;
  dctXawards: number;
  dctXval: number;
  fullXrobot: number;
  fullXawards: number;
  fullXval: number;
  diffStd: number | null;
  diffReg: number | null;
  diffDct: number | null;
};

export type TeamScoreColumns = {
  // Main columns. On reg/dct boards these are the weighted-4-year predictions;
  // on champs-division boards ("full") they're the actual full-season values.
  xval: number;
  xrobot: number;
  xawards: number;
  // Schedule strength, robot and awards: how much stronger (+) or weaker (−)
  // the fields at a team's events are than the board's other events, in
  // predicted XROBOT / XAWARDS points. Filled by mergeXsos.
  xsosRobot: number | null;
  xsosAwards: number | null;
  // Raw XVAL per season for the 5 per-year columns (window-dependent).
  yearVals: Record<number, number | null>;
  // Projected vs actual for the season review. Projected is the saved
  // pre-season copy when there is one (saved: true), else the projection
  // computed now. Actual is null until the team has a result this season.
  // null on champs-division boards, which show actual values only.
  review: {
    projXrobot: number;
    projXawards: number;
    projXval: number;
    saved: boolean;
    actXrobot: number | null;
    actXawards: number | null;
    actXval: number | null;
  } | null;
  // Human-readable calculation per column, surfaced by debug mode.
  debug: {
    window: string;
    xrobot: string;
    xawards: string;
    xval: string;
    xsosRobot: string;
    xsosAwards: string;
    yearVals: Record<number, string>;
  };
};

// Saved pre-season projections for these teams (empty for a season from
// before snapshots existed: the review then uses projections computed now).
// Never rejects: it's started before the board's other queries and awaited
// after them, and a failure here should only cost the review its saved copy.
async function savedProjections(
  db: typeof Db,
  year: number,
  numbers: number[],
): Promise<Map<number, WindowScores>> {
  try {
    const rows = await db.projectionSnapshot.findMany({
      where: { year, teamNumber: { in: numbers } },
    });
    return new Map(rows.map((r) => [r.teamNumber, r]));
  } catch (err) {
    console.warn(`[board] saved projections unavailable: ${err instanceof Error ? err.message : String(err)}`);
    return new Map();
  }
}

// Score window: "std" = first 2 events any type (global leaderboard), "reg" =
// regional groupings (regionals one-play, or 50% district), "dct" = official
// district (first 2 district + dcmp), "full" = every event (champs pages).
type ScoreWindow = "std" | "reg" | "dct" | "full";

// Turn stored TeamScore rows into per-team display columns. Pure so each board
// query can fetch the rows however it likes and share this shaping.
function buildScoreColumns(
  scores: ScoreRow[],
  weights: { robot: Weights4; awards: Weights4 },
  numbers: number[],
  year: number,
  window: ScoreWindow,
  // Saved pre-season projections for `year` (see ProjectionSnapshot).
  saved: Map<number, WindowScores> = new Map(),
): Map<number, TeamScoreColumns> {
  // Per-window field accessors.
  const valOf = (s: ScoreRow) =>
    window === "full"
      ? s.fullXval
      : window === "dct"
        ? s.dctXval
        : window === "reg"
          ? s.regXval
          : s.stdXval;
  const robotOf = (s: ScoreRow) =>
    window === "full"
      ? s.fullXrobot
      : window === "dct"
        ? s.dctXrobot
        : window === "reg"
          ? s.regXrobot
          : s.stdXrobot;
  const awardsOf = (s: ScoreRow) =>
    window === "full"
      ? s.fullXawards
      : window === "dct"
        ? s.dctXawards
        : window === "reg"
          ? s.regXawards
          : s.stdXawards;

  const byTeam = new Map<number, Map<number, ScoreRow>>();
  for (const s of scores) {
    const m = byTeam.get(s.teamNumber) ?? new Map<number, ScoreRow>();
    m.set(s.year, s);
    byTeam.set(s.teamNumber, m);
  }

  // XSOS is computed separately (mergeXsos) from event field strengths; set a
  // placeholder here and let the board query fill it in.

  const out = new Map<number, TeamScoreColumns>();
  for (const n of numbers) {
    const ys = byTeam.get(n) ?? new Map<number, ScoreRow>();
    const cur = ys.get(year);

    const yearVals: Record<number, number | null> = {};
    for (let y = year - 4; y <= year; y++) {
      const s = ys.get(y);
      yearVals[y] = s ? valOf(s) : null;
    }

    const f1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
    const windowName =
      window === "full"
        ? "full season"
        : window === "dct"
          ? "district (+dcmp)"
          : window === "reg"
            ? "regional grouping"
            : "global (first 2)";

    let xval: number;
    let xrobot: number;
    let xawards: number;
    let robotCalc: string;
    let awardsCalc: string;
    if (window === "full") {
      xrobot = cur?.fullXrobot ?? 0;
      xawards = cur?.fullXawards ?? 0;
      xval = cur?.fullXval ?? 0;
      robotCalc = `full-season XROBOT = ${f1(xrobot)}`;
      awardsCalc = `full-season XAWARDS = ${f1(xawards)}`;
    } else {
      // Predict from the same window's prior-year values. Seasons before the
      // team's first are left out (see predict), not counted as 0.
      const priorsR = priorsFor(ys, year, robotOf);
      const priorsA = priorsFor(ys, year, awardsOf);
      xrobot = predict(weights.robot, priorsR);
      xawards = predict(weights.awards, priorsA);
      xval = xrobot + xawards;
      const calc = (w: Weights4, p: Priors, result: number) => {
        const terms = [0, 1, 2, 3]
          .filter((k) => p[k] != null)
          .map((k) => `${w[k]!.toFixed(2)}×${f1(p[k]!)}[${year - 1 - k}]`);
        if (!terms.length) return "no earlier seasons = 0.0";
        const scale = priorScale(w, p)!;
        const sum = terms.join(" + ");
        return scale > 1.0001
          ? `(${sum}) × ${scale.toFixed(2)} (only ${terms.length} season${terms.length === 1 ? "" : "s"}) = ${f1(result)}`
          : `${sum} = ${f1(result)}`;
      };
      robotCalc = calc(weights.robot, priorsR, xrobot);
      awardsCalc = calc(weights.awards, priorsA, xawards);
    }

    const yearDebug: Record<number, string> = {};
    for (let y = year - 4; y <= year; y++) {
      const v = yearVals[y];
      yearDebug[y] = v == null ? `${y}: no data` : `${y} ${windowName} XVAL = ${f1(v)}`;
    }

    const r1 = (x: number) => Math.round(x * 10) / 10;
    let review: TeamScoreColumns["review"] = null;
    if (window !== "full") {
      const snap = saved.get(n);
      const projR = snap ? robotIn(snap, window) : xrobot;
      const projA = snap ? awardsIn(snap, window) : xawards;
      review = {
        projXrobot: r1(projR),
        projXawards: r1(projA),
        projXval: r1(projR + projA),
        saved: !!snap,
        actXrobot: cur ? r1(robotOf(cur)) : null,
        actXawards: cur ? r1(awardsOf(cur)) : null,
        actXval: cur ? r1(valOf(cur)) : null,
      };
    }

    out.set(n, {
      review,
      xval: Math.round(xval * 10) / 10,
      xrobot: Math.round(xrobot * 10) / 10,
      xawards: Math.round(xawards * 10) / 10,
      xsosRobot: null, // filled by mergeXsos
      xsosAwards: null,
      yearVals,
      debug: {
        window: windowName,
        xrobot: `XROBOT (${windowName}): ${robotCalc}`,
        xawards: `XAWARDS (${windowName}): ${awardsCalc}`,
        xval: `XVAL = XROBOT ${f1(xrobot)} + XAWARDS ${f1(xawards)} = ${f1(xval)}`,
        xsosRobot: "XSOS R: —",
        xsosAwards: "XSOS A: —",
        yearVals: yearDebug,
      },
    });
  }
  return out;
}

// Current-year TeamEventResult shape used for the debug scoring breakdown.
type YearResult = {
  teamNumber: number;
  eventKey: string;
  eventType: number;
  startDate: string | null;
  qualRank: number | null;
  numTeams: number | null;
  allianceSeed: number | null;
  pickRole: string | null;
  elimWins: number;
};

// Replace the current-year entry of each team's debug.yearVals with a full
// per-event breakdown (seeding + picking + playoff + awards per event) so debug
// mode can verify the scoring. Only the board's year is detailed; switch the
// season to inspect a different year.
function mergeYearBreakdown(
  scoreByTeam: Map<number, TeamScoreColumns>,
  results: YearResult[],
  awardsByTeam: Map<
    number,
    { eventKey: string; awardType: number; name: string; year: number }[]
  >,
  year: number,
  window: ScoreWindow,
  // For district windows: event -> districtKey and the board's district, so the
  // breakdown counts only that district's events (matching the stored value).
  eventDistrict?: Map<string, string | null>,
  boardDistrict?: string | null,
) {
  const isQual = (t: number) => t === 0 || t === 1;
  const isDcmp = (t: number) => t === 2 || t === 5;
  const inDistrict = (key: string) =>
    boardDistrict == null || eventDistrict?.get(key) === boardDistrict;
  const byTeam = new Map<number, YearResult[]>();
  for (const r of results) {
    const list = byTeam.get(r.teamNumber) ?? [];
    list.push(r);
    byTeam.set(r.teamNumber, list);
  }
  for (const [team, evs] of byTeam) {
    const col = scoreByTeam.get(team);
    if (!col) continue;
    const scored = evs.map((r) => {
      const aw = (awardsByTeam.get(team) ?? [])
        .filter((a) => a.eventKey === r.eventKey && a.year === year)
        .map((a) => ({ awardType: a.awardType, name: a.name }));
      return { r, b: eventBreakdown({ ...r, opponents: [] }, aw) };
    });
    const byDate = (a: { r: YearResult }, b: { r: YearResult }) =>
      (a.r.startDate ?? "").localeCompare(b.r.startDate ?? "");
    const first2 = scored.filter((s) => isQual(s.r.eventType)).sort(byDate).slice(0, 2);
    const district2 = scored
      .filter((s) => s.r.eventType === 1 && inDistrict(s.r.eventKey))
      .sort(byDate)
      .slice(0, 2);
    const regional2 = scored.filter((s) => s.r.eventType === 0).sort(byDate).slice(0, 2);
    const dcmp = scored.filter((s) => isDcmp(s.r.eventType) && inDistrict(s.r.eventKey));

    let windowEvents: typeof scored;
    let note = "";
    if (window === "full") {
      windowEvents = scored;
    } else if (window === "dct") {
      windowEvents = [...district2, ...dcmp];
      if (district2.length === 1 && dcmp.length === 0) note = " · one-play → ×1.6 +14";
    } else if (window === "reg") {
      if (regional2.length >= 2) {
        windowEvents = regional2;
      } else if (regional2.length === 1) {
        windowEvents = regional2;
        note = " · one-play → ×1.6 +14";
      } else {
        windowEvents = district2;
        note = " · 50% of district, then ×1.6 +14";
      }
    } else {
      // std
      windowEvents = first2;
      if (first2.length === 1 && dcmp.length === 0) note = " · one-play → ×1.6 +14";
    }
    if (windowEvents.length === 0) continue;

    const parts = windowEvents.map(
      (s) =>
        `${s.r.eventKey}: seed ${s.b.seeding} + pick ${s.b.picking} + play ${s.b.playoff} + aw ${s.b.awards} = ${s.b.xrobot + s.b.xawards}`,
    );
    const total = windowEvents.reduce((t, s) => t + s.b.xrobot + s.b.xawards, 0);
    col.debug.yearVals[year] = `${year} [${window}]  ${parts.join("   |   ")}   →  Σ ${total}${note}`;
  }
}

// XSOS = how strong the fields at the events a team attends are vs the other
// events its board's teams attend, split into robot and awards. Each event's
// field is the mean predicted XROBOT / XAWARDS of its registered teams (see
// computeFieldStrengths); XSOS R / XSOS A are the signed difference, in
// points (positive = its events are tougher than the ones it skips).
export type FieldStrength = { robot: number | null; awards: number | null };

function mergeXsos(
  scoreByTeam: Map<number, TeamScoreColumns>,
  results: { teamNumber: number; eventKey: string }[],
  fields: Map<string, FieldStrength>,
) {
  const regionEvents = [...new Set(results.map((r) => r.eventKey))];
  const attendedByTeam = new Map<number, Set<string>>();
  for (const r of results) {
    const s = attendedByTeam.get(r.teamNumber) ?? new Set<string>();
    s.add(r.eventKey);
    attendedByTeam.set(r.teamNumber, s);
  }
  const mean = (keys: string[], part: keyof FieldStrength): number | null => {
    const vs = keys
      .map((k) => fields.get(k)?.[part])
      .filter((v): v is number => v != null);
    return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
  };
  const f1 = (x: number) => (Math.round(x * 10) / 10).toFixed(1);
  for (const [team, col] of scoreByTeam) {
    const attended = attendedByTeam.get(team);
    if (!attended) continue;
    const skipped = regionEvents.filter((k) => !attended.has(k));
    for (const part of ["robot", "awards"] as const) {
      const label = part === "robot" ? "XSOS R" : "XSOS A";
      const what = part === "robot" ? "XROBOT" : "XAWARDS";
      const key = part === "robot" ? "xsosRobot" : "xsosAwards";
      const attAvg = mean([...attended], part);
      const skipAvg = mean(skipped, part);
      if (attAvg == null || skipAvg == null) {
        col.debug[key] = `${label}: not enough schedule data`;
        continue;
      }
      const delta = Math.round((attAvg - skipAvg) * 10) / 10;
      col[key] = delta;
      col.debug[key] = `${label}: its events' field ${f1(attAvg)} − board's other events ${f1(skipAvg)} = ${delta >= 0 ? "+" : ""}${f1(delta)} (mean predicted ${what})`;
    }
  }
}

// One-play / two-play: how many of a season's events count toward the board's
// scoring window, read from the event rosters (registrations), so it's known
// before the events are played. SLFF scores only the first 2, and a team with
// one gets the one-play projection (×1.6 + 14).
//   std/full → regionals + district events (any district)
//   reg      → regionals
//   dct      → district events in the board's own district
export type Plays = {
  count: number; // events in the window (may exceed 2; only 2 are scored)
  events: { key: string; name: string }[]; // in date order
};
async function playsByTeam(
  db: typeof Db,
  numbers: number[],
  year: number,
  window: ScoreWindow,
  districtKey: string | null,
): Promise<Map<number, Plays>> {
  const events = await db.event.findMany({
    where: {
      year,
      ...(window === "reg"
        ? { eventType: 0 }
        : window === "dct"
          ? { eventType: 1, districtKey: districtKey ?? "__none__" }
          : { eventType: { in: [0, 1] } }),
    },
    select: { key: true, name: true, startDate: true },
    orderBy: { startDate: "asc" },
  });
  const rosters = await db.eventTeam.findMany({
    where: { eventKey: { in: events.map((e) => e.key) } },
    select: { eventKey: true, teamNumbers: true },
  });
  const rosterByEvent = new Map(rosters.map((r) => [r.eventKey, new Set(r.teamNumbers)]));
  const wanted = new Set(numbers);
  const out = new Map<number, Plays>();
  for (const e of events) {
    const roster = rosterByEvent.get(e.key);
    if (!roster) continue;
    for (const n of roster) {
      if (!wanted.has(n)) continue;
      const p = out.get(n) ?? { count: 0, events: [] };
      p.count++;
      p.events.push({ key: e.key, name: e.name });
      out.set(n, p);
    }
  }
  return out;
}

// Attach each award's event start date (for chronological ordering in the
// awards tooltip). Awards only store the event key, so we look the dates up.
type AwardRow = { eventKey: string; awardType: number; name: string; year: number };
function attachAwardDates(
  awards: AwardRow[],
  dateByEvent: Map<string, string | null>,
): (AwardRow & { startDate: string | null })[] {
  return awards.map((a) => ({ ...a, startDate: dateByEvent.get(a.eventKey) ?? null }));
}

// Per-team alliance selection by event, for the event-wins tooltip.
function buildPickMap(
  results: {
    teamNumber: number;
    eventKey: string;
    allianceSeed: number | null;
    pickRole: string | null;
  }[],
): Map<number, Record<string, { seed: number; role: string }>> {
  const m = new Map<number, Record<string, { seed: number; role: string }>>();
  for (const r of results) {
    if (r.allianceSeed == null || r.pickRole == null) continue;
    const rec = m.get(r.teamNumber) ?? {};
    rec[r.eventKey] = { seed: r.allianceSeed, role: r.pickRole };
    m.set(r.teamNumber, rec);
  }
  return m;
}

const yearInput = z.object({ year: z.number().int() });
const districtInput = z.object({ districtKey: z.string().min(1) });
const eventInput = z.object({ eventKey: z.string().min(1) });
const teamInput = z.object({ teamNumber: z.number().int() });
const scopeInput = z.object({ scopeKey: z.string().min(1) });

// Default drafter handles used when a year has no Draft document yet.
const DEFAULT_DRAFTERS = ["@kai", "@rho", "@mira", "@vex", "@juno", "@pax"];

// ---- Season review: projected (pre-season) vs actual ----

type ReviewTeam = {
  number: number;
  name: string;
  proj: { r: number; a: number; v: number };
  act: { r: number; a: number; v: number };
  delta: number;
};
type ReviewOwner = { board: string; drafter: string; ours: boolean };
type ReviewMover = ReviewTeam & { owners: ReviewOwner[]; why: string | null };

const MOVERS = 15;
const DRAFT_MOVERS = 3;

// Per-event breakdown of a team's season in one window ("why" it scored
// what it did), from the same code debug mode uses on the board.
async function seasonBreakdowns(
  db: typeof Db,
  numbers: number[],
  year: number,
  window: ProjWindow,
  districtKey: string | null,
): Promise<Map<number, string>> {
  if (!numbers.length) return new Map();
  const [results, awardDocs] = await Promise.all([
    db.teamEventResult.findMany({
      where: { teamNumber: { in: numbers }, year },
      select: {
        teamNumber: true,
        eventKey: true,
        eventType: true,
        startDate: true,
        qualRank: true,
        numTeams: true,
        allianceSeed: true,
        pickRole: true,
        elimWins: true,
      },
    }),
    db.award.findMany({
      where: { teamNumber: { in: numbers } },
      select: { teamNumber: true, awards: true },
    }),
  ]);
  const eventDistrict =
    window === "dct"
      ? new Map(
          (
            await db.event.findMany({
              where: { key: { in: [...new Set(results.map((r) => r.eventKey))] } },
              select: { key: true, districtKey: true },
            })
          ).map((e) => [e.key, e.districtKey] as const),
        )
      : undefined;
  const cols = buildScoreColumns([], { robot: [0, 0, 0, 0], awards: [0, 0, 0, 0] }, numbers, year, window);
  mergeYearBreakdown(
    cols,
    results,
    new Map(awardDocs.map((d) => [d.teamNumber, d.awards] as const)),
    year,
    window,
    eventDistrict,
    window === "dct" ? districtKey : null,
  );
  const out = new Map<number, string>();
  for (const [n, c] of cols) {
    const why = c.debug.yearVals[year];
    if (why && !why.endsWith("no data")) out.set(n, why);
  }
  return out;
}

// The scoring window a draft's team list implies: district lists score the
// district window, custom (regional grouping) lists the regional one.
// Champs-division drafts score the full season, which has no projection.
const listWindow = (listSource: string | null): ProjWindow | null =>
  listSource?.startsWith("district.") ? "dct" : listSource === "custom" ? "reg" : null;

export const frcRouter = createTRPCRouter({
  districts: publicProcedure
    .input(yearInput)
    .query(({ ctx, input }) =>
      ctx.db.district.findMany({
        where: { year: input.year },
        orderBy: { displayName: "asc" },
      }),
    ),

  // Every region across every year, deduped by abbreviation. The search bar
  // uses this so users can find a region whose abbreviation isn't in the
  // currently-selected season. The District collection isn't always
  // comprehensive — DistrictTeam is the source of truth for which regions
  // exist — so we union both: prefer District rows (they have a displayName)
  // and fall back to parsing the districtKey ("{year}{abbr}") for any
  // DistrictTeam without a matching District row.
  allDistricts: cachedProcedure.query(async ({ ctx }) => {
    const [districts, links, regionGroups] = await Promise.all([
      ctx.db.district.findMany({ orderBy: [{ year: "desc" }] }),
      ctx.db.districtTeam.findMany({ select: { districtKey: true } }),
      ctx.db.regionGroup.findMany({
        select: { abbreviation: true, displayName: true },
        orderBy: { year: "desc" },
      }),
    ]);
    // SLFF regional groupings have no District row; name them from their
    // RegionGroup (newest season wins) instead of the upper-cased abbreviation.
    const groupNameByAbbr = new Map<string, string>();
    for (const g of regionGroups) {
      if (!groupNameByAbbr.has(g.abbreviation)) groupNameByAbbr.set(g.abbreviation, g.displayName);
    }

    type Entry = {
      key: string;
      abbreviation: string;
      displayName: string;
      year: number;
      years: Set<number>; // seasons this region actually has a roster for
    };
    const byAbbr = new Map<string, Entry>();
    const districtAbbrs = new Set(districts.map((d) => d.abbreviation));

    // District rows provide clean display names + newest-year metadata.
    for (const d of districts) {
      const cur = byAbbr.get(d.abbreviation);
      if (!cur) {
        byAbbr.set(d.abbreviation, {
          key: d.key,
          abbreviation: d.abbreviation,
          displayName: d.displayName,
          year: d.year,
          years: new Set(),
        });
      } else if (d.year > cur.year) {
        cur.key = d.key;
        cur.displayName = d.displayName;
        cur.year = d.year;
      }
    }

    // DistrictTeam keys ("{year}{abbr}") are the source of truth for which
    // (season, region) pairs actually have teams — this both fills in regions
    // missing from the District collection and records per-year availability.
    for (const link of links) {
      const year = parseInt(link.districtKey.slice(0, 4), 10);
      const abbr = link.districtKey.slice(4);
      if (!Number.isFinite(year) || !abbr) continue;
      let cur = byAbbr.get(abbr);
      if (!cur) {
        cur = {
          key: link.districtKey,
          abbreviation: abbr,
          displayName: groupNameByAbbr.get(abbr) ?? abbr.toUpperCase(),
          year,
          years: new Set(),
        };
        byAbbr.set(abbr, cur);
      } else if (year > cur.year && !districtAbbrs.has(abbr)) {
        cur.key = link.districtKey;
        cur.year = year;
      }
      cur.years.add(year);
    }

    return [...byAbbr.values()]
      .map((e) => ({
        key: e.key,
        abbreviation: e.abbreviation,
        displayName: e.displayName,
        year: e.year,
        years: [...e.years].sort((a, b) => b - a),
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }),

  districtEvents: publicProcedure
    .input(districtInput)
    .query(({ ctx, input }) =>
      ctx.db.event.findMany({
        where: { districtKey: input.districtKey },
        orderBy: { startDate: "asc" },
      }),
    ),

  districtTeams: publicProcedure
    .input(districtInput)
    .query(async ({ ctx, input }) => {
      const link = await ctx.db.districtTeam.findUnique({
        where: { districtKey: input.districtKey },
        select: { teamNumbers: true },
      });
      if (!link) return [];
      return ctx.db.team.findMany({
        where: { number: { in: link.teamNumbers } },
        orderBy: { number: "asc" },
      });
    }),

  regionalEvents: publicProcedure
    .input(yearInput)
    .query(({ ctx, input }) =>
      ctx.db.event.findMany({
        where: { year: input.year, eventType: 0 },
        orderBy: { startDate: "asc" },
      }),
    ),

  eventTeams: publicProcedure
    .input(eventInput)
    .query(async ({ ctx, input }) => {
      const link = await ctx.db.eventTeam.findUnique({
        where: { eventKey: input.eventKey },
        select: { teamNumbers: true },
      });
      if (!link) return [];
      return ctx.db.team.findMany({
        where: { number: { in: link.teamNumbers } },
        orderBy: { number: "asc" },
      });
    }),

  teamAwards: publicProcedure
    .input(teamInput)
    .query(async ({ ctx, input }) => {
      const doc = await ctx.db.award.findUnique({
        where: { teamNumber: input.teamNumber },
        select: { awards: true },
      });
      return (doc?.awards ?? [])
        .slice()
        .sort(
          (a, b) => b.year - a.year || a.eventKey.localeCompare(b.eventKey),
        );
    }),

  team: publicProcedure
    .input(teamInput)
    .query(({ ctx, input }) =>
      ctx.db.team.findUnique({ where: { number: input.teamNumber } }),
    ),

  // Bulk fetch for the leaderboard: every team in a district, with their EPA
  // for the year derived from the districtKey, plus their full award history.
  boardForDistrict: cachedProcedure
    .input(districtInput)
    .query(async ({ ctx, input }) => {
      const year = parseInt(input.districtKey.slice(0, 4), 10);
      const link = await ctx.db.districtTeam.findUnique({
        where: { districtKey: input.districtKey },
        select: { teamNumbers: true },
      });
      if (!link || link.teamNumbers.length === 0) {
        return { year, districtKey: input.districtKey, teams: [] };
      }
      const numbers = link.teamNumbers;

      // Everything below runs at once. Queries that need an earlier result
      // (award event dates, the year's result events, the plays window) chain
      // off just that one promise instead of waiting for the whole batch.
      const districtKey = input.districtKey;
      const awardDocsP = ctx.db.award.findMany({
        where: { teamNumber: { in: numbers } },
        select: { teamNumber: true, awards: true },
      });
      // Official districts (a District row exists) score the district window
      // (first 2 district events + dcmp). Regional groupings like "west" have no
      // District row → the regional window (regionals one-play / 50% district).
      const windowP = ctx.db.district
        .findUnique({ where: { key: districtKey }, select: { key: true } })
        .then((meta): ScoreWindow => (meta ? "dct" : "reg"));
      const yearResultsP = ctx.db.teamEventResult.findMany({
        where: { teamNumber: { in: numbers }, year },
        select: {
          teamNumber: true,
          eventKey: true,
          eventType: true,
          startDate: true,
          qualRank: true,
          numTeams: true,
          allianceSeed: true,
          pickRole: true,
          elimWins: true,
        },
      });

      const savedProjP = savedProjections(ctx.db, year, numbers);
      const [
        teams,
        epaDocs,
        awardDocs,
        avatarDocs,
        scoreRows,
        weights,
        resultRows,
        epaYear,
        dateByEvent,
        window,
        yearResults,
        resultEvents,
        plays,
      ] = await Promise.all([
        ctx.db.team.findMany({
          where: { number: { in: numbers } },
          orderBy: { number: "asc" },
        }),
        ctx.db.teamEpa.findMany({
          where: { teamNumber: { in: numbers } },
          select: { teamNumber: true, epas: true },
        }),
        awardDocsP,
        ctx.db.teamAvatar.findMany({
          where: { teamNumber: { in: numbers } },
          select: { teamNumber: true, avatars: true, noneCheckedAt: true },
        }),
        ctx.db.teamScore.findMany({
          where: { teamNumber: { in: numbers }, year: { gte: year - 4, lte: year } },
        }),
        getActiveWeights(),
        ctx.db.teamEventResult.findMany({
          where: { teamNumber: { in: numbers }, allianceSeed: { not: null } },
          select: {
            teamNumber: true,
            eventKey: true,
            allianceSeed: true,
            pickRole: true,
          },
        }),
        resolveEpaYear(ctx.db, year),
        awardDocsP.then(async (docs) => {
          const keys = new Set<string>();
          for (const row of docs) for (const a of row.awards) keys.add(a.eventKey);
          const events = await ctx.db.event.findMany({
            where: { key: { in: [...keys] } },
            select: { key: true, startDate: true },
          });
          return new Map(events.map((e) => [e.key, e.startDate] as const));
        }),
        windowP,
        yearResultsP,
        yearResultsP.then((rows) =>
          ctx.db.event.findMany({
            where: { key: { in: [...new Set(rows.map((r) => r.eventKey))] } },
            select: { key: true, districtKey: true, fieldRobot: true, fieldAwards: true },
          }),
        ),
        windowP.then((w) =>
          playsByTeam(ctx.db, numbers, year, w, w === "dct" ? districtKey : null),
        ),
      ]);

      const epaByTeam = new Map<number, number | null>();
      for (const row of epaDocs) {
        epaByTeam.set(row.teamNumber, epaIn(row.epas, epaYear));
      }

      const awardsByTeam = new Map<
        number,
        { eventKey: string; awardType: number; name: string; year: number }[]
      >();
      for (const row of awardDocs) {
        awardsByTeam.set(row.teamNumber, row.awards);
      }

      const avatarByTeam = avatarsFor(avatarDocs, year);

      const savedProj = await savedProjP;
      const scoreByTeam = buildScoreColumns(scoreRows, weights, numbers, year, window, savedProj);
      const resultDistrict = new Map(
        resultEvents.map((e) => [e.key, e.districtKey] as const),
      );
      const fields = new Map(
        resultEvents.map(
          (e) => [e.key, { robot: e.fieldRobot, awards: e.fieldAwards }] as const,
        ),
      );
      mergeYearBreakdown(
        scoreByTeam,
        yearResults,
        awardsByTeam,
        year,
        window,
        resultDistrict,
        window === "dct" ? districtKey : null,
      );
      mergeXsos(scoreByTeam, yearResults, fields);
      const pickByTeam = buildPickMap(resultRows);

      return {
        year,
        epaYear,
        districtKey: input.districtKey,
        teams: teams.map((t) => ({
          number: t.number,
          key: t.key,
          nickname: t.nickname,
          name: t.name,
          city: t.city,
          stateProv: t.stateProv,
          country: t.country,
          epa: epaByTeam.get(t.number) ?? null,
          ...avatarFields(avatarByTeam, t.number),
          awards: attachAwardDates(awardsByTeam.get(t.number) ?? [], dateByEvent),
          score: scoreByTeam.get(t.number) ?? null,
          picks: pickByTeam.get(t.number) ?? {},
          plays: plays.get(t.number) ?? null,
        })),
      };
    }),

  // Season review across every region: how the saved pre-season projections
  // held up, the biggest gainers and losers (and who drafted them), and each
  // SLFF draft's projected vs actual standings.
  seasonReview: cachedProcedure
    .input(yearInput)
    .query(async ({ ctx, input }) => {
      const year = input.year;
      const [started, proj, actualRows, drafts, ourSeason, links, manualPicks] = await Promise.all([
        seasonStarted(year),
        projectionsFor(year),
        ctx.db.teamScore.findMany({
          where: { year },
          select: {
            teamNumber: true,
            year: true,
            stdXrobot: true,
            stdXawards: true,
            regXrobot: true,
            regXawards: true,
            dctXrobot: true,
            dctXawards: true,
          },
        }),
        ctx.db.slffDraft.findMany({
          where: { season: year },
          select: { draftId: true, name: true, listSource: true, teams: true, picks: true, pool: true },
        }),
        ctx.db.slffSeason.findUnique({ where: { year }, select: { ourTeamId: true } }),
        ctx.db.slffLink.findMany({
          where: { year, draftId: { not: null } },
          select: { scopeKey: true, draftId: true },
        }),
        ctx.db.pick.findMany({
          where: { year, status: { not: "available" } },
          select: { scopeKey: true, teamNumber: true, status: true, by: true },
        }),
      ]);
      const actual = new Map(actualRows.map((r) => [r.teamNumber, r]));
      const zero: WindowScores = {
        stdXrobot: 0, stdXawards: 0, regXrobot: 0, regXawards: 0, dctXrobot: 0, dctXawards: 0,
      };
      const r1 = (x: number) => Math.round(x * 10) / 10;
      const review = (n: number, w: ProjWindow) => {
        const p = proj.byTeam.get(n) ?? zero;
        const a = actual.get(n);
        if (!a) return null;
        const pr = robotIn(p, w), pa = awardsIn(p, w);
        const ar = robotIn(a, w), aa = awardsIn(a, w);
        return {
          proj: { r: r1(pr), a: r1(pa), v: r1(pr + pa) },
          act: { r: r1(ar), a: r1(aa), v: r1(ar + aa) },
          delta: r1(ar + aa - pr - pa),
        };
      };

      // Who drafted each team: SLFF drafts, plus hand-set picks on boards
      // that aren't linked to an SLFF draft.
      const owners = new Map<number, ReviewOwner[]>();
      const addOwner = (n: number, o: ReviewOwner) =>
        owners.set(n, [...(owners.get(n) ?? []), o]);
      const rosters = drafts.map((d) => ({
        d,
        ...draftRosters(d, ourSeason?.ourTeamId ?? null),
      }));
      for (const { d, teams, picks, ourTeamId } of rosters) {
        const byId = new Map(teams.map((t) => [t.teamId, t]));
        for (const p of picks) {
          addOwner(p.number, {
            board: d.name ?? `Draft ${d.draftId}`,
            drafter: byId.get(p.teamId)?.short ?? "?",
            ours: p.teamId === ourTeamId,
          });
        }
      }
      const linked = new Set(links.map((l) => l.scopeKey));
      // The board each draft is linked to (its district, for the breakdown).
      const boardOfDraft = new Map(links.map((l) => [l.draftId, l.scopeKey] as const));
      for (const p of manualPicks) {
        if (linked.has(p.scopeKey)) continue;
        addOwner(p.teamNumber, {
          board: p.scopeKey.replace(/^\d{4}/, "").toUpperCase(),
          drafter: p.status === "ours" ? "Us" : (p.by ?? "Unknown"),
          ours: p.status === "ours",
        });
      }

      // Every team with a result, global ("first 2 events") window.
      const all = [...actual.keys()].flatMap((n) => {
        const r = review(n, "std");
        return r ? [{ number: n, ...r }] : [];
      });
      const n = all.length;
      let accuracy: { teams: number; meanMiss: number; correlation: number | null } | null = null;
      if (n) {
        const mp = all.reduce((s, t) => s + t.proj.v, 0) / n;
        const ma = all.reduce((s, t) => s + t.act.v, 0) / n;
        let c = 0, vp = 0, va = 0;
        for (const t of all) {
          c += (t.proj.v - mp) * (t.act.v - ma);
          vp += (t.proj.v - mp) ** 2;
          va += (t.act.v - ma) ** 2;
        }
        accuracy = {
          teams: n,
          meanMiss: r1(all.reduce((s, t) => s + Math.abs(t.delta), 0) / n),
          correlation: vp && va ? Math.round((c / Math.sqrt(vp * va)) * 100) / 100 : null,
        };
      }
      const byDelta = [...all].sort((a, b) => b.delta - a.delta);
      const gainers = byDelta.slice(0, MOVERS);
      const losers = byDelta.slice(-MOVERS).reverse();

      // Each SLFF draft, in its own scoring window.
      const draftReviews = await Promise.all(
        rosters.map(async ({ d, teams, picks, ourTeamId, slffPoints }) => {
          const window = listWindow(d.listSource);
          if (!window || !picks.length) return null;
          const rows = teams.map((t) => ({
            short: t.short,
            name: t.name !== t.short ? t.name : null,
            ours: t.teamId === ourTeamId,
            picks: 0,
            pending: 0,
            proj: 0,
            act: 0,
            slff: 0,
            teamId: t.teamId,
          }));
          const row = new Map(rows.map((r) => [r.teamId, r]));
          const picked: (ReviewTeam & { drafter: string; ours: boolean })[] = [];
          for (const p of picks) {
            const r = row.get(p.teamId);
            if (!r) continue;
            r.picks++;
            const pv = proj.byTeam.get(p.number) ?? zero;
            r.proj += robotIn(pv, window) + awardsIn(pv, window);
            r.slff += slffPoints.get(p.number) ?? 0;
            const rv = review(p.number, window);
            if (!rv) {
              r.pending++;
              continue;
            }
            r.act += rv.act.v;
            picked.push({ number: p.number, name: "", ...rv, drafter: r.short, ours: r.ours });
          }
          const sorted = [...picked].sort((a, b) => b.delta - a.delta);
          const movers = [...sorted.slice(0, DRAFT_MOVERS), ...sorted.slice(-DRAFT_MOVERS).reverse()];
          const why = await seasonBreakdowns(
            ctx.db,
            [...new Set(movers.map((m) => m.number))],
            year,
            window,
            window === "dct" ? (boardOfDraft.get(d.draftId) ?? null) : null,
          );
          const withWhy = (m: (typeof picked)[number]) => ({ ...m, why: why.get(m.number) ?? null });
          return {
            draftId: d.draftId,
            name: d.name ?? `Draft ${d.draftId}`,
            window: window,
            hasSlffPoints: rows.some((r) => r.slff > 0),
            drafters: rows
              .map(({ teamId: _t, ...r }) => ({ ...r, proj: r1(r.proj), act: r1(r.act), slff: r1(r.slff) }))
              .sort((a, b) => b.act - a.act || b.proj - a.proj),
            gainers: sorted.slice(0, DRAFT_MOVERS).filter((m) => m.delta > 0).map(withWhy),
            losers: sorted.slice(-DRAFT_MOVERS).reverse().filter((m) => m.delta < 0).map(withWhy),
          };
        }),
      );

      const moverNumbers = [...new Set([...gainers, ...losers].map((t) => t.number))];
      const draftNumbers = draftReviews.flatMap((d) => (d ? [...d.gainers, ...d.losers].map((m) => m.number) : []));
      const [why, teamDocs] = await Promise.all([
        seasonBreakdowns(ctx.db, moverNumbers, year, "std", null),
        ctx.db.team.findMany({
          where: { number: { in: [...new Set([...moverNumbers, ...draftNumbers])] } },
          select: { number: true, nickname: true, name: true },
        }),
      ]);
      const nameOf = new Map(teamDocs.map((t) => [t.number, t.nickname ?? t.name ?? `Team ${t.number}`]));
      const mover = (t: (typeof all)[number]): ReviewMover => ({
        ...t,
        name: nameOf.get(t.number) ?? `Team ${t.number}`,
        owners: owners.get(t.number) ?? [],
        why: why.get(t.number) ?? null,
      });

      return {
        year,
        started,
        saved: proj.saved,
        hasResults: n > 0,
        accuracy,
        gainers: gainers.map(mover),
        losers: losers.map(mover),
        drafts: draftReviews
          .filter((d) => d != null)
          .map((d) => ({
            ...d,
            gainers: d.gainers.map((m) => ({ ...m, name: nameOf.get(m.number) ?? `Team ${m.number}` })),
            losers: d.losers.map((m) => ({ ...m, name: nameOf.get(m.number) ?? `Team ${m.number}` })),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
    }),

  // Global top-100 leaderboard for a season — drives the default landing view
  // when no district has been searched.
  topTeamsByYear: cachedProcedure
    .input(z.object({ year: z.number().int(), limit: z.number().int().min(1).max(500).optional() }))
    .query(async ({ ctx, input }) => {
      const limit = input.limit ?? 100;
      // A season Statbotics hasn't published yet (pre-kickoff) ranks by the
      // latest season that has EPAs, so the board isn't empty.
      const [epaYear, epaDocs] = await Promise.all([
        resolveEpaYear(ctx.db, input.year),
        ctx.db.teamEpa.findMany({
          select: { teamNumber: true, epas: true },
        }),
      ]);

      const ranked = epaDocs
        .map((row) => {
          const epa = epaIn(row.epas, epaYear);
          return epa != null ? { teamNumber: row.teamNumber, epa } : null;
        })
        .filter((x): x is { teamNumber: number; epa: number } => x !== null)
        .sort((a, b) => b.epa - a.epa)
        .slice(0, limit);

      const numbers = ranked.map((r) => r.teamNumber);
      if (numbers.length === 0) {
        return { year: input.year, epaYear, teams: [] };
      }

      // Everything below runs at once; queries that need an earlier result
      // chain off just that one promise (same shape as boardForDistrict).
      const awardDocsP = ctx.db.award.findMany({
        where: { teamNumber: { in: numbers } },
        select: { teamNumber: true, awards: true },
      });
      const yearResultsP = ctx.db.teamEventResult.findMany({
        where: { teamNumber: { in: numbers }, year: input.year },
        select: {
          teamNumber: true,
          eventKey: true,
          eventType: true,
          startDate: true,
          qualRank: true,
          numTeams: true,
          allianceSeed: true,
          pickRole: true,
          elimWins: true,
        },
      });
      const savedProjP = savedProjections(ctx.db, input.year, numbers);
      const [
        teams,
        awardDocs,
        avatarDocs,
        districtLinks,
        scoreRows,
        weights,
        resultRows,
        dateByEvent,
        yearResults,
        fields,
        plays,
      ] = await Promise.all([
        ctx.db.team.findMany({ where: { number: { in: numbers } } }),
        awardDocsP,
        ctx.db.teamAvatar.findMany({
          where: { teamNumber: { in: numbers } },
          select: { teamNumber: true, avatars: true, noneCheckedAt: true },
        }),
        ctx.db.districtTeam.findMany({
          where: { districtKey: { startsWith: String(input.year) } },
          select: { districtKey: true, teamNumbers: true },
        }),
        ctx.db.teamScore.findMany({
          where: {
            teamNumber: { in: numbers },
            year: { gte: input.year - 4, lte: input.year },
          },
        }),
        getActiveWeights(),
        ctx.db.teamEventResult.findMany({
          where: { teamNumber: { in: numbers }, allianceSeed: { not: null } },
          select: {
            teamNumber: true,
            eventKey: true,
            allianceSeed: true,
            pickRole: true,
          },
        }),
        awardDocsP.then(async (docs) => {
          const keys = new Set<string>();
          for (const row of docs) for (const a of row.awards) keys.add(a.eventKey);
          const events = await ctx.db.event.findMany({
            where: { key: { in: [...keys] } },
            select: { key: true, startDate: true },
          });
          return new Map(events.map((e) => [e.key, e.startDate] as const));
        }),
        yearResultsP,
        yearResultsP.then(async (rows) => {
          const events = await ctx.db.event.findMany({
            where: { key: { in: [...new Set(rows.map((r) => r.eventKey))] } },
            select: { key: true, fieldRobot: true, fieldAwards: true },
          });
          return new Map(
            events.map((e) => [e.key, { robot: e.fieldRobot, awards: e.fieldAwards }] as const),
          );
        }),
        playsByTeam(ctx.db, numbers, input.year, "std", null),
      ]);

      // The districtKey is "{year}{abbr}" (e.g. "2024chs"); strip the year
      // prefix to get the chip text. Scoping the findMany above to the year
      // means each team appears in at most one entry.
      const districtByTeam = new Map<number, string>();
      for (const link of districtLinks) {
        const abbr = link.districtKey.slice(4);
        for (const n of link.teamNumbers) {
          if (numbers.includes(n)) districtByTeam.set(n, abbr);
        }
      }

      const teamByNumber = new Map(teams.map((t) => [t.number, t]));
      const awardsByTeam = new Map<
        number,
        { eventKey: string; awardType: number; name: string; year: number }[]
      >();
      for (const row of awardDocs) {
        awardsByTeam.set(row.teamNumber, row.awards);
      }
      const avatarByTeam = avatarsFor(avatarDocs, input.year);

      const savedProj = await savedProjP;
      const scoreByTeam = buildScoreColumns(
        scoreRows,
        weights,
        numbers,
        input.year,
        "std",
        savedProj,
      );
      mergeYearBreakdown(scoreByTeam, yearResults, awardsByTeam, input.year, "std");
      mergeXsos(scoreByTeam, yearResults, fields);
      const pickByTeam = buildPickMap(resultRows);

      return {
        year: input.year,
        epaYear,
        teams: ranked.map((r) => {
          const t = teamByNumber.get(r.teamNumber);
          return {
            number: r.teamNumber,
            key: t?.key ?? `frc${r.teamNumber}`,
            nickname: t?.nickname ?? null,
            name: t?.name ?? null,
            city: t?.city ?? null,
            stateProv: t?.stateProv ?? null,
            country: t?.country ?? null,
            districtAbbr: districtByTeam.get(r.teamNumber) ?? null,
            epa: r.epa,
            ...avatarFields(avatarByTeam, r.teamNumber),
            awards: attachAwardDates(awardsByTeam.get(r.teamNumber) ?? [], dateByEvent),
            score: scoreByTeam.get(r.teamNumber) ?? null,
            picks: pickByTeam.get(r.teamNumber) ?? {},
            plays: plays.get(r.teamNumber) ?? null,
          };
        }),
      };
    }),

  // Timestamp of the last successful full data sync, for the freshness
  // indicator. Data is refreshed by a daily cron, so this drives a
  // "synced Nh ago" badge.
  lastSync: publicProcedure.query(async ({ ctx }) => {
    const log = await ctx.db.syncLog.findFirst({
      where: { status: "success" },
      orderBy: { finishedAt: "desc" },
      select: { finishedAt: true },
    });
    return { finishedAt: log?.finishedAt ?? null };
  }),

  // Every event we know about, minimal fields, for the search bar. Newest
  // first so the current season surfaces at the top of the suggestions.
  allEvents: cachedProcedure.query(async ({ ctx }) => {
    const events = await ctx.db.event.findMany({
      orderBy: [{ year: "desc" }, { startDate: "asc" }],
      select: {
        key: true,
        name: true,
        year: true,
        week: true,
        eventTypeString: true,
        districtKey: true,
      },
    });
    return events;
  }),

  // Bulk fetch for the leaderboard, scoped to a single event's roster. Mirrors
  // boardForDistrict but resolves teams through the EventTeam link.
  boardForEvent: cachedProcedure
    .input(eventInput)
    .query(async ({ ctx, input }) => {
      const year = parseInt(input.eventKey.slice(0, 4), 10);
      const link = await ctx.db.eventTeam.findUnique({
        where: { eventKey: input.eventKey },
        select: { teamNumbers: true },
      });
      if (!link || link.teamNumbers.length === 0) {
        return { year, eventKey: input.eventKey, teams: [] };
      }
      const numbers = link.teamNumbers;

      // Everything below runs at once; queries that need an earlier result
      // chain off just that one promise (same shape as boardForDistrict).
      const awardDocsP = ctx.db.award.findMany({
        where: { teamNumber: { in: numbers } },
        select: { teamNumber: true, awards: true },
      });
      const eventP = ctx.db.event.findUnique({
        where: { key: input.eventKey },
        select: { eventType: true, districtKey: true },
      });
      // Window by event kind: champs divisions/Einstein (3/4) → full season;
      // regionals (0) → regional window; district events + dcmps (1/2/5) → the
      // district window.
      const windowP = eventP.then((event): ScoreWindow => {
        const et = event?.eventType;
        return et === 3 || et === 4 ? "full" : et === 0 ? "reg" : "dct";
      });
      const yearResultsP = ctx.db.teamEventResult.findMany({
        where: { teamNumber: { in: numbers }, year },
        select: {
          teamNumber: true,
          eventKey: true,
          eventType: true,
          startDate: true,
          qualRank: true,
          numTeams: true,
          allianceSeed: true,
          pickRole: true,
          elimWins: true,
        },
      });

      const savedProjP = savedProjections(ctx.db, year, numbers);
      const [
        teams,
        epaDocs,
        awardDocs,
        avatarDocs,
        scoreRows,
        weights,
        event,
        window,
        resultRows,
        epaYear,
        dateByEvent,
        yearResults,
        resultEvents,
        plays,
      ] = await Promise.all([
        ctx.db.team.findMany({
          where: { number: { in: numbers } },
          orderBy: { number: "asc" },
        }),
        ctx.db.teamEpa.findMany({
          where: { teamNumber: { in: numbers } },
          select: { teamNumber: true, epas: true },
        }),
        awardDocsP,
        ctx.db.teamAvatar.findMany({
          where: { teamNumber: { in: numbers } },
          select: { teamNumber: true, avatars: true, noneCheckedAt: true },
        }),
        ctx.db.teamScore.findMany({
          where: { teamNumber: { in: numbers }, year: { gte: year - 4, lte: year } },
        }),
        getActiveWeights(),
        eventP,
        windowP,
        ctx.db.teamEventResult.findMany({
          where: { teamNumber: { in: numbers }, allianceSeed: { not: null } },
          select: {
            teamNumber: true,
            eventKey: true,
            allianceSeed: true,
            pickRole: true,
          },
        }),
        resolveEpaYear(ctx.db, year),
        awardDocsP.then(async (docs) => {
          const keys = new Set<string>();
          for (const row of docs) for (const a of row.awards) keys.add(a.eventKey);
          const events = await ctx.db.event.findMany({
            where: { key: { in: [...keys] } },
            select: { key: true, startDate: true },
          });
          return new Map(events.map((e) => [e.key, e.startDate] as const));
        }),
        yearResultsP,
        yearResultsP.then((rows) =>
          ctx.db.event.findMany({
            where: { key: { in: [...new Set(rows.map((r) => r.eventKey))] } },
            select: { key: true, districtKey: true, fieldRobot: true, fieldAwards: true },
          }),
        ),
        // Champs pages ("full") count plays like the global board.
        Promise.all([eventP, windowP]).then(([ev, w]) =>
          playsByTeam(
            ctx.db,
            numbers,
            year,
            w === "full" ? "std" : w,
            w === "dct" ? ev?.districtKey ?? null : null,
          ),
        ),
      ]);

      const epaByTeam = new Map<number, number | null>();
      for (const row of epaDocs) {
        epaByTeam.set(row.teamNumber, epaIn(row.epas, epaYear));
      }
      const awardsByTeam = new Map<
        number,
        { eventKey: string; awardType: number; name: string; year: number }[]
      >();
      for (const row of awardDocs) {
        awardsByTeam.set(row.teamNumber, row.awards);
      }
      const avatarByTeam = avatarsFor(avatarDocs, year);

      const savedProj = await savedProjP;
      const scoreByTeam = buildScoreColumns(scoreRows, weights, numbers, year, window, savedProj);
      const resultDistrict = new Map(
        resultEvents.map((e) => [e.key, e.districtKey] as const),
      );
      const fields = new Map(
        resultEvents.map(
          (e) => [e.key, { robot: e.fieldRobot, awards: e.fieldAwards }] as const,
        ),
      );
      mergeYearBreakdown(
        scoreByTeam,
        yearResults,
        awardsByTeam,
        year,
        window,
        resultDistrict,
        window === "dct" ? event?.districtKey ?? null : null,
      );
      mergeXsos(scoreByTeam, yearResults, fields);
      const pickByTeam = buildPickMap(resultRows);

      return {
        year,
        epaYear,
        eventKey: input.eventKey,
        teams: teams.map((t) => ({
          number: t.number,
          key: t.key,
          nickname: t.nickname,
          name: t.name,
          city: t.city,
          stateProv: t.stateProv,
          country: t.country,
          epa: epaByTeam.get(t.number) ?? null,
          ...avatarFields(avatarByTeam, t.number),
          awards: attachAwardDates(awardsByTeam.get(t.number) ?? [], dateByEvent),
          score: scoreByTeam.get(t.number) ?? null,
          picks: pickByTeam.get(t.number) ?? {},
          plays: plays.get(t.number) ?? null,
        })),
      };
    }),

  // Schedule: every event where at least one team in this district is on the
  // roster, restricted to the district's year. Returns full rosters with an
  // inDistrict flag so the UI can highlight or chip the visiting teams.
  scheduleForDistrict: cachedProcedure
    .input(districtInput)
    .query(async ({ ctx, input }) => {
      const year = parseInt(input.districtKey.slice(0, 4), 10);
      if (!Number.isFinite(year)) return [];

      const link = await ctx.db.districtTeam.findUnique({
        where: { districtKey: input.districtKey },
        select: { teamNumbers: true },
      });
      if (!link || link.teamNumbers.length === 0) return [];
      const districtNumbers = link.teamNumbers;

      const eventTeams = await ctx.db.eventTeam.findMany({
        where: { teamNumbers: { hasSome: districtNumbers } },
      });
      if (eventTeams.length === 0) return [];

      const events = await ctx.db.event.findMany({
        where: {
          key: { in: eventTeams.map((et) => et.eventKey) },
          year,
        },
        orderBy: { startDate: "asc" },
      });

      const rosterByEvent = new Map<string, number[]>();
      const rosterNumberSet = new Set<number>();
      for (const et of eventTeams) {
        rosterByEvent.set(et.eventKey, et.teamNumbers);
        for (const n of et.teamNumbers) rosterNumberSet.add(n);
      }

      const rosterNumbers = [...rosterNumberSet];
      const [teams, epaDocs] = await Promise.all([
        ctx.db.team.findMany({
          where: { number: { in: rosterNumbers } },
          select: { number: true, nickname: true },
        }),
        ctx.db.teamEpa.findMany({
          where: { teamNumber: { in: rosterNumbers } },
          select: { teamNumber: true, epas: true },
        }),
      ]);
      const nicknameByNumber = new Map<number, string | null>();
      for (const t of teams) nicknameByNumber.set(t.number, t.nickname);
      const epaYear = await resolveEpaYear(ctx.db, year);
      const epaByNumber = new Map<number, number>();
      for (const row of epaDocs) {
        const epa = epaIn(row.epas, epaYear);
        if (epa != null) epaByNumber.set(row.teamNumber, epa);
      }

      const districtSet = new Set(districtNumbers);

      return events.map((ev) => {
        const roster = (rosterByEvent.get(ev.key) ?? [])
          .map((n) => ({
            number: n,
            nickname: nicknameByNumber.get(n) ?? null,
            inDistrict: districtSet.has(n),
            epa: epaByNumber.get(n) ?? null,
          }))
          .sort((a, b) => (b.epa ?? -Infinity) - (a.epa ?? -Infinity));
        return {
          key: ev.key,
          name: ev.name,
          year: ev.year,
          week: ev.week,
          startDate: ev.startDate,
          endDate: ev.endDate,
          roster,
        };
      });
    }),

  // Impact / Engineering Inspiration banners for every team on a region's
  // schedule, shown as icons in the schedule rows. Only teams with a banner
  // (or in the Hall of Fame) appear.
  awardBanners: cachedProcedure
    .input(districtInput)
    .query(async ({ ctx, input }) => {
      const year = parseInt(input.districtKey.slice(0, 4), 10);
      if (!Number.isFinite(year)) return { year: null, from: AWARD_HISTORY_FROM, teams: [] };
      const link = await ctx.db.districtTeam.findUnique({
        where: { districtKey: input.districtKey },
        select: { teamNumbers: true },
      });
      if (!link?.teamNumbers.length) return { year, from: AWARD_HISTORY_FROM, teams: [] };
      const eventTeams = await ctx.db.eventTeam.findMany({
        where: {
          teamNumbers: { hasSome: link.teamNumbers },
          eventKey: { startsWith: String(year) },
        },
        select: { teamNumbers: true },
      });
      const numbers = [...new Set(eventTeams.flatMap((et) => et.teamNumbers))];
      const records = await awardBanners(ctx.db, numbers, year);
      return {
        year,
        from: AWARD_HISTORY_FROM,
        teams: [...records].map(([number, r]) => ({ number, ...r })),
      };
    }),

  // ---- Collaborative draft state ----

  // All picks for a board (district/event/global). The client polls this so
  // every signed-in scout converges on the same draft state.
  picksForScope: publicProcedure
    .input(scopeInput)
    .query(({ ctx, input }) =>
      ctx.db.pick.findMany({
        where: { scopeKey: input.scopeKey },
        select: { teamNumber: true, status: true, by: true },
      }),
    ),

  // Per-year drafter handles; falls back to the defaults until one is saved.
  drafters: publicProcedure
    .input(yearInput)
    .query(async ({ ctx, input }) => {
      const [doc, drafts, ourSeason, sheet] = await Promise.all([
        ctx.db.draft.findUnique({
          where: { year: input.year },
          select: { drafters: true },
        }),
        ctx.db.slffDraft.findMany({
          where: { season: input.year },
          select: { teams: true, picks: true, pool: true },
        }),
        ctx.db.slffSeason.findUnique({ where: { year: input.year }, select: { ourTeamId: true } }),
        sheetDrafters(ctx.db, input.year),
      ]);
      if (doc?.drafters.length) return doc.drafters;
      // No list set by hand. The league's drafters are the same across its
      // drafts, so use the season's list: from the Google sheet's Draft Orders
      // tab, else from the season's saved SLFF drafts. Minus us either way
      // (we're "Ours"). Boards whose own SLFF draft loads use its drafters
      // instead (see the board).
      const ours = new Set<string>();
      const shorts = new Set<string>();
      for (const d of drafts) {
        const { teams, ourTeamId } = draftRosters(d, ourSeason?.ourTeamId ?? null);
        for (const t of teams) {
          if (t.teamId === ourTeamId) ours.add(t.short);
          else shorts.add(t.short);
        }
      }
      const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
      if (sheet?.length) {
        // Without a saved draft to say which drafter we are, fall back to our
        // usual short name.
        const us = ours.size ? ours : new Set(["IR"]);
        return sheet.filter((d) => !us.has(d)).sort(byName);
      }
      if (shorts.size) return [...shorts].sort(byName);
      return DEFAULT_DRAFTERS;
    }),

  setPick: protectedProcedure
    .input(
      z.object({
        scopeKey: z.string().min(1),
        year: z.number().int(),
        teamNumber: z.number().int(),
        status: z.enum(["available", "ours", "taken"]),
        by: z.string().nullish(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const updatedBy =
        ctx.session.user.name ?? ctx.session.user.email ?? ctx.session.user.id;
      const by = input.status === "taken" ? (input.by ?? null) : null;
      return ctx.db.pick.upsert({
        where: {
          scopeKey_teamNumber: {
            scopeKey: input.scopeKey,
            teamNumber: input.teamNumber,
          },
        },
        create: {
          scopeKey: input.scopeKey,
          year: input.year,
          teamNumber: input.teamNumber,
          status: input.status,
          by,
          updatedBy,
        },
        update: { status: input.status, by, updatedBy },
      });
    }),

  setDrafters: protectedProcedure
    .input(z.object({ year: z.number().int(), drafters: z.array(z.string()) }))
    .mutation(({ ctx, input }) =>
      ctx.db.draft.upsert({
        where: { year: input.year },
        create: { year: input.year, drafters: input.drafters },
        update: { drafters: input.drafters },
      }),
    ),

  // Aggregate of every owner of each team across all boards for a season.
  // Drives the read-only pick column on the top-100 / event views, where a
  // team can be owned in more than one region. "ours" collapses to "Ours";
  // taken picks contribute their drafter handle.
  pickOwnersForYear: publicProcedure
    .input(yearInput)
    .query(async ({ ctx, input }) => {
      const picks = await ctx.db.pick.findMany({
        where: { year: input.year, status: { not: "available" } },
        select: { teamNumber: true, status: true, by: true },
      });
      const byTeam = new Map<number, Set<string>>();
      for (const p of picks) {
        const owner = p.status === "ours" ? "Ours" : (p.by ?? "Taken");
        const set = byTeam.get(p.teamNumber) ?? new Set<string>();
        set.add(owner);
        byTeam.set(p.teamNumber, set);
      }
      return [...byTeam.entries()].map(([teamNumber, owners]) => ({
        teamNumber,
        owners: [...owners].sort(),
      }));
    }),

  // All star ratings for a season, polled like picks so ratings stay shared.
  ratingsForYear: publicProcedure
    .input(yearInput)
    .query(({ ctx, input }) =>
      ctx.db.rating.findMany({
        where: { year: input.year },
        select: { teamNumber: true, stars: true },
      }),
    ),

  setRating: protectedProcedure
    .input(
      z.object({
        year: z.number().int(),
        teamNumber: z.number().int(),
        stars: z.number().int().min(0).max(5),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const updatedBy =
        ctx.session.user.name ?? ctx.session.user.email ?? ctx.session.user.id;
      return ctx.db.rating.upsert({
        where: {
          year_teamNumber: { year: input.year, teamNumber: input.teamNumber },
        },
        create: {
          year: input.year,
          teamNumber: input.teamNumber,
          stars: input.stars,
          updatedBy,
        },
        update: { stars: input.stars, updatedBy },
      });
    }),

  // ---- Prediction weights (editable, with reset-to-optimal) ----

  // Current optimal + active weights for the weighted-4-year prediction.
  weights: publicProcedure.query(async ({ ctx }) => {
    const w = await ctx.db.scoreWeights.findUnique({ where: { key: "default" } });
    const fb = [0.5, 0.3, 0.15, 0.05];
    return {
      optRobot: w?.optRobot?.length === 4 ? w.optRobot : fb,
      optAwards: w?.optAwards?.length === 4 ? w.optAwards : fb,
      actRobot: w?.actRobot?.length === 4 ? w.actRobot : fb,
      actAwards: w?.actAwards?.length === 4 ? w.actAwards : fb,
    };
  }),

  // Save edited active weights (opt* untouched, so "reset" can restore them).
  setWeights: protectedProcedure
    .input(
      z.object({
        robot: z.array(z.number()).length(4),
        awards: z.array(z.number()).length(4),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const saved = await ctx.db.scoreWeights.upsert({
        where: { key: "default" },
        create: {
          key: "default",
          optRobot: input.robot,
          optAwards: input.awards,
          actRobot: input.robot,
          actAwards: input.awards,
        },
        update: { actRobot: input.robot, actAwards: input.awards },
      });
      return saved;
    }),

  // Reset active weights to the fitted optimum.
  resetWeights: protectedProcedure.mutation(async ({ ctx }) => {
    const w = await ctx.db.scoreWeights.findUnique({ where: { key: "default" } });
    if (!w) return null;
    const saved = await ctx.db.scoreWeights.update({
      where: { key: "default" },
      data: { actRobot: w.optRobot, actAwards: w.optAwards },
    });
    return saved;
  }),
});
