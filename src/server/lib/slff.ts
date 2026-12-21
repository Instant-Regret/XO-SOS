import "server-only";

import { z } from "zod";

import { Prisma, type SlffDraft } from "../../../generated/prisma";
import { env } from "~/env";
import { type db as Db } from "~/server/db";

// Client for the public SLFF draft site API (https://slff.brennanbibic.com/docs/api).
//
// Nothing here is called per viewer. Every board reads the shared SlffDraft
// snapshot, and SLFF is only called when the check plan below says so (or
// someone presses Refresh), so SLFF sees the same few calls whether one scout
// or twenty have the board open, and none when nobody does. SLFF's own caching: a live draft is cached 10s, an upcoming one 1m,
// closed 5m, finalized 1h. Polling faster than that only returns the same data.
//
// Every call needs our API key (SLFF_API_KEY, sent as X-API-Key; server only,
// never in a page). Each key gets 20 requests a minute across all endpoints;
// over that SLFF answers 429 with Retry-After for the rest of the minute. A
// missing or invalid key gets 401, a turned-off key 403. League picks is also
// 5/min per IP (we don't use it). /draft-status is the endpoint meant for
// polling a live draft (SLFF suggests about every 15s) and has every pick made
// so far; the full draft only needs reading once for team names and scores.

const SLFF_BASE = "https://slff.brennanbibic.com/api";
const USER_AGENT = "XOSOS-scouting-board";

// Our fantasy team, used until someone picks a different one on the board.
const DEFAULT_OUR_TEAM_NAME = "instant regret";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

// What stopped a check, so the board can label it:
//   rate-limited  SLFF answered 429 (too many requests on our key)
//   our-limit     our own site-wide per-minute cap (kept under SLFF's)
//   no-key        SLFF_API_KEY isn't set, so we don't call
//   auth          SLFF refused our key (401 invalid, 403 turned off)
//   server        SLFF answered 5xx
//   unreachable   no answer (timeout / network)
//   bad-response  an answer we can't use (other 4xx, unexpected shape)
//   off           the site-wide switch is off
export type SlffErrorKind =
  | "rate-limited"
  | "our-limit"
  | "no-key"
  | "auth"
  | "server"
  | "unreachable"
  | "bad-response"
  | "off";

export class SlffError extends Error {
  readonly kind: SlffErrorKind;
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryAfterMs: number,
    kind?: SlffErrorKind,
  ) {
    super(message);
    this.kind =
      kind ??
      (status === 429
        ? "rate-limited"
        : status != null && status >= 500
          ? "server"
          : status == null
            ? "unreachable"
            : "bad-response");
  }
}

function msToNextMinute(now = Date.now()) {
  return MIN - (now % MIN);
}

// ---- Site-wide switch + call counter ----

const CONTROL_KEY = "global";

export async function getSlffControl(db: typeof Db) {
  const c = await db.slffControl.findUnique({ where: { key: CONTROL_KEY } });
  const today = easternDate(new Date());
  return {
    enabled: c?.enabled ?? true,
    callsToday: c?.callDay === today ? c.callsToday : 0,
    callsTotal: c?.callsTotal ?? 0,
    updatedBy: c?.updatedBy ?? null,
    updatedAt: c?.updatedAt ?? null,
  };
}

export async function setSlffEnabled(db: typeof Db, enabled: boolean, updatedBy: string) {
  await db.slffControl.upsert({
    where: { key: CONTROL_KEY },
    create: { key: CONTROL_KEY, enabled, updatedBy },
    update: { enabled, updatedBy },
  });
  return getSlffControl(db);
}

async function countCall(db: typeof Db) {
  const today = easternDate(new Date());
  const c = await db.slffControl.findUnique({ where: { key: CONTROL_KEY } });
  if (!c) {
    await db.slffControl.create({
      data: { key: CONTROL_KEY, callDay: today, callsToday: 1, callsTotal: 1 },
    });
    return;
  }
  await db.slffControl.update({
    where: { key: CONTROL_KEY },
    data:
      c.callDay === today
        ? { callsToday: { increment: 1 }, callsTotal: { increment: 1 } }
        : { callDay: today, callsToday: 1, callsTotal: { increment: 1 } },
  });
}

