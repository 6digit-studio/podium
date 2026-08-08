// arbiter-marker.ts — the durable "who is the Arbiter" marker, read side.
//
// ~/.6digit-cordial/arbiter.json {transport, herdrPane, <harness>SessionId, since} is the
// durable source of truth for WHERE the Arbiter is sitting and WHICH session it is (the
// loop-guard identity). Podium's per-process role override dies with a process; this file
// survives everything, and the wake organs read it live each time they need to deliver.
//
// The WRITE side is `mark-self` in 6digit-arbiter — its ONLY writer. Everything here is
// read-only.
//
// The `zmxSession` field is gone (2026-08-08). mark-self stopped writing it when zmx was
// removed, and a reader that still accepted it would keep alive the exact shape that broke
// this file's siblings twice: keying on one address field and reading its absence as "no
// seat". The address is `herdrPane`; the identity is whichever *SessionId the active
// harness stamped (SEAT-CONTRACT §1.4).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Overridable for tests (mirrors mark-self's $ARBITER_MARKER); default is canonical. */
export const MARKER_PATH = process.env.ARBITER_MARKER ?? join(homedir(), ".6digit-cordial", "arbiter.json");

export type ArbiterMarker = {
  /** The Arbiter's herdr pane (e.g. `wC:p2`) — the seat's address. */
  herdrPane?: string;
  /**
   * The Arbiter's Claude session id (from $CLAUDE_CODE_SESSION_ID at mark time), or
   * null if unknown. AUTHORITATIVE identity for the turn-end loop guard: a transition
   * whose session_id equals this is the Arbiter's OWN turn-end and must never wake it.
   */
  claudeSessionId: string | null;
  /** The Arbiter's pi harness session id (from $PI_SESSION_ID at mark time) — the
   *  loop-guard identity when the seat runs under pi instead of Claude Code. */
  piSessionId: string | null;
  /** The Arbiter's OMP harness session id (derived from the on-disk journal at mark
   *  time) — the loop-guard identity when the seat runs under OMP, pi's descendant.
   *  OMP exports no *_SESSION_ID env, so mark-self derives it from the newest journal
   *  uuid under ~/.omp/agent/sessions, exactly as Podium's reader does. */
  ompSessionId: string | null;
  /** Epoch ms when this session was marked. */
  since: number;
};

/** Read the durable marker. null = no arbiter marked (a valid resting state). */
export function readArbiterMarker(path = MARKER_PATH): ArbiterMarker | null {
  try {
    const m = JSON.parse(readFileSync(path, "utf8")) as Partial<ArbiterMarker>;
    // A marker that names no pane names no seat. Note this is an ADDRESS test, not an
    // identity test: a marker with a pane and no session id parses fine here and is
    // refused later, at delivery, where the loop-guard consequence lives.
    if (typeof m.herdrPane !== "string") return null;
    return {
      herdrPane: typeof m.herdrPane === "string" && m.herdrPane.length > 0 ? m.herdrPane : undefined,
      claudeSessionId: typeof m.claudeSessionId === "string" && m.claudeSessionId.length > 0 ? m.claudeSessionId : null,
      piSessionId: typeof m.piSessionId === "string" && m.piSessionId.length > 0 ? m.piSessionId : null,
      ompSessionId: typeof m.ompSessionId === "string" && m.ompSessionId.length > 0 ? m.ompSessionId : null,
      since: typeof m.since === "number" ? m.since : 0,
    };
  } catch {
    return null;
  }
}
