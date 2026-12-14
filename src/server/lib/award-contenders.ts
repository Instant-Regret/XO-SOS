import "server-only";

import { type db as Db } from "~/server/db";

// Award contenders: which teams at an event are realistic threats for the big
// judged awards. Unlike robot performance there's no average to lean on, so
// we rank by each team's record for that same award, recent and high-level
// wins counting most:
//   Impact (FIRST Impact / Chairman's, incl. championship finalists)
//   Engineering Inspiration (EI)
//   Excellence in Engineering (EiE)
// Our award history starts in 2022.

export type AwardKind = "impact" | "ei" | "eie";
export type WinLevel = "event" | "dcmp" | "cmp" | "cmpf"; // cmpf = Impact finalist at champs
export type AwardWin = { year: number; level: WinLevel; event: string };
export type AwardRecord = { score: number; wins: AwardWin[] };
export type TeamAwardRecord = {
  hof: boolean; // Hall of Fame: can't win Impact again
  impact: AwardRecord;
  ei: AwardRecord;
  eie: AwardRecord;
};

// Championship Impact (Chairman's) winners = the Hall of Fame, which is no
// longer eligible for Impact. From TBA (event_type 4 Impact recipients,
// 1992–2026; TBA has no 1993 entry and there was no 2020 championship). Later
// winners are picked up from our award data automatically.
const HALL_OF_FAME = new Set([
  191, 151, 144, 47, 23, 120, 16, 22, 175, 103, 254, 67, 111, 365, 842, 236,
  341, 359, 1114, 1538, 27, 597, 987, 2614, 3132, 2834, 1311, 1816, 1902, 503,
  4613, 1629, 321, 2486, 5985, 6352,
]);

const LEVEL_WEIGHT: Record<WinLevel, number> = { event: 1, dcmp: 1.5, cmp: 2.5, cmpf: 2 };
// Seasons ago → weight. 0 = earlier this season. Older than 5 seasons: 0.1.
const RECENCY = [1, 1, 0.7, 0.45, 0.25, 0.15];
const recency = (ago: number) => RECENCY[ago] ?? 0.1;
export const AWARD_HISTORY_FROM = 2022;

function kindOf(awardType: number, name: string): AwardKind | null {
  const n = name.toLowerCase();
  if (awardType === 0 || awardType === 69 || /chairman|impact award/.test(n)) {
    if (/junior|offseason/.test(n)) return null;
    return "impact";
  }
  if (awardType === 9 || n.includes("engineering inspiration")) return "ei";
  if (awardType === 21 || n.includes("excellence in engineering") || n.includes("engineering excellence")) return "eie";
  return null;
}

// TBA event_type: 0 regional, 1 district, 2 DCMP, 3 champs division,
// 4 champs finals, 5 DCMP division. Offseason / unknown events don't count.
function levelOf(eventType: number | undefined, awardType: number, name: string): WinLevel | null {
  const finalist = awardType === 69 || /finalist/i.test(name);
  switch (eventType) {
    case 0:
    case 1:
      return "event";
    case 2:
    case 5:
      return "dcmp";
    case 3:
    case 4:
      return finalist ? "cmpf" : "cmp";
    default:
      return null;
  }
}

/**
 * Award records for `teams` as of season `year`: every Impact / EI / EiE win
 * from 2022 up to and including `year` (this season's wins come from events
 * already played). Score = Σ level weight × recency weight, 1 decimal.
 */
export async function awardRecords(
  db: typeof Db,
  teams: number[],
  year: number,
): Promise<Map<number, TeamAwardRecord>> {
  const docs = await db.award.findMany({
    where: { teamNumber: { in: teams } },
    select: { teamNumber: true, awards: true },
  });
  const keys = new Set<string>();
  for (const d of docs) for (const a of d.awards) if (a.year <= year) keys.add(a.eventKey);
  const typeByEvent = new Map(
    (
      await db.event.findMany({
        where: { key: { in: [...keys] } },
        select: { key: true, eventType: true },
      })
    ).map((e) => [e.key, e.eventType]),
  );

  const out = new Map<number, TeamAwardRecord>();
  for (const d of docs) {
    const rec: TeamAwardRecord = {
      hof: HALL_OF_FAME.has(d.teamNumber),
      impact: { score: 0, wins: [] },
      ei: { score: 0, wins: [] },
      eie: { score: 0, wins: [] },
    };
    const seen = new Set<string>();
    for (const a of d.awards) {
      if (a.year > year) continue;
      const kind = kindOf(a.awardType, a.name);
      if (!kind) continue;
      const level = levelOf(typeByEvent.get(a.eventKey), a.awardType, a.name);
      if (!level) continue;
      const dedupe = `${kind}:${a.eventKey}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      if (kind === "impact" && level === "cmp" && typeByEvent.get(a.eventKey) === 4) rec.hof = true;
      rec[kind].wins.push({ year: a.year, level, event: a.eventKey });
      rec[kind].score += LEVEL_WEIGHT[level] * recency(year - a.year);
    }
    for (const k of ["impact", "ei", "eie"] as const) {
      rec[k].score = Math.round(rec[k].score * 10) / 10;
      rec[k].wins.sort((x, y) => y.year - x.year || x.event.localeCompare(y.event));
    }
    if (rec.hof || rec.impact.wins.length || rec.ei.wins.length || rec.eie.wins.length) {
      out.set(d.teamNumber, rec);
    }
  }
  return out;
}