// SLFF allows 20 requests a minute per key. We take at most CALLS_PER_MIN in
// any one clock minute, site-wide: even if SLFF counts a sliding minute, two
// back-to-back clock minutes add up to at most 2 x 9 = 18. Leaves room for a
// Refresh during a live draft (each draft polls about once a pick timer).
export const CALLS_PER_MIN = 9;

// Reserve one call in this clock minute's budget, shared by every server via
// one atomic update. Returns 0 when reserved, else ms until the next minute.
async function reserveMinuteCall(db: typeof Db, now = Date.now()): Promise<number> {
  const minute = Math.floor(now / MIN);
  const same = await db.slffControl.updateMany({
    where: { key: CONTROL_KEY, minuteAt: minute, minuteCalls: { lt: CALLS_PER_MIN } },
    data: { minuteCalls: { increment: 1 } },
  });
  if (same.count) return 0;
  const fresh = await db.slffControl.updateMany({
    where: { key: CONTROL_KEY, NOT: { minuteAt: minute } },
    data: { minuteAt: minute, minuteCalls: 1 },
  });
  if (fresh.count) return 0;
  const c = await db.slffControl.findUnique({ where: { key: CONTROL_KEY } });
  // Full for this minute. Anything else (no control doc yet) lets the call
  // through rather than blocking SLFF for good.
  if (c?.minuteAt === minute && (c.minuteCalls ?? 0) >= CALLS_PER_MIN) return msToNextMinute(now) + SEC;
  return 0;
}

