import { type db as Db } from "~/server/db";
import { DATA_STAMP_PATH } from "~/server/lib/data-stamp";

// Per-instance cache for the heavy read-only board queries (district, event
// and top-100 boards, schedule, award banners, search lists). Their data only
// changes when something writes it, so a result is reused until then:
//
//   - Every write the app makes to board data stamps "data changed" (see
//     ~/server/lib/data-stamp; sync steps stamp once when each step ends).
//     The data version is that stamp plus the newest SyncLog finish time,
//     read on every cached request (requests arriving together share one
//     read), so every instance recomputes right after any change.
//   - MAX_AGE is a backstop for changes made outside the app (edits in Atlas,
//     scripts with their own database client).
//
// Concurrent requests for the same key share one computation.

const MAX_AGE_MS = 60 * 1000;
// Board results are large (a 535-team board is ~2.4 MB of JSON), so keep only
// a handful per instance; the oldest is dropped first.
const MAX_ENTRIES = 16;

type Entry = { version: string; at: number; result: Promise<unknown> };
const entries = new Map<string, Entry>();

let versionInFlight: Promise<string> | null = null;

async function readVersion(db: typeof Db): Promise<string> {
  const [stamp, log] = await Promise.all([
    db.syncCursor.findUnique({ where: { path: DATA_STAMP_PATH }, select: { etag: true } }),
    db.syncLog.findFirst({ orderBy: { finishedAt: "desc" }, select: { finishedAt: true } }),
  ]);
  return `${stamp?.etag ?? "-"}:${log?.finishedAt.getTime() ?? 0}`;
}

export function dataVersion(db: typeof Db): Promise<string> {
  versionInFlight ??= readVersion(db).finally(() => {
    versionInFlight = null;
  });
  return versionInFlight;
}

/** Forget every cached result on this instance (after a write that changes them). */
export function dropCachedResults() {
  entries.clear();
}

/**
 * Return the cached result for `key` if it was computed for the current data
 * version, else run `compute` and cache it. Failed results aren't kept.
 */
export async function cachedResult<T extends { ok: boolean }>(
  db: typeof Db,
  key: string,
  compute: () => Promise<T>,
): Promise<T> {
  const version = await dataVersion(db);
  const hit = entries.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < MAX_AGE_MS) {
    return hit.result as Promise<T>;
  }

  const result = compute();
  const entry: Entry = { version, at: Date.now(), result };
  entries.set(key, entry);
  while (entries.size > MAX_ENTRIES) {
    let oldest: [string, Entry] | null = null;
    for (const e of entries) if (!oldest || e[1].at < oldest[1].at) oldest = e;
    if (!oldest) break;
    entries.delete(oldest[0]);
  }

  const drop = () => {
    if (entries.get(key) === entry) entries.delete(key);
  };
  result.then((r) => !r.ok && drop(), drop);
  return result;
}
