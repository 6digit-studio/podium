// AuthoritativeStatusSource — the authoritative-liveness layer over the disk projection.
//
// Podium's status is otherwise a pure projection of the on-disk journals: each snapshot
// re-derives status from `now() - lastActivity` (journal.ts deriveStatus), which can only
// GUESS that a quiet session is done ("idle after 60s") and only notices a DEAD session
// when its transcript finally goes stale (~30 min). Two authoritative hook signals fix
// both ends, POSTed to Podium /transitions:
//
//   - "stop"  — a Claude Stop hook: the turn ended cleanly. Flip status → idle, NOW,
//               recency-gated (the override self-expires the moment newer journal
//               activity supersedes it, so a resumed session doesn't stick).
//   - "beat"  — a Claude PostToolUse hook: the session is alive and churning right now.
//               We track the last beat per session and, on a timer, detect a session
//               that WAS beating and then went silent WITHOUT a clean stop → it crashed
//               or hung mid-turn. That emits an authoritative "dead" transition, which
//               the supervisor's death-wake turns into an Arbiter wake. This is the case
//               the Stop hook can't cover (a crash never fires Stop).
//
// It re-emits: recording a stop pushes a fresh (overridden) snapshot AND a transition;
// the death detector pushes a "dead" transition. Live consumers (the wall, the
// Arbiter-wake monitor, the supervisor death-wake) see them immediately.
//
// TOOL-IN-FLIGHT is a second, independent suppression on top of arm/disarm (added
// 2026-07-11 after a false "SESSION DIED" wake against a session grinding an 8-minute
// no-cache regression suite as a single Bash tool call). PostToolUse ("beat") fires only
// AFTER a tool completes — during a long-running tool there are NO beats, so the armed
// session looks silent past `hangMs` even though it's alive at high CPU. There was no
// "a tool STARTED" signal to tell death-detection to hold off. Fix: a PreToolUse hook
// posts "tool-start"; we track it per-session and `checkDeaths` skips any session that is
// currently tool-in-flight, independent of how long it's been silent. Cleared by the
// matching "beat" (tool finished) or by "stop" (turn ended, whichever tool triggered it
// abandoned). Known residual, intentionally NOT fixed here: a genuinely WEDGED tool
// (tool-start with no PostToolUse ever) stays in-flight forever, so death never fires for
// it — acceptable versus false-firing on every long legitimate tool. The backstop for the
// wedged case is zmx terminal-activity (a frozen `zmx history <session>` buffer across a
// poll interval = truly stuck) — empirically proven to work, not yet wired in here.
//
// ARM/DISARM is by PROCESSING ORDER, never by the transition's own `ts` field (found
// live 2026-07-11: session 75F2029A-B335-484E-92FE-BE5E18D8A0E3 logged 14 clean beats
// then one stop — nothing after — yet still got a false "SESSION DIED" wake). Root
// cause: each hook stamps `ts` INSIDE its own short-lived python3 subprocess at POST
// time, not at the tool/turn-completion moment, and this box runs many concurrent
// sessions (subprocess-spawn jitter is real, not theoretical — hundreds of beats per
// hour). Under load a `beat`'s subprocess can be scheduled late enough that its `ts`
// numerically exceeds a `stop` recorded afterward, even though the stop was the LAST
// thing this source actually processed for that session. Comparing `stop >= beatTs`
// trusted that client clock and was wrong. `armed` is a plain boolean flipped by
// `record()` call order (this process's own synchronous event loop — no client clock
// involved): a `beat` arms, a `stop` disarms, unconditionally. `checkDeaths` only ever
// fires for a session that is currently armed.

import type { SessionRecord, SessionSource, SessionTransition, SourceEvent } from "./types.ts";

// Silent-after-last-beat window before a session is declared dead/hung. Conservative
// by default: a death-wake ("SESSION DIED") is alarming, so we'd rather catch a genuine
// crash 5 min late than false-positive a long tool-less generation. Tunable via env.
const DEFAULT_HANG_MS = Number.parseInt(process.env.PODIUM_HANG_MS ?? "300000", 10);
const DEFAULT_DEATH_CHECK_MS = Number.parseInt(process.env.PODIUM_DEATH_CHECK_MS ?? "30000", 10);
// A session that went silent past `hangMs` must be observed quiet across THIS many
// CONSECUTIVE sweeps before it is declared dead. Earned 2026-08-12 (fourth false
// "SESSION DIED" of the day): a session doing long generative work — a survey
// sub-agent, a design thread mid-think — can sit beat-less and tool-less past hangMs
// while genuinely alive, and a single past-threshold sweep false-fires. A real crash
// never beats again, so confirmation only delays genuine detection by
// `deathCheckMs * (confirm - 1)` (~60s at defaults) — a trivial cost against the
// harm of waking the Arbiter over a live session. Reset on any beat/tool-start/stop.
const DEFAULT_DEATH_CONFIRM = 3;
const BEAT_PRUNE_MS = 60 * 60_000; // forget beats older than an hour (bounded memory)

