"use client";

import { signIn, useSession } from "next-auth/react";
import { useEffect, useMemo, useState } from "react";

import { api } from "~/trpc/react";

import { bucketAwards, CURRENT_YEAR, type Pick } from "./data";
import { DraftBar, SlffCallsControl, useSlffDraft } from "./draft-bar";
import { DiscordIcon } from "./icons";
import { Leaderboard } from "./leaderboard";
import { SchedulePage } from "./schedule";
import { Sidebar } from "./sidebar";
import { StandingsPage } from "./standings";
import {
  AccountMenu,
  Logo,
  SearchBar,
  SyncIndicator,
  YearPicker,
} from "./topbar";
import type {
  ExtraColumn,
  Filters,
  PageId,
  Sort,
  TeamView,
} from "./types";

function buildExtraColumns(selectedYear: number): ExtraColumn[] {
  const years = [0, 1, 2, 3, 4].map((n) => selectedYear - n);
  return [
    { key: "xrobot", label: "XROBOT" },
    { key: "xawards", label: "XAWARDS" },
    { key: "xsosr", label: "XSOS R" },
    { key: "xsosa", label: "XSOS A" },
    ...years.map(
      (y) =>
        ({
          key: `y${y}` as `y${number}`,
          label: String(y),
          year: y,
        }) satisfies ExtraColumn,
    ),
  ];
}

const DEFAULT_PICK: Pick = { status: "available", by: null };

// Distinct colors for pinned teams, shared by the board and the schedule so a
// team reads the same color in both views.
const PIN_COLORS = [
  "#4f8cff", // blue
  "#ff7a59", // orange
  "#3ecf8e", // green
  "#c084fc", // purple
  "#f6c453", // yellow
  "#ff6b9d", // pink
  "#22d3ee", // cyan
  "#a3e635", // lime
];

// Auth gate: until a session exists, hide the entire board and show only a
// sign-in prompt. Keeping the board in a separate component means none of its
// tRPC queries fire while signed out.
export function ScoutingApp() {
  const { status } = useSession();

  if (status === "authenticated") return <ScoutingBoard />;

  return (
    <div className="auth-gate theme-dark">
      <div className="auth-card">
        <div className="logo-mark auth-logo">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img className="logo-img" src="/xosos.png" alt="XOSOS" />
        </div>
        <div className="auth-title">XOSOS</div>
        <div className="auth-sub">Scouting Board</div>
        {status === "loading" ? (
          <div className="auth-loading">Loading…</div>
        ) : (
          <button
            className="btn btn-primary auth-signin"
            onClick={() => void signIn("discord")}
          >
            <DiscordIcon />
            Sign in with Discord
          </button>
        )}
      </div>
    </div>
  );
}

