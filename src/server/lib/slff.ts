import "server-only";

import { z } from "zod";

import { Prisma, type SlffDraft } from "../../../generated/prisma";
import { type db as Db } from "~/server/db";

// Client for the public SLFF draft site API (https://slff.brennanbibic.com/docs/api).
//
// Nothing here is called per viewer. Every board reads the shared SlffDraft
// snapshot, and the snapshot is refreshed at most once per window, so SLFF
// sees the same number of calls whether one scout or twenty have the board
// open. SLFF's own caching: a live draft is cached 10s, an upcoming one 1m,
// closed 5m, finalized 1h. Polling faster than that only returns the same data.
//
// Limits (per IP): the full draft endpoint 12/min, league picks 5/min; going
// over returns 429 for the rest of the minute. /draft-status is the endpoint
// meant for polling a live draft, and it has every pick made so far.

const SLFF_BASE = "https://slff.brennanbibic.com/api";
const USER_AGENT = "XOSOS-scouting-board";

// Our fantasy team, used until someone picks a different one on the board.
const DEFAULT_OUR_TEAM_NAME = "instant regret";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

// SLFF caches a live draft for 10s, so a manual refresh inside that window
// would get the same answer back.
const MIN_REFRESH_GAP = 10 * SEC;

export class SlffError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterMs: number,
  ) {
    super(message);
  }
}

function msToNextMinute(now = Date.now()) {
  return MIN - (now % MIN);
}

async function slffGet(path: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(`${SLFF_BASE}${path}`, {
      headers: { accept: "application/json", "user-agent": USER_AGENT },
      cache: "no-store",
      signal: AbortSignal.timeout(8 * SEC),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new SlffError(`SLFF unreachable (${msg})`, null, 20 * SEC);
  }
  const retryAfter = Number(res.headers.get("retry-after"));
  if (res.status === 429) {
    throw new SlffError(
      "SLFF rate limit hit (429)",
      429,
      retryAfter > 0 ? retryAfter * SEC : msToNextMinute() + SEC,
    );
  }
  if (res.status >= 500) {
    throw new SlffError(
      `SLFF server error (${res.status})`,
      res.status,
      retryAfter > 0 ? retryAfter * SEC : 30 * SEC,
    );
  }
  if (!res.ok) {
    throw new SlffError(`SLFF returned ${res.status} for ${path}`, res.status, 5 * MIN);
  }
  return res.json();
}

// SLFF stores open/start/close times as Eastern wall-clock time with a "Z"
// suffix ("2025-12-16T20:30:00.000Z" is 8:30pm in Toronto). Convert to UTC.
export function easternToUtc(s: string | null | undefined): Date | null {
  if (!s) return null;
  const naive = Date.parse(s);
  if (!Number.isFinite(naive)) return null;
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Toronto",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  // Toronto's UTC offset at instant t, in ms (negative: behind UTC).
  const offset = (t: number) => {
    const p = Object.fromEntries(
      fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]),
    );
    const wall = Date.UTC(
      Number(p.year),
      Number(p.month) - 1,
      Number(p.day),
      Number(p.hour),
      Number(p.minute),
      Number(p.second),
    );
    return wall - Math.floor(t / SEC) * SEC;
  };
  // Two passes settle the offset across a DST change.
  let t = naive - offset(naive);
  t = naive - offset(t);
  return new Date(t);
}

// ---- Response schemas (only the fields we use) ----

const currentSchema = z
  .object({
    team_id: z.number(),
    team_short: z.string().nullish(),
    assigned_team_slot: z.number().nullish(),
    pick_number: z.number().nullish(),
    deadline_utc: z.string().nullish(),
  })
  .nullish();

const statusSchema = z.object({
  draft_id: z.number(),
  status: z.string(),
  picks_made: z.number().nullish(),
  picks_total: z.number().nullish(),
  current: currentSchema,
  picks: z
    .array(
      z.object({
        pick_number: z.number(),
        pick_id: z.coerce.string(),
        assigned_team_id: z.number().nullish(),
        assigned_team_slot: z.number().nullish(),
      }),
    )
    .default([]),
});

