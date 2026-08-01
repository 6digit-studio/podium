// Disk-backed session source — ports 6digit-cordial's JournalWatcher into Podium.
//
// Non-intrusive ingest: we never touch the agent processes. We read the
// append-only JSONL transcripts Claude Code writes under ~/.claude/projects,
// tail them incrementally (per-file byte offset), and aggregate per-session
// state. Liveness from files alone is inherently ambiguous (a crashed session
// and one thinking for 90s both look like "no new bytes"); we lean on mtime +
// gap thresholds and surface that honestly via SessionStatus rather than
// pretending we know a process is alive. A chrome (supacode) can later replace
// these heuristics with real presence — but the read model lives here.

import { watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { SessionRecord, SessionSource, SessionStatus, SourceEvent, ToolEvent } from "./types.ts";

// --- raw on-disk journal shapes (only the fields we consume) ---

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean; content: unknown };

interface JournalEntry {
  type: string;
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  sourceToolUseID?: string;
  toolUseResult?: unknown;
  // queue-operation entries (out-of-turn input) carry these instead of `message`.
  operation?: string;
  content?: unknown;
  message?: { role?: string; content?: string | ContentBlock[]; stop_reason?: string | null };
  [k: string]: unknown;
}

// Status thresholds (ms). Tunable; deliberately conservative.
const WORKING_WINDOW = 60_000; // activity within 1 min → "working"
const STALE_WINDOW = 30 * 60_000; // no activity for 30 min → "stale"
// Spinner fades this long after the last byte while mid-tool — covers a session
// abandoned between a tool_use and its result (no end_turn ever arrives).
const SPINNER_WINDOW = 18_000;
// Periodic re-emit so time-based state refreshes even without new journal bytes.
const TICK_INTERVAL = 5_000;
const DIFF_MAX_LINES = 160;

interface SessionAccumulator {
  sessionId: string; // node identity: sessionId for a root, agentId for a sub-agent
  agentId: string | null; // this conversation's own agentId if a sub-agent
  parentSessionId: string | null; // parent/root sessionId if a sub-agent
  cwd: string;
  gitBranch: string | null;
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
  outstandingTools: Map<string, string>; // tool_use id -> name, until its result lands
  transcriptPath: string | null; // root transcript file (<sessionId>.jsonl)
}

/** Best-effort human-readable target for a tool_use; probes common input fields. */
function toolTarget(input: Record<string, unknown>): string | undefined {
  for (const key of ["file_path", "path", "pattern", "command", "url", "query"]) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** Cap diff text so a giant Write doesn't ship megabytes for a ~300px node. */
function cap(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= DIFF_MAX_LINES) return text;
  return lines.slice(0, DIFF_MAX_LINES).join("\n") + `\n… (${lines.length - DIFF_MAX_LINES} more lines)`;
}

/** before/after text for the diff node, per edit tool. null for non-edit tools. */
function toolDiff(name: string, input: Record<string, unknown>): { oldText: string; newText: string } | null {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "Edit":
      return { oldText: cap(str(input.old_string)), newText: cap(str(input.new_string)) };
    case "Write":
      return { oldText: "", newText: cap(str(input.content)) };
    case "NotebookEdit":
      return { oldText: "", newText: cap(str(input.new_source)) };
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      const joinField = (key: string) =>
        edits.map((e) => (e != null && typeof e === "object" ? str((e as Record<string, unknown>)[key]) : "")).join("\n");
      return { oldText: cap(joinField("old_string")), newText: cap(joinField("new_string")) };
    }
    default:
      return null;
  }
}

export interface JournalSessionSourceOptions {
  /** Defaults to ~/.claude/projects. */
  projectsDir?: string;
  /** Initial backfill window in hours (older files are seeked-to-end). Default 48. */
  backfillHours?: number;
  /** Clock injection for deterministic tests. Default Date.now. */
  now?: () => number;
}

export class JournalSessionSource implements SessionSource {
  private readonly projectsDir: string;
  private readonly backfillHours: number;
  private readonly now: () => number;

