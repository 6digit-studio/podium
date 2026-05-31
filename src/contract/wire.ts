// Parsing the chrome's string-only wire rows into typed domain objects.
//
// The chrome's query responses are `{ ok: true, data: [ { string -> string } ] }`
// — there are NO real booleans/numbers/nested objects on the wire. Everything is
// stringified (a flag comes back as "1"/"0"), and repo/worktree ids are
// percent-encoded. This module is the single place that knows that.

import type { Activity, Session } from "./types.ts";

/** One raw wire row: flat string -> string. */
export type StringRow = Record<string, string>;

/** Chrome query response envelope. */
export interface QueryResponse {
  ok: boolean;
  data?: StringRow[];
  error?: string;
}

/** Chrome command response envelope. */
export interface CommandResponse {
  ok: boolean;
  error?: string;
}

/** Wire flags are "1"/"0" strings (with "true" tolerated). */
export function parseFlag(value: string | undefined): boolean {
  return value === "1" || value === "true";
}

/** Repo/worktree ids arrive percent-encoded; decode, falling back to raw on garbage. */
export function decodeId(value: string | undefined): string {
  if (value == null) return "";
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const KNOWN_ACTIVITIES = new Set<Activity>(["busy", "awaiting_input", "idle"]);

export function parseActivity(value: string | undefined): Activity {
  return value != null && KNOWN_ACTIVITIES.has(value as Activity)
    ? (value as Activity)
    : "unknown";
}

/** Empty-string wire values mean "absent" for optional text columns. */
function optional(value: string | undefined): string | null {
  return value != null && value !== "" ? value : null;
}

/**
 * Turn one wire row into a Session. Throws if `surfaceID` is missing — a session
 * with no surface identity is meaningless (the identity is the cornerstone), so we
 * fail loudly rather than synthesize a placeholder.
 */
export function rowToSession(row: StringRow): Session {
  const surfaceID = row.surfaceID;
  if (surfaceID == null || surfaceID === "") {
    throw new Error(`malformed session row: missing surfaceID (${JSON.stringify(row)})`);
  }
  return {
    surfaceID,
    repo: decodeId(row.repo),
    worktree: decodeId(row.worktree),
    tab: row.tab ?? "",
    agent: row.agent ?? "",
    activity: parseActivity(row.activity),
    sessionId: optional(row.sessionId),
    transcriptPath: optional(row.transcriptPath),
    lastNotification: optional(row.lastNotification),
    hasUnseen: parseFlag(row.hasUnseen),
  };
}

/** A query response (`{ok, data}`) -> Sessions. Throws on `ok: false` or malformed rows. */
export function parseSessionsResponse(response: QueryResponse): Session[] {
  if (!response.ok) {
    throw new Error(`chrome query failed: ${response.error ?? "unknown error"}`);
  }
  if (!Array.isArray(response.data)) {
    throw new Error(`chrome sessions response missing data array`);
  }
  return response.data.map(rowToSession);
}
