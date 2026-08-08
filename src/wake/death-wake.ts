// death-wake.ts — the supervisor's half of session death-detection.
//
// Podium (always-up, launchd) detects a session that crashed or hung — one that was
// beating (PostToolUse heartbeats) and went silent WITHOUT a clean Stop — and emits
// `{ kind: "transition", event: "dead" }` on its /events stream. This module turns that
// into an Arbiter wake: read the durable marker, zmx-submit into the marked session.
//
// It lives in the STANDALONE WAKE SERVICE (com.6digit.wake), sibling to Podium — NOT in
// the cordial supervisor, and never in narrate. The motivating silent death is narrate
// dying unnoticed, so the death-wake must outlive the presence stack entirely. Its own
// always-up launchd agent gives it exactly that: it reads Podium over localhost and can't
// inherit cordial's outage. ("Always-up" is only true while com.6digit.wake is loaded —
// if it isn't, this never fires.)

import { personaSend } from "/Users/larsde/src/6digit-cordial/src/bun/persona-send";
import { readArbiterMarker } from "./arbiter-marker";
import { lastPlannedExit } from "./planned-exit";

const PODIUM_URL = process.env.CORDIAL_PODIUM_URL ?? "http://127.0.0.1:7878";
// The zmx-submit wrapper (self-discovers ZMX_DIR in bash, so a launchd child works).
const RECONNECT_MS = 3000;
const WAKE_DEDUP_MS = 300_000; // don't re-wake for the same dead session within 5 min
// A recycle stamps the planned-exit ledger immediately before killing its TUI, but the
// death is only DETECTED after the heartbeat-gap threshold (PODIUM_HANG_MS, default 300s)
// plus the sweep interval — so the suppression window must cover the detector's own max
// latency, not wall-clock "seconds." A fixed 120s leaked a bogus death card on a clean
// recycle (observed 2026-07-17: card fired ~5.5min after the stamp). A real crash never
// stamps, so widening the window can only mask the stamped-but-never-killed edge case.
const PODIUM_HANG_MS = Number.parseInt(process.env.PODIUM_HANG_MS ?? "300000", 10);
export const PLANNED_EXIT_WINDOW_MS = PODIUM_HANG_MS + 120_000;

const lastWoke = new Map<string, number>();

/**
 * Pure decision: given a dead session, should we wake the Arbiter? Extracted so the guards
 * are unit-testable (mirrors turn-end-wake's shouldWakeArbiter). `plannedExitAt` is the most
 * recent planned-exit timestamp for this session (epoch ms) or null — the caller reads the
 * ledger and passes it in, keeping this function free of I/O.
 */
export function shouldWakeOnDeath(
  deadSessionId: string,
  arbiterClaudeId: string | null,
  now: number,
  lastWokeForSession: Map<string, number>,
  plannedExitAt: number | null,
): { wake: boolean; why: string } {
  // Don't try to wake the Arbiter about its OWN death — it's dead; its liveness is the
  // keeper's story (arbiter-liveness signal), not a self-delivered wake.
  if (arbiterClaudeId != null && deadSessionId === arbiterClaudeId) {
    return { wake: false, why: "arbiter's own session (can't self-wake)" };
  }
  // RECYCLE, NOT A CRASH: a planned exit stamped within the window means this silence was
  // an intentional baton-pass (recycle killed its own TUI). Suppress — nothing died.
  if (plannedExitAt != null && now - plannedExitAt < PLANNED_EXIT_WINDOW_MS) {
    return { wake: false, why: "planned exit (recycle) — not a crash" };
  }
  if (now - (lastWokeForSession.get(deadSessionId) ?? 0) < WAKE_DEDUP_MS) {
    return { wake: false, why: "de-duped (recent wake for this session)" };
  }
  return { wake: true, why: "silent death (crashed or hung)" };
}

async function wakeArbiter(deadSessionId: string): Promise<void> {
  const marker = readArbiterMarker();
  if (marker == null) {
    console.error("[death-wake] a session died but no Arbiter is marked — nowhere to wake");
    return;
  }
  const now = Date.now();
  const decision = shouldWakeOnDeath(
    deadSessionId,
    marker.claudeSessionId,
    now,
    lastWoke,
    lastPlannedExit(deadSessionId),
  );
  if (!decision.wake) {
    console.error(`[death-wake] not waking for ${deadSessionId}: ${decision.why}`);
    return;
  }
  lastWoke.set(deadSessionId, now);

  const msg =
    `⚠️ SESSION DIED — ${deadSessionId} stopped responding without ending its turn ` +
    `(crashed or hung). It fired no Stop; only its heartbeat gap caught it. Check on it.`;
  // THROUGH THE SEAM, like every other organ. This spawned `zmx-submit` directly —
  // hardwiring one transport in the one organ whose whole job is noticing that
  // something died. persona-send has existed since 2026-07-17 precisely so no caller
  // picks a road, turn-end-wake and lars-direct-wake both use it, and this was simply
  // missed. It mattered on 2026-08-08: zmx has zero live lanes, so every death wake
  // was delivered into nothing and logged a failure nobody read.
  try {
    const sent = await personaSend("arbiter", msg);
    if (!sent.ok) {
      console.error(`[death-wake] persona-send to arbiter via ${sent.transport} failed: ${sent.error}`);
    } else {
      console.log(`[death-wake] woke Arbiter via ${sent.transport} about dead session ${deadSessionId}`);
    }
  } catch (err) {
    console.error(`[death-wake] wake threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Watch Podium's /events for "dead" transitions and wake the Arbiter. Reconnects. */
export function startDeathWake(): { stop: () => void } {
  let ws: WebSocket | null = null;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connect(): void {
    if (stopped) return;
    ws = new WebSocket(`${PODIUM_URL.replace(/^http/, "ws")}/events`);
    ws.onopen = () => console.log(`[death-wake] watching Podium ${PODIUM_URL} for dead sessions`);
    ws.onmessage = (event) => {
      let msg: { kind?: string; transition?: { event?: string; sessionId?: string } };
      try {
        msg = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      if (msg.kind === "transition" && msg.transition?.event === "dead" && msg.transition.sessionId) {
        void wakeArbiter(String(msg.transition.sessionId));
      }
    };
    ws.onclose = () => {
      if (!stopped) reconnectTimer = setTimeout(connect, RECONNECT_MS);
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        /* already closing */
      }
    };
  }

  connect();
  return {
    stop: () => {
      stopped = true;
      if (reconnectTimer != null) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
    },
  };
}
