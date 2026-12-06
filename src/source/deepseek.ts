// DeepSeek Harness (`dsh`) session source.
//
// dsh keeps one zstd-compressed event journal per session under
// ~/.dsh/sessions/--<sanitized-cwd>--/<session-dir>/session.v4.jsonl.zstd.
// There is no DB and no hook feed, so like the journal/pi sources this polls
// the filesystem: every TICK it re-stats journals, re-parses only the ones
// whose size/mtime moved, and re-derives each session's record fields from
// the event stream (see src/dsh/journal.ts for the schema).
//
// Derived fields map onto SessionRecord as:
//   session/title     → title
//   user/message(kind=user) → lastPrompt / lastPromptAt / turnCount
//   assistant/message text   → lastText
//   tool/call + tool/result  → toolCallCount / latestTool / pendingTool
//   max(event.time)          → lastActivity
//   transcriptPath           → the .zstd journal itself (reader decompresses)

import { existsSync, readdirSync, statSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  eventData,
  eventTimeMs,
  isHumanUserMessage,
  normalizeSessionId,
  readDshEvents,
  textFromBlocks,
  type DshEvent,
} from "../dsh/journal.ts";
import type {
  SessionRecord,
  SessionSource,
  SessionStatus,
  SourceEvent,
} from "./types.ts";

const WORKING_WINDOW = 60_000;
const STALE_WINDOW = 30 * 60_000;
const TICK_INTERVAL = 5_000;
const JOURNAL_SUFFIX = ".jsonl.zstd";

interface SessionAccumulator {
  sessionId: string;
  cwd: string;
  title: string | null;
  transcriptPath: string;
  timeCreated: number;
  lastActivity: number;
  lastPromptAt: number;
  lastText: string | null;
  lastPrompt: string | null;
  turnCount: number;
  toolCallCount: number;
  pendingTool: { name: string; id: string } | null;
  latestTool: { name: string; target?: string } | null;
}

interface JournalState {
  path: string;
  size: number;
  mtimeMs: number;
  acc: SessionAccumulator | null;
}

export interface DeepseekSessionSourceOptions {
  sessionsDir?: string;
  backfillHours?: number;
  now?: () => number;
}

export class DeepseekSessionSource implements SessionSource {
  private readonly sessionsDir: string;
  private readonly backfillHours: number;
  private readonly now: () => number;

  private journals = new Map<string, JournalState>();
  private tick: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private started = false;

  constructor(options: DeepseekSessionSourceOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? join(homedir(), ".dsh", "sessions");
    this.backfillHours = options.backfillHours ?? 48;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): SessionRecord[] {
    const cutoff = this.now() - this.backfillHours * 3_600_000;
    return [...this.journals.values()]
      .map((j) => j.acc)
      .filter((acc): acc is SessionAccumulator => acc != null && acc.lastActivity >= cutoff)
      .map((acc) => this.toRecord(acc))
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (!existsSync(this.sessionsDir)) {
      console.error(`[deepseek] sessions dir not found at ${this.sessionsDir} — source disabled`);
      this.dispatch({ kind: "sessions", sessions: [] });
      return;
    }
    this.tick = setInterval(() => this.poll(), TICK_INTERVAL);
    this.poll();
  }

  stop(): void {
    if (this.tick != null) {
      clearInterval(this.tick);
      this.tick = null;
    }
    this.listeners.clear();
  }

  poll(): void {
    const seen = new Set<string>();
    for (const file of discoverJournals(this.sessionsDir)) {
      seen.add(file);
      const { size, mtimeMs } = statJournal(file);
      const prev = this.journals.get(file);
      if (prev == null || prev.size !== size || prev.mtimeMs !== mtimeMs) {
        // size/mtime moved (or first sight) — re-derive from the journal.
        this.journals.set(file, { path: file, size, mtimeMs, acc: parseJournal(file) });
      } else if (prev.acc == null) {
        prev.acc = parseJournal(file);
      }
    }
    // Drop journals that vanished from disk.
    for (const path of [...this.journals.keys()]) {
      if (!seen.has(path)) this.journals.delete(path);
    }
    this.dispatch({ kind: "sessions", sessions: this.snapshot() });
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    return {
      harness: "deepseek",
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
      transcriptPath: acc.transcriptPath,
    };
  }

  private deriveStatus(acc: SessionAccumulator): SessionStatus {
    if (acc.pendingTool != null) return "working";
    const age = this.now() - acc.lastActivity;
    if (age <= WORKING_WINDOW) return "working";
    if (age >= STALE_WINDOW) return "stale";
    return "idle";
  }

