import type {
  SessionRecord,
  SessionSource,
  SourceEvent,
} from "./types.ts";

// Heuristic correlation window: a herdr terminal's last-heard time and its
// agent-db session's last journal activity should land close together when
// they describe the same live session. Generous enough for idle drift,
// tight enough that two same-cwd sessions an hour apart don't collide.
const DEDUP_WINDOW_MS = 30 * 60_000;
const HERDR_ADDRESS = /^t[0-9a-z]{1,4}$/i;

function isAgentTerminal(s: SessionRecord): boolean {
  return HERDR_ADDRESS.test(s.sessionId) && s.harness !== "herdr";
}

/**
 * DedupSessionSource — collapses the double-render of one logical session:
 * a herdr terminal record (tNNN) and its agent-db record (uuid) describe the
 * same session. v1 heuristic per commission: same harness + same cwd +
 * lastActivity within DEDUP_WINDOW_MS, and ONLY when exactly one candidate
 * matches (ambiguity → keep both; false negatives beat false positives).
 * The surviving record is the agent-db one — it carries transcriptPath,
 * prompts, and tool events the herdr projection lacks.
 */
export class DedupSessionSource implements SessionSource {
  constructor(private readonly inner: SessionSource) {}

  start(): Promise<void> {
    return this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }

  snapshot(): SessionRecord[] {
    return this.dedup(this.inner.snapshot());
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    return this.inner.subscribe((event) => {
      listener(event.kind === "sessions" ? { ...event, sessions: this.dedup(event.sessions) } : event);
    });
  }

  private dedup(records: SessionRecord[]): SessionRecord[] {
    const terminals = records.filter(isAgentTerminal);
    if (terminals.length === 0) return records;
    const others = records.filter((r) => !isAgentTerminal(r));
    const drop = new Set<string>();
    // sessionId → merged record: the agent-db survivor keeps its rich fields
    // (transcriptPath, prompts, tools) and grafts the terminal's address into
    // aliases + the freshest lastActivity, so comms can still address tNNN.
    const merged = new Map<string, SessionRecord>();
    for (const t of terminals) {
      const candidates = others.filter(
        (d) =>
          d.harness === t.harness &&
          d.cwd !== "" &&
          d.cwd === t.cwd &&
          Math.abs(d.lastActivity - t.lastActivity) <= DEDUP_WINDOW_MS,
      );
      if (candidates.length !== 1) continue;
      const d = candidates[0];
      drop.add(t.sessionId);
      merged.set(d.sessionId, {
        ...d,
        lastActivity: Math.max(d.lastActivity, t.lastActivity),
        aliases: [...new Set([...(d.aliases ?? []), t.sessionId, ...(t.aliases ?? [])])],
      });
    }
    if (drop.size === 0) return records;
    return records
      .filter((r) => !drop.has(r.sessionId))
      .map((r) => merged.get(r.sessionId) ?? r);
  }
}
