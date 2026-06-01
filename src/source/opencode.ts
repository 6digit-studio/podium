import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  SessionRecord,
  SessionSource,
  SessionStatus,
  SourceEvent,
} from "./types.ts";

const WORKING_WINDOW = 60_000;
const STALE_WINDOW = 30 * 60_000;
const SPINNER_WINDOW = 18_000;
const TICK_INTERVAL = 5_000;
const DIFF_MAX_LINES = 160;

interface SessionAccumulator {
  sessionId: string;
  agentId: string | null;
  parentSessionId: string | null;
  projectId: string;
  cwd: string;
  title: string | null;
  lastActivity: number;
  lastPromptAt: number;
  lastText: string | null;
  lastPrompt: string | null;
  lastStopReason: "tool_use" | "end_turn" | null;
  turnCount: number;
  toolCallCount: number;
  seenCallIds: Set<string>;
  outstandingTools: Map<string, string>;
  latestTool: { name: string; target?: string } | null;
  timeCreated: number;
  isArchived: boolean;
}

function toolTarget(input: unknown): string | undefined {
  if (input == null || typeof input !== "object") return undefined;
  for (const key of ["file_path", "path", "pattern", "command", "url", "query", "target_directory"]) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function cap(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= DIFF_MAX_LINES) return text;
  return lines.slice(0, DIFF_MAX_LINES).join("\n") + `\n… (${lines.length - DIFF_MAX_LINES} more lines)`;
}

function toolDiff(name: string, input: unknown): { oldText: string; newText: string } | null {
  if (input == null || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "edit":
    case "Edit":
    case "StrReplace":
      return { oldText: cap(str(obj.old_string)), newText: cap(str(obj.new_string)) };
    case "write":
    case "Write":
      return { oldText: "", newText: cap(str(obj.content)) };
    default:
      return null;
  }
}

export interface OpencodeSessionSourceOptions {
  dbPath?: string;
  db?: Database;
  backfillMinutes?: number;
  now?: () => number;
}

export class OpencodeSessionSource implements SessionSource {
  private readonly dbPath: string;
  private readonly injectedDb: Database | null;
  private readonly backfillMinutes: number;
  private readonly now: () => number;

  private db: Database | null = null;
  private sessions = new Map<string, SessionAccumulator>();
  private partCursors = new Map<string, number>();
  /** Part ids already applied at exactly the current cursor ms, per session. The
   *  tail queries `time_updated >= cursor` (not `> cursor`) so a part written in
   *  the same ms as a prior poll's max is not dropped; this set dedupes the
   *  boundary parts we re-fetch each round. */
  private boundaryParts = new Map<string, Set<string>>();
  private lastSessionTimeSeen = 0;
  private tick: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private live = false;
  private started = false;