  private dispatch(event: SourceEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function statJournal(path: string): { size: number; mtimeMs: number } {
  try {
    const st = statSync(path);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { size: -1, mtimeMs: 0 };
  }
}

function discoverJournals(root: string): string[] {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(JOURNAL_SUFFIX)) out.push(p);
    }
  }
  return out;
}

function parseJournal(path: string): SessionAccumulator | null {
  const events = readDshEvents(path);
  if (events.length === 0) return null;

  const acc: SessionAccumulator = {
    sessionId: "",
    cwd: "",
    title: null,
    transcriptPath: path,
    timeCreated: 0,
    lastActivity: statJournal(path).mtimeMs,
    lastPromptAt: 0,
    lastText: null,
    lastPrompt: null,
    turnCount: 0,
    toolCallCount: 0,
    pendingTool: null,
    latestTool: null,
  };

  // Open tool calls awaiting a tool/result, in arrival order (Map keeps it).
  const openCalls = new Map<string, string>();

  for (const event of events) {
    const t = eventTimeMs(event);
    if (t != null && t > acc.lastActivity) acc.lastActivity = t;

    if (event.type === "session") {
      const id = typeof event.id === "string" ? event.id : "";
      if (id !== "") acc.sessionId = normalizeSessionId(id);
      if (typeof event.cwd === "string" && event.cwd !== "") acc.cwd = event.cwd;
      if (typeof event.createdAt === "number" && event.createdAt > 0) {
        acc.timeCreated = event.createdAt > 1e11 ? event.createdAt : event.createdAt * 1000;
      }
      continue;
    }
    if (event.type === "session/title") {
      const title = eventData(event).title;
      if (typeof title === "string" && title.trim() !== "") acc.title = title.trim();
      continue;
    }
    if (event.type === "turn/start") {
      acc.turnCount += 1;
      continue;
    }
    if (event.type === "user/message" && isHumanUserMessage(event)) {
      const text = textFromBlocks(eventData(event).content).trim();
      if (text !== "") {
        acc.lastPrompt = text;
        acc.lastPromptAt = t ?? acc.lastPromptAt;
        if (t != null) acc.lastActivity = Math.max(acc.lastActivity, t);
      }
      continue;
    }
    if (event.type === "assistant/message") {
      const message = eventData(event).message;
      const content =
        message != null && typeof message === "object"
          ? (message as Record<string, unknown>).content
          : undefined;
      const text = textFromBlocks(content).trim();
      if (text !== "") {
        acc.lastText = text;
        if (t != null) acc.lastActivity = Math.max(acc.lastActivity, t);
      }
      continue;
    }
    if (event.type === "tool/call") {
      acc.toolCallCount += 1;
      const data = eventData(event);
      const callId = typeof data.callId === "string" ? data.callId : "";
      const name = typeof data.name === "string" && data.name !== "" ? data.name : "tool";
      const target = toolTargetFromArgs(typeof data.arguments === "string" ? data.arguments : null);
      if (callId !== "") {
        openCalls.set(callId, name);
      }
      acc.latestTool = target != null ? { name, target } : { name };
      if (t != null) acc.lastActivity = Math.max(acc.lastActivity, t);
      continue;
    }
    if (event.type === "tool/result") {
      const data = eventData(event);
      const message =
        data.message != null && typeof data.message === "object"
          ? (data.message as Record<string, unknown>)
          : null;
      const callId =
        (typeof message?.toolCallId === "string" ? message.toolCallId : null) ??
        (typeof message?.source === "object" && message.source != null
          ? (((message.source as Record<string, unknown>).callId as string | undefined) ?? null)
          : null);
      if (callId != null) openCalls.delete(callId);
      if (t != null) acc.lastActivity = Math.max(acc.lastActivity, t);
      continue;
    }
  }

  if (acc.sessionId === "") return null;
  if (acc.cwd === "") {
    // Fall back to nothing rather than guessing from the sanitized dir name —
    // the session header always carries cwd on v4 journals.
    return null;
  }
  if (openCalls.size > 0) {
    const last = [...openCalls.entries()].at(-1)!;
    acc.pendingTool = { id: last[0], name: last[1] };
  }
  return acc;
}

function toolTargetFromArgs(argsJson: string | null): string | undefined {
  if (argsJson == null) return undefined;
  let args: unknown;
  try {
    args = JSON.parse(argsJson);
  } catch {
    return undefined;
  }
  if (args == null || typeof args !== "object") return undefined;
  const obj = args as Record<string, unknown>;
  for (const key of ["file_path", "path", "pattern", "command", "url", "query", "target_directory"]) {
    const value = obj[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return undefined;
}
