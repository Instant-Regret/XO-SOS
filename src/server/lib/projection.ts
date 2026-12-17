import "server-only";

import { db } from "~/server/db";
import {
  getActiveWeights,
  predict,
  priorsFor,
  type Weights4,
} from "~/server/lib/scoring-fit";

// Projected XROBOT / XAWARDS from a team's earlier seasons, per scoring
// window, and the saved copy of them the season review compares against.

export type ProjWindow = "std" | "reg" | "dct";
export const PROJ_WINDOWS: ProjWindow[] = ["std", "reg", "dct"];

// The stored per-season values a projection is built from.
export type WindowScores = {
  stdXrobot: number;
  stdXawards: number;
  regXrobot: number;
  regXawards: number;
  dctXrobot: number;
  dctXawards: number;
};

export const robotIn = (s: WindowScores, w: ProjWindow) =>
  w === "dct" ? s.dctXrobot : w === "reg" ? s.regXrobot : s.stdXrobot;
export const awardsIn = (s: WindowScores, w: ProjWindow) =>
  w === "dct" ? s.dctXawards : w === "reg" ? s.regXawards : s.stdXawards;

export type Projection = { xrobot: number; xawards: number };

// One team's projection for `year` in one window, from its seasons by year
// (any seasons at or after `year` are ignored).
export function projectTeam(
  byYear: Map<number, WindowScores>,
  year: number,
  window: ProjWindow,
  weights: { robot: Weights4; awards: Weights4 },
): Projection {
  return {
    xrobot: predict(weights.robot, priorsFor(byYear, year, (s) => robotIn(s, window))),
    xawards: predict(weights.awards, priorsFor(byYear, year, (s) => awardsIn(s, window))),
  };
}

// Group TeamScore rows by team, then by year.
export function byTeamYear<T extends { teamNumber: number; year: number }>(rows: T[]) {
  const out = new Map<number, Map<number, T>>();
  for (const r of rows) {
    const m = out.get(r.teamNumber) ?? new Map<number, T>();
    m.set(r.year, r);
    out.set(r.teamNumber, m);
  }
  return out;
}

type SnapshotFields = WindowScores;

const r2 = (x: number) => Math.round(x * 100) / 100;

// Every team's projection for `year`, computed now from the seasons before it.
export async function computeProjections(year: number) {
  const [rows, weights] = await Promise.all([
    db.teamScore.findMany({
      where: { year: { gte: year - 4, lt: year } },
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
    getActiveWeights(),
  ]);
  const out = new Map<number, SnapshotFields>();
  for (const [team, byYear] of byTeamYear(rows)) {
    const std = projectTeam(byYear, year, "std", weights);
    const reg = projectTeam(byYear, year, "reg", weights);
    const dct = projectTeam(byYear, year, "dct", weights);
    out.set(team, {
      stdXrobot: r2(std.xrobot),
      stdXawards: r2(std.xawards),
      regXrobot: r2(reg.xrobot),
      regXawards: r2(reg.xawards),
      dctXrobot: r2(dct.xrobot),
      dctXawards: r2(dct.xawards),
    });
  }
  return out;
}

// Has the season's first event started? Event dates are "YYYY-MM-DD".
export async function seasonStarted(year: number, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const first = await db.event.findFirst({
    where: { year, startDate: { lte: today } },
    select: { key: true },
  });
  return !!first;
}

/**
 * Save every team's projection for `year`, unless the season has started:
 * from then on the saved copy is left as it was (frozen at the last sync
 * before the first event). Diff-before-write.
 */
export async function saveSeasonProjections(year: number) {
  if (await seasonStarted(year)) return { year, frozen: true, created: 0, updated: 0 };
  const [projected, existing] = await Promise.all([
    computeProjections(year),
    db.projectionSnapshot.findMany({ where: { year } }),
  ]);
  const have = new Map(existing.map((e) => [e.teamNumber, e]));
  const create: (SnapshotFields & { teamNumber: number; year: number })[] = [];
  const update: { id: string; data: SnapshotFields }[] = [];
  const keys: (keyof SnapshotFields)[] = [
    "stdXrobot",
    "stdXawards",
    "regXrobot",
    "regXawards",
    "dctXrobot",
    "dctXawards",
  ];
  for (const [teamNumber, p] of projected) {
    const e = have.get(teamNumber);
    if (!e) create.push({ teamNumber, year, ...p });
    else if (keys.some((k) => e[k] !== p[k])) update.push({ id: e.id, data: p });
  }
  if (create.length) await db.projectionSnapshot.createMany({ data: create });
  for (let i = 0; i < update.length; i += 16) {
    await Promise.all(
      update
        .slice(i, i + 16)
        .map((u) => db.projectionSnapshot.update({ where: { id: u.id }, data: u.data })),
    );
  }
  return { year, frozen: false, created: create.length, updated: update.length };
}

/**
 * Projections for these teams in `year`: the saved copy where there is one,
 * else computed now with today's weights (a season from before snapshots
 * existed). `saved` says which.
 */
export async function projectionsFor(year: number, numbers?: number[]) {
  const saved = await db.projectionSnapshot.findMany({
    where: numbers ? { year, teamNumber: { in: numbers } } : { year },
  });
  if (saved.length) {
    return { saved: true, byTeam: new Map(saved.map((s) => [s.teamNumber, s as SnapshotFields])) };
  }
  const live = await computeProjections(year);
  return { saved: false, byTeam: live };
}