  private sessions = new Map<string, SessionAccumulator>();
  private offsets = new Map<string, number>(); // filePath -> bytes consumed
  private filePathToSession = new Map<string, string>();
  private watcher: FSWatcher | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private dirty = new Set<string>(); // files changed since the last flush
  private tick: ReturnType<typeof setInterval> | null = null;
  // Tool events only fire post-backfill — else startup replays thousands of them.
  private live = false;

  constructor(options: JournalSessionSourceOptions = {}) {
    this.projectsDir = options.projectsDir ?? join(homedir(), ".claude", "projects");
    this.backfillHours = options.backfillHours ?? 48;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Distinct repo paths (cwd) across known sessions. */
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
    this.live = true; // backfill done — tailed tool_uses are now live
    this.watcher = watch(this.projectsDir, { recursive: true }, (_event, filename) => {
      if (filename == null || !filename.endsWith(".jsonl")) return;
      this.scheduleScan(join(this.projectsDir, filename));
    });
    this.tick = setInterval(() => this.emitSessions(), TICK_INTERVAL);
    this.emitSessions();
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.debounce != null) clearTimeout(this.debounce);
    this.dirty.clear();
    if (this.tick != null) clearInterval(this.tick);
    this.listeners.clear();
  }

  // --- internals ---

  // A file changed (or the watcher fired). Mark it dirty and arm a single flush.
  // Coalescing by SET — not by re-targeting one shared timer at the latest file —
  // is the whole point: the previous design cleared the pending timer on every
  // change, so a write to ANY file cancelled a pending ingest of ANOTHER and only
  // the last-changed file survived. Under concurrent multi-session activity (the
  // recursive watch sees the whole tree) that deferred each session's emit until
  // the tree went quiet — i.e. the card only updated when the turn ended.
  // Public so tests can simulate watch events deterministically.
  scheduleScan(filePath: string): void {
    this.dirty.add(filePath);
    if (this.debounce != null) return; // a flush is already armed; it takes the whole set
    this.debounce = setTimeout(() => void this.flushDirty(), 80);
  }

  /** Ingest every file dirtied since the last flush, then emit once. Public so
   *  tests can drive coalescing without depending on the fs watcher's timing. */
  async flushDirty(): Promise<void> {
    if (this.debounce != null) {
      clearTimeout(this.debounce);
      this.debounce = null;
    }
    const files = [...this.dirty];
    this.dirty.clear();
    await Promise.all(
      files.map((filePath) =>
        // Fail loud per-file, but one bad file must not skip the others' emit.
        this.ingestFile(filePath).catch((err) => {
          console.error(`[journal] ingest failed for ${filePath}:`, err);
        }),
      ),
    );
    this.emitSessions();
  }

  /** Public so tests can drive ingest deterministically without the fs watcher. */
  async ingestPath(filePath: string): Promise<void> {
    await this.ingestFile(filePath);
  }

  private async scanAll(): Promise<void> {
    let files: string[];
    try {
      files = await this.walk(this.projectsDir);
    } catch (err) {
      console.error(`[journal] cannot read ${this.projectsDir}:`, err);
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
        await this.ingestFile(file); // recent → full backfill
      } else {
        this.offsets.set(file, size); // old → seek to end, watch for new bytes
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
      } else if (d.isFile() && d.name.endsWith(".jsonl")) {
        out.push(full);
      }
    }
    return out;
  }

  private async ingestFile(filePath: string): Promise<void> {
    let size: number;
    try {
      size = (await stat(filePath)).size;
    } catch {
      this.offsets.delete(filePath); // file vanished; keep aggregated state
      return;
    }
    const prev = this.offsets.get(filePath) ?? 0;
    if (size === prev) return;
    const from = size < prev ? 0 : prev; // truncation/rotation → re-read from top

    const handle = await open(filePath, "r");
    try {
      const length = size - from;
      const buffer = Buffer.allocUnsafe(length);
      await handle.read(buffer, 0, length, from);
      this.offsets.set(filePath, size);
      for (const line of buffer.toString("utf8").split("\n")) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        this.applyEntry(JSON.parse(trimmed) as JournalEntry, filePath);
      }
    } finally {
      await handle.close();
    }
  }

  private applyEntry(entry: JournalEntry, filePath: string): void {
    // Sub-agent transcripts live at <root>/subagents/agent-<agentId>.jsonl and
    // carry the PARENT's sessionId in every entry. We key them by their own
    // agentId (from the filename) so a sub-agent becomes a first-class record
    // with parentSessionId pointing at its root — rather than folding into the
    // parent's accumulator (which also wrongly flipped the parent's isSidechain).
    const fileBase = basename(filePath);
    const subMatch = /^agent-(.+)\.jsonl$/.exec(fileBase);

    let accKey: string | null = null;
    let agentId: string | null = null;
    let parentSessionId: string | null = null;
    if (subMatch != null) {
      agentId = subMatch[1] ?? null;
      accKey = agentId;
      parentSessionId = entry.sessionId ?? null;
    } else {
      accKey = entry.sessionId ?? this.filePathToSession.get(filePath) ?? null;
    }
    if (accKey == null) return; // bookkeeping line before any id seen
    this.filePathToSession.set(filePath, accKey);

    const acc = this.getAcc(accKey, entry, agentId, parentSessionId);
    // Parentage can arrive after the first (bookkeeping) line — fill once known.
    if (parentSessionId != null && acc.parentSessionId == null) {
      acc.parentSessionId = parentSessionId;
    }
    // Root transcript is <sessionId>.jsonl; a sub-agent's own file is its path.
    if (acc.transcriptPath == null && (subMatch != null || fileBase === `${accKey}.jsonl`)) {
      acc.transcriptPath = filePath;
    }
    const ts = entry.timestamp != null ? Date.parse(entry.timestamp) : acc.lastActivity;

    switch (entry.type) {
      case "ai-title": {
        const title = this.extractTitle(entry);
        if (title != null) acc.title = title;
        break;
      }
      case "assistant":
      case "user": {
        acc.lastActivity = Math.max(acc.lastActivity, ts);
        if (entry.cwd != null) acc.cwd = entry.cwd;
        if (entry.gitBranch !== undefined) acc.gitBranch = entry.gitBranch ?? null;
        if (entry.isSidechain === true) acc.isSidechain = true;
        acc.turnCount += 1;
        if (entry.type === "assistant" && entry.message?.stop_reason != null) {
          acc.lastStopReason = entry.message.stop_reason;
        }
        // type:"user" can be synthetic (skill text, slash output, system reminder,
        // tool result) — those carry an injection marker and are NOT a human prompt.
        const injected = Boolean(entry.isMeta || entry.sourceToolUseID || entry.toolUseResult !== undefined);
        const raw = entry.message?.content;
        const blocks: ContentBlock[] =
          typeof raw === "string" ? (raw.trim() !== "" ? [{ type: "text", text: raw }] : []) : (raw ?? []);
        this.applyContent(acc, blocks, entry.type, injected);
        break;
      }
      case "queue-operation": {
        // Out-of-turn input: Claude Code queues it as a `queue-operation`
        // (enqueue) with the text in a top-level `content` string — NOT a `user`
        // entry. Without this an out-of-turn prompt never updates lastPrompt, so
        // the card keeps showing the previous prompt until (and unless) the
        // queued item is later dequeued and re-logged as a normal user turn.
        if (ts > acc.lastActivity) acc.lastActivity = ts;
        if (entry.operation === "enqueue" && typeof entry.content === "string") {
          const text = entry.content.trim();
          // <task-notification> enqueues are machine-injected, not a human prompt.
          if (text !== "" && !text.startsWith("<task-notification")) {
            this.applyContent(acc, [{ type: "text", text }], "user", false);
          }
        }
        break;
      }
      default:
        // mode / permission-mode / system / file-history-snapshot / attachment —
        // still life signs for liveness.
        if (ts > acc.lastActivity) acc.lastActivity = ts;
    }
  }

  private applyContent(
    acc: SessionAccumulator,
    blocks: ContentBlock[],
    role: "assistant" | "user",
    injected: boolean,
  ): void {
    for (const block of blocks) {
      switch (block.type) {
        case "text":
          if (block.text.trim() !== "") {
            if (role === "assistant") {
              acc.lastText = block.text.trim();
            } else if (!injected) {
              // A fresh human prompt starts a new exchange — reset exchange-scoped
              // state so the card shows THIS turn only.
              acc.lastPrompt = block.text.trim();
              acc.lastPromptAt = acc.lastActivity;
              acc.lastText = null;
              acc.latestTool = null;
              acc.toolCallCount = 0;
              acc.lastStopReason = "tool_use"; // optimistic spinner until end_turn
            }
          }
          break;
        case "tool_use": {
          acc.outstandingTools.set(block.id, block.name);
          acc.toolCallCount += 1;
          const target = toolTarget(block.input);
          acc.latestTool = { name: block.name, target };
          if (this.live) {
            const diff = toolDiff(block.name, block.input);
            this.dispatch({
              kind: "tool",
              tool: {
                sessionId: acc.sessionId,
                tool: block.name,
                target: target ?? null,
                ts: this.now(),
                oldText: diff?.oldText ?? null,
                newText: diff?.newText ?? null,
              },
            });
          }
          break;
        }
        case "tool_result":
          acc.outstandingTools.delete(block.tool_use_id);
          break;
        // thinking: intentionally not surfaced.
      }
    }
  }

  private extractTitle(entry: JournalEntry): string | null {
    for (const key of ["title", "aiTitle", "text"]) {
      const value = entry[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    const content = entry.message?.content;
    if (Array.isArray(content)) {
      const textBlock = content.find((b) => b.type === "text") as { text: string } | undefined;
      return textBlock?.text?.trim() ?? null;
    }
    return null;
  }

  private getAcc(
    key: string,
    entry: JournalEntry,
    agentId: string | null = null,
    parentSessionId: string | null = null,
  ): SessionAccumulator {
    let acc = this.sessions.get(key);
    if (acc == null) {
      acc = {
        sessionId: key, // node identity: sessionId for a root, agentId for a sub-agent
        agentId,
        parentSessionId,
        cwd: entry.cwd ?? "",
        gitBranch: entry.gitBranch ?? null,
        title: null,
        lastActivity: 0,
        lastPromptAt: 0,
        lastStopReason: null,
        lastText: null,
        lastPrompt: null,
        // A sub-agent IS a sidechain even before an isSidechain entry lands.
        isSidechain: entry.isSidechain ?? agentId != null,
        turnCount: 0,
        toolCallCount: 0,
        latestTool: null,
        outstandingTools: new Map(),
        transcriptPath: null,
      };
      this.sessions.set(key, acc);
    }
    return acc;
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    const first = [...acc.outstandingTools.entries()][0];
    return {
      harness: "claude-code",
      sessionId: acc.sessionId,
      agentId: acc.agentId,
      parentSessionId: acc.parentSessionId,
      cwd: acc.cwd,
      gitBranch: acc.gitBranch,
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

  private deriveStatus(acc: SessionAccumulator): SessionStatus {
    const age = this.now() - acc.lastActivity;
    if (acc.outstandingTools.size > 0) return "blocked";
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

// Standalone proof: `bun src/source/journal.ts` — ingest real journals and print.
if (import.meta.main) {
  const source = new JournalSessionSource();
  await source.start();
  const sessions = source.snapshot();
  console.log(`[podium] journal source — ${sessions.length} sessions from ~/.claude/projects\n`);
  for (const s of sessions.slice(0, 15)) {
    const repo = s.cwd.split("/").slice(-2).join("/") || "?";
    const flag = s.status === "blocked" ? `⏳ ${s.pendingTool?.name}` : s.status.toUpperCase();
    console.log(`  [${flag}] ${repo}${s.gitBranch ? ` (${s.gitBranch})` : ""}  ${s.title ?? s.lastText?.slice(0, 50) ?? ""}`);
  }
  source.stop();
}
