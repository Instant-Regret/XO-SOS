import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
} from "~/server/api/trpc";
import { type db as Db } from "~/server/db";
import {
  draftsForSeason,
  getDraftState,
  getSlffControl,
  matchDraft,
  setSlffEnabled,
  SlffError,
} from "~/server/lib/slff";

// Live link between a board and its draft on the SLFF draft site. Boards poll
// `state`; the server answers from the shared snapshot and only calls SLFF
// when its check plan says a check is due (see ~/server/lib/slff).

const yearInput = z.object({ year: z.number().int() });
const draftInput = z.object({ year: z.number().int(), draftId: z.number().int().positive() });

async function seasonDrafts(db: typeof Db, year: number) {
  try {
    return { ...(await draftsForSeason(db, year)), error: null as string | null };
  } catch (e) {
    return {
      leagueId: null,
      drafts: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// Only follow drafts that belong to the season's SLFF league, so the endpoint
// can't be used to make us fetch arbitrary drafts.
async function assertSeasonDraft(db: typeof Db, year: number, draftId: number) {
  const known = await db.slffDraft.findUnique({
    where: { draftId },
    select: { season: true },
  });
  if (known?.season === year) return;
  const { drafts } = await seasonDrafts(db, year);
  if (!drafts.some((d) => d.id === draftId)) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Draft ${draftId} isn't in the ${year} SLFF league`,
    });
  }
}

async function savedOurTeam(db: typeof Db, year: number) {
  const s = await db.slffSeason.findUnique({ where: { year }, select: { ourTeamId: true } });
  return s?.ourTeamId ?? null;
}

async function stateFor(db: typeof Db, year: number, draftId: number, force: boolean) {
  await assertSeasonDraft(db, year, draftId);
  try {
    return await getDraftState(db, draftId, { force, ourTeamId: await savedOurTeam(db, year) });
  } catch (e) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: e instanceof SlffError || e instanceof Error ? e.message : String(e),
    });
  }
}

const who = (u: { name?: string | null; email?: string | null; id: string }) =>
  u.name ?? u.email ?? u.id;

export const slffRouter = createTRPCRouter({
  // Site-wide switch for SLFF calls, plus how many we've made.
  control: publicProcedure.query(({ ctx }) => getSlffControl(ctx.db)),

  setEnabled: protectedProcedure
    .input(z.object({ enabled: z.boolean() }))
    .mutation(({ ctx, input }) => setSlffEnabled(ctx.db, input.enabled, who(ctx.session.user))),

  // The season's drafts, for the board's draft picker.
  drafts: publicProcedure
    .input(yearInput)
    .query(({ ctx, input }) => seasonDrafts(ctx.db, input.year)),

  // Which draft a board follows: the saved choice, else a unique name match
  // ("South" board ↔ "South 2027" draft).
  link: publicProcedure
    .input(
      z.object({
        scopeKey: z.string().min(1),
        year: z.number().int(),
        boardName: z.string(),
        abbr: z.string().nullish(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const saved = await ctx.db.slffLink.findUnique({
        where: { scopeKey: input.scopeKey },
        select: { draftId: true },
      });
      if (saved) {
        return {
          draftId: saved.draftId,
          source: saved.draftId == null ? ("off" as const) : ("saved" as const),
        };
      }
      const { drafts } = await seasonDrafts(ctx.db, input.year);
      const draftId = matchDraft(drafts, { name: input.boardName, abbr: input.abbr });
      return { draftId, source: draftId == null ? ("none" as const) : ("auto" as const) };
    }),

  setLink: protectedProcedure
    .input(
      z.object({
        scopeKey: z.string().min(1),
        year: z.number().int(),
        draftId: z.number().int().positive().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.draftId != null) await assertSeasonDraft(ctx.db, input.year, input.draftId);
      const updatedBy = who(ctx.session.user);
      return ctx.db.slffLink.upsert({
        where: { scopeKey: input.scopeKey },
        create: { scopeKey: input.scopeKey, year: input.year, draftId: input.draftId, updatedBy },
        update: { draftId: input.draftId, updatedBy },
      });
    }),

  // Polled by the board. Cheap: reads the shared snapshot, and calls SLFF
  // only when a planned check is due.
  state: publicProcedure
    .input(draftInput)
    .query(({ ctx, input }) => stateFor(ctx.db, input.year, input.draftId, false)),

  // The board's Refresh button: exactly one SLFF check, or the result of one
  // made in the last 15s (e.g. a teammate just pressed it).
  refresh: protectedProcedure
    .input(draftInput)
    .mutation(({ ctx, input }) => stateFor(ctx.db, input.year, input.draftId, true)),

  setOurTeam: protectedProcedure
    .input(z.object({ year: z.number().int(), teamId: z.number().int().nullable() }))
    .mutation(({ ctx, input }) =>
      ctx.db.slffSeason.upsert({
        where: { year: input.year },
        create: { year: input.year, ourTeamId: input.teamId, updatedBy: who(ctx.session.user) },
        update: { ourTeamId: input.teamId, updatedBy: who(ctx.session.user) },
      }),
    ),
});