// Every SLFF request goes through here: it honours the site-wide switch, the
// per-minute budget and the API key, and counts the call (failed ones too;
// they still reach SLFF).
async function slffGet(db: typeof Db, path: string): Promise<unknown> {
  const control = await db.slffControl.findUnique({ where: { key: CONTROL_KEY } });
  if (control && !control.enabled) {
    throw new SlffError("SLFF calls are turned off", null, 0, "off");
  }
  const key = env.SLFF_API_KEY;
  if (!key) {
    throw new SlffError("No SLFF API key: set SLFF_API_KEY on the server", null, 10 * MIN, "no-key");
  }
  const wait = await reserveMinuteCall(db);
  if (wait > 0) {
    throw new SlffError(
      `Our cap of ${CALLS_PER_MIN} SLFF calls a minute is used up (SLFF allows 20 per key)`,
      null,
      wait,
      "our-limit",
    );
  }
  await countCall(db);
  let res: Response;
  try {
    res = await fetch(`${SLFF_BASE}${path}`, {
      headers: { accept: "application/json", "user-agent": USER_AGENT, "x-api-key": key },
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
  if (res.status === 401 || res.status === 403) {
    throw new SlffError(
      res.status === 401
        ? "SLFF says our API key is missing or invalid (401)"
        : "SLFF says our API key has been turned off (403)",
      res.status,
      10 * MIN,
      "auth",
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
    round_lengths: z.array(z.number()).nullish(),
    round_counts: z.array(z.number()).nullish(),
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

// ---- Draft-night schedule (Google sheet) ----

// The league's draft-night sheet: which drafts run on which nights, three time
// slots a night (8:00 / 8:30 / 9:00 PM Eastern). Cells read "Michigan 3" (day
// 3 of Michigan) or "Peachtree" (a one-night draft); holiday rows have no
// draft, so a draft's nights aren't assumed to be consecutive. It's Google,
// not SLFF, so reading it costs no SLFF calls. The daily sync re-reads it.
const SCHEDULE_CSV_URL =
  "https://docs.google.com/spreadsheets/d/1XZ0GNyCfer7sDy3pMWvhdpDqlytI88S72g9gsvD_xcM/export?format=csv&gid=886746699";
const SCHEDULE_CACHE_KEY = "draft-schedule";
// The same sheet's "Draft Orders" tab: each region's round-1 pick order.
// Every region has the same drafters, so it's also the season's drafter list.
const ORDERS_CSV_URL =
  "https://docs.google.com/spreadsheets/d/1XZ0GNyCfer7sDy3pMWvhdpDqlytI88S72g9gsvD_xcM/export?format=csv&gid=1134086791";
const ORDERS_CACHE_KEY = "draft-orders";

export type ScheduleEntry = {
  date: string; // YYYY-MM-DD (Eastern)
  clock: string; // HH:MM Eastern, from the column header
  label: string; // "Michigan 3"
  base: string; // "Michigan"
  day: number; // 3
};

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// "Dec 14, 2026" → "2026-12-14"
function sheetDate(s: string): string | null {
  const m = /^([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),\s*(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const mo = MONTHS.indexOf(m[1]!.toLowerCase());
  if (mo < 0) return null;
  return `${m[3]}-${String(mo + 1).padStart(2, "0")}-${m[2]!.padStart(2, "0")}`;
}

// "Draft 2 (8:30 PM)" → "20:30"
function headerClock(h: string): string | null {
  const m = /(\d{1,2}):(\d{2})\s*([AP])M/i.exec(h);
  if (!m) return null;
  let hr = Number(m[1]) % 12;
  if (m[3]!.toUpperCase() === "P") hr += 12;
  return `${String(hr).padStart(2, "0")}:${m[2]}`;
}

export function parseScheduleCsv(text: string): ScheduleEntry[] {
  const [head, ...rows] = parseCsv(text);
  if (!head) return [];
  const slots = head
    .map((h, i) => ({ i, clock: /draft/i.test(h) ? headerClock(h) : null }))
    .filter((s): s is { i: number; clock: string } => s.clock != null);
  const out: ScheduleEntry[] = [];
  for (const r of rows) {
    const date = sheetDate(r[0] ?? "");
    if (!date) continue;
    for (const s of slots) {
      const label = (r[s.i] ?? "").trim();
      if (!label) continue;
      const m = /^(.*?)(?:\s+(\d{1,2}))?$/.exec(label)!;
      out.push({ date, clock: s.clock, label, base: m[1]!.trim(), day: m[2] ? Number(m[2]) : 1 });
    }
  }
  return out;
}

async function fetchSchedule(): Promise<ScheduleEntry[]> {
  const res = await fetch(SCHEDULE_CSV_URL, {
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(10 * SEC),
  });
  if (!res.ok) throw new Error(`Draft schedule sheet returned ${res.status}`);
  const entries = parseScheduleCsv(await res.text());
  if (!entries.length) throw new Error("Draft schedule sheet has no draft rows (layout changed?)");
  return entries;
}

// Every drafter named in the Draft Orders tab, in first-seen order.
export function parseOrdersCsv(text: string): string[] {
  const [head, ...rows] = parseCsv(text);
  if (!head || !/pick/i.test(head[0] ?? "")) return [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!/^\d+$/.test((r[0] ?? "").trim())) continue;
    for (const cell of r.slice(1)) {
      const short = cell.trim();
      if (short) seen.add(short);
    }
  }
  return [...seen];
}

async function fetchOrders(): Promise<string[]> {
  const res = await fetch(ORDERS_CSV_URL, {
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(10 * SEC),
  });
  if (!res.ok) throw new Error(`Draft orders sheet returned ${res.status}`);
  const drafters = parseOrdersCsv(await res.text());
  if (!drafters.length) throw new Error("Draft orders sheet has no drafters (layout changed?)");
  return drafters;
}

/** Daily sync: re-read the draft-night sheet so edits are picked up. */
export async function refreshDraftSchedule(db: typeof Db) {
  const entries = await fetchSchedule();
  const body = entries as unknown as Prisma.InputJsonValue;
  await db.slffCache.upsert({
    where: { key: SCHEDULE_CACHE_KEY },
    create: { key: SCHEDULE_CACHE_KEY, body, fetchedAt: new Date() },
    update: { body, fetchedAt: new Date() },
  });
  // The drafter list from the same sheet. Its own failure doesn't fail the
  // schedule refresh.
  let drafters: number | string = 0;
  try {
    const list = await fetchOrders();
    const json = list as Prisma.InputJsonValue;
    await db.slffCache.upsert({
      where: { key: ORDERS_CACHE_KEY },
      create: { key: ORDERS_CACHE_KEY, body: json, fetchedAt: new Date() },
      update: { body: json, fetchedAt: new Date() },
    });
    drafters = list.length;
  } catch (e) {
    drafters = e instanceof Error ? e.message : String(e);
  }
  return { entries: entries.length, drafters };
}

/**
 * The season's drafters from the sheet's Draft Orders tab, or null when the
 * sheet can't be read or is for a different season. The sheet covers one
 * season: the one its draft nights are for (December nights draft the next
 * year's season).
 */
export async function sheetDrafters(db: typeof Db, year: number): Promise<string[] | null> {
  const [schedule, drafters] = await Promise.all([
    draftSchedule(db),
    cached(db, ORDERS_CACHE_KEY, 36 * HOUR, fetchOrders).catch(() => null),
  ]);
  if (!drafters?.length) return null;
  const last = schedule.map((e) => e.date).sort().at(-1);
  if (!last) return null;
  const y = Number(last.slice(0, 4));
  const season = Number(last.slice(5, 7)) >= 7 ? y + 1 : y;
  return season === year ? drafters : null;
}

async function draftSchedule(db: typeof Db): Promise<ScheduleEntry[]> {
  // Normally kept fresh by the daily sync; only read here if it never ran.
  try {
    return await cached(db, SCHEDULE_CACHE_KEY, 36 * HOUR, fetchSchedule);
  } catch {
    return [];
  }
}

function scheduleMatches(base: string, draftName: string): boolean {
  const names = new Set([draftName, ...draftName.split("+")].map(normName).filter(Boolean));
  return [base, ...base.split("/")].map(normName).some((b) => b && names.has(b));
}

const easternClockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Toronto",
  hourCycle: "h23",
  hour: "2-digit",
  minute: "2-digit",
});
const easternDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const easternClock = (d: Date) => easternClockFmt.format(d); // "20:00"
const easternDate = (d: Date) => easternDateFmt.format(d); // "2026-12-14"

// When each of this draft's nights starts (UTC ms), in order. Every night
// starts at night 1's clock time; the dates come from the sheet.
// FRC seasons draft over the winter: Dec 2026 and Jan 2027 are both 2027.
const seasonOf = (date: string) => Number(date.slice(0, 4)) + (Number(date.slice(5, 7)) >= 7 ? 1 : 0);

function draftDayStarts(doc: SlffDraft, schedule: ScheduleEntry[]) {
  const mine = doc.name
    ? schedule.filter(
        (e) =>
          (doc.season == null || seasonOf(e.date) === doc.season) &&
          scheduleMatches(e.base, doc.name!),
      )
    : [];
  const clock = doc.startTime ? easternClock(doc.startTime) : null;
  const starts = mine
    .map((e) => easternToUtc(`${e.date}T${clock ?? e.clock}:00.000Z`)?.getTime())
    .filter((t): t is number => t != null);
  if (!starts.length && doc.startTime) starts.push(doc.startTime.getTime());
  return { starts: [...new Set(starts)].sort((a, b) => a - b), fromSheet: mine.length > 0 };
}

// ---- Pick timer and draft nights ----

// round_counts looks like rounds per draft night ([3,3] = two nights of 3)
// and round_lengths like the per-round pick timer in minutes ([2,2,2]). The
// docs don't say; until the live 2027 drafts confirm it, the current pick's
// deadline_utc is the trusted source and these are only for looking ahead.
// Without them, assume 3 rounds a night and a 1-minute timer (the shortest
// SLFF uses), which errs towards checking early rather than late.
function nightOfRound(doc: SlffDraft, round: number) {
  const counts = doc.roundCounts.length ? doc.roundCounts : null;
  let first = 0;
  for (let night = 0; ; night++) {
    const len = counts ? (counts[night] ?? counts[counts.length - 1]!) : 3;
    if (len <= 0) return { night, first, last: first }; // malformed; don't loop
    if (round < first + len) return { night, first, last: first + len - 1 };
    first += len;
  }
}

function pickTimer(doc: SlffDraft, pickNo: number, n: number) {
  const round = Math.floor((pickNo - 1) / n);
  const { first } = nightOfRound(doc, round);
  const lens = doc.roundLengths;
  const mins = lens[round - first] ?? lens[lens.length - 1];
  return mins && mins > 0
    ? { ms: mins * MIN, source: "round_lengths" as const }
    : { ms: MIN, source: "default" as const };
}

// ---- When to check SLFF next ----
//
// One check after every pick, batched. SLFF can't tell us when a pick is
// made, so each check is planned for when the current pick's timer runs out:
// by then that pick is certainly done. Every /draft-status call returns all
// picks so far, so if people picked early, that one check marks all of them
// and the next one waits for the new current pick's timer. That makes at most
// one call per pick, and fewer when picks are fast. Calls are shared: one
// snapshot on our server serves every open board.
//   - first look: the full draft, once
//   - each draft night: one check just after it starts
//   - in progress: one check when the current pick's timer runs out
//   - Closed / Finalized: never (Refresh still works)
// A plan only fires while someone has the board open.

const NIGHT_START_DELAY = 5 * SEC;
// SLFF caches an upcoming draft for a minute, so the check at a night's start
// can still say "Open". Until it says In Progress, look again once a minute
// (any sooner just gets the same cached answer) for the first few minutes of
// the night instead of waiting for the next night.
const START_RETRY = MIN;
const START_RETRY_WINDOW = 5 * MIN;
const MIN_AUTO_GAP = 15 * SEC;
// SLFF caches a live draft's status for 10s, so a check right after a pick's
// timer runs out can get an answer from before it ran out. Wait past that.
const PICK_CHECK_DELAY = 11 * SEC;
// If SLFF still shows the expired timer, look again this soon (SLFF suggests
// polling draft-status about every 15s; no sooner than MIN_AUTO_GAP anyway)...
const STALE_RETRY = 15 * SEC;
// ...but only for this long after that timer ran out. Past that the draft
// isn't moving (e.g. paused between nights), so wait for the next draft night
// or a Refresh instead of checking every 15s all day.
const STALE_WINDOW = 3 * MIN;
// Full-draft reads are the big ones; keep them to a few a minute so a burst of
// first looks can't use up the per-minute budget the live status checks need.
const FULL_READS_PER_MIN = 4;
const REUSE_WINDOW = 15 * SEC; // Refresh reuses a check this recent
const DAILY_CALL_CAP = 80; // hard stop for automatic checks, per draft per night

export type CheckPlan = { at: Date | null; reason: string };

function planEveryPick(doc: SlffDraft): CheckPlan | null {
  const cur = asCurrent(doc.current);
  if (!cur?.pickNumber || !cur.deadline) return null;
  const deadline = Date.parse(cur.deadline);
  if (!Number.isFinite(deadline)) return null;
  return {
    at: new Date(deadline + PICK_CHECK_DELAY),
    reason: `When pick #${cur.pickNumber}'s timer runs out`,
  };
}

function planNextCheck(doc: SlffDraft, schedule: ScheduleEntry[]): CheckPlan {
  if (!doc.statusAt || !doc.detailAt) return { at: new Date(0), reason: "First look at this draft" };
  if (doc.status === "Closed" || doc.status === "Finalized") {
    return { at: null, reason: `Draft is ${doc.status.toLowerCase()}: no more checks (Refresh still works)` };
  }
  const last = doc.statusAt.getTime();
  const { starts } = draftDayStarts(doc, schedule);
  const i = starts.findIndex((s) => s + NIGHT_START_DELAY > last);
  const night: CheckPlan | null =
    i >= 0 ? { at: new Date(starts[i]! + NIGHT_START_DELAY), reason: `Start of draft night ${i + 1}` } : null;
  let pick = doc.status === "In Progress" ? planEveryPick(doc) : null;
  if (pick?.at && pick.at.getTime() <= last) {
    // The last check had already passed this timer: SLFF was behind. Look
    // again in 15s, but give up after a few minutes of no movement.
    pick =
      last - pick.at.getTime() < STALE_WINDOW
        ? { at: new Date(last + STALE_RETRY), reason: `${pick.reason} (SLFF was behind; retrying)` }
        : null;
  }
  const begun = [...starts].reverse().find((s) => s <= last);
  const notStarted: CheckPlan | null =
    doc.status !== "In Progress" && begun != null && last - begun < START_RETRY_WINDOW
      ? { at: new Date(last + START_RETRY), reason: "Night has started but SLFF doesn't show it yet" }
      : null;

  const plan = [pick, night, notStarted]
    .filter((p): p is { at: Date; reason: string } => p?.at != null)
    .sort((a, b) => a.at.getTime() - b.at.getTime())[0];
  if (!plan) return { at: null, reason: "Nothing happening: no checks until the next draft night (Refresh still works)" };
  if (plan.at.getTime() < last + MIN_AUTO_GAP) return { at: new Date(last + MIN_AUTO_GAP), reason: plan.reason };
  return plan;
}

function callsToday(doc: SlffDraft, now = new Date()) {
  return doc.callDay === easternDate(now) ? doc.callCount : 0;
}

// ---- Snapshot refresh ----

// How long until another full-draft read fits in our per-minute budget (0 =
// now). Counted from the drafts' detailAt stamps, shared by every server.
async function fullReadWait(db: typeof Db, now: Date) {
  const recent = await db.slffDraft.findMany({
    where: { detailAt: { gte: new Date(now.getTime() - MIN) } },
    select: { detailAt: true },
    orderBy: { detailAt: "desc" },
    take: FULL_READS_PER_MIN,
  });
  if (recent.length < FULL_READS_PER_MIN) return 0;
  const oldest = recent[recent.length - 1]!.detailAt!.getTime();
  return Math.max(SEC, oldest + MIN - now.getTime() + SEC);
}

async function refreshDraft(
  db: typeof Db,
  doc: SlffDraft,
  opts: { status: boolean; detail: boolean },
  now: Date,
): Promise<SlffDraft> {
  const data: Prisma.SlffDraftUpdateInput = { leaseUntil: new Date(0) };
  let failure: SlffError | null = null;
  let wantDetail = opts.detail;
  let calls = 0;

  if (opts.status) {
    try {
      calls++;
      const s = statusSchema.parse(await slffGet(db, `/draft-status/${doc.draftId}`));
      const pool = new Set(asPool(doc.pool).map((p) => p.n));
      // SLFF's advice: read the full draft once, then only /draft-status. We
      // read it again only when the draft starts (teams and order are final
      // then) or a pick names a team we've never seen.
      if (s.status === "In Progress" && doc.status !== "In Progress") wantDetail = true;
      if (pool.size && s.picks.some((p) => !pool.has(p.pick_id))) wantDetail = true;
      const next = toCurrent(s.current);
      Object.assign(data, {
        status: s.status,
        picksMade: s.picks_made ?? s.picks.length,
        picksTotal: s.picks_total ?? null,
        current: next, // MongoDB takes a plain null for Json?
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
      // Learn the pick timer: when the clock moved on by exactly one pick, the
      // gap between the two deadlines is at most one timer (exactly one when
      // the earlier pick ran out). The largest gap seen approaches the timer.
      const prev = asCurrent(doc.current);
      if (prev?.deadline && next?.deadline && prev.pickNumber != null && next.pickNumber === prev.pickNumber + 1) {
        const gap = Date.parse(next.deadline) - Date.parse(prev.deadline);
        if (gap > 0 && gap < 30 * MIN && gap > (doc.timerSeenMs ?? 0)) data.timerSeenMs = gap;
      }
    } catch (e) {
      failure = toSlffError(e);
    }
  }

  if (wantDetail && !failure) {
    const wait = await fullReadWait(db, now);
    if (wait > 0) {
      // Over our full-draft share of the per-minute budget. A first look waits
      // for a slot; a later re-read is skipped and happens on a later check.
      wantDetail = false;
      if (!opts.status) {
        failure = new SlffError(
          `Our cap of ${FULL_READS_PER_MIN} full-draft reads a minute is used up`,
          null,
          wait,
          "our-limit",
        );
      }
    }
  }
  if (wantDetail && !failure) {
    try {
      calls++;
      const d = detailSchema.parse(await slffGet(db, `/drafts/${doc.draftId}`));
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
        roundLengths: d.draft.round_lengths ?? [],
        roundCounts: d.draft.round_counts ?? [],
        teams,
        pool: d.draftPicks.map((p) => ({ n: p.pick_id, score: p.score ?? null })) satisfies SlffPoolEntry[],
        detailAt: now,
      });
      // First look (no status call): the full draft has the status, who's on
      // the clock and every pick, just without pick numbers, so number them
      // from the snake order.
      if (!opts.status) {
        const ordered = bySlot(teams);
        const idx = new Map(ordered.map((t, i) => [t.teamId, i]));
        const n = ordered.length;
        const picks: SlffPick[] = d.draftPicks
          .filter((p) => p.assigned_team_id != null)
          .map((p) => {
            const i = idx.get(p.assigned_team_id!);
            const r = p.assigned_team_slot ?? null;
            const no = i == null || r == null ? null : r * n + (r % 2 === 0 ? i : n - 1 - i) + 1;
            return { no, n: p.pick_id, teamId: p.assigned_team_id!, round: r };
          })
          .sort((a, b) => (a.no ?? 1e9) - (b.no ?? 1e9));
        Object.assign(data, {
          status: d.status ?? null,
          current: toCurrent(d.current),
          picks,
          picksMade: picks.length,
          picksTotal: n * (d.draft.round_counts ?? []).reduce((a, b) => a + b, 0) || null,
          statusAt: now,
        });
      }
    } catch (e) {
      failure = toSlffError(e);
    }
  }

  const today = easternDate(now);
  Object.assign(data, {
    callDay: today,
    callCount: (doc.callDay === today ? doc.callCount : 0) + calls,
  });
  if (failure) {
    Object.assign(data, {
      lastError: failure.message,
      lastErrorKind: failure.kind,
      lastErrorAt: now,
      errorStreak: { increment: 1 },
      backoffUntil: new Date(now.getTime() + failure.retryAfterMs),
    });
  } else {
    Object.assign(data, { lastError: null, lastErrorKind: null, errorStreak: 0, backoffUntil: null });
  }
  return db.slffDraft.update({ where: { draftId: doc.draftId }, data });
}

function toSlffError(e: unknown): SlffError {
  if (e instanceof SlffError) return e;
  if (e instanceof z.ZodError) {
    return new SlffError("SLFF returned data in an unexpected shape", null, 5 * MIN, "bad-response");
  }
  return new SlffError(e instanceof Error ? e.message : String(e), null, 30 * SEC);
}

// ---- Public API ----

export type DraftView = Awaited<ReturnType<typeof getDraftState>>;

/**
 * Current snapshot of a draft. Calls SLFF only when the plan above says a
 * check is due, or for `force` (the Refresh button): exactly one check per
 * press, reusing any check from the last 15s. Concurrent callers don't stack
 * up: one takes a short lease and checks, the rest get the current snapshot.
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
  const [schedule, control] = await Promise.all([draftSchedule(db), getSlffControl(db)]);
  const firstLook = !doc.detailAt || !doc.statusAt;
  const sinceLast = doc.statusAt ? now.getTime() - doc.statusAt.getTime() : Infinity;
  const plan = planNextCheck(doc, schedule);
  const due = opts.force
    ? sinceLast >= REUSE_WINDOW
    : plan.at != null && plan.at <= now && callsToday(doc, now) < DAILY_CALL_CAP;
  const backedOff = !!doc.backoffUntil && doc.backoffUntil > now;

  let refreshed = false;
  if (due && !backedOff && control.enabled) {
    const lease = await db.slffDraft.updateMany({
      where: { draftId, leaseUntil: { lt: now } },
      data: { leaseUntil: new Date(now.getTime() + 15 * SEC) },
    });
    // >= 1, not === 1: until `prisma db push` creates the unique index, two
    // first-ever visits at once can leave a duplicate doc, and that mustn't
    // stop the draft from refreshing.
    if (lease.count >= 1) {
      try {
        doc = await refreshDraft(db, doc, { status: !firstLook, detail: firstLook }, now);
        refreshed = true;
      } catch (e) {
        await db.slffDraft
          .update({ where: { draftId }, data: { leaseUntil: new Date(0) } })
          .catch(() => undefined);
        throw e;
      }
    }
  }
  return toView(doc, opts.ourTeamId ?? null, schedule, refreshed, control.enabled);
}

/**
 * A saved draft's rosters for the season review: drafters by slot, which one
 * is us, each pick's FRC team, and SLFF's own points per FRC team (pool
 * scores: 0 until teams play, then SLFF's official totals).
 */
export function draftRosters(
  doc: Pick<SlffDraft, "teams" | "picks" | "pool">,
  savedOurTeamId: number | null,
) {
  const teams = bySlot(asTeams(doc.teams));
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : null);
  const slffPoints = new Map<number, number>();
  for (const p of asPool(doc.pool)) {
    const n = num(p.n);
    if (n != null && p.score != null) slffPoints.set(n, p.score);
  }
  return {
    teams,
    ourTeamId: resolveOurTeam(teams, savedOurTeamId),
    picks: asPicks(doc.picks).flatMap((p) => {
      const n = num(p.n);
      return n == null ? [] : [{ number: n, teamId: p.teamId }];
    }),
    slffPoints,
  };
}

function resolveOurTeam(teams: SlffTeam[], saved: number | null) {
  if (saved != null && teams.some((t) => t.teamId === saved)) return saved;
  return teams.find((t) => t.name.trim().toLowerCase() === DEFAULT_OUR_TEAM_NAME)?.teamId ?? null;
}

function toView(
  doc: SlffDraft,
  savedOurTeamId: number | null,
  schedule: ScheduleEntry[],
  refreshed: boolean,
  enabled: boolean,
) {
  const teams = bySlot(asTeams(doc.teams));
  const picks = asPicks(doc.picks);
  const current = asCurrent(doc.current);
  const ourTeamId = resolveOurTeam(teams, savedOurTeamId);
  const ourNext = ourNextPick(teams, picks, current, doc.picksTotal, doc.status, ourTeamId);
  let plan = planNextCheck(doc, schedule);
  if (!enabled) {
    plan = { at: null, reason: "SLFF calls are turned off for the site" };
  } else if (plan.at && doc.backoffUntil && doc.backoffUntil > plan.at) {
    plan = { at: doc.backoffUntil, reason: `${plan.reason} (waiting out an SLFF error)` };
  } else if (plan.at && callsToday(doc) >= DAILY_CALL_CAP) {
    plan = { at: null, reason: `Hit tonight's cap of ${DAILY_CALL_CAP} SLFF checks: use Refresh` };
  }
  const nights = draftDayStarts(doc, schedule);
  const timerPick = current?.pickNumber ?? (doc.picksMade ?? 0) + 1;
  const timer = teams.length ? pickTimer(doc, timerPick, teams.length) : null;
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
    nights: { starts: nights.starts.map((t) => new Date(t)), fromSheet: nights.fromSheet },
    pickTimer: timer && {
      ms: timer.ms,
      source: timer.source,
      seenMs: doc.timerSeenMs,
      roundLengths: doc.roundLengths,
      roundCounts: doc.roundCounts,
    },
    sync: {
      checkedAt: doc.statusAt,
      detailAt: doc.detailAt,
      plan,
      enabled,
      refreshed,
      callsToday: callsToday(doc),
      callCap: DAILY_CALL_CAP,
      lastError: doc.lastError,
      lastErrorKind: doc.lastErrorKind as SlffErrorKind | null,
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
    leaguesSchema.parse(await slffGet(db, "/leagues")).leagues,
  );
  const mine = leagues.filter((l) => l.short_name === "SLFF" && l.season === year);
  mine.sort((a, b) => Number(b.is_active ?? false) - Number(a.is_active ?? false) || b.id - a.id);
  return mine[0]?.id ?? null;
}

export async function draftsForSeason(db: typeof Db, year: number) {
  const leagueId = await leagueForSeason(db, year);
  if (leagueId == null) return { leagueId: null, drafts: [] as SeasonDraft[] };
  // An SLFF call, only made when someone opens a board. Until the season's
  // drafts exist, look hourly so they show up soon after SLFF creates them;
  // after that the list barely changes, so every 12 hours.
  const key = `league:${leagueId}:drafts`;
  const prev = await db.slffCache.findUnique({ where: { key }, select: { body: true } });
  const ttl = Array.isArray(prev?.body) && prev.body.length > 0 ? 12 * HOUR : HOUR;
  const drafts = await cached(db, key, ttl, async () =>
    leagueDraftsSchema.parse(await slffGet(db, `/leagues/${leagueId}/drafts`)).drafts.map(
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
