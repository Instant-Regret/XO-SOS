"use client";

import { useEffect, useMemo, useState } from "react";

import { api, type RouterOutputs } from "~/trpc/react";

import type { PickStatus } from "./data";
import type { TeamView } from "./types";

// Live link between a board and its draft on the SLFF draft site.
//
// The board polls our server, never SLFF. The server answers from one shared
// snapshot and only calls SLFF when its check plan says so: each night's
// start, then once when each pick's timer runs out. Each check returns every
// pick so far, so early picks are batched into the next check. Between checks
// the board can be up to one pick timer behind; Refresh does exactly one
// check (or reuses one from the last 15s). SLFF is only called while someone
// has the board open.

export type SlffState = RouterOutputs["slff"]["state"];

export type SlffPick = { status: PickStatus; by: string; title: string };

const MIN_POLL = 5_000;
const MAX_POLL = 10 * 60_000;
// Spread out the requests made when a planned check comes due. Without this,
// every open tab asks the server 1s after the same pick deadline, and that
// burst makes Vercel start many function instances at once, each opening its
// own MongoDB connections. Only one request calls SLFF (it takes the lease);
// the rest read the saved snapshot, so a few seconds' spread costs nothing.
const DUE_DELAY = 1_000;
const DUE_JITTER = 5_000;

export function useSlffDraft({
  year,
  scopeKey,
  boardName,
  abbr,
}: {
  year: number;
  scopeKey: string | null; // null = no board that can follow a draft
  boardName: string | null;
  abbr: string | null;
}) {
  const enabled = !!scopeKey && !!boardName;
  const linkQ = api.slff.link.useQuery(
    { scopeKey: scopeKey ?? "", year, boardName: boardName ?? "", abbr },
    { enabled, staleTime: 60_000 },
  );
  const draftsQ = api.slff.drafts.useQuery(
    { year },
    { enabled, staleTime: 5 * 60_000 },
  );
  const draftId = enabled ? (linkQ.data?.draftId ?? null) : null;

  const stateQ = api.slff.state.useQuery(
    { year, draftId: draftId ?? 0 },
    {
      enabled: draftId != null,
      // Ask our server right when the next planned check is due (that request
      // is what makes the server call SLFF). Polls of our own server are cheap
      // and never reach SLFF unless a check is due.
      refetchInterval: (q) => {
        const d = q.state.data;
        if (!d) return 15_000;
        const at = d.sync.plan.at;
        if (!at) return MAX_POLL;
        const due =
          new Date(at).getTime() - Date.now() + DUE_DELAY + Math.random() * DUE_JITTER;
        return Math.min(MAX_POLL, Math.max(MIN_POLL, due));
      },
      // Keep going in a background tab: scouts sit in Discord during a draft,
      // and the planned checks must still happen.
      refetchIntervalInBackground: true,
      refetchOnWindowFocus: true,
      retry: 1,
    },
  );

  const utils = api.useUtils();
  const refreshM = api.slff.refresh.useMutation({
    onSuccess: (data) => utils.slff.state.setData({ year, draftId: data.draftId }, data),
  });
  const setLinkM = api.slff.setLink.useMutation({
    onSuccess: () => utils.slff.link.invalidate(),
  });
  const setOurTeamM = api.slff.setOurTeam.useMutation({
    onSuccess: () => utils.slff.state.invalidate(),
  });

  const state = draftId != null ? (stateQ.data ?? null) : null;

  // Board overlay: who has each team, and which teams aren't in the draft.
  const overlay = useMemo(() => {
    const picks = new Map<number, SlffPick>();
    const plays = new Map<number, 1 | 2>();
    if (!state) return { picks, pool: null as Set<number> | null, plays, hasSplit: false };
    const teamById = new Map(state.teams.map((t) => [t.teamId, t]));
    for (const p of state.picks) {
      if (p.number == null) continue;
      const t = teamById.get(p.teamId);
      const ours = p.teamId === state.ourTeamId;
      const where = [p.no != null ? `pick ${p.no}` : null, p.round != null ? `round ${p.round + 1}` : null]
        .filter(Boolean)
        .join(", ");
      picks.set(p.number, {
        status: ours ? "ours" : "taken",
        by: t?.short ?? "?",
        title: `${ours ? "Our pick" : `Taken by ${t?.name ?? "?"} (${t?.short ?? "?"})`} on SLFF${where ? ` · ${where}` : ""}`,
      });
    }
    const poolNums = state.pool.map((p) => p.number).filter((n): n is number => n != null);
    for (const n of state.single) plays.set(n, 1);
    for (const n of state.double) plays.set(n, 2);
    return {
      picks,
      pool: poolNums.length ? new Set(poolNums) : null,
      plays,
      hasSplit: plays.size > 0,
    };
  }, [state]);

  // The other teams in the draft, for the manual pick cycle.
  const otherDrafters = useMemo(
    () => state?.teams.filter((t) => t.teamId !== state.ourTeamId).map((t) => t.short) ?? null,
    [state],
  );

  return {
    enabled,
    year,
    scopeKey,
    link: linkQ.data ?? null,
    drafts: draftsQ.data?.drafts ?? [],
    draftsError: draftsQ.data?.error ?? (draftsQ.error ? draftsQ.error.message : null),
    draftsLoading: draftsQ.isLoading,
    draftId,
    state,
    stateError: stateQ.error?.message ?? null,
    stateLoading: stateQ.isLoading && draftId != null,
    overlay,
    otherDrafters,
    refresh: () => draftId != null && refreshM.mutate({ year, draftId }),
    refreshing: refreshM.isPending, // disabled until the one call returns
    refreshError: refreshM.error?.message ?? null,
    setLink: (id: number | null) =>
      scopeKey && setLinkM.mutate({ scopeKey, year, draftId: id }),
    setOurTeam: (teamId: number | null) => setOurTeamM.mutate({ year, teamId }),
  };
}