const detailSchema = z.object({
  draft: z.object({
    id: z.number(),
    draft_name: z.string(),
    league_id: z.number().nullish(),
    start_time: z.string().nullish(),
    close_time: z.string().nullish(),
    team_list_source: z.string().nullish(),
  }),
  league: z.object({ id: z.number(), season: z.number() }).nullish(),
  draftTeams: z
    .array(
      z.object({
        slot: z.number(),
        team_id: z.number(),
        team_short: z.string().nullish(),
        team: z
          .object({
            friendly_name: z.string().nullish(),
            short_name: z.string().nullish(),
          })
          .nullish(),
      }),
    )
    .default([]),
  draftPicks: z
    .array(
      z.object({
        pick_id: z.coerce.string(),
        assigned_team_id: z.number().nullish(),
        assigned_team_slot: z.number().nullish(),
        pick_status: z.string().nullish(),
        score: z.number().nullish(),
      }),
    )
    .default([]),
  status: z.string().nullish(),
  current: currentSchema,
});

const leaguesSchema = z.object({
  leagues: z.array(
    z.object({
      id: z.number(),
      short_name: z.string().nullish(),
      season: z.number(),
      is_active: z.boolean().nullish(),
    }),
  ),
});

const leagueDraftsSchema = z.object({
  drafts: z.array(
    z.object({
      id: z.number(),
      draft_name: z.string(),
      start_time: z.string().nullish(),
      status: z.string().nullish(),
      teamCount: z.number().nullish(),
    }),
  ),
});

// ---- Stored shapes ----

export type SlffTeam = { teamId: number; slot: number; short: string; name: string };
export type SlffPoolEntry = { n: string; score: number | null };
export type SlffPick = { no: number | null; n: string; teamId: number; round: number | null };
export type SlffCurrent = {
  teamId: number;
  short: string | null;
  round: number | null;
  pickNumber: number | null;
  deadline: string | null; // real UTC ISO
};
export type SeasonDraft = {
  id: number;
  name: string;
  status: string | null;
  start: string | null; // real UTC ISO
};

function toCurrent(c: z.infer<typeof currentSchema>): SlffCurrent | null {
  if (!c) return null;
  return {
    teamId: c.team_id,
    short: c.team_short ?? null,
    round: c.assigned_team_slot ?? null,
    pickNumber: c.pick_number ?? null,
    deadline: c.deadline_utc ?? null,
  };
}

// team_list_source is "custom.{json}" for region drafts, where the JSON holds
// SLFF's own 1-play / 2-play split. District and event drafts name a list
// instead ("district.FIN", "event.NEWTON") and carry no split.
function parseListSource(src: string | null | undefined) {
  if (!src) return { kind: null, single: [] as string[], double: [] as string[] };
  const dot = src.indexOf(".");
  const kind = dot < 0 ? src : src.slice(0, dot);
  if (kind !== "custom") return { kind: src, single: [], double: [] };
  try {
    const j = z
      .object({
        single: z.array(z.coerce.string()).default([]),
        double: z.array(z.coerce.string()).default([]),
      })
      .parse(JSON.parse(src.slice(dot + 1)));
    return { kind, single: j.single, double: j.double };
  } catch {
    return { kind, single: [], double: [] };
  }
}

const asTeams = (v: Prisma.JsonValue | null): SlffTeam[] => (Array.isArray(v) ? (v as SlffTeam[]) : []);
const asPool = (v: Prisma.JsonValue | null): SlffPoolEntry[] =>
  Array.isArray(v) ? (v as SlffPoolEntry[]) : [];
const asPicks = (v: Prisma.JsonValue | null): SlffPick[] => (Array.isArray(v) ? (v as SlffPick[]) : []);
const asCurrent = (v: Prisma.JsonValue | null): SlffCurrent | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as SlffCurrent) : null;