  constructor(options: OpencodeSessionSourceOptions = {}) {
    this.dbPath = options.dbPath ?? join(homedir(), ".local", "share", "opencode", "opencode.db");
    this.injectedDb = options.db ?? null;
    this.backfillMinutes = options.backfillMinutes ?? 48 * 60;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  knownRepos(): string[] {
    const set = new Set<string>();
    for (const s of this.sessions.values()) if (s.cwd) set.add(s.cwd);
    return [...set].sort();
  }

  snapshot(): SessionRecord[] {
    return [...this.sessions.values()]
      .filter((s) => !s.isArchived)
      .map((s) => this.toRecord(s))
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const db = this.openDb();
    if (db == null) {
      this.emitSessions();
      return;
    }
    this.db = db;
    this.backfill(db);
    this.live = true;
    this.tick = setInterval(() => this.poll(), TICK_INTERVAL);
    this.emitSessions();
  }

  stop(): void {
    if (this.tick != null) {
      clearInterval(this.tick);
      this.tick = null;
    }
    this.listeners.clear();
  }

  private openDb(): Database | null {
    if (this.injectedDb != null) return this.injectedDb;
    if (this.db != null) return this.db;
    if (!existsSync(this.dbPath)) {
      console.error(`[opencode] db not found at ${this.dbPath} — source disabled`);
      return null;
    }
    try {
      return new Database(this.dbPath, { readonly: true });
    } catch (cause) {
      console.error(`[opencode] cannot open ${this.dbPath}:`, cause);
      return null;
    }
  }

  private backfill(db: Database): void {
    const cutoff = this.now() - this.backfillMinutes * 60_000;
    const sessionRows = db
      .query<
        SessionRow,
        [number]
      >(
        `SELECT id, project_id, parent_id, directory, title,
                time_created, time_updated, time_archived
           FROM session
          WHERE time_updated >= ?
            AND time_archived IS NULL`,
      )
      .all(cutoff);
    for (const row of sessionRows) {
      const acc = this.upsertSession(row);
      this.ingestPartsSince(db, acc);
    }
    if (sessionRows.length > 0) {
      this.lastSessionTimeSeen = Math.max(...sessionRows.map((r) => r.time_updated));
    }
  }

  poll(): void {
    const db = this.db ?? this.openDb();
    if (db == null) return;
    if (this.db == null) this.db = db;
    const since = this.lastSessionTimeSeen;
    const changed = db
      .query<SessionRow, [number]>(
        `SELECT id, project_id, parent_id, directory, title,
                time_created, time_updated, time_archived
           FROM session
          WHERE time_updated > ?
            AND time_archived IS NULL`,
      )
      .all(since);
    for (const row of changed) {
      this.upsertSession(row);
    }
    if (changed.length > 0) {
      this.lastSessionTimeSeen = Math.max(...changed.map((r) => r.time_updated));
    }
    for (const acc of this.sessions.values()) {
      this.ingestPartsSince(db, acc);
    }
    this.emitSessions();
  }

  private upsertSession(row: SessionRow): SessionAccumulator {
    let acc = this.sessions.get(row.id);
    if (acc == null) {
      acc = {
        sessionId: row.id,
        agentId: row.parent_id != null ? row.id : null,
        parentSessionId: row.parent_id,
        projectId: row.project_id,
        cwd: row.directory,
        title: row.title,
        lastActivity: row.time_updated,
        lastPromptAt: 0,
        lastText: null,
        lastPrompt: null,
        lastStopReason: null,
        turnCount: 0,
        toolCallCount: 0,
        seenCallIds: new Set(),
        outstandingTools: new Map(),
        latestTool: null,
        timeCreated: row.time_created,
        isArchived: row.time_archived != null,
      };
      this.sessions.set(row.id, acc);
    } else {
      acc.title = row.title;
      acc.timeCreated = row.time_created;
      const archived = row.time_archived != null;
      if (archived) {
        this.sessions.delete(row.id);
        acc.isArchived = true;
      } else {
        acc.lastActivity = Math.max(acc.lastActivity, row.time_updated);
      }
    }
    return acc;
  }

  private ingestPartsSince(db: Database, acc: SessionAccumulator): void {
    const cursor = this.partCursors.get(acc.sessionId) ?? 0;
    const seen = this.boundaryParts.get(acc.sessionId) ?? new Set<string>();
    // `>=` (not `>`): re-fetch parts at the boundary ms so a same-ms straggler
    // isn't lost. `seen` dedupes the boundary parts we already applied.
    const parts = db
      .query<PartRow, [string, number]>(
        `SELECT p.id, p.message_id, p.time_created, p.time_updated,
                json_extract(m.data, '\$.role') AS role,
                json_extract(p.data, '\$.type') AS type,
                json_extract(p.data, '\$.text') AS text,
                json_extract(p.data, '\$.tool') AS tool,
                json_extract(p.data, '\$.callID') AS call_id,
                json_extract(p.data, '\$.state.status') AS tool_status,
                json_extract(p.data, '\$.state.input') AS tool_input
           FROM part p
           JOIN message m ON m.id = p.message_id
          WHERE p.session_id = ?
            AND p.time_updated >= ?
          ORDER BY p.time_created ASC`,
      )
      .all(acc.sessionId, cursor);
    let maxTime = cursor;
    for (const part of parts) {
      if (part.time_updated === cursor && seen.has(part.id)) continue;
      this.applyPart(acc, part);
      if (part.time_updated > maxTime) maxTime = part.time_updated;
    }
    const nextBoundary = new Set<string>();
    for (const part of parts) {
      if (part.time_updated === maxTime) nextBoundary.add(part.id);
    }
    this.partCursors.set(acc.sessionId, maxTime);
    this.boundaryParts.set(acc.sessionId, nextBoundary);
  }

  private applyPart(acc: SessionAccumulator, part: PartRow): void {
    acc.lastActivity = Math.max(acc.lastActivity, part.time_updated);
    const type = part.type;
    if (type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
      if (part.role === "user") {
        acc.turnCount += 1;
        acc.lastPrompt = part.text.trim();
        acc.lastPromptAt = part.time_created;
        acc.lastText = null;
        acc.latestTool = null;
        acc.lastStopReason = "tool_use";
      } else if (part.role === "assistant") {
        acc.lastText = part.text.trim();
      }
      return;
    }
    if (type === "tool" && typeof part.tool === "string" && part.call_id != null) {
      const input = part.tool_input != null ? safeJsonParse(part.tool_input) : null;
      const status = part.tool_status;
      if (status === "pending" || status === "running") {
        if (!acc.seenCallIds.has(part.call_id)) {
          acc.toolCallCount += 1;
          acc.seenCallIds.add(part.call_id);
          acc.latestTool = { name: part.tool, target: toolTarget(input) };
        }
        acc.outstandingTools.set(part.call_id, part.tool);
        acc.lastStopReason = "tool_use";
        if (this.live) {
          const diff = toolDiff(part.tool, input);
          this.dispatch({
            kind: "tool",
            tool: {
              sessionId: acc.sessionId,
              tool: part.tool,
              target: toolTarget(input) ?? null,
              ts: this.now(),
              oldText: diff?.oldText ?? null,
              newText: diff?.newText ?? null,
            },
          });
        }
      } else if (status === "completed" || status === "error") {
        if (!acc.seenCallIds.has(part.call_id)) {
          acc.toolCallCount += 1;
          acc.seenCallIds.add(part.call_id);
          acc.latestTool = { name: part.tool, target: toolTarget(input) };
        }
        acc.outstandingTools.delete(part.call_id);
        acc.lastStopReason = status === "error" ? "tool_use" : "end_turn";
      }
    }
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    const first = [...acc.outstandingTools.entries()][0];
    return {
      harness: "opencode",
      sessionId: acc.sessionId,
      agentId: acc.agentId,
      parentSessionId: acc.parentSessionId,
      cwd: acc.cwd,
      gitBranch: null,
      title: acc.title,
      status: this.deriveStatus(acc),
      working: acc.lastStopReason === "tool_use" && this.now() - acc.lastActivity < SPINNER_WINDOW,
      lastActivity: acc.lastActivity,
      lastPromptAt: acc.lastPromptAt,
      lastText: acc.lastText,
      lastPrompt: acc.lastPrompt,
      pendingTool: first != null ? { id: first[0], name: first[1] } : null,
      latestTool: acc.latestTool,
      toolCallCount: acc.toolCallCount,
      isSidechain: acc.parentSessionId != null,
      turnCount: acc.turnCount,
      transcriptPath: null,
    };
  }

  private deriveStatus(acc: SessionAccumulator): SessionStatus {
    const age = this.now() - acc.lastActivity;
    // An outstanding tool in OpenCode is the agent autonomously executing (a
    // running bash/build), NOT a human gate. `blocked` means "waiting on the
    // human" (see SessionStatus) and drives attention-routing — reporting it
    // for autonomous execution would falsely cue the orchestrator. So an
    // outstanding tool is `working`, not `blocked`. OpenCode has no
    // permission-prompt equivalent in this data, so nothing maps to `blocked`.
    if (acc.outstandingTools.size > 0) return "working";
    if (age <= WORKING_WINDOW) return "working";
    if (age >= STALE_WINDOW) return "stale";
    return "idle";
  }

  private emitSessions(): void {
    this.dispatch({ kind: "sessions", sessions: this.snapshot() });
  }

  private dispatch(event: SourceEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface SessionRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  directory: string;
  title: string;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
}

interface PartRow {
  id: string;
  message_id: string;
  time_created: number;
  time_updated: number;
  role: string | null;
  type: string | null;
  text: string | null;
  tool: string | null;
  call_id: string | null;
  tool_status: string | null;
  tool_input: string | null;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
