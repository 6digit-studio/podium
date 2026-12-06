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
const TICK_INTERVAL = 5_000;

interface SessionAccumulator {
  sessionId: string;
  cwd: string;
  title: string | null;
  lastActivity: number;
  lastPromptAt: number;
  lastText: string | null;
  lastPrompt: string | null;
  turnCount: number;
  toolCallCount: number;
  pendingTool: { name: string; id: string } | null;
  latestTool: { name: string; target?: string } | null;
  timeCreated: number;
}

export interface DevinSessionSourceOptions {
  dbPath?: string;
  db?: Database;
  backfillHours?: number;
  now?: () => number;
}

export class DevinSessionSource implements SessionSource {
  private readonly dbPath: string;
  private readonly injectedDb: Database | null;
  private readonly backfillHours: number;
  private readonly now: () => number;

  private db: Database | null = null;
  private sessions = new Map<string, SessionAccumulator>();
  private lastSessionActivitySeen = 0;
  private tick: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private started = false;

  constructor(options: DevinSessionSourceOptions = {}) {
    this.dbPath = options.dbPath ?? join(homedir(), ".local", "share", "devin", "cli", "sessions.db");
    this.injectedDb = options.db ?? null;
    // 7d, not 48h: quiet sessions must still exist as dedup candidates —
    // a herdr terminal hosting a >48h-quiet devin session otherwise stays
    // a thin record forever (merge-coverage fix, Lars-ratified 2026-12-06).
    this.backfillHours = options.backfillHours ?? 168;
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
      console.error(`[devin] db not found at ${this.dbPath} — source disabled`);
      return null;
    }
    try {
      return new Database(this.dbPath, { readonly: true });
    } catch (cause) {
      console.error(`[devin] cannot open ${this.dbPath}:`, cause);
      return null;
    }
  }

  private backfill(db: Database): void {
    const cutoffSec = Math.floor(this.now() / 1000) - this.backfillHours * 3600;
    const rows = db
      .query<SessionRow, [number]>(
        `SELECT id, working_directory, title, created_at, last_activity_at
           FROM sessions
          WHERE COALESCE(hidden, 0) = 0
            AND last_activity_at >= ?
          ORDER BY last_activity_at DESC`,
      )
      .all(cutoffSec);
    for (const row of rows) {
      this.upsertSession(row);
      this.refreshDerived(db, this.sessions.get(row.id)!);
    }
    if (rows.length > 0) {
      this.lastSessionActivitySeen = Math.max(...rows.map((r) => r.last_activity_at));
    } else {
      this.lastSessionActivitySeen = Math.floor(this.now() / 1000);
    }
  }

  poll(): void {
    const db = this.db ?? this.openDb();
    if (db == null) return;
    if (this.db == null) this.db = db;
    const rows = db
      .query<SessionRow, [number]>(
        `SELECT id, working_directory, title, created_at, last_activity_at
           FROM sessions
          WHERE COALESCE(hidden, 0) = 0
            AND last_activity_at > ?
          ORDER BY last_activity_at DESC`,
      )
      .all(this.lastSessionActivitySeen);
    for (const row of rows) {
      this.upsertSession(row);
      this.refreshDerived(db, this.sessions.get(row.id)!);
    }
    if (rows.length > 0) {
      this.lastSessionActivitySeen = Math.max(
        this.lastSessionActivitySeen,
        ...rows.map((r) => r.last_activity_at),
      );
    }
    this.emitSessions();
  }

  private upsertSession(row: SessionRow): void {
    let acc = this.sessions.get(row.id);
    const lastActivity = row.last_activity_at * 1000;
    if (acc == null) {
      acc = {
        sessionId: row.id,
        cwd: row.working_directory,
        title: row.title,
        lastActivity,
        lastPromptAt: 0,
        lastText: null,
        lastPrompt: null,
        turnCount: 0,
        toolCallCount: 0,
        pendingTool: null,
        latestTool: null,
        timeCreated: row.created_at * 1000,
      };
      this.sessions.set(row.id, acc);
      return;
    }
    acc.cwd = row.working_directory;
    acc.title = row.title;
    acc.timeCreated = row.created_at * 1000;
    acc.lastActivity = Math.max(acc.lastActivity, lastActivity);
  }

  private refreshDerived(db: Database, acc: SessionAccumulator): void {
    const prompt = db
      .query<PromptRow, [string]>(
        `SELECT content, timestamp
           FROM prompt_history
          WHERE session_id = ? AND COALESCE(is_shell, 0) = 0
          ORDER BY timestamp DESC
          LIMIT 1`,
      )
      .get(acc.sessionId);
    if (prompt != null && typeof prompt.content === "string" && prompt.content.trim() !== "") {
      acc.lastPrompt = prompt.content.trim();
      acc.lastPromptAt = prompt.timestamp * 1000;
      acc.lastActivity = Math.max(acc.lastActivity, prompt.timestamp * 1000);
    }
    const turnCount = db
      .query<{ c: number }, [string]>(
        `SELECT COUNT(*) AS c
           FROM prompt_history
          WHERE session_id = ? AND COALESCE(is_shell, 0) = 0`,
      )
      .get(acc.sessionId);
    acc.turnCount = turnCount?.c ?? 0;

    const assistant = db
      .query<AssistantRow, [string]>(
        `SELECT created_at, chat_message
           FROM message_nodes
          WHERE session_id = ?
            AND json_extract(chat_message, '$.role') = 'assistant'
            AND length(json_extract(chat_message, '$.content')) > 0
          ORDER BY node_id DESC
          LIMIT 1`,
      )
      .get(acc.sessionId);
    if (assistant != null) {
      acc.lastActivity = Math.max(acc.lastActivity, assistant.created_at * 1000);
      const parsed = parseChatMessage(assistant.chat_message);
      if (parsed?.role === "assistant" && typeof parsed.content === "string" && parsed.content.trim() !== "") {
        acc.lastText = parsed.content.trim();
      }
    }

    const toolCount = db
      .query<{ c: number }, [string]>(
        `SELECT COUNT(*) AS c FROM tool_call_state WHERE session_id = ?`,
      )
      .get(acc.sessionId);
    acc.toolCallCount = toolCount?.c ?? 0;

    const latestToolRow = db
      .query<ToolStateRow, [string]>(
        `SELECT tool_call_id, tool_call_json
           FROM tool_call_state
          WHERE session_id = ?
          ORDER BY rowid DESC
          LIMIT 1`,
      )
      .get(acc.sessionId);
    acc.latestTool = latestToolRow != null ? toolFromCallJson(latestToolRow.tool_call_json) : null;

    const pendingRow = db
      .query<PendingToolRow, [string]>(
        `SELECT tool_call_id, tool_call_json
           FROM tool_call_state
          WHERE session_id = ?
            AND tool_call_update_json IS NULL
          ORDER BY rowid DESC
          LIMIT 1`,
      )
      .get(acc.sessionId);
    acc.pendingTool =
      pendingRow != null
        ? { id: pendingRow.tool_call_id, name: toolNameFromCallJson(pendingRow.tool_call_json) }
        : null;
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    return {
      harness: "devin",
      sessionId: acc.sessionId,
      agentId: null,
      parentSessionId: null,
      cwd: acc.cwd,
      gitBranch: null,
      title: acc.title,
      status: this.deriveStatus(acc),
      working: this.now() - acc.lastActivity <= WORKING_WINDOW || acc.pendingTool != null,
      lastActivity: acc.lastActivity,
      lastPromptAt: acc.lastPromptAt,
      lastText: acc.lastText,
      lastPrompt: acc.lastPrompt,
      pendingTool: acc.pendingTool,
      latestTool: acc.latestTool,
      toolCallCount: acc.toolCallCount,
      isSidechain: false,
      turnCount: acc.turnCount,
      transcriptPath: `db://devin/${acc.sessionId}`,
      createdAt: acc.timeCreated,
    };
  }

  private deriveStatus(acc: SessionAccumulator): SessionStatus {
    if (acc.pendingTool != null) return "working";
    const age = this.now() - acc.lastActivity;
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
  working_directory: string;
  title: string | null;
  created_at: number;
  last_activity_at: number;
}