function ScoutingBoard() {
  const [page, setPage] = useState<PageId>("board");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filters>({
    pickStatus: null,
    minStars: 0,
    minX: 0,
    search: null,
  });
  const [sort, setSort] = useState<Sort>({ key: "epa", dir: "desc" });
  const [selectedYear, setSelectedYear] = useState(CURRENT_YEAR);

  // Debug mode: shows the calculation behind each computed number as a tooltip.
  // Persisted so it survives reloads.
  const [debugMode, setDebugMode] = useState(false);
  useEffect(() => {
    setDebugMode(localStorage.getItem("xosos-debug") === "1");
  }, []);
  const toggleDebug = () =>
    setDebugMode((v) => {
      const next = !v;
      localStorage.setItem("xosos-debug", next ? "1" : "0");
      return next;
    });

  // Schedule pin state lives here (not in SchedulePage) so pins survive
  // switching between the board and schedule tabs.
  const [pinnedTeams, setPinnedTeams] = useState<Set<number>>(new Set());

  // Space clears all pins, except while typing in a field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Space") return;
      const el = document.activeElement as HTMLElement | null;
      const tag = el?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el?.isContentEditable
      ) {
        return;
      }
      e.preventDefault();
      setPinnedTeams((prev) => (prev.size ? new Set() : prev));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Assign each pinned team a stable color (by team number).
  const colorByTeam = useMemo(() => {
    const m = new Map<number, string>();
    [...pinnedTeams]
      .sort((a, b) => a - b)
      .forEach((n, i) => m.set(n, PIN_COLORS[i % PIN_COLORS.length]!));
    return m;
  }, [pinnedTeams]);

  const togglePin = (n: number) =>
    setPinnedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });


  // The user picks a district by abbreviation; we resolve to the year-specific
  // districtKey from the districts list. That way the selection follows you
  // when you switch years (2024chs → 2025chs) as long as the district exists
  // in both seasons.
  const [selectedAbbr, setSelectedAbbr] = useState<string | null>(null);

  // A specific event picked from the search bar. Takes precedence over the
  // region selection for the board view.
  const [selectedEventKey, setSelectedEventKey] = useState<string | null>(null);

  const allDistrictsQ = api.frc.allDistricts.useQuery();
  const allEventsQ = api.frc.allEvents.useQuery();
  const allDistricts = useMemo(
    () =>
      (allDistrictsQ.data ?? []).map((d) => ({
        key: d.key,
        abbreviation: d.abbreviation,
        displayName: d.displayName,
        year: d.year,
        years: d.years,
      })),
    [allDistrictsQ.data],
  );

  // Only offer regions that actually have teams for the selected season, so
  // users can't land on an empty board (e.g. mexico/northeast only exist in
  // 2025).
  const regionsForYear = useMemo(
    () => allDistricts.filter((d) => d.years.includes(selectedYear)),
    [allDistricts, selectedYear],
  );

  // Region selection is purely by abbreviation; the per-year districtKey is
  // just "{year}{abbr}". Constructing it directly (instead of resolving via
  // the District collection) means regions that only exist in the
  // DistrictTeam collection for a given year still load — boardForDistrict
  // returns empty teams if nothing matches, and the user gets the empty
  // state instead of silently falling back to the global top-100.
  const selectedDistrictKey = selectedAbbr
    ? `${selectedYear}${selectedAbbr}`
    : null;

  const boardForEventQ = api.frc.boardForEvent.useQuery(
    { eventKey: selectedEventKey! },
    { enabled: !!selectedEventKey },
  );

  const boardQ = api.frc.boardForDistrict.useQuery(
    { districtKey: selectedDistrictKey! },
    { enabled: !!selectedDistrictKey && !selectedEventKey },
  );

  const topQ = api.frc.topTeamsByYear.useQuery(
    { year: selectedYear, limit: 100 },
    { enabled: !selectedDistrictKey && !selectedEventKey },
  );

  // Before Statbotics publishes a season, boards fall back to the latest
  // season with EPAs; say which one in the column header (e.g. "EPA '26").
  const activeBoard = selectedEventKey
    ? boardForEventQ.data
    : selectedAbbr
      ? boardQ.data
      : topQ.data;
  const epaLabel =
    activeBoard?.epaYear != null && activeBoard.epaYear !== activeBoard.year
      ? `EPA '${String(activeBoard.epaYear).slice(2)}`
      : "EPA";

  const scheduleQ = api.frc.scheduleForDistrict.useQuery(
    { districtKey: selectedDistrictKey! },
    { enabled: !!selectedDistrictKey && page === "schedule" },
  );

  // Board identity for collaborative picks. scopeKey is the board itself (so a
  // team's pick state is independent per district / event / global view), and
  // scopeYear is the season it belongs to.
  const scopeKey = selectedEventKey
    ? selectedEventKey
    : selectedDistrictKey
      ? selectedDistrictKey
      : `global-${selectedYear}`;
  const scopeYear = selectedEventKey
    ? parseInt(selectedEventKey.slice(0, 4), 10)
    : selectedDistrictKey
      ? parseInt(selectedDistrictKey.slice(0, 4), 10)
      : selectedYear;

  // Picks are only editable on a region/district board. The top-100 (global)
  // and individual-event boards are read-only and show aggregated owners.
  const canPick = !!selectedDistrictKey && !selectedEventKey;

  const draftersQ = api.frc.drafters.useQuery({ year: scopeYear });

  // The board's draft on the SLFF site (district / region / event boards). Its
  // picks overlay the manual ones.
  const boardName = selectedEventKey
    ? (allEventsQ.data?.find((e) => e.key === selectedEventKey)?.name ?? null)
    : selectedAbbr
      ? (allDistricts.find((d) => d.abbreviation === selectedAbbr)?.displayName ??
        selectedAbbr)
      : null;
  const slff = useSlffDraft({
    year: scopeYear,
    scopeKey: selectedEventKey ?? selectedDistrictKey,
    boardName,
    abbr: selectedEventKey ? null : selectedAbbr,
  });
  // Drafters for hand-marked picks: the board's own SLFF draft when it loads
  // without an error, else the season list (the Google sheet's Draft Orders
  // tab; every draft in a season has the same drafters).
  const slffDrafters =
    slff.state && !slff.stateError && slff.otherDrafters?.length ? slff.otherDrafters : null;
  const drafters = useMemo(
    () => slffDrafters ?? draftersQ.data ?? [],
    [slffDrafters, draftersQ.data],
  );

  // Editable, per-board picks (region board only).
  const picksQ = api.frc.picksForScope.useQuery(
    { scopeKey },
    { enabled: canPick, refetchInterval: 8000, refetchOnWindowFocus: true },
  );
  const picksByTeam = useMemo(() => {
    const m = new Map<number, Pick>();
    for (const p of picksQ.data ?? []) {
      m.set(p.teamNumber, {
        status: p.status as Pick["status"],
        by: p.by ?? null,
      });
    }
    return m;
  }, [picksQ.data]);

  // Read-only aggregate of owners across every board for the season, for the
  // top-100 / event views.
  const ownersQ = api.frc.pickOwnersForYear.useQuery(
    { year: scopeYear },
    { enabled: !canPick, refetchInterval: 8000, refetchOnWindowFocus: true },
  );
  const ownersByTeam = useMemo(() => {
    const m = new Map<number, string[]>();
    for (const r of ownersQ.data ?? []) m.set(r.teamNumber, r.owners);
    return m;
  }, [ownersQ.data]);

  // Pick cycle: available → ours → taken by each drafter, built from the
  // per-year drafter list.
  const pickCycle = useMemo<Pick[]>(
    () => [
      { status: "available", by: null },
      { status: "ours", by: null },
      ...drafters.map((d) => ({ status: "taken" as const, by: d })),
    ],
    [drafters],
  );

  const utils = api.useUtils();
  const setPickM = api.frc.setPick.useMutation({
    // Optimistic update so the clicking scout sees the change instantly; other
    // scouts pick it up on the next poll.
    onMutate: async (vars) => {
      await utils.frc.picksForScope.cancel({ scopeKey: vars.scopeKey });
      const prev = utils.frc.picksForScope.getData({ scopeKey: vars.scopeKey });
      utils.frc.picksForScope.setData({ scopeKey: vars.scopeKey }, (old) => {
        const list = old ? [...old] : [];
        const next = {
          teamNumber: vars.teamNumber,
          status: vars.status,
          by: vars.status === "taken" ? (vars.by ?? null) : null,
        };
        const idx = list.findIndex((p) => p.teamNumber === vars.teamNumber);
        if (idx >= 0) list[idx] = next;
        else list.push(next);
        return list;
      });
      return { prev };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.prev) {
        utils.frc.picksForScope.setData({ scopeKey: vars.scopeKey }, ctx.prev);
      }
    },
    onSettled: (_data, _err, vars) => {
      void utils.frc.picksForScope.invalidate({ scopeKey: vars.scopeKey });
    },
  });

  // Shared star ratings, keyed by season and polled like picks.
  const ratingsQ = api.frc.ratingsForYear.useQuery(
    { year: scopeYear },
    { refetchInterval: 8000, refetchOnWindowFocus: true },
  );
  const ratingsByTeam = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of ratingsQ.data ?? []) m.set(r.teamNumber, r.stars);
    return m;
  }, [ratingsQ.data]);

  const setRatingM = api.frc.setRating.useMutation({
    onMutate: async (vars) => {
      await utils.frc.ratingsForYear.cancel({ year: vars.year });
      const prev = utils.frc.ratingsForYear.getData({ year: vars.year });
      utils.frc.ratingsForYear.setData({ year: vars.year }, (old) => {
        const list = old ? [...old] : [];
        const idx = list.findIndex((r) => r.teamNumber === vars.teamNumber);
        const next = { teamNumber: vars.teamNumber, stars: vars.stars };
        if (idx >= 0) list[idx] = next;
        else list.push(next);
        return list;
      });
      return { prev };
    },
    onError: (_err, vars, ctx) => {
      if (ctx?.prev) {
        utils.frc.ratingsForYear.setData({ year: vars.year }, ctx.prev);
      }
    },
    onSettled: (_data, _err, vars) => {
      void utils.frc.ratingsForYear.invalidate({ year: vars.year });
    },
  });

  const extraColumns = useMemo(
    () => buildExtraColumns(selectedYear),
    [selectedYear],
  );

  // Auto-pick a district if the user types its abbreviation exactly. When the
  // search is cleared, drop the selection so the board falls back to the
  // global top-100 view.
  useEffect(() => {
    const q = search.trim().toLowerCase();
    if (!q) {
      if (selectedAbbr !== null) setSelectedAbbr(null);
      if (selectedEventKey !== null) setSelectedEventKey(null);
      return;
    }
    const exact = regionsForYear.find(
      (d) =>
        d.abbreviation.toLowerCase() === q ||
        d.key.toLowerCase() === q ||
        d.displayName.toLowerCase() === q,
    );
    if (exact && exact.abbreviation !== selectedAbbr) {
      setSelectedAbbr(exact.abbreviation);
      setSelectedEventKey(null);
    }
  }, [search, regionsForYear, selectedAbbr, selectedEventKey]);

  // Build the row view from whichever tRPC payload is active (district board
  // when one is selected, else global top-100) plus local pick/star state.
  const teamsForYear: TeamView[] = useMemo(() => {
    // Cached avatars render instantly from a data URI; everything else goes
    // through our proxy (authed + year fallback + caching), which is reliable
    // where the TBA hotlink URL 403s for teams lacking that exact year.
    // Teams TBA recently had no avatar for (noAvatar) get the number tile
    // straight away, with no request at all.
    const buildAvatarUrl = (
      year: number,
      number: number,
      b64: string | null,
      noAvatar: boolean,
    ) =>
      b64
        ? `data:image/png;base64,${b64}`
        : noAvatar
          ? ""
          : `/api/avatar/frc${number}?year=${year}`;

    // Precomputed SLFF score columns from the board query (null until backfilled).
    const scoreFields = (
      score:
        | {
            xval: number;
            xrobot: number;
            xawards: number;
            xsosRobot: number | null;
            xsosAwards: number | null;
            yearVals: Record<number, number | null>;
            review?: TeamView["review"];
            debug?: TeamView["debug"];
          }
        | null
        | undefined,
    ) => ({
      xVal: score?.xval ?? 0,
      xRobot: score?.xrobot ?? 0,
      xAwards: score?.xawards ?? 0,
      xsosRobot: score?.xsosRobot ?? null,
      xsosAwards: score?.xsosAwards ?? null,
      yearVals: score?.yearVals ?? {},
      review: score?.review ?? null,
      debug: score?.debug,
    });

    // One-play / two-play count from the board query (registrations).
    const playsFields = (
      plays: { count: number; events: { name: string }[] } | null | undefined,
    ) => ({
      plays: plays?.count ?? 0,
      playEvents: plays?.events.map((e) => e.name) ?? [],
    });

    // Pick fields for a row. A linked SLFF draft wins: its picks, and "not in
    // draft" for teams outside its pool. Otherwise the editable single pick on
    // a region board, else a read-only aggregate of all owners across boards.
    const { picks: slffPicks, pool: slffPool, plays: slffSplit, hasSplit } =
      slff.overlay;
    const slffPlaysFor = (number: number): TeamView["slffPlays"] =>
      hasSplit ? (slffSplit.get(number) ?? 0) : null;
    const pickFor = (number: number) => {
      const s = slffPicks.get(number);
      if (s) {
        return {
          pickStatus: s.status,
          pickedBy: s.by,
          owners: [] as string[],
          pickSource: "slff" as const,
          pickTitle: s.title,
          slffPlays: slffPlaysFor(number),
        };
      }
      if (slffPool && !slffPool.has(number)) {
        return {
          pickStatus: "out" as const,
          pickedBy: null,
          owners: [] as string[],
          pickSource: "slff" as const,
          pickTitle: "Not in the SLFF draft pool, so nobody can draft this team",
          slffPlays: slffPlaysFor(number),
        };
      }
      const extra = {
        pickSource: "manual" as const,
        pickTitle: null,
        slffPlays: slffPlaysFor(number),
      };
      if (canPick) {
        const p = picksByTeam.get(number) ?? DEFAULT_PICK;
        return { pickStatus: p.status, pickedBy: p.by, owners: [] as string[], ...extra };
      }
      const owners = ownersByTeam.get(number) ?? [];
      const pickStatus = owners.includes("Ours")
        ? ("ours" as const)
        : owners.length
          ? ("taken" as const)
          : ("available" as const);
      return {
        pickStatus,
        pickedBy: owners.length ? owners.join(", ") : null,
        owners,
        ...extra,
      };
    };

    if (selectedEventKey) {
      const data = boardForEventQ.data;
      if (!data) return [];
      const eventChip = selectedEventKey.replace(/^\d{4}/, "").toUpperCase();
      return data.teams.map((t) => {
        return {
          _id: t.key,
          number: t.number,
          name: t.nickname ?? t.name ?? `Team ${t.number}`,
          region: eventChip,
          avatarUrl: buildAvatarUrl(data.year, t.number, t.avatarB64, t.noAvatar),
          ...scoreFields(t.score),
          ...playsFields(t.plays),
          epa: t.epa ?? 0,
          stars: ratingsByTeam.get(t.number) ?? 0,
          ...pickFor(t.number),
          awardLog: bucketAwards(t.awards, t.picks),
        };
      });
    }

    if (selectedAbbr) {
      const data = boardQ.data;
      if (!data) return [];
      const districtChip = selectedAbbr.toUpperCase();
      return data.teams.map((t) => {
        return {
          _id: t.key,
          number: t.number,
          name: t.nickname ?? t.name ?? `Team ${t.number}`,
          region: districtChip,
          avatarUrl: buildAvatarUrl(data.year, t.number, t.avatarB64, t.noAvatar),
          ...scoreFields(t.score),
          ...playsFields(t.plays),
          epa: t.epa ?? 0,
          stars: ratingsByTeam.get(t.number) ?? 0,
          ...pickFor(t.number),
          awardLog: bucketAwards(t.awards, t.picks),
        };
      });
    }
    const data = topQ.data;
    if (!data) return [];
    return data.teams.map((t) => {
      return {
        _id: t.key,
        number: t.number,
        name: t.nickname ?? t.name ?? `Team ${t.number}`,
        region: t.districtAbbr ? t.districtAbbr.toUpperCase() : "—",
        avatarUrl: buildAvatarUrl(data.year, t.number, t.avatarB64, t.noAvatar),
        ...scoreFields(t.score),
        ...playsFields(t.plays),
        epa: t.epa ?? 0,
        stars: ratingsByTeam.get(t.number) ?? 0,
        ...pickFor(t.number),
        awardLog: bucketAwards(t.awards, t.picks),
      };
    });
  }, [
    boardForEventQ.data,
    boardQ.data,
    topQ.data,
    canPick,
    picksByTeam,
    ownersByTeam,
    slff.overlay,
    ratingsByTeam,
    selectedAbbr,
    selectedEventKey,
  ]);

  // Resolve a sort key (including the extra columns, whose keys don't match the
  // TeamView property names) to a comparable value. Missing numbers sort last.
  const sortValue = (t: TeamView, key: string): number | string | undefined => {
    switch (key) {
      case "xrobot":
        return t.xRobot;
      case "xawards":
        return t.xAwards;
      case "xsosr":
        return t.xsosRobot ?? -Infinity;
      case "xsosa":
        return t.xsosAwards ?? -Infinity;
      default:
        if (/^y\d{4}$/.test(key)) {
          return t.yearVals[Number(key.slice(1))] ?? -Infinity;
        }
        return (t as unknown as Record<string, unknown>)[key] as
          | number
          | string
          | undefined;
    }
  };

  const sorted = useMemo(() => {
    const arr = [...teamsForYear];
    const { key, dir } = sort;
    arr.sort((a, b) => {
      const av = sortValue(a, key);
      const bv = sortValue(b, key);
      if (av === undefined || bv === undefined) return 0;
      if (typeof av === "number" && typeof bv === "number") {
        return dir === "desc" ? bv - av : av - bv;
      }
      return dir === "desc"
        ? String(bv).localeCompare(String(av))
        : String(av).localeCompare(String(bv));
    });
    return arr;
  }, [teamsForYear, sort]);

  const rankedByEpa = useMemo(
    () => [...teamsForYear].sort((a, b) => b.epa - a.epa),
    [teamsForYear],
  );

  const visible = useMemo(() => {
    let result = sorted.filter((t) => {
      if (filters.pickStatus && t.pickStatus !== filters.pickStatus) return false;
      if (filters.minStars && t.stars < filters.minStars) return false;
      if (filters.minX && t.xVal < filters.minX) return false;
      if (
        filters.search &&
        !t.name.toLowerCase().includes(filters.search.toLowerCase())
      )
        return false;
      return true;
    });
    if (filters.pickStatus === "ours") {
      result = [...result].sort((a, b) => b.epa - a.epa);
    }
    if (filters.pickStatus === "taken") {
      result = [...result].sort((a, b) => a.name.localeCompare(b.name));
    }
    return result;
  }, [sorted, filters]);

  const cyclePick = (id: string) => {
    if (!canPick) return; // picks are only editable on a region/district board
    const number = parseInt(id.replace(/^frc/, ""), 10);
    if (!Number.isFinite(number)) return;
    // SLFF owns picks it has made (and its pool); those aren't editable here.
    const { picks: slffPicks, pool: slffPool } = slff.overlay;
    if (slffPicks.has(number) || (slffPool && !slffPool.has(number))) return;
    const cur = picksByTeam.get(number) ?? DEFAULT_PICK;
    const idx = pickCycle.findIndex(
      (p) => p.status === cur.status && (p.by ?? null) === (cur.by ?? null),
    );
    const next = pickCycle[(Math.max(0, idx) + 1) % pickCycle.length]!;
    setPickM.mutate({
      scopeKey,
      year: scopeYear,
      teamNumber: number,
      status: next.status,
      by: next.by,
    });
  };

  const setStarsFor = (id: string, value: number) => {
    const number = parseInt(id.replace(/^frc/, ""), 10);
    if (!Number.isFinite(number)) return;
    setRatingM.mutate({ year: scopeYear, teamNumber: number, stars: value });
  };

  const events = scheduleQ.data ?? [];

  const boardEmpty = selectedEventKey
    ? boardForEventQ.isLoading
      ? "Loading teams…"
      : "No teams for this event."
    : selectedDistrictKey
      ? boardQ.isLoading
        ? "Loading teams…"
        : "No teams in this district."
      : topQ.isLoading
        ? "Loading top teams…"
        : "No teams found for this season.";

  return (
    <div className="app theme-dark">
      <header className="topbar">
        <Logo onClick={() => setPage("board")} />
        <SearchBar
          value={search}
          onChange={setSearch}
          districts={regionsForYear}
          events={allEventsQ.data ?? []}
          loading={allDistrictsQ.isLoading}
          onPickDistrict={(d) => {
            setSelectedEventKey(null);
            setSelectedAbbr(d.abbreviation);
            setSearch(d.abbreviation.toUpperCase());
          }}
          onPickEvent={(e) => {
            setSelectedAbbr(null);
            setSelectedEventKey(e.key);
            setSearch(e.key.replace(/^\d{4}/, "").toUpperCase());
          }}
        />
        <div className="topbar-right">
          <SlffCallsControl />
          <SyncIndicator />
          <YearPicker value={selectedYear} onChange={setSelectedYear} />
          <AccountMenu
            year={selectedYear}
            debugMode={debugMode}
            onToggleDebug={toggleDebug}
          />
        </div>
      </header>

      <Sidebar
        page={page}
        setPage={setPage}
        teams={teamsForYear}
        filters={filters}
        setFilters={setFilters}
        eventCount={events.length}
      />

      <div className="shell">
        <main className="main">
          {page === "board" && <DraftBar h={slff} boardTeams={teamsForYear} />}
          {page === "board" && (
            <Leaderboard
              teams={visible}
              allTeams={rankedByEpa}
              filters={filters}
              setFilters={setFilters}
              sort={sort}
              setSort={setSort}
              extraColumns={extraColumns}
              onCyclePick={cyclePick}
              onSetStars={setStarsFor}
              emptyMessage={boardEmpty}
              canPick={canPick}
              draftLinked={!!slff.state}
              pinnedTeams={pinnedTeams}
              colorByTeam={colorByTeam}
              onTogglePin={togglePin}
              debug={debugMode}
              epaLabel={epaLabel}
              tbaYear={scopeYear - 1}
            />
          )}
          {page === "schedule" && (
            <SchedulePage
              districtAbbr={selectedAbbr}
              districtKey={selectedDistrictKey}
              events={events}
              loading={scheduleQ.isLoading}
              pinnedTeams={pinnedTeams}
              colorByTeam={colorByTeam}
              onTogglePin={togglePin}
              onClearPins={() => setPinnedTeams(new Set())}
            />
          )}
          {page === "standings" && (
            <StandingsPage
              year={scopeYear}
              teams={teamsForYear}
              slffState={slff.state}
              canPick={canPick}
              drafters={drafters}
              boardLabel={
                selectedEventKey
                  ? selectedEventKey.replace(/^\d{4}/, "").toUpperCase()
                  : selectedAbbr
                    ? selectedAbbr.toUpperCase()
                    : null
              }
              loading={
                (selectedEventKey ? boardForEventQ.isLoading : boardQ.isLoading) ||
                slff.stateLoading
              }
            />
          )}
        </main>
      </div>
    </div>
  );
}
