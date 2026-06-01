// Cursor agent transcript source — reads ~/.cursor/projects/**/agent-transcripts/**/*.jsonl.
//
// Cursor writes one JSON object per line with role/message (not Claude Code's type
// envelope). No per-line timestamps — activity time comes from ingest clock + file
// mtime. Project cwd is decoded from the ~/.cursor/projects/<slug> folder name.

import { watch, type FSWatcher } from "node:fs";
import { accessSync, constants as fsConstants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { SessionRecord, SessionSource, SessionStatus, SourceEvent, ToolEvent } from "./types.ts";

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id?: string; name: string; input: Record<string, unknown> };

interface CursorLine {
  role?: "user" | "assistant" | string;
  message?: { content?: ContentBlock[] };
}

const WORKING_WINDOW = 60_000;
const STALE_WINDOW = 30 * 60_000;
const SPINNER_WINDOW = 18_000;
const TICK_INTERVAL = 5_000;
const DIFF_MAX_LINES = 160;

interface SessionAccumulator {
  sessionId: string;
  cwd: string;
  title: string | null;
  lastActivity: number;
  lastPromptAt: number;
  lastStopReason: string | null;
  lastText: string | null;
  lastPrompt: string | null;
  isSidechain: boolean;
  turnCount: number;
  toolCallCount: number;
  latestTool: { name: string; target?: string } | null;
  outstandingTools: Map<string, string>;
  transcriptPath: string | null;
}

function toolTarget(input: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "path", "pattern", "command", "url", "query", "target_directory", "glob_pattern"]) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function cap(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= DIFF_MAX_LINES) return text;
  return lines.slice(0, DIFF_MAX_LINES).join("\n") + `\n… (${lines.length - DIFF_MAX_LINES} more lines)`;
}

function toolDiff(name: string, input: Record<string, unknown>): { oldText: string; newText: string } | null {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "Edit":
    case "StrReplace":
      return { oldText: cap(str(input.old_string)), newText: cap(str(input.new_string)) };
    case "Write":
      return { oldText: "", newText: cap(str(input.content)) };
    case "NotebookEdit":
      return { oldText: "", newText: cap(str(input.new_source)) };
    default:
      return null;
  }
}

/** Decode ~/.cursor/projects/Users-larsde-src-foo-bar → /Users/larsde/src/foo-bar */
export function decodeCursorProjectCwd(
  slug: string,
  exists: (path: string) => boolean = (path) => {
    try {
      accessSync(path, fsConstants.F_OK);
      return true;
    } catch {
      return false;
    }
  },
): string {
  if (!slug.startsWith("Users-")) return slug;
  const parts = slug.slice("Users-".length).split("-");
  if (parts.length < 2) return slug;
  const user = parts[0]!;
  let path = `/Users/${user}`;
  let i = 1;
  while (i < parts.length) {
    let matched = false;
    for (let j = parts.length; j > i; j--) {
      const segment = parts.slice(i, j).join("-");
      const candidate = `${path}/${segment}`;
      if (exists(candidate)) {
        path = candidate;
        i = j;
        matched = true;
        break;
      }
    }
    if (!matched) {
      path = `${path}/${parts.slice(i).join("-")}`;
      break;
    }
  }
  return path;
}

function extractUserPrompt(text: string): string | null {
  const tagged = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (tagged) {
    const body = tagged[1]!.trim();
    return body === "" ? null : body;
  }
  const trimmed = text.trim();
  if (trimmed === "" || trimmed.startsWith("<")) return null;
  return trimmed;
}

function sessionIdFromPath(filePath: string): string {
  return basename(filePath, ".jsonl");
}

function projectSlugFromPath(filePath: string): string {
  const idx = filePath.indexOf("/.cursor/projects/");
  if (idx !== -1) {
    const after = filePath.slice(idx + "/.cursor/projects/".length);
    return after.split("/")[0] ?? "unknown";
  }
  const marker = "/agent-transcripts/";
  const at = filePath.indexOf(marker);
  if (at !== -1) {
    return filePath.slice(0, at).split("/").pop() ?? "unknown";
  }
  return "unknown";
}

