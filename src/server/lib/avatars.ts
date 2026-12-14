// Shared avatar rules for the board payloads and the /api/avatar proxy.
//
// Teams without a cached avatar used to make the board request /api/avatar for
// each of them on every page load (180 at once on the 2027 FIM board), and the
// proxy asked TBA up to 3 times before 404ing, uncached. That burst of
// function invocations is what pushed MongoDB toward its connection limit. Now
// the proxy records "TBA had nothing" (TeamAvatar.noneCheckedAt), and boards
// render the number tile for those teams without making any request.

/** How long a "TBA has no avatar" answer is trusted before asking again
 * (teams mostly upload avatars preseason, so a new one shows within a week). */
export const AVATAR_NONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type AvatarDoc = {
  teamNumber: number;
  avatars: { year: number; base64: string }[];
  noneCheckedAt: Date | null;
};

export function avatarKnownMissing(doc: AvatarDoc | null | undefined, now = Date.now()): boolean {
  return (
    !!doc &&
    doc.avatars.length === 0 &&
    !!doc.noneCheckedAt &&
    now - doc.noneCheckedAt.getTime() < AVATAR_NONE_TTL_MS
  );
}

/**
 * team -> base64 (that year's avatar, else the newest earlier one), or `false`
 * when TBA recently had no avatar at all. Teams not in the map are unknown:
 * the board asks /api/avatar, which looks them up once and remembers.
 */
export function avatarsFor(docs: AvatarDoc[], year: number): Map<number, string | false> {
  const now = Date.now();
  const out = new Map<number, string | false>();
  for (const row of docs) {
    if (avatarKnownMissing(row, now)) {
      out.set(row.teamNumber, false);
      continue;
    }
    const pick =
      row.avatars.find((a) => a.year === year) ??
      [...row.avatars].sort((a, b) => b.year - a.year).find((a) => a.year <= year);
    if (pick) out.set(row.teamNumber, pick.base64);
  }
  return out;
}

export function avatarFields(map: Map<number, string | false>, team: number) {
  const v = map.get(team);
  return { avatarB64: typeof v === "string" ? v : null, noAvatar: v === false };
}