interface PromptRow {
  content: string;
  timestamp: number;
}

interface AssistantRow {
  created_at: number;
  chat_message: string;
}

interface ToolStateRow {
  tool_call_id: string;
  tool_call_json: string | null;
}

interface PendingToolRow {
  tool_call_id: string;
  tool_call_json: string | null;
}

interface ChatMessage {
  role?: string;
  content?: unknown;
  message_id?: string;
  metadata?: { created_at?: string };
  tool_calls?: unknown;
  thinking?: unknown;
}

function parseChatMessage(text: string): ChatMessage | null {
  try {
    return JSON.parse(text) as ChatMessage;
  } catch {
    return null;
  }
}

function parseJson(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value != null && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function metaString(call: Record<string, unknown>, key: string): string | null {
  const meta = call._meta;
  if (meta != null && typeof meta === "object") {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return null;
}

function toolNameFromCallJson(text: string | null): string {
  const call = parseJson(text);
  if (call == null) return "tool";
  return (
    metaString(call, "cognition.ai/inferenceToolName") ??
    (typeof call.title === "string" && call.title !== "" ? call.title : null) ??
    (typeof call.kind === "string" && call.kind !== "" ? call.kind : null) ??
    "tool"
  );
}

function toolTargetFromCallJson(text: string | null): string | undefined {
  const call = parseJson(text);
  if (call == null) return undefined;
  const raw = call.rawInput;
  if (raw != null && typeof raw === "object") {
    for (const key of ["file_path", "path", "pattern", "command", "url", "query", "target_directory"]) {
      const value = (raw as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
  }
  const locations = call.locations;
  if (Array.isArray(locations) && locations.length > 0) {
    const first = locations[0];
    if (first != null && typeof first === "object") {
      const path = (first as Record<string, unknown>).path;
      if (typeof path === "string" && path !== "") return path;
    }
  }
  return undefined;
}

function toolFromCallJson(text: string | null): { name: string; target?: string } | null {
  if (text == null) return null;
  const name = toolNameFromCallJson(text);
  const target = toolTargetFromCallJson(text);
  return target != null ? { name, target } : { name };
}
