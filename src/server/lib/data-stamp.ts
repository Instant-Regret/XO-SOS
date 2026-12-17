import { AsyncLocalStorage } from "node:async_hooks";

import { dropCachedResults } from "~/server/api/result-cache";

// "Board data changed" stamp, so every server instance's result cache
// (~/server/api/result-cache) drops results as soon as any write lands.
//
// The db client (~/server/db) stamps after every write to a board-data model.
// Writes inside a sync step are batched instead: the sync stamps once when
// each step finishes (batchWrites), rather than doubling its thousands of
// writes. The stamp lives in SyncCursor under a path no TBA URL can have, so
// no new collection or index is needed.

export const DATA_STAMP_PATH = "cache:board-data";

/**
 * Models the cached board views read. A write to any of them stamps.
 * TeamAvatar is left out on purpose: /api/avatar writes it as avatars load
 * lazily, and stamping there would throw away every cached board each time.
 * At worst a cached board shows the previous avatar state (an older avatar,
 * or the number tile) until the next change or the 1-minute backstop.
 */
export const BOARD_MODELS = new Set([
  "Team",
  "TeamEpa",
  "Award",
  "TeamScore",
  "TeamEventResult",
  "Event",
  "EventTeam",
  "DistrictTeam",
  "District",
  "RegionGroup",
  "ScoreWeights",
  "ProjectionSnapshot",
]);

export const WRITE_OPERATIONS = new Set([
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
]);

const batch = new AsyncLocalStorage<true>();

/** Run `fn` with per-write stamps off; stamp once when it's done. */
export async function batchWrites<T>(client: StampClient, fn: () => Promise<T>): Promise<T> {
  try {
    return await batch.run(true, fn);
  } finally {
    await stampDataChanged(client);
  }
}

export const inWriteBatch = () => batch.getStore() === true;

type StampClient = {
  syncCursor: {
    upsert(args: {
      where: { path: string };
      create: { path: string; etag: string };
      update: { etag: string };
    }): Promise<unknown>;
  };
};

// A write that lands while a stamp is already being written joins it: that
// stamp finishes after the write, so any reader that sees it also sees the
// write. Only a write with no stamp in flight starts a new one.
let inFlight: Promise<void> | null = null;
let seq = 0;

export function stampDataChanged(client: StampClient): Promise<void> {
  dropCachedResults();
  inFlight ??= (async () => {
    const etag = `${Date.now()}-${process.pid}-${++seq}`;
    await client.syncCursor.upsert({
      where: { path: DATA_STAMP_PATH },
      create: { path: DATA_STAMP_PATH, etag },
      update: { etag },
    });
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}
