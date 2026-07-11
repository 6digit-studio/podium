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
const BEAT_PRUNE_MS = 60 * 60_000; // forget beats older than an hour (bounded memory)

export interface AuthoritativeStatusOptions {
  /** Silent-after-last-beat window before a session is declared dead/hung. */
  hangMs?: number;
  /** How often the death detector sweeps. */
  deathCheckMs?: number;
}

export class AuthoritativeStatusSource implements SessionSource {
  private readonly stops = new Map<string, number>(); // sessionId → last authoritative stop ts (status-override only)
  private readonly beats = new Map<string, number>(); // sessionId → last heartbeat ts (hang-window timing only)
  // sessionId → currently mid-turn (a beat was processed with no stop processed since).
  // Arrival/processing-order truth, deliberately NOT derived from `ts` — see header note.
  private readonly armed = new Set<string>();
  private readonly deadFlagged = new Set<string>(); // emitted "dead" already (don't repeat)
  private readonly listeners = new Set<(event: SourceEvent) => void>();
  private readonly hangMs: number;
  private readonly deathCheckMs: number;
  private deathTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly inner: SessionSource, options: AuthoritativeStatusOptions = {}) {
    this.hangMs = options.hangMs ?? DEFAULT_HANG_MS;
    this.deathCheckMs = options.deathCheckMs ?? DEFAULT_DEATH_CHECK_MS;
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

  /** Record an authoritative transition ("stop" or "beat"). "dead" is emitted, not ingested. */
  record(transition: SessionTransition): void {
    const { sessionId, event, ts } = transition;
    if (event === "stop") {
      this.stops.set(sessionId, ts);
      // Authoritative and unconditional: the turn ended cleanly, so death-detection
      // disarms NOW regardless of what `ts` says (see header note — `ts` is not trusted
      // for ordering). Subsequent beat-silence is expected idle, not a hang.
      this.armed.delete(sessionId);
      const snapshot = this.snapshot();
      for (const listener of this.listeners) {
        listener({ kind: "sessions", sessions: snapshot });
        listener({ kind: "transition", transition });
      }
      return;
    }
    if (event === "beat") {
      // A beat means the session is alive and working. Track it, (re-)arm death
      // detection — the first beat after a stop means a fresh turn started — un-flag
      // any prior death (resurrected), and drop a stale stop override (it resumed). No
      // snapshot re-emit: liveness isn't a status flip — the journal already derives
      // "working".
      this.beats.set(sessionId, ts);
      this.armed.add(sessionId);
      this.deadFlagged.delete(sessionId);
      const stop = this.stops.get(sessionId);
      if (stop != null && ts > stop) this.stops.delete(sessionId);
      return;
    }
    // "dead" is never ingested — ignore defensively.
  }

  /** Detect sessions that were beating and went silent without a clean stop. */
  private checkDeaths(): void {
    const now = Date.now();
    for (const [sessionId, beatTs] of this.beats) {
      if (now - beatTs > BEAT_PRUNE_MS) {
        this.beats.delete(sessionId);
        this.deadFlagged.delete(sessionId);
        this.armed.delete(sessionId);
        continue;
      }
      if (this.deadFlagged.has(sessionId)) continue;
      if (!this.armed.has(sessionId)) continue; // disarmed by a stop — cleanly idle, not dead
      if (now - beatTs <= this.hangMs) continue; // still within the alive window
      // Was working, went silent, never said stop → crashed or hung mid-turn.
      this.deadFlagged.add(sessionId);
      const transition: SessionTransition = { sessionId, event: "dead", ts: beatTs };
      for (const listener of this.listeners) listener({ kind: "transition", transition });
    }
  }

  /** Apply the recency-gated stop override to one record. */
  private apply(session: SessionRecord): SessionRecord {
    const stopTs = this.stops.get(session.sessionId);
    if (stopTs == null) return session;
    if (session.lastActivity > stopTs) {
      this.stops.delete(session.sessionId);
      return session;
    }
    return { ...session, status: "idle", working: false };
  }

  private decorate(event: SourceEvent): SourceEvent {
    if (event.kind === "sessions") {
      return { kind: "sessions", sessions: event.sessions.map((s) => this.apply(s)) };
    }
    return event;
  }
}