export interface CursorSessionSourceOptions {
  /** Defaults to ~/.cursor/projects. */
  projectsDir?: string;
  backfillHours?: number;
  now?: () => number;
  exists?: (path: string) => boolean;
}

export class CursorSessionSource implements SessionSource {
  private readonly projectsDir: string;
  private readonly backfillHours: number;
  private readonly now: () => number;
  private readonly exists: (path: string) => boolean;

  private sessions = new Map<string, SessionAccumulator>();
  private offsets = new Map<string, number>();
  private projectCwd = new Map<string, string>();
  private watcher: FSWatcher | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private live = false;

  constructor(options: CursorSessionSourceOptions = {}) {
    this.projectsDir = options.projectsDir ?? join(homedir(), ".cursor", "projects");
    this.backfillHours = options.backfillHours ?? 48;
    this.now = options.now ?? Date.now;
    this.exists = options.exists ?? ((path) => {
      try {
        accessSync(path, fsConstants.F_OK);
        return true;
      } catch {
        return false;
      }
    });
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
    return [...this.sessions.values()].map((s) => this.toRecord(s)).sort((a, b) => b.lastActivity - a.lastActivity);
  }

  async start(): Promise<void> {
    await this.scanAll();
    this.live = true;
    this.watcher = watch(this.projectsDir, { recursive: true }, (_event, filename) => {
      if (filename == null || !filename.endsWith(".jsonl")) return;
      if (!filename.includes("agent-transcripts")) return;
      this.scheduleScan(join(this.projectsDir, filename));
    });
    this.tick = setInterval(() => this.emitSessions(), TICK_INTERVAL);
    this.emitSessions();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.debounce != null) clearTimeout(this.debounce);
    if (this.tick != null) clearInterval(this.tick);
    this.listeners.clear();
  }

  /** Public for tests — drive ingest without the fs watcher. */
  async ingestPath(filePath: string, opts: { mtimeMs?: number } = {}): Promise<void> {
    await this.ingestFile(filePath, opts.mtimeMs ?? this.now());
  }

  private cwdForFile(filePath: string): string {
    const slug = projectSlugFromPath(filePath);
    let cwd = this.projectCwd.get(slug);
    if (cwd == null) {
      cwd = decodeCursorProjectCwd(slug, this.exists);
      this.projectCwd.set(slug, cwd);
    }
    return cwd;
  }

  private scheduleScan(filePath: string): void {
    if (this.debounce != null) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      stat(filePath)
        .then((info) => this.ingestFile(filePath, info.mtimeMs))
        .then(() => this.emitSessions())
        .catch((err) => {
          console.error(`[cursor] ingest failed for ${filePath}:`, err);
        });
    }, 80);
  }

  private async scanAll(): Promise<void> {
    let files: string[];
    try {
      files = await this.walk(this.projectsDir);
    } catch (err) {
      console.error(`[cursor] cannot read ${this.projectsDir}:`, err);
      return;
    }
    const cutoff = this.now() - this.backfillHours * 3_600_000;
    for (const file of files) {
      let mtimeMs: number;
      let size: number;
      try {
        const info = await stat(file);
        mtimeMs = info.mtimeMs;
        size = info.size;
      } catch {
        continue;
      }
      if (mtimeMs >= cutoff) {
        await this.ingestFile(file, mtimeMs);
      } else {
        this.offsets.set(file, size);
      }
    }
  }

  private async walk(dir: string): Promise<string[]> {
    const out: string[] = [];
    const dirents = await readdir(dir, { withFileTypes: true });
    for (const d of dirents) {
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        out.push(...(await this.walk(full)));
      } else if (d.isFile() && d.name.endsWith(".jsonl") && full.includes("agent-transcripts")) {
        out.push(full);
      }
    }
    return out;
  }

  private async ingestFile(filePath: string, activityTs: number): Promise<void> {
    let size: number;
    try {
      size = (await stat(filePath)).size;
    } catch {
      this.offsets.delete(filePath);
      return;
    }
    const prev = this.offsets.get(filePath) ?? 0;
    if (size === prev) return;
    const from = size < prev ? 0 : prev;

    const handle = await open(filePath, "r");
    try {
      const length = size - from;
      const buffer = Buffer.allocUnsafe(length);
      await handle.read(buffer, 0, length, from);
      this.offsets.set(filePath, size);
      const lines = buffer.toString("utf8").split("\n");
      let lineNo = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        lineNo += 1;
        this.applyLine(JSON.parse(trimmed) as CursorLine, filePath, activityTs, lineNo);
      }
    } finally {
      await handle.close();
    }
  }

  private applyLine(entry: CursorLine, filePath: string, ts: number, lineNo: number): void {
    const sessionId = sessionIdFromPath(filePath);
    const acc = this.getAcc(sessionId, filePath);
    acc.lastActivity = Math.max(acc.lastActivity, ts);

    const role = entry.role;
    const blocks = entry.message?.content ?? [];
    if (role === "user") {
      acc.turnCount += 1;
      for (const block of blocks) {
        if (block.type !== "text") continue;
        const prompt = extractUserPrompt(block.text);
        if (prompt == null) continue;
        acc.lastPrompt = prompt;
        if (acc.title == null) acc.title = prompt.slice(0, 80);
        acc.lastPromptAt = ts;
        acc.lastText = null;
        acc.latestTool = null;
        acc.toolCallCount = 0;
        acc.outstandingTools.clear();
        acc.lastStopReason = "tool_use";
      }
      return;
    }

    if (role !== "assistant") return;

    acc.turnCount += 1;
    const toolUses: ContentBlock[] = [];
    for (const block of blocks) {
      if (block.type === "text" && block.text.trim() !== "") {
        acc.lastText = block.text.trim();
      } else if (block.type === "tool_use") {
        toolUses.push(block);
      }
    }

    if (toolUses.length === 0) {
      acc.outstandingTools.clear();
      acc.lastStopReason = "end_turn";
      return;
    }

    acc.lastStopReason = "tool_use";
    acc.outstandingTools.clear();
    toolUses.forEach((block, index) => {
      if (block.type !== "tool_use") return;
      const id = block.id ?? `${sessionId}:${lineNo}:${index}:${block.name}`;
      acc.outstandingTools.set(id, block.name);
      acc.toolCallCount += 1;
      const target = toolTarget(block.input);
      acc.latestTool = { name: block.name, target };
      if (this.live) {
        const diff = toolDiff(block.name, block.input);
        this.dispatch({
          kind: "tool",
          tool: {
            sessionId,
            tool: block.name,
            target: target ?? null,
            ts: this.now(),
            oldText: diff?.oldText ?? null,
            newText: diff?.newText ?? null,
          },
        });
      }
    });
  }

  private getAcc(sessionId: string, filePath: string): SessionAccumulator {
    let acc = this.sessions.get(sessionId);
    if (acc == null) {
      acc = {
        sessionId,
        cwd: this.cwdForFile(filePath),
        title: null,
        lastActivity: 0,
        lastPromptAt: 0,
        lastStopReason: null,
        lastText: null,
        lastPrompt: null,
        isSidechain: filePath.includes("/subagents/"),
        turnCount: 0,
        toolCallCount: 0,
        latestTool: null,
        outstandingTools: new Map(),
        transcriptPath: filePath,
      };
      this.sessions.set(sessionId, acc);
    }
    return acc;
  }

  private deriveStatus(acc: SessionAccumulator): SessionStatus {
    const age = this.now() - acc.lastActivity;
    if (acc.outstandingTools.size > 0) return "blocked";
    if (age <= WORKING_WINDOW) return "working";
    if (age >= STALE_WINDOW) return "stale";
    return "idle";
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    const first = [...acc.outstandingTools.entries()][0];
    return {
      harness: "cursor",
      sessionId: acc.sessionId,
      agentId: null, // cursor sessions have no sub-agent model
      parentSessionId: null,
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
      isSidechain: acc.isSidechain,
      turnCount: acc.turnCount,
      transcriptPath: acc.transcriptPath,
    };
  }

  private emitSessions(): void {
    this.dispatch({ kind: "sessions", sessions: this.snapshot() });
  }

  private dispatch(event: SourceEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
