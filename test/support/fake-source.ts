import type { SessionRecord, SessionSource, SourceEvent } from "../../src/source/types.ts";

/** A controllable in-memory SessionSource for server/client tests. */
export class FakeSource implements SessionSource {
  private sessions: SessionRecord[];
  private readonly listeners = new Set<(event: SourceEvent) => void>();

  constructor(sessions: SessionRecord[] = []) {
    this.sessions = sessions;
  }

  async start(): Promise<void> {}

  stop(): void {
    this.listeners.clear();
  }

  snapshot(): SessionRecord[] {
    return structuredClone(this.sessions);
  }

  setSessions(sessions: SessionRecord[]): void {
    this.sessions = sessions;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: SourceEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

export function sessionRecord(sessionId: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    harness: "claude-code",
    sessionId,
    agentId: null,
    parentSessionId: null,
    cwd: "/repo",
    gitBranch: "main",
    title: null,
    status: "idle",
    working: false,
    lastActivity: 0,
    lastPromptAt: 0,
    lastText: null,
    lastPrompt: null,
    pendingTool: null,
    latestTool: null,
    toolCallCount: 0,
    isSidechain: false,
    turnCount: 0,
    transcriptPath: null,
    ...overrides,
  };
}
