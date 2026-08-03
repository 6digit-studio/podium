// backplane.ts — WHO is the coordination fabric, as opposed to WORK BEING DONE ON IT.
//
// The wake organs must never wake the Arbiter about the backplane narrating itself.
// Victoria is a coordinated agent: her ambient turns fire every ~45s on a clock, she
// speaks to the wall, and none of it is a landing anyone commissioned. That noise is
// what the suppression exists for.
//
// ── THE 2026-08-03 SPINE HOLE ────────────────────────────────────────────────────
// The suppression used to key on CWD: `session.cwd.startsWith(~/src/6digit-victoria)`.
// That lens cannot tell Victoria HERSELF from a worker sent to FIX her, and it got the
// classification exactly backwards in practice:
//
//   * Victoria's own session is invisible to Podium by construction. cordial's
//     victoria-service.ts:188-192 parks her journal in ~/.6digit-cordial/victoria-session
//     — deliberately OUTSIDE every root Podium scans (~/.claude/projects,
//     ~/.pi/agent/sessions, ~/.omp/agent/sessions). She has never been a SessionRecord,
//     so the cwd guard has never once matched her.
//   * Every session it DID match was a worker. All five sessions the gate ever stamped
//     "backplane repo" (wake.out.log) were real work in her repo — four Lars-driven
//     claude sessions and the commissioned omp fix-session
//     019fc624-e63e-7000-b126-b17271732309, which landed 9304f1d ("kill the bus-WS
//     reconnect storm at the root") and whose turn-end never reached the Arbiter.
//
// So the guard suppressed nothing it was built for and swallowed every landing in the
// repo. The fix is to key on the thing that actually makes a session Victoria's: the
// IDENTITY cordial mints for her (victoria-service.ts:186-187), not the ground she
// happens to stand on. Working on the backplane is work; being the backplane is not.
//
// Identity survives the belt-and-suspenders being dropped: victoria-service.ts:188-190
// calls the out-of-scan session dir a temporary measure. The day her journal lands in a
// scanned root she becomes a SessionRecord — and this predicate, unlike the cwd test,
// will actually catch her.

/**
 * The id cordial mints for Victoria's persistent pi session: `cordial-victoria-<ISO ts>`,
 * fresh per boot (victoria-service.ts:186-187). The prefix is the stable part.
 */
const VICTORIA_SESSION_PREFIX = "cordial-victoria-";

/**
 * The explicit override cordial honours for that id (`CORDIAL_VICTORIA_SESSION_ID`). Read
 * here from the SAME env the minting side reads, exactly as both organs already share
 * `CORDIAL_VICTORIA_REPO` — an operator who renames her session must not silently unmask
 * her narration into the Arbiter's feed. Read at call time so a test (or a relaunch under
 * a different id) takes effect without a module reload.
 */
function victoriaSessionIdOverride(): string | null {
  const v = process.env.CORDIAL_VICTORIA_SESSION_ID;
  return v && v.length > 0 ? v : null;
}

/**
 * Is this session the BACKPLANE ITSELF — a coordination agent narrating, rather than a
 * worker reporting a landing?
 *
 * Keyed on the minted identity alone. A commissioned worker (a fix-session, a scout, Lars
 * at a terminal) carries a harness-generated uuid no matter which repo it opens, so it is
 * never mistaken for the fabric; Victoria carries her mint no matter where she runs, so
 * she is never mistaken for a worker.
 */
export function isBackplaneAgentSession(sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  if (sessionId.startsWith(VICTORIA_SESSION_PREFIX)) return true;
  return sessionId === victoriaSessionIdOverride();
}

/** The one reason string both organs report, so the log reads the same either side. */
export const BACKPLANE_AGENT_WHY = "backplane agent (Victoria's own ambient session)";