// ---- Pick order ----

// SLFF drafts are snakes: round 0 goes slot 1→N, round 1 goes N→1, and so on.
function teamForPick(teamsBySlot: SlffTeam[], pickNo: number): number | null {
  const n = teamsBySlot.length;
  if (!n || pickNo < 1) return null;
  const round = Math.floor((pickNo - 1) / n);
  const i = (pickNo - 1) % n;
  return teamsBySlot[round % 2 === 0 ? i : n - 1 - i]?.teamId ?? null;
}

function bySlot(teams: SlffTeam[]) {
  return [...teams].sort((a, b) => a.slot - b.slot);
}

// Only trust the predicted order if every pick made so far fits it.
function snakeFits(teamsBySlot: SlffTeam[], picks: SlffPick[]) {
  return picks.every((p) => p.no == null || teamForPick(teamsBySlot, p.no) === p.teamId);
}

export type OurNext = {
  pickNumber: number;
  picksAway: number; // 0 = on the clock now
};

function ourNextPick(
  teams: SlffTeam[],
  picks: SlffPick[],
  current: SlffCurrent | null,
  picksTotal: number | null,
  status: string | null,
  ourTeamId: number | null,
): OurNext | null {
  if (ourTeamId == null || !teams.length) return null;
  if (status !== "In Progress" && status !== "Open" && status !== "Scheduled") return null;
  const ordered = bySlot(teams);
  if (!snakeFits(ordered, picks)) return null;
  const from = current?.pickNumber ?? picks.length + 1;
  const total = picksTotal ?? Infinity;
  for (let p = from; p <= total && p < from + 10 * ordered.length; p++) {
    if (teamForPick(ordered, p) === ourTeamId) return { pickNumber: p, picksAway: p - from };
  }
  return null;
}

// ---- Refresh windows ----

// How long a status snapshot stays good. While live, the closer our pick, the
// more often we look: a pick can be as short as a minute, so near our turn we
// match the 15s rate SLFF's docs suggest, and far away once a minute is enough
// (anyone can also hit Refresh).
function statusTtl(doc: SlffDraft, ourNext: OurNext | null, now: number): number {
  switch (doc.status) {
    case "In Progress":
      if (!ourNext || ourNext.picksAway <= 2) return 15 * SEC;
      if (ourNext.picksAway <= 6) return 30 * SEC;
      return 60 * SEC;
    case "Scheduled":
    case "Open": {
      const start = doc.startTime?.getTime();
      if (start == null) return 5 * MIN;
      const until = start - now;
      if (until <= 3 * MIN) return 15 * SEC;
      if (until <= 30 * MIN) return 1 * MIN;
      if (until <= 3 * HOUR) return 5 * MIN;
      return 30 * MIN;
    }
    case "Closed":
      return 15 * MIN;
    case "Finalized":
      return 6 * HOUR;
    default:
      return 0; // never fetched
  }
}

// The full draft (names, pool, 1/2-play lists, scores) changes rarely, and
// it's the rate-limited endpoint, so it's fetched far less often.
function detailTtl(status: string | null): number {
  switch (status) {
    case "Scheduled":
    case "Open":
      return 30 * MIN; // pool / teams can still change before the draft
    case "In Progress":
      return 30 * MIN;
    case "Closed":
      return 1 * HOUR; // scores fill in
    case "Finalized":
      return 24 * HOUR;
    default:
      return 0;
  }
}

// ---- Snapshot refresh ----