/** A setInterval handle, given a stable name so callers don't reference the impl helper. */
export type DeathTimer = ReturnType<typeof setInterval>;

export interface AuthoritativeStatusOptions {
  /** Silent-after-last-beat window before a session is declared dead/hung. */
  hangMs?: number;
  /** How often the death detector sweeps. */
  deathCheckMs?: number;
  /** Consecutive past-threshold sweeps required before a death is declared. */
  deathConfirm?: number;
}


export class AuthoritativeStatusSource implements SessionSource {
  private readonly stops = new Map<string, number>(); // sessionId → last authoritative stop ts (status-override only)
  // sessionId → the zmx LANE it runs inside (learned from any transition that carries it).
  // Harness-agnostic identity: normalize every session onto its lane so signals/cards key
  // on an id that survives the harness (Claude today; Codex/Cursor later) and resolves back
  // to the actual work. The journal projection can't know the lane; the hook carries it.
  private readonly zmxBySession = new Map<string, string>();
  private readonly beats = new Map<string, number>(); // sessionId → last heartbeat ts (hang-window timing only)
  // sessionId → currently mid-turn (a beat was processed with no stop processed since).
  // Arrival/processing-order truth, deliberately NOT derived from `ts` — see header note.
  private readonly armed = new Set<string>();
  // sessionId → a tool is currently running (tool-start seen, no matching beat/stop yet).
  // Independent of `armed` — suppresses checkDeaths regardless of hangMs. See header note.
  private readonly toolInFlight = new Set<string>();
  private readonly deadFlagged = new Set<string>(); // emitted "dead" already (don't repeat)
  // sessionId → consecutive sweeps observed quiet past hangMs (confirmation debounce).
  private readonly suspects = new Map<string, number>();
  private readonly listeners = new Set<(event: SourceEvent) => void>();
  private readonly hangMs: number;
  private readonly deathCheckMs: number;
  private readonly deathConfirm: number;
  private deathTimer: DeathTimer | null = null;

  constructor(private readonly inner: SessionSource, options: AuthoritativeStatusOptions = {}) {
    this.hangMs = options.hangMs ?? DEFAULT_HANG_MS;
    this.deathCheckMs = options.deathCheckMs ?? DEFAULT_DEATH_CHECK_MS;
    this.deathConfirm = options.deathConfirm ?? DEFAULT_DEATH_CONFIRM;
  }

  async start(): Promise<void> {
    await this.inner.start();
    this.deathTimer = setInterval(() => this.checkDeaths(), this.deathCheckMs);
    if (typeof this.deathTimer.unref === "function") this.deathTimer.unref();
  }

  stop(): void {
    if (this.deathTimer != null) {
      clearInterval(this.deathTimer);
      this.deathTimer = null;
    }
    this.inner.stop();
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    const unsubInner = this.inner.subscribe((event) => listener(this.decorate(event)));
    return () => {
      this.listeners.delete(listener);
      unsubInner();
    };
  }

  snapshot(): SessionRecord[] {
    return this.inner.snapshot().map((s) => this.apply(s));
  }

  /** Record an authoritative transition ("stop", "beat", or "tool-start"). "dead" is emitted, not ingested. */
  record(transition: SessionTransition): void {
    const { sessionId, event, ts, zmxSession } = transition;
    // Learn the lane on ANY carrying transition (stop/beat/tool-start all fire the hook),
    // independent of event. Once known it sticks — the pairing is stable for the session's
    // life. This is what puts `zmxSession` on the /sessions record (via apply()).
    if (zmxSession != null && zmxSession !== "") this.zmxBySession.set(sessionId, zmxSession);
    if (event === "stop") {
      this.stops.set(sessionId, ts);
      // Authoritative and unconditional: the turn ended cleanly, so death-detection
      // disarms NOW regardless of what `ts` says (see header note — `ts` is not trusted
      // for ordering). Subsequent beat-silence is expected idle, not a hang.
      this.armed.delete(sessionId);
      this.toolInFlight.delete(sessionId); // whatever tool triggered this turn is moot now
      this.suspects.delete(sessionId); // a clean stop is never a hang — clearthe debounce
      const snapshot = this.snapshot();
      for (const listener of this.listeners) {
        listener({ kind: "sessions", sessions: snapshot });
        listener({ kind: "transition", transition });
      }
      return;
    }
    if (event === "beat") {
      // A beat means a tool call FINISHED — the session is alive and working. Track it,
      // (re-)arm death detection — the first beat after a stop means a fresh turn
      // started — un-flag any prior death (resurrected), drop a stale stop override (it
      // resumed), and clear tool-in-flight (this is the matching completion for whatever
      // tool-start preceded it).
      this.beats.set(sessionId, ts);
      this.armed.add(sessionId);
      this.deadFlagged.delete(sessionId);
      this.toolInFlight.delete(sessionId);
      this.suspects.delete(sessionId); // a fresh beat proves life — clearthe debounce
      const stop = this.stops.get(sessionId);
      if (stop != null && ts > stop) this.stops.delete(sessionId);
      this.emitTransition(transition);
      return;
    }
    if (event === "tool-start") {
      // A tool call STARTED (PreToolUse). No PostToolUse beat comes until it finishes —
      // for a long-running tool that can be minutes with zero beats — so mark this
      // session tool-in-flight and checkDeaths holds off regardless of hangMs. Does NOT
      // itself arm/disarm or touch `beats`; a session with no beat yet this turn stays
      // exactly as armed/disarmed as it was (see header note on the residual this leaves).
      this.toolInFlight.add(sessionId);
      this.suspects.delete(sessionId); // a tool starting proves life — clearthe debounce
      this.emitTransition(transition);
      return;
    }
    // "dead" is never ingested — ignore defensively.
  }

