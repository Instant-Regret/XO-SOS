import type { AwardLog, PickStatus } from "./data";

export type PageId = "board" | "schedule" | "standings";

export type Filters = {
  pickStatus: PickStatus | null;
  minStars: number;
  minX: number;
  search: string | null;
};

export type Sort = { key: string; dir: "asc" | "desc" };

export type ExtraColumn =
  | { key: "xrobot" | "xawards" | "xsosr" | "xsosa"; label: string; year?: undefined }
  | { key: `y${number}`; label: string; year: number };

export type DistrictLite = {
  key: string;
  abbreviation: string;
  displayName: string;
  year: number;
  years: number[]; // seasons this region has teams for
};

export type EventLite = {
  key: string;
  name: string;
  year: number;
  week: number | null;
  eventTypeString: string;
  districtKey: string | null;
};

export type TeamView = {
  _id: string; // team key e.g. "frc254"
  number: number;
  name: string; // nickname for the small "tag" line
  region: string; // district abbreviation shown in the row chip
  // Events this season that count toward the board's scoring window, from the
  // registrations: 1 = one-play (×1.6 + 14 projection), 2+ = two-play (only
  // the first 2 score). 0 = not registered for any yet.
  plays: number;
  playEvents: string[]; // event names, in date order
  avatarUrl: string;
  xVal: number; // XVAL (pred on std boards, full-season value on champs), 0 if none
  xRobot: number; // XROBOT column
  xAwards: number; // XAWARDS column
  // Schedule strength vs the board's other events, in predicted points: robot
  // (XROBOT) and awards (XAWARDS). + = tougher fields. null if unknown.
  xsosRobot: number | null;
  xsosAwards: number | null;
  yearVals: Record<number, number | null>; // raw XVAL per season for the year columns
  // Projected (saved pre-season) vs actual for the season review; null on
  // champs-division boards. actXval is null until the team has a result.
  review: {
    projXrobot: number;
    projXawards: number;
    projXval: number;
    saved: boolean;
    actXrobot: number | null;
    actXawards: number | null;
    actXval: number | null;
  } | null;
  // Per-column calculation strings, shown as tooltips in debug mode.
  debug?: {
    window: string;
    xrobot: string;
    xawards: string;
    xval: string;
    xsosRobot: string;
    xsosAwards: string;
    yearVals: Record<number, string>;
  };
  epa: number; // from TeamEpa for the selected year, 0 if missing
  stars: number; // local-only state
  pickStatus: PickStatus;
  pickedBy: string | null;
  // "slff" when the pick comes from the linked SLFF draft (read-only on the
  // board); "manual" when a scout set it here.
  pickSource: "slff" | "manual";
  pickTitle: string | null; // hover text for an SLFF pick
  // SLFF's own split for the linked region draft: 1 / 2 play, 0 = on neither
  // list. null when there's no linked draft or it has no split (districts).
  slffPlays: 0 | 1 | 2 | null;
  // All owners across every board for the year — shown read-only on the
  // top-100 / event views (a team can be taken in more than one region).
  owners: string[];
  awardLog: AwardLog;
};

export type ScheduleEvent = {
  key: string;
  name: string;
  year: number;
  week: number | null;
  startDate: string | null;
  endDate: string | null;
  roster: {
    number: number;
    nickname: string | null;
    inDistrict: boolean;
    epa: number | null;
  }[];
};