async function refreshDraft(
  db: typeof Db,
  doc: SlffDraft,
  opts: { detail: boolean },
  now: Date,
): Promise<SlffDraft> {
  const data: Prisma.SlffDraftUpdateInput = { leaseUntil: new Date(0) };
  let failure: SlffError | null = null;
  let wantDetail = opts.detail;

  // The status call is the cheap one SLFF suggests polling, so it runs every
  // refresh; the rate-limited full draft only when something calls for it.
  try {
    const s = statusSchema.parse(await slffGet(`/draft-status/${doc.draftId}`));
    const pool = new Set(asPool(doc.pool).map((p) => p.n));
    // A status change (Open → In Progress → Closed → Finalized) or a picked
    // team we've never seen means the full draft is worth reading again.
    if (s.status !== doc.status) wantDetail = true;
    if (pool.size && s.picks.some((p) => !pool.has(p.pick_id))) {
      const age = doc.detailAt ? now.getTime() - doc.detailAt.getTime() : Infinity;
      if (age > MIN) wantDetail = true;
    }
    Object.assign(data, {
      status: s.status,
      picksMade: s.picks_made ?? s.picks.length,
      picksTotal: s.picks_total ?? null,
      current: toCurrent(s.current), // MongoDB takes a plain null for Json?
      picks: s.picks
        .filter((p) => p.assigned_team_id != null)
        .map((p) => ({
          no: p.pick_number,
          n: p.pick_id,
          teamId: p.assigned_team_id!,
          round: p.assigned_team_slot ?? null,
        })) satisfies SlffPick[],
      statusAt: now,
    });
  } catch (e) {
    failure = toSlffError(e);
  }

  if (wantDetail && !failure) {
    try {
      const d = detailSchema.parse(await slffGet(`/drafts/${doc.draftId}`));
      const lists = parseListSource(d.draft.team_list_source);
      const teams: SlffTeam[] = d.draftTeams.map((t) => ({
        teamId: t.team_id,
        slot: t.slot,
        short: t.team_short ?? t.team?.short_name ?? `#${t.slot}`,
        name: t.team?.friendly_name ?? t.team_short ?? `Slot ${t.slot}`,
      }));
      Object.assign(data, {
        name: d.draft.draft_name,
        leagueId: d.draft.league_id ?? d.league?.id ?? null,
        season: d.league?.season ?? null,
        startTime: easternToUtc(d.draft.start_time),
        closeTime: easternToUtc(d.draft.close_time),
        listSource: lists.kind,
        single: lists.single,
        double: lists.double,
        teams,
        pool: d.draftPicks.map((p) => ({ n: p.pick_id, score: p.score ?? null })) satisfies SlffPoolEntry[],
        detailAt: now,
      });
    } catch (e) {
      failure = toSlffError(e);
    }
  }

  if (failure) {
    Object.assign(data, {
      lastError: failure.message,
      lastErrorAt: now,
      errorStreak: { increment: 1 },
      backoffUntil: new Date(now.getTime() + failure.retryAfterMs),
    });
  } else {
    Object.assign(data, { lastError: null, errorStreak: 0, backoffUntil: null });
  }
  return db.slffDraft.update({ where: { draftId: doc.draftId }, data });
}

function toSlffError(e: unknown): SlffError {
  if (e instanceof SlffError) return e;
  if (e instanceof z.ZodError) {
    return new SlffError("SLFF returned data in an unexpected shape", null, 5 * MIN);
  }
  return new SlffError(e instanceof Error ? e.message : String(e), null, 30 * SEC);
}

// ---- Public API ----

export type DraftView = Awaited<ReturnType<typeof getDraftState>>;

/**
 * Current snapshot of a draft, refreshing it from SLFF first if its window has
 * passed (or `force`, at most every 10s). Concurrent callers don't stack up:
 * one takes a short lease and refreshes, the rest get the current snapshot.
 */
