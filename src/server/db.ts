import { env } from "~/env";
import { PrismaClient } from "../../generated/prisma";

// Keep MongoDB connections low. Every Vercel function instance gets its own
// client, and each client holds a pool per node plus monitoring connections to
// all 3 nodes. The driver default (maxPoolSize=100) blew past Atlas's 500-per-
// node limit, and even 10 per instance added up when a pick deadline made many
// tabs hit the server at once. Board requests run a handful of queries, and the
// sync's concurrency just queues on the pool, so 5 is plenty. maxIdleTimeMS
// lets an instance drop connections it hasn't used for a minute instead of
// holding them until Vercel retires it.
const POOL_OPTIONS: Record<string, string> = {
  maxPoolSize: "5",
  maxIdleTimeMS: "60000",
};

function withPoolOptions(url: string): string {
  const extra = Object.entries(POOL_OPTIONS)
    // respect anything set explicitly in DATABASE_URL
    .filter(([k]) => !new RegExp(`[?&]${k}=`, "i").test(url))
    .map(([k, v]) => `${k}=${v}`);
  if (!extra.length) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${extra.join("&")}`;
}

const createPrismaClient = () =>
  new PrismaClient({
    datasources: { db: { url: withPoolOptions(env.DATABASE_URL) } },
    log:
      env.NODE_ENV === "development" ? ["query", "error", "warn"] : ["error"],
  });

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createPrismaClient> | undefined;
};

export const db = globalForPrisma.prisma ?? createPrismaClient();

if (env.NODE_ENV !== "production") globalForPrisma.prisma = db;