  /**
   * Relay a transition to subscribers WITHOUT re-emitting a sessions snapshot.
   *
   * EMIT EVERYTHING, IGNORE AT THE CONSUMER (Lars 2026-08-02). Until now `beat` and
   * `tool-start` died here: the state machine consumed them and no subscriber ever saw
   * one. That made this class the one place in the chain that exercised judgment about
   * what downstream deserves — and the judgment was wrong, because the consumers were
   * all written expecting the firehose and filtering it themselves:
   *   - Court's docket already refuses them explicitly (`podium-inlet.ts:94`,
   *     `{ kind: "ignored", why: "heartbeat" }`) and its parser drops any event outside
   *     stop/beat/dead, so `tool-start` never even lands there.
   *   - Court's ROOM has a live `beat → "X is working"` branch (`room/serve.ts:340`) that
   *     was unreachable dead code for as long as this swallow stood.
   *   - Both wakes gate hard on their own event (`turn-end-wake.ts:667` stop only,
   *     `death-wake.ts:116` dead only), so neither can be woken by liveness.
   * The wire already carried a per-tool-call `kind:"tool"` firehose, so this is the
   * producer becoming consistent with itself, not a new class of volume.
   *
   * NO SNAPSHOT with these two: liveness is not a status flip — the journal projection
   * already derives "working" — and a snapshot per beat would be the actually-expensive
   * frame (every session, every heartbeat).
   */
  private emitTransition(transition: SessionTransition): void {
    for (const listener of this.listeners) listener({ kind: "transition", transition });
  }

  /** Detect sessions that were beating and went silent without a clean stop. */
  private checkDeaths(): void {
    const now = Date.now();
    for (const [sessionId, beatTs] of this.beats) {
      if (now - beatTs > BEAT_PRUNE_MS) {
        this.beats.delete(sessionId);
        this.deadFlagged.delete(sessionId);
        this.armed.delete(sessionId);
        this.toolInFlight.delete(sessionId);
        this.suspects.delete(sessionId);
        continue;
      }
      if (this.deadFlagged.has(sessionId)) continue;
      if (!this.armed.has(sessionId)) continue; // disarmed by a stop — cleanly idle, not dead
      if (this.toolInFlight.has(sessionId)) continue; // a tool is running — alive, just beat-less
      if (now - beatTs <= this.hangMs) {
        this.suspects.delete(sessionId); // back inside the alive window — not a candidate
        continue;
      }
      // Past the hang window while armed: a suspected hang. It must STAY quiet across
      // `deathConfirm` consecutive sweeps before we call it dead — a real crash never
      // beats/arcs again, so confirmation costs only `deathCheckMs * (confirm-1)` on
      // genuine deaths, and it kills the class where a session merely STALLS past
      // hangMs (long generative work, no tool calls) then recovers and keeps going.
      const n = (this.suspects.get(sessionId) ?? 0) + 1;
      if (n < this.deathConfirm) {
        this.suspects.set(sessionId, n);
        continue;
      }
      this.suspects.delete(sessionId);
      this.deadFlagged.add(sessionId);
      const transition: SessionTransition = { sessionId, event: "dead", ts: beatTs };
      for (const listener of this.listeners) listener({ kind: "transition", transition });
    }
  }

  /**
   * Decorate one record: attach the learned zmx lane, then apply the recency-gated stop
   * override. The lane is harness-agnostic identity that the journal projection can't know,
   * so it's stamped here on every snapshot (not just when a stop override is active).
   */
  private apply(session: SessionRecord): SessionRecord {
    const lane = this.zmxBySession.get(session.sessionId);
    const withLane = lane != null ? { ...session, zmxSession: lane } : session;
    const stopTs = this.stops.get(session.sessionId);
    if (stopTs == null) return withLane;
    if (session.lastActivity > stopTs) {
      this.stops.delete(session.sessionId);
      return withLane;
    }
    return { ...withLane, status: "idle", working: false };
  }

  private decorate(event: SourceEvent): SourceEvent {
    if (event.kind === "sessions") {
      return { kind: "sessions", sessions: event.sessions.map((s) => this.apply(s)) };
    }
    return event;
  }
}
