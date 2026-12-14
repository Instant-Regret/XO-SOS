import "server-only";

import { type db as Db } from "~/server/db";

// Impact and Engineering Inspiration banners per team, for the schedule's
// "who else at this event is an award threat" check. A banner = an Impact /
// Chairman's or EI win at a regional, district event, district championship
// or championship (finalists and offseason events don't count). Our award
// history starts in 2022.

export const AWARD_HISTORY_FROM = 2022;
export type BannerLevel = "event" | "dcmp" | "cmp";
export type Banner = { year: number; level: BannerLevel };
export type TeamBanners = { hof: boolean; impact: Banner[]; ei: Banner[] };

// Championship Impact (Chairman's) winners = the Hall of Fame, which is no
// longer eligible for Impact. From TBA (event_type 4 Impact recipients,
// 1992–2026; TBA has no 1993 entry and there was no 2020 championship). Later
// winners are picked up from our award data automatically.
const HALL_OF_FAME = new Set([
  191, 151, 144, 47, 23, 120, 16, 22, 175, 103, 254, 67, 111, 365, 842, 236,
  341, 359, 1114, 1538, 27, 597, 987, 2614, 3132, 2834, 1311, 1816, 1902, 503,
  4613, 1629, 321, 2486, 5985, 6352,
]);

function kindOf(awardType: number, name: string): "impact" | "ei" | null {
  const n = name.toLowerCase();
  if (/finalist|junior|offseason/.test(n)) return null;
  if (awardType === 0 || /chairman|impact award/.test(n)) return "impact";
  if (awardType === 9 || n.includes("engineering inspiration")) return "ei";
  return null;
}

// TBA event_type: 0 regional, 1 district, 2 DCMP, 3 champs division,
// 4 champs finals, 5 DCMP division. Anything else (offseason) doesn't count.
function levelOf(eventType: number | undefined): BannerLevel | null {
  if (eventType === 0 || eventType === 1) return "event";
  if (eventType === 2 || eventType === 5) return "dcmp";
  if (eventType === 3 || eventType === 4) return "cmp";
  return null;
}

/** Impact / EI banners for `teams`, 2022 through season `year`, newest first. */
export async function awardBanners(
  db: typeof Db,
  teams: number[],
  year: number,
): Promise<Map<number, TeamBanners>> {
  const docs = await db.award.findMany({
    where: { teamNumber: { in: teams } },
    select: { teamNumber: true, awards: true },
  });
  const keys = new Set<string>();
  for (const d of docs)
    for (const a of d.awards)
      if (a.year <= year && kindOf(a.awardType, a.name)) keys.add(a.eventKey);
  const typeByEvent = new Map(
    (
      await db.event.findMany({
        where: { key: { in: [...keys] } },
        select: { key: true, eventType: true },
      })
    ).map((e) => [e.key, e.eventType]),
  );

  const out = new Map<number, TeamBanners>();
  for (const n of teams)
    if (HALL_OF_FAME.has(n)) out.set(n, { hof: true, impact: [], ei: [] });
  for (const d of docs) {
    const rec = out.get(d.teamNumber) ?? { hof: false, impact: [], ei: [] };
    const seen = new Set<string>();
    for (const a of d.awards) {
      if (a.year > year) continue;
      const kind = kindOf(a.awardType, a.name);
      const level = kind && levelOf(typeByEvent.get(a.eventKey));
      if (!kind || !level || seen.has(`${kind}:${a.eventKey}`)) continue;
      seen.add(`${kind}:${a.eventKey}`);
      if (kind === "impact" && typeByEvent.get(a.eventKey) === 4)
        rec.hof = true;
      rec[kind].push({ year: a.year, level });
    }
    rec.impact.sort((x, y) => y.year - x.year);
    rec.ei.sort((x, y) => y.year - x.year);
    if (rec.hof || rec.impact.length || rec.ei.length)
      out.set(d.teamNumber, rec);
  }
  return out;
}
