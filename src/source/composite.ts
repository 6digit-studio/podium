// Fan-in multiple SessionSources (Claude Code + Cursor + …) into one Podium feed.

import type { SessionRecord, SessionSource, SourceEvent } from "./types.ts";

export interface RepoListingSource {
  knownRepos(): string[];
}

function hasKnownRepos(source: SessionSource): source is SessionSource & RepoListingSource {
  return typeof (source as Partial<RepoListingSource>).knownRepos === "function";
}

export interface CompositeSessionSourceOptions {
  /**
   * Coalesce window (ms) for `sessions` snapshots. A child emits a full
   * snapshot on every journal ingest (per byte-append across dozens of files),
   * which fanned out as dozens of full-array broadcasts per second. We throttle
   * leading-edge: the first snapshot after idle goes out immediately (the UI
   * stays snappy), then a burst is capped to one emit per window with a single
   * trailing catch-up so the final state is never lost. `tool` events are NEVER
   * throttled — live tool streaming is the whole point. Default 120ms (~8/s max).
   */
  coalesceMs?: number;
}

export class CompositeSessionSource implements SessionSource {
  private readonly sources: SessionSource[];
  private readonly coalesceMs: number;

  constructor(sources: SessionSource[], options: CompositeSessionSourceOptions = {}) {
    this.sources = sources;
    this.coalesceMs = options.coalesceMs ?? 120;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    // Leading-edge throttle state for this listener's `sessions` stream.
    let cooldown: ReturnType<typeof setTimeout> | null = null;
    let pending = false;

    const emitSnapshot = () => listener({ kind: "sessions", sessions: this.snapshot() });

    const onCooldownEnd = () => {
      if (pending) {
        pending = false;
        emitSnapshot(); // trailing catch-up — reflects the latest merged state
        cooldown = setTimeout(onCooldownEnd, this.coalesceMs);
      } else {
        cooldown = null; // idle again — next snapshot emits immediately
      }
    };

    const onSessions = () => {
      if (this.coalesceMs <= 0) return emitSnapshot(); // throttle disabled
      if (cooldown == null) {
        emitSnapshot(); // leading edge — immediate
        cooldown = setTimeout(onCooldownEnd, this.coalesceMs);
      } else {
        pending = true; // inside the window — fold into the trailing emit
      }
    };

    const unsubs = this.sources.map((source) =>
      source.subscribe((event) => {
        if (event.kind === "sessions") {
          onSessions();
        } else {
          listener(event); // tool / presence / liveness — never throttled
        }
      }),
    );
    return () => {
      if (cooldown != null) clearTimeout(cooldown);
      for (const unsubscribe of unsubs) unsubscribe();
    };
  }

  knownRepos(): string[] {
    const set = new Set<string>();
    for (const source of this.sources) {
      if (hasKnownRepos(source)) {
        for (const repo of source.knownRepos()) set.add(repo);
      }
    }
    return [...set].sort();
  }

  snapshot(): SessionRecord[] {
    return this.sources
      .flatMap((source) => source.snapshot())
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  async start(): Promise<void> {
    await Promise.all(this.sources.map((source) => source.start()));
  }

  stop(): void {
    for (const source of this.sources) source.stop();
  }
}
