import { type db as Db } from "~/server/db";

// Per-instance cache for the heavy read-only board queries (district, event
// and top-100 boards, schedule, award banners, search lists). Their data only
// changes when the daily sync writes it or someone saves the prediction
// weights, so a result is reused until either of those happens:
//
//   - The "data version" is the newest SyncLog finish time (every sync phase
//     logs one) plus the weights' updatedAt: two tiny queries, re-read when
//     more than 2s old, so every instance sees a new sync or new weights
//     almost immediately.
//   - Saving weights also clears this instance's cache (dropCachedResults).
//   - MAX_AGE is a backstop for anything else that writes this data (avatar
//     marks, one-off backfill scripts).
//
// Concurrent requests for the same key share one computation.

const VERSION_CHECK_MS = 2 * 1000;
const MAX_AGE_MS = 30 * 60 * 1000;
// Board results are large (a 535-team board is ~2.4 MB of JSON), so keep only
// a handful per instance; the oldest is dropped first.
const MAX_ENTRIES = 16;

type Entry = { version: string; at: number; result: Promise<unknown> };
const entries = new Map<string, Entry>();

let versionMemo: { value: string; at: number } | null = null;
let versionInFlight: Promise<string> | null = null;

async function readVersion(db: typeof Db): Promise<string> {
  const [log, weights] = await Promise.all([
    db.syncLog.findFirst({ orderBy: { finishedAt: "desc" }, select: { finishedAt: true } }),
    db.scoreWeights.findUnique({ where: { key: "default" }, select: { updatedAt: true } }),
  ]);
  return `${log?.finishedAt.getTime() ?? 0}:${weights?.updatedAt.getTime() ?? 0}`;
}

export async function dataVersion(db: typeof Db): Promise<string> {
  if (versionMemo && Date.now() - versionMemo.at < VERSION_CHECK_MS) return versionMemo.value;
  versionInFlight ??= readVersion(db)
    .then((value) => {
      versionMemo = { value, at: Date.now() };
      return value;
    })
    .finally(() => {
      versionInFlight = null;
    });
  return versionInFlight;
}

/** Forget every cached result on this instance (after a write that changes them). */
export function dropCachedResults() {
  entries.clear();
  versionMemo = null;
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
