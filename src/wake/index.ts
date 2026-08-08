// wake/index.ts — the standalone Arbiter WAKE service (com.6digit.wake).
//
// A SEPARATE always-up process, sibling to Podium — NOT part of Podium's server and NOT
// part of the cordial launcher/supervisor. It is a dumb-substrate PARTICIPANT: it READS
// Podium's read model over localhost (:7878 /events) and does the one thing the presence
// stack must never own — waking the marked Arbiter.
//
// Why standalone (the whole point of this file existing):
//   - Podium stays the DUMB substrate. The wake is a separate SMART participant that reads
//     it — never folded in, so a wake bug can never take the read model down.
//   - The cordial supervisor governs ONLY presence (stream + narrate + surfaces). Wake-ups
//     used to ride the supervisor and therefore died when the launcher closed. Now they
//     have their own launchd agent (RunAtLoad + KeepAlive), so an Arbiter gets woken no
//     matter what the launcher is doing.
//
// It starts THREE organs against the same Podium /events stream:
//   - startTurnEndWake    — worker turn-ends → gated → durable-spooled agent sink → persona-send
//   - startDeathWake      — crashed/hung sessions → wake the Arbiter
//   - startLarsDirectWake — Lars's direct (UNMARKED) prompts to workers → provenance-
//                           filtered → the same spool-first clamped agent sink
// All resolve the seat live and deliver through persona-send, the transport-agnostic seam.

import { startDeathWake } from "./death-wake";
import { startLarsDirectWake } from "./lars-direct-wake";
import { startTurnEndWake } from "./turn-end-wake";

const PODIUM_URL = process.env.CORDIAL_PODIUM_URL ?? "http://127.0.0.1:7878";

console.log(`[wake] standalone Arbiter wake service starting — reading Podium at ${PODIUM_URL}`);

// The death-wake: watch Podium for crashed/hung sessions and wake the Arbiter.
const deathWake = startDeathWake();

// The turn-end wake: watch Podium for worker turn-ends and deliver batched briefs into the
// marked Arbiter session. Exactly ONE consumer home = this service, so no double-delivery.
const turnEndWake = startTurnEndWake();

// The lars-direct wake: watch Podium for UNMARKED (= Lars-direct) prompts to workers and
// surface them into the marked Arbiter session — the proactive twin of the lastPrompt poll
// (belief: 6digit-arbiter/concepts/frag-arbiter-read-lars-direct.md).
const larsDirectWake = startLarsDirectWake();

console.log("[wake] all three organs live (turn-end + death + lars-direct); waking the marked Arbiter on surprise");

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[wake] shutting down — stopping all organs");
  turnEndWake.stop();
  larsDirectWake.stop();
  deathWake.stop();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);