export async function getDraftState(
  db: typeof Db,
  draftId: number,
  opts: { force?: boolean; ourTeamId?: number | null } = {},
) {
  const now = new Date();
  let doc =
    (await db.slffDraft.findUnique({ where: { draftId } })) ??
    (await db.slffDraft.upsert({
      where: { draftId },
      create: { draftId, leaseUntil: new Date(0) },
      update: {},
    }));

  const ourTeamId = resolveOurTeam(asTeams(doc.teams), opts.ourTeamId ?? null);
  const ourNext = ourNextPick(
    asTeams(doc.teams),
    asPicks(doc.picks),
    asCurrent(doc.current),
    doc.picksTotal,
    doc.status,
    ourTeamId,
  );
  const ttl = statusTtl(doc, ourNext, now.getTime());
  const statusAge = doc.statusAt ? now.getTime() - doc.statusAt.getTime() : Infinity;
  const detailAge = doc.detailAt ? now.getTime() - doc.detailAt.getTime() : Infinity;
  const needStatus = opts.force ? statusAge >= MIN_REFRESH_GAP : statusAge >= ttl;
  const needDetail = detailAge >= detailTtl(doc.status);
  const backedOff = !!doc.backoffUntil && doc.backoffUntil > now;

  let refreshed = false;
  if ((needStatus || needDetail) && !backedOff) {
    const lease = await db.slffDraft.updateMany({
      where: { draftId, leaseUntil: { lt: now } },
      data: { leaseUntil: new Date(now.getTime() + 15 * SEC) },
    });
    // >= 1, not === 1: until `prisma db push` creates the unique index, two
    // first-ever visits at once can leave a duplicate doc, and that mustn't
    // stop the draft from refreshing.
    if (lease.count >= 1) {
      try {
        doc = await refreshDraft(db, doc, { detail: needDetail }, now);
        refreshed = true;
      } catch (e) {
        await db.slffDraft
          .update({ where: { draftId }, data: { leaseUntil: new Date(0) } })
          .catch(() => undefined);
        throw e;
      }
    }
  }
  return toView(doc, opts.ourTeamId ?? null, refreshed);
}

function resolveOurTeam(teams: SlffTeam[], saved: number | null) {
  if (saved != null && teams.some((t) => t.teamId === saved)) return saved;
  return teams.find((t) => t.name.trim().toLowerCase() === DEFAULT_OUR_TEAM_NAME)?.teamId ?? null;
}

function toView(doc: SlffDraft, savedOurTeamId: number | null, refreshed: boolean) {
  const now = Date.now();
  const teams = bySlot(asTeams(doc.teams));
  const picks = asPicks(doc.picks);
  const current = asCurrent(doc.current);
  const ourTeamId = resolveOurTeam(teams, savedOurTeamId);
  const ourNext = ourNextPick(teams, picks, current, doc.picksTotal, doc.status, ourTeamId);
  const ttl = statusTtl(doc, ourNext, now);
  const base = doc.statusAt?.getTime() ?? now;
  let nextCheckAt = base + Math.max(ttl, MIN_REFRESH_GAP);
  if (doc.backoffUntil && doc.backoffUntil.getTime() > nextCheckAt) {
    nextCheckAt = doc.backoffUntil.getTime();
  }
  // A deadline passing changes who's on the clock: look right after it.
  if (doc.status === "In Progress" && current?.deadline) {
    const dl = Date.parse(current.deadline) + 2 * SEC;
    if (dl > now && dl < nextCheckAt) nextCheckAt = Math.max(dl, base + MIN_REFRESH_GAP);
  }
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
  return {
    draftId: doc.draftId,
    name: doc.name,
    season: doc.season,
    status: doc.status,
    startTime: doc.startTime,
    closeTime: doc.closeTime,
    listSource: doc.listSource,
    teams,
    ourTeamId,
    ourTeamSource: ourTeamId == null ? null : savedOurTeamId === ourTeamId ? "saved" : "default",
    picks: picks.map((p) => ({ ...p, number: num(p.n) })),
    pool: asPool(doc.pool).map((p) => ({ number: num(p.n), n: p.n, score: p.score })),
    single: doc.single.map(num).filter((n): n is number => n != null),
    double: doc.double.map(num).filter((n): n is number => n != null),
    current,
    picksMade: doc.picksMade,
    picksTotal: doc.picksTotal,
    ourNext,
    sync: {
      checkedAt: doc.statusAt,
      detailAt: doc.detailAt,
      ttlMs: ttl,
      nextCheckAt: new Date(nextCheckAt),
      refreshed,
      lastError: doc.lastError,
      lastErrorAt: doc.lastErrorAt,
      errorStreak: doc.errorStreak,
      backoffUntil: doc.backoffUntil,
    },
  };
}

