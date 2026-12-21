import { createEnv } from "@t3-oss/env-nextjs";
import { z } from "zod";

export const env = createEnv({
  /**
   * Specify your server-side environment variables schema here. This way you can ensure the app
   * isn't built with invalid env vars.
   */
  server: {
    AUTH_SECRET:
      process.env.NODE_ENV === "production"
        ? z.string()
        : z.string().optional(),
    AUTH_DISCORD_ID: z.string(),
    AUTH_DISCORD_SECRET: z.string(),
    DATABASE_URL: z.string().url(),
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    TBA_AUTH_KEY: z.string().min(1),
    CRON_SECRET: z.string().min(1),
    SYNC_YEAR: z.coerce.number().int().optional(),
    // SLFF API key (made on SLFF's API keys page). Server only: never expose it
    // to the browser. Unset = no SLFF calls (boards say "No SLFF API key").
    SLFF_API_KEY: z.string().min(1).optional(),
    // Comma-separated Discord user IDs allowed to sign in. Empty/unset = open
    // to anyone with a Discord account.
    AUTH_ALLOWED_DISCORD_IDS: z.string().optional(),
  },

  /**
   * Specify your client-side environment variables schema here. This way you can ensure the app
   * isn't built with invalid env vars. To expose them to the client, prefix them with
   * `NEXT_PUBLIC_`.
   */
  client: {
    // NEXT_PUBLIC_CLIENTVAR: z.string(),
  },

  /**
   * You can't destruct `process.env` as a regular object in the Next.js edge runtimes (e.g.
   * middlewares) or client-side so we need to destruct manually.
   */
  runtimeEnv: {
    AUTH_SECRET: process.env.AUTH_SECRET,
    AUTH_DISCORD_ID: process.env.AUTH_DISCORD_ID,
    AUTH_DISCORD_SECRET: process.env.AUTH_DISCORD_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    NODE_ENV: process.env.NODE_ENV,
    TBA_AUTH_KEY: process.env.TBA_AUTH_KEY,
    CRON_SECRET: process.env.CRON_SECRET,
    SYNC_YEAR: process.env.SYNC_YEAR,
    SLFF_API_KEY: process.env.SLFF_API_KEY,
    AUTH_ALLOWED_DISCORD_IDS: process.env.AUTH_ALLOWED_DISCORD_IDS,
  },
  /**
   * Run `build` or `dev` with `SKIP_ENV_VALIDATION` to skip env validation. This is especially
   * useful for Docker builds.
   */
  skipValidation: !!process.env.SKIP_ENV_VALIDATION,
  /**
   * Makes it so that empty strings are treated as undefined. `SOME_VAR: z.string()` and
   * `SOME_VAR=''` will throw an error.
   */
  emptyStringAsUndefined: true,
});
