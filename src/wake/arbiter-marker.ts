// arbiter-marker.ts — the durable "who is the Arbiter" marker, read side.
//
// ~/.6digit-cordial/arbiter.json {zmxSession, claudeSessionId, since} is the durable
// source of truth for WHICH zmx session is the Arbiter and WHAT its Claude session id
// is (the loop-guard identity). Podium's per-process role override dies with a process;
// this file survives everything, and every wake organ in the governor (death-wake,
// turn-end-wake) reads it live each time it needs to deliver.
//
// The WRITE side lives in cordial (mark-self / arbiter.ts markArbiter) — the governor
// only ever READS the marker.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Overridable for tests (mirrors mark-self's $ARBITER_MARKER); default is canonical. */
export const MARKER_PATH = process.env.ARBITER_MARKER ?? join(homedir(), ".6digit-cordial", "arbiter.json");

export type ArbiterMarker = {
  /** zmx session name (a supacode surface: `supa-<surfaceID>`) — null under herdr. */
  zmxSession: string | null;
  /** The Arbiter's herdr pane (e.g. `wC:p2`) when the seat rides herdr — the primary regime. */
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
    // Under herdr the marker has no zmxSession (it is null, not omitted) but still
    // names the seat — an absent address is NOT an absent marker. Accept herdrPane
    // as the herdr seat's address so the reader works across both regimes.
    if (typeof m.zmxSession !== "string" && typeof m.herdrPane !== "string") return null;
    return {
      zmxSession: typeof m.zmxSession === "string" && m.zmxSession.length > 0 ? m.zmxSession : null,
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
