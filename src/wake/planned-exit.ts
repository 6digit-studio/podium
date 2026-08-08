// planned-exit.ts — the "this session died ON PURPOSE" ledger, read side.
//
// The Arbiter's ./recycle baton-pass works by KILLING its own claude TUI so a fresh one
// can rise in the same terminal tab. A killed TUI fires no clean Stop hook, so from Podium's
// vantage it looks identical to a crash: it was beating, then went silent. death-wake
// would (wrongly) wake the successor with "⚠️ SESSION DIED … crashed or hung".
//
// The fix is a durable ledger: BEFORE recycle kills the TUI, it appends one JSON line
// `{sessionId, ts}` to ~/.6digit-cordial/planned-exits.jsonl declaring the coming silence
// intentional. death-wake reads this ledger and suppresses the wake when the dead session
// exited on purpose within a recent window. A real crash never stamps the ledger, so it
// still wakes. The ledger is the load-bearing signal (a /transitions POST is not usable —
// Podium's ingest only accepts stop/beat/tool-start events).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Overridable for tests; default is canonical (mirrors recycle's ledger path). */
export const PLANNED_EXITS_PATH =
  process.env.PLANNED_EXITS_LEDGER ?? join(homedir(), ".6digit-cordial", "planned-exits.jsonl");

export type PlannedExit = { sessionId: string; ts: number };

/**
 * The most recent planned-exit timestamp (epoch ms) recorded for `sessionId`, or null if
 * the session never announced a planned exit. Fail-safe: a missing ledger, or a corrupt
 * line, yields null / is skipped rather than throwing — a broken ledger must never
 * suppress a real death-wake by accident, and it must never crash the read.
 */
export function lastPlannedExit(sessionId: string, path = PLANNED_EXITS_PATH): number | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null; // no ledger yet — nothing was ever a planned exit
  }
  let latest: number | null = null;
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (s === "") continue;
    let entry: Partial<PlannedExit>;
    try {
      entry = JSON.parse(s) as Partial<PlannedExit>;
    } catch {
      continue; // a corrupt line must not sink the whole read
    }
    if (entry.sessionId === sessionId && typeof entry.ts === "number" && Number.isFinite(entry.ts)) {
      if (latest == null || entry.ts > latest) latest = entry.ts;
    }
  }
  return latest;
}
