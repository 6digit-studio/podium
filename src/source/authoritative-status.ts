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
  private readonly stops = new Map<string, number>(); // sessionId → last authoritative stop ts
  private readonly beats = new Map<string, number>(); // sessionId → last heartbeat ts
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
      const snapshot = this.snapshot();
      for (const listener of this.listeners) {
        listener({ kind: "sessions", sessions: snapshot });
        listener({ kind: "transition", transition });
      }
      return;
    }
    if (event === "beat") {
      // A beat means the session is alive and working. Track it, un-flag any prior death
      // (resurrected), and drop a stale stop override (it resumed). No snapshot re-emit:
      // liveness isn't a status flip — the journal already derives "working".
      this.beats.set(sessionId, ts);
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
        continue;
      }
      if (this.deadFlagged.has(sessionId)) continue;
      if (now - beatTs <= this.hangMs) continue; // still within the alive window
      const stop = this.stops.get(sessionId) ?? 0;
      if (stop >= beatTs) continue; // ended cleanly after its last beat — not dead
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