// ---- Leagues and season draft lists (small, cached) ----

async function cached<T>(
  db: typeof Db,
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  const hit = await db.slffCache.findUnique({ where: { key } });
  if (hit && Date.now() - hit.fetchedAt.getTime() < ttlMs) return hit.body as T;
  try {
    const body = await load();
    const json = body as Prisma.InputJsonValue;
    await db.slffCache.upsert({
      where: { key },
      create: { key, body: json, fetchedAt: new Date() },
      update: { body: json, fetchedAt: new Date() },
    });
    return body;
  } catch (e) {
    if (hit) return hit.body as T; // stale beats nothing
    throw e;
  }
}

export async function leagueForSeason(db: typeof Db, year: number): Promise<number | null> {
  const leagues = await cached(db, "leagues", 6 * HOUR, async () =>
    leaguesSchema.parse(await slffGet("/leagues")).leagues,
  );
  const mine = leagues.filter((l) => l.short_name === "SLFF" && l.season === year);
  mine.sort((a, b) => Number(b.is_active ?? false) - Number(a.is_active ?? false) || b.id - a.id);
  return mine[0]?.id ?? null;
}

export async function draftsForSeason(db: typeof Db, year: number) {
  const leagueId = await leagueForSeason(db, year);
  if (leagueId == null) return { leagueId: null, drafts: [] as SeasonDraft[] };
  // New drafts appear within 5 minutes of SLFF creating them.
  const drafts = await cached(db, `league:${leagueId}:drafts`, 5 * MIN, async () =>
    leagueDraftsSchema.parse(await slffGet(`/leagues/${leagueId}/drafts`)).drafts.map(
      (d): SeasonDraft => ({
        id: d.id,
        name: d.draft_name,
        status: d.status ?? null,
        start: easternToUtc(d.start_time)?.toISOString() ?? null,
      }),
    ),
  );
  return { leagueId, drafts: [...drafts].sort((a, b) => a.name.localeCompare(b.name)) };
}

// ---- Matching a board to a draft by name ----

// District abbreviations whose SLFF draft name doesn't share a word with the
// district's display name ("NE FIRST" vs "New England 2026").
const NAME_ALIASES: Record<string, string[]> = {
  ne: ["newengland"],
  fma: ["midatlantic", "fma"],
  pnw: ["pacificnorthwest", "pnw"],
  fim: ["michigan"],
  fit: ["texas"],
  tx: ["texas"],
  chs: ["chesapeake"],
  fch: ["chesapeake"],
  pch: ["peachtree"],
  isr: ["israel"],
  ont: ["ontario"],
  fnc: ["northcarolina"],
  fsc: ["southcarolina"],
  in: ["indiana"],
  fin: ["indiana"], // "FIRST Indiana Robotics"
};

function normName(s: string) {
  return s
    .toLowerCase()
    .replace(/\b(19|20)\d{2}\b/g, " ")
    .replace(/\b(first|in|district|division|draft|cmp|championship|the|regionals?|region)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
}

export function matchDraft(
  drafts: SeasonDraft[],
  board: { name: string; abbr?: string | null },
): number | null {
  const want = new Set<string>([normName(board.name)]);
  const abbr = board.abbr?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? "";
  if (abbr) {
    want.add(abbr);
    for (const a of NAME_ALIASES[abbr] ?? []) want.add(a);
  }
  want.delete("");
  // "East+Australia 2026" matches the "eastaustralia" grouping as a whole, or
  // a board named after either half.
  const hits = drafts.filter((d) =>
    [d.name, ...d.name.split("+")]
      .map(normName)
      .some((part) => part && want.has(part)),
  );
  return hits.length === 1 ? hits[0]!.id : null;
}