export type SlffDraftHook = ReturnType<typeof useSlffDraft>;

function useNow(active: boolean, every = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(id);
  }, [active, every]);
  return now;
}

function ago(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function clock(ms: number) {
  if (ms <= 0) return "0:00";
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

type Health = { level: "ok" | "warn" | "bad" | "off"; label: string; detail: string };

// Each way a check can be stopped gets its own label, so "SLFF is blocking
// us" never looks like "SLFF is down". Labels carry a countdown to the next
// try; the tooltip explains it in plain words.
const BLOCKED: Record<string, { label: string; what: string; serious: boolean }> = {
  "rate-limited": {
    label: "Rate-limited",
    what: "SLFF is refusing our calls for now (429: too many requests on our API key). We wait as SLFF asks before trying again.",
    serious: false,
  },
  "our-limit": {
    label: "At our call limit",
    what: "Our site-wide per-minute cap on SLFF calls is used up (kept under SLFF's 20 a minute per key), so this check waits for the next minute.",
    serious: false,
  },
  "no-key": {
    label: "No SLFF API key",
    what: "SLFF now needs an API key and the server doesn't have one (SLFF_API_KEY), so we don't call SLFF.",
    serious: true,
  },
  auth: {
    label: "SLFF key refused",
    what: "SLFF refused our API key (401: missing or invalid, 403: turned off). Check SLFF_API_KEY.",
    serious: true,
  },
  server: {
    label: "SLFF down",
    what: "SLFF's server is returning errors. We wait as SLFF asks before trying again.",
    serious: true,
  },
  unreachable: {
    label: "SLFF unreachable",
    what: "SLFF didn't answer (timed out or no connection).",
    serious: true,
  },
  "bad-response": {
    label: "SLFF error",
    what: "SLFF answered with something we couldn't use.",
    serious: true,
  },
};

function healthOf(h: SlffDraftHook, now: number): Health {
  if (!h.draftId) {
    if (h.draftsError) {
      return { level: "bad", label: "SLFF unreachable", detail: `Couldn't get the draft list from SLFF: ${h.draftsError}` };
    }
    return {
      level: "off",
      label: "Not linked",
      detail: h.drafts.length
        ? "Pick this board's SLFF draft to follow its picks live"
        : `SLFF has no ${h.year} drafts yet`,
    };
  }
  const s = h.state;
  if (h.stateError && !s) {
    return { level: "bad", label: "Board offline", detail: `Can't reach the XOSOS server: ${h.stateError}` };
  }
  if (!s) return { level: "off", label: "Loading…", detail: "Reading the draft" };
  const { sync } = s;
  if (!sync.enabled) {
    return {
      level: "off",
      label: "SLFF calls off",
      detail: "Turned off for the whole site with the switch in the top bar. Showing the last picks we had.",
    };
  }
  const checked = sync.checkedAt ? new Date(sync.checkedAt).getTime() : null;
  const age = checked == null ? Infinity : now - checked;
  const last = checked == null ? "never" : `${ago(age)} ago`;
  if (h.stateError) {
    return {
      level: "bad",
      label: "Board offline",
      detail: `Can't reach the XOSOS server: ${h.stateError} · last good SLFF check ${last}`,
    };
  }
  if (sync.errorStreak > 0) {
    const kind = BLOCKED[sync.lastErrorKind ?? ""] ?? {
      label: "SLFF error",
      what: "The last check failed.",
      serious: true,
    };
    const until = sync.backoffUntil ? new Date(sync.backoffUntil).getTime() - now : 0;
    const wait = until > 0 ? ` · ${ago(until)}` : "";
    return {
      level: kind.serious && sync.errorStreak >= 3 ? "bad" : "warn",
      label: `${kind.label}${wait}`,
      detail:
        `${kind.what}\n${sync.lastError ?? ""}` +
        `\n${until > 0 ? `Next try in ${ago(until)}` : "Trying again on the next check"}` +
        ` · ${sync.errorStreak} failed check${sync.errorStreak === 1 ? "" : "s"} in a row · last good check ${last}`,
    };
  }
  const extra = `\nSLFF calls tonight: ${sync.callsToday} (cap ${sync.callCap})${timerNote(s)}`;
  const planAt = sync.plan.at ? new Date(sync.plan.at).getTime() : null;
  // A planned check is well overdue though this board is open (e.g. a stuck
  // lease): say so.
  if (planAt != null && now - planAt > 45_000) {
    return {
      level: "warn",
      label: "Check overdue",
      detail: `A check was due ${ago(now - planAt)} ago but hasn't run · last check ${last}${extra}`,
    };
  }
  if (s.status === "Closed" || s.status === "Finalized") {
    return { level: "off", label: "Draft finished", detail: `${s.status}: no more checks (Refresh still works) · last check ${last}` };
  }
  if (s.status === "In Progress" && planAt != null) {
    return { level: "ok", label: "Live", detail: `Checked SLFF ${last} · ${sync.plan.reason}${extra}` };
  }
  return {
    level: "ok",
    label: "Idle",
    detail:
      `Nothing happening, so no SLFF calls · ${sync.plan.reason}` +
      `${planAt != null ? ` (${new Date(planAt).toLocaleString()})` : ""} · last check ${last}${extra}`,
  };
}

// What we know about the pick timer, for verifying it against live drafts.
function timerNote(s: SlffState): string {
  const t = s.pickTimer;
  if (!t) return "";
  const mins = (ms: number) => `${Math.round((ms / 60_000) * 10) / 10}m`;
  const from =
    t.source === "round_lengths"
      ? `round_lengths [${t.roundLengths.join(",")}] (assumed minutes)`
      : "default, no round_lengths";
  const seen = t.seenMs ? `, longest seen ${mins(t.seenMs)}` : "";
  return `\nPick timer: ${mins(t.ms)} from ${from}${seen}; nights: round_counts [${t.roundCounts.join(",")}]`;
}

function statusText(s: SlffState, now: number): string {
  switch (s.status) {
    case "In Progress":
      return `Pick ${s.current?.pickNumber ?? (s.picksMade ?? 0) + 1} of ${s.picksTotal ?? "?"}`;
    case "Scheduled":
    case "Open": {
      const start = s.startTime ? new Date(s.startTime) : null;
      if (!start) return s.status;
      const until = start.getTime() - now;
      const when = start.toLocaleString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      return `${s.status === "Open" ? "Lists open · " : ""}starts ${when}${until > 0 && until < 86_400_000 ? ` (in ${clock(until)})` : ""}`;
    }
    case "Closed":
      return `Closed · ${s.picksMade ?? 0} picks · scores pending`;
    case "Finalized":
      return `Finalized · ${s.picksMade ?? 0} picks`;
    default:
      return s.status ?? "Unknown";
  }
}

// The board only renders for signed-in scouts, so every control here is live.
export function DraftBar({ h, boardTeams }: { h: SlffDraftHook; boardTeams: TeamView[] }) {
  const [open, setOpen] = useState(false);
  const s = h.state;
  const now = useNow(!!h.draftId);
  const health = healthOf(h, now);
  const check = useMemo(() => (s ? playsCheck(s, boardTeams) : null), [s, boardTeams]);

  const teamById = new Map(s?.teams.map((t) => [t.teamId, t]) ?? []);
  const onClock = s?.current ? teamById.get(s.current.teamId) : undefined;
  const deadline = s?.current?.deadline ? Date.parse(s.current.deadline) : null;
  const weAreUp =
    s?.status === "In Progress" && !!s.current && s.current.teamId === s.ourTeamId;
  const plan = s?.sync.plan;
  const planAt = plan?.at ? new Date(plan.at).getTime() : null;
  const checkedAt = s?.sync.checkedAt ? new Date(s.sync.checkedAt).getTime() : null;

  // Put it in the tab title too, so it shows while the board is in the background.
  useEffect(() => {
    if (!weAreUp) return;
    const prev = document.title;
    document.title = `⏰ ON THE CLOCK · ${prev}`;
    return () => {
      document.title = prev;
    };
  }, [weAreUp]);

  if (!h.enabled) return null;

  return (
    <div className={`draftbar${weAreUp ? " draftbar-up" : ""}`}>
      <div className="draftbar-row">
        <span className={`dbar-health dbar-${health.level}`} title={health.detail}>
          <span className="dbar-dot" />
          {health.label}
        </span>

        <label className="dbar-field" title="Which SLFF draft this board follows">
          <span className="dbar-k">SLFF draft</span>
          <select
            className="dbar-select"
            value={h.draftId ?? ""}
            disabled={h.draftsLoading}
            onChange={(e) => h.setLink(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">{h.drafts.length ? "Not linked" : "No drafts yet"}</option>
            {h.drafts.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
                {d.status ? ` · ${d.status}` : ""}
              </option>
            ))}
          </select>
          {h.link?.source === "auto" && <span className="dbar-note">matched by name</span>}
        </label>

        {s && <span className="dbar-status">{statusText(s, now)}</span>}

        {s?.status === "In Progress" && s.current && (
          <span className={`dbar-clock${weAreUp ? " dbar-clock-us" : ""}`} title={onClock?.name}>
            {weAreUp ? "WE'RE ON THE CLOCK" : "On the clock"}
            {!weAreUp && <b>{onClock?.short ?? s.current.short ?? "?"}</b>}
            {!weAreUp && onClock && <span className="dbar-dim">{onClock.name}</span>}
            {deadline != null &&
              (deadline > now ? (
                <span className="dbar-mono" title="Time left before SLFF picks from the list or autodrafts">
                  {clock(deadline - now)}
                </span>
              ) : (
                <span className="dbar-dim" title="This is as of the last check; the next one will show who's up">
                  timer ran out
                </span>
              ))}
          </span>
        )}

        {s?.ourNext && !weAreUp && (
          <span className="dbar-next" title="From the snake order">
            Our next pick: <b>#{s.ourNext.pickNumber}</b>{" "}
            <span className="dbar-dim">
              ({s.ourNext.picksAway} pick{s.ourNext.picksAway === 1 ? "" : "s"} away)
            </span>
          </span>
        )}

        <span className="dbar-spacer" />

        {s && (
          <span
            className="dbar-plan"
            title={`${plan?.reason ?? ""}\nPicks can be behind between checks if people pick early: Refresh checks now.`}
          >
            {checkedAt != null && <>as of {ago(now - checkedAt)} ago · </>}
            {planAt != null ? (
              <>
                next check{" "}
                {planAt <= now
                  ? "now"
                  : planAt - now < 3_600_000
                    ? `in ${clock(planAt - now)}`
                    : new Date(planAt).toLocaleString(undefined, {
                        weekday: "short",
                        hour: "numeric",
                        minute: "2-digit",
                      })}
              </>
            ) : (
              <>no checks planned</>
            )}
          </span>
        )}

        {s && s.teams.length > 0 && (
          <label className="dbar-field" title="Our team in this season's SLFF league">
            <span className="dbar-k">We are</span>
            <select
              className="dbar-select"
              value={s.ourTeamId ?? ""}
              onChange={(e) => h.setOurTeam(e.target.value ? Number(e.target.value) : null)}
            >
              <option value="">—</option>
              {s.teams.map((t) => (
                <option key={t.teamId} value={t.teamId}>
                  {t.short} · {t.name}
                </option>
              ))}
            </select>
          </label>
        )}

        {check && (
          <button
            className={`dbar-btn${check.total ? " dbar-btn-warn" : ""}`}
            onClick={() => setOpen((o) => !o)}
            title="Compare registrations with SLFF's lists"
          >
            Plays check{check.total ? ` · ${check.total}` : " ✓"}
          </button>
        )}

        {h.draftId != null && (
          <button
            className="dbar-btn"
            onClick={h.refresh}
            disabled={h.refreshing}
            title={
              (h.refreshError ? `${h.refreshError}\n` : "") +
              "One SLFF check now (reuses a check from the last 15s)"
            }
          >
            {h.refreshing ? "Checking…" : "↻ Refresh"}
          </button>
        )}
      </div>

      {open && check && s && <PlaysCheckPanel check={check} state={s} />}
    </div>
  );
}

// ---- Site-wide switch + call counter (top bar) ----

export function SlffCallsControl() {
  const utils = api.useUtils();
  const q = api.slff.control.useQuery(undefined, {
    refetchInterval: 20_000,
    refetchIntervalInBackground: true,
  });
  const setM = api.slff.setEnabled.useMutation({
    onSuccess: (data) => {
      utils.slff.control.setData(undefined, data);
      void utils.slff.state.invalidate();
    },
  });
  const c = q.data;
  const on = c?.enabled ?? true;
  const busy = setM.isPending || !c;
  const changed = c?.updatedBy
    ? `\nLast switched by ${c.updatedBy}${c.updatedAt ? ` · ${new Date(c.updatedAt).toLocaleString()}` : ""}`
    : "";
  return (
    <div
      className="slff-ctl"
      title={
        `Calls to the SLFF draft site, for the whole site.\n` +
        `Today (Eastern): ${c?.callsToday ?? "…"} · all time: ${c?.callsTotal ?? "…"}` +
        `${changed}\nON (green, knob right) = boards check SLFF on their plan.` +
        `\nOFF (gray, knob left) = no board calls SLFF; they keep their last snapshot.`
      }
    >
      <span className="slff-ctl-k">SLFF</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="SLFF calls"
        className={`slff-switch${on ? " slff-switch-on" : ""}`}
        disabled={busy}
        onClick={() => setM.mutate({ enabled: !on })}
      >
        <span className="slff-knob" />
      </button>
      <span className={`slff-ctl-state${on ? " slff-ctl-state-on" : ""}`}>
        {on ? "ON" : "OFF"}
      </span>
      <span className="slff-ctl-count">
        {c ? c.callsToday : "…"}
        <span className="slff-ctl-dim"> today</span>
      </span>
    </div>
  );
}

// ---- Registrations vs SLFF's lists ----

type CheckTeam = { number: number; name: string; detail?: string };
type PlaysCheck = {
  hasSplit: boolean;
  groups: { key: string; title: string; hint: string; teams: CheckTeam[] }[];
  total: number;
};

function playsCheck(s: SlffState, boardTeams: TeamView[]): PlaysCheck {
  const pool = new Set(s.pool.map((p) => p.number).filter((n): n is number => n != null));
  const single = new Set(s.single);
  const double = new Set(s.double);
  const hasSplit = single.size + double.size > 0;
  const onBoard = new Set(boardTeams.map((t) => t.number));
  const ev = (t: TeamView) => (t.playEvents.length ? t.playEvents.join(", ") : "no events");

  const groups: PlaysCheck["groups"] = [];
  if (hasSplit) {
    groups.push({
      key: "s1r2",
      title: "SLFF says 1-play, registered for 2+",
      hint: "The board scores these as two-play.",
      teams: boardTeams
        .filter((t) => single.has(t.number) && t.plays >= 2)
        .map((t) => ({ number: t.number, name: t.name, detail: ev(t) })),
    });
    groups.push({
      key: "s2r1",
      title: "SLFF says 2-play, registered for 1",
      hint: "The board scores these as one-play (×1.6 + 14).",
      teams: boardTeams
        .filter((t) => double.has(t.number) && t.plays === 1)
        .map((t) => ({ number: t.number, name: t.name, detail: ev(t) })),
    });
  }
  groups.push({
    key: "gone",
    title: "In the draft, registered for nothing",
    hint: "Dropped out, or not registered yet.",
    teams: boardTeams
      .filter((t) => pool.has(t.number) && t.plays === 0)
      .map((t) => ({ number: t.number, name: t.name })),
  });
  groups.push({
    key: "missing",
    title: "Registered here, not in the draft",
    hint: "Nobody can draft these on SLFF.",
    teams: boardTeams
      .filter((t) => pool.size > 0 && !pool.has(t.number) && t.plays > 0)
      .map((t) => ({ number: t.number, name: t.name, detail: ev(t) })),
  });
  groups.push({
    key: "offboard",
    title: "In the draft, not on this board",
    hint: "On SLFF's list but not in this board's team list.",
    teams: [...pool]
      .filter((n) => !onBoard.has(n))
      .sort((a, b) => a - b)
      .map((n) => ({ number: n, name: `Team ${n}` })),
  });
  return { hasSplit, groups, total: groups.reduce((a, g) => a + g.teams.length, 0) };
}

function PlaysCheckPanel({ check, state }: { check: PlaysCheck; state: SlffState }) {
  return (
    <div className="dbar-panel">
      <div className="dbar-panel-note">
        The Plays column follows event registrations. This compares them with{" "}
        {check.hasSplit
          ? "SLFF's 1-play / 2-play lists"
          : "the SLFF draft pool (this draft has no 1-play / 2-play split)"}{" "}
        for {state.name ?? "the draft"}.
      </div>
      <div className="dbar-groups">
        {check.groups.map((g) => (
          <div key={g.key} className="dbar-group">
            <div className="dbar-group-head">
              <span>{g.title}</span>
              <span className={`dbar-count${g.teams.length ? " dbar-count-warn" : ""}`}>
                {g.teams.length}
              </span>
            </div>
            <div className="dbar-hint">{g.hint}</div>
            {g.teams.length > 0 && (
              <div className="dbar-chips">
                {g.teams.map((t) => (
                  <span
                    key={t.number}
                    className="dbar-chip"
                    title={`${t.name}${t.detail ? `\n${t.detail}` : ""}`}
                  >
                    {t.number}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
