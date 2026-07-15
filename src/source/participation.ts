// The participation layer — Podium's central CURATION control: which sessions
// participate in which surfaces. A SessionSource decorator that STAMPS a `role` on
// every session flowing through (from cwd rules + runtime overrides), and optionally
// LENSES the stream to a set of visible roles for one consumer.
//
// This is distinct from a stream's cwd allow-list (the hard SECURITY boundary that
// prevents leaks). Participation is soft, role-based, and toggleable: it decides what
// is worth SHOWING, not what is forbidden. The same class serves both a main surface
// (visibleRoles = {main}) and a future backplane view (visibleRoles = {backplane}).

import type {
  SessionRecord,
  SessionRole,
  SessionSource,
  SourceEvent,
} from "./types.ts";

/** Assign a role to a session by matching its cwd. First matching rule wins; a session
 *  that matches nothing stays `main`. Match is a path prefix (so a repo root covers its
 *  worktrees/subdirs). */
export interface ParticipationRule {
  cwdPrefix: string;
  role: SessionRole;
}

export interface ParticipationOptions {
  /** cwd → role rules, evaluated in order (first match wins). */
  rules?: ParticipationRule[];
  /** If set, only sessions whose (stamped) role is in this set pass through — the rest
   *  are dropped, along with their tool events. Omit to stamp roles without filtering
   *  (every consumer then decides for itself). */
  visibleRoles?: Set<SessionRole>;
}

export class ParticipationSource implements SessionSource {
  private readonly rules: ParticipationRule[];
  private readonly visibleRoles: Set<SessionRole> | null;
  /** Runtime per-session overrides (the "toggles") — win over cwd rules. */
  private readonly overrides = new Map<string, SessionRole>();

  constructor(
    private readonly inner: SessionSource,
    options: ParticipationOptions = {},
  ) {
    this.rules = options.rules ?? [];
    this.visibleRoles = options.visibleRoles ?? null;
  }

  /** Force a session's role at runtime (e.g. mark a live session backplane). */
  setRole(sessionId: string, role: SessionRole): void {
    this.overrides.set(sessionId, role);
  }
  clearRole(sessionId: string): void {
    this.overrides.delete(sessionId);
  }

  private roleFor(s: SessionRecord): SessionRole {
    const override = this.overrides.get(s.sessionId);
    if (override) return override;
    for (const rule of this.rules) {
      if (s.cwd === rule.cwdPrefix || s.cwd.startsWith(rule.cwdPrefix + "/")) {
        return rule.role;
      }
    }
    return "main";
  }

  private stamp(s: SessionRecord): SessionRecord {
    return { ...s, role: this.roleFor(s) };
  }

  private visible(role: SessionRole): boolean {
    return this.visibleRoles == null || this.visibleRoles.has(role);
  }

  start(): Promise<void> {
    return this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }

  snapshot(): SessionRecord[] {
    return this.inner
      .snapshot()
      .map((s) => this.stamp(s))
      .filter((s) => this.visible(s.role ?? "main"));
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    return this.inner.subscribe((event) => {
      if (event.kind === "sessions") {
        const stamped = event.sessions
          .map((s) => this.stamp(s))
          .filter((s) => this.visible(s.role ?? "main"));
        listener({ kind: "sessions", sessions: stamped });
        return;
      }
      // A tool/transition event carries only a sessionId — resolve the owning session's
      // role from the current (unstamped) snapshot, same lookup FilteringSessionSource
      // uses for cwd. Fail CLOSED: an unknown session's events drop when a lens is active.
      if (this.visibleRoles == null) {
        listener(event);
        return;
      }
      const sessionId = event.kind === "tool" ? event.tool.sessionId : event.kind === "prompt" ? event.prompt.sessionId : event.transition.sessionId;
      const owner = this.inner.snapshot().find((s) => s.sessionId === sessionId);
      if (owner != null && this.visible(this.roleFor(owner))) {
        listener(event);
      }
    });
  }
}
