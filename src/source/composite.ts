// Fan-in multiple SessionSources (Claude Code + Cursor + …) into one Podium feed.

import type { SessionRecord, SessionSource, SourceEvent } from "./types.ts";

export interface RepoListingSource {
  knownRepos(): string[];
}

function hasKnownRepos(source: SessionSource): source is SessionSource & RepoListingSource {
  return typeof (source as Partial<RepoListingSource>).knownRepos === "function";
}

export class CompositeSessionSource implements SessionSource {
  private readonly sources: SessionSource[];

  constructor(sources: SessionSource[]) {
    this.sources = sources;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    const unsubs = this.sources.map((source) =>
      source.subscribe((event) => {
        if (event.kind === "sessions") {
          listener({ kind: "sessions", sessions: this.snapshot() });
        } else {
          listener(event);
        }
      }),
    );
    return () => {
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
