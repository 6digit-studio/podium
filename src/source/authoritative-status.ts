// AuthoritativeStatusSource — a decorator that lets an EXTERNAL, authoritative
// "turn ended" signal override the disk-derived status.
//
// Podium's status is otherwise a pure projection of the on-disk journals: each
// snapshot re-derives status from `now() - lastActivity` (journal.ts deriveStatus),
// which can only GUESS that a quiet session is done ("idle after 60s of silence").
// A Claude Code Stop hook knows the truth the instant a turn ends and POSTs it to
// Podium; this decorator records that and flips the session's status to `idle`
// authoritatively and immediately — no 60s fuzz.
//
// RECENCY-GATED, and that gate is the whole correctness story: a recorded stop
// overrides status ONLY while no journal entry is newer than it. The moment real
// activity arrives (the human replies, the agent resumes → `lastActivity > stopTs`),
// the override self-expires and the disk projection takes back over. Without this a
// resumed session would stick on `idle` forever.
//
// It also re-emits: recording a stop pushes a fresh (overridden) snapshot AND a
// `{kind:"transition"}` event, so live consumers (the wall, and the Arbiter-wake
// monitor) see the flip and the transition immediately, not on the next disk tick.

import type { SessionRecord, SessionSource, SessionTransition, SourceEvent } from "./types.ts";

export class AuthoritativeStatusSource implements SessionSource {
  // sessionId → epoch ms of the last authoritative stop. Small and self-pruning
  // (an entry is dropped the moment newer disk activity supersedes it).
  private readonly stops = new Map<string, number>();
  private readonly listeners = new Set<(event: SourceEvent) => void>();

  constructor(private readonly inner: SessionSource) {}

  start(): Promise<void> {
    return this.inner.start();
  }

  stop(): void {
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

  /**
   * Record an authoritative transition. Overrides the session's status until real
   * disk activity supersedes it, then re-emits so consumers see the flip live.
   */
  record(transition: SessionTransition): void {
    // Only "stop" today. Guard so a future wire value can't silently misbehave.
    if (transition.event !== "stop") return;
    this.stops.set(transition.sessionId, transition.ts);

    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener({ kind: "sessions", sessions: snapshot });
      listener({ kind: "transition", transition });
    }
  }

  /** Apply the recency-gated override to one record. */
  private apply(session: SessionRecord): SessionRecord {
    const stopTs = this.stops.get(session.sessionId);
    if (stopTs == null) return session;
    // Real activity newer than the stop → the override is void; drop it and pass through.
    if (session.lastActivity > stopTs) {
      this.stops.delete(session.sessionId);
      return session;
    }
    // Authoritative: the turn is over — no spinner, awaiting the human.
    return { ...session, status: "idle", working: false };
  }

  private decorate(event: SourceEvent): SourceEvent {
    if (event.kind === "sessions") {
      return { kind: "sessions", sessions: event.sessions.map((s) => this.apply(s)) };
    }
    return event;
  }
}
