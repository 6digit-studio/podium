// Disk-backed session source for `pi` (the provider-agnostic coding agent,
// https://github.com/badlogic/pi-mono). Mirrors JournalSessionSource: we never
// touch pi's process — we read the append-only JSONL session files pi writes
// under ~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl, tail them
// incrementally (per-file byte offset), and aggregate per-session state.
//
// Pi's format differs from Claude's (see pi's docs/session-format.md):
//   - The first line is a `{type:"session"}` header carrying the session uuid +
//     cwd. Subsequent entries don't repeat the sessionId — they're linked by
//     id/parentId — so we resolve each file's session id FROM that header.
//   - Conversation turns are `{type:"message", message:{...}}` where the inner
//     message is an AgentMessage: roles user / assistant / toolResult /
//     bashExecution / custom / branchSummary / compactionSummary.
//   - Assistant content blocks use `toolCall` (id/name/arguments); tool results
//     are their OWN `toolResult` message (toolCallId/isError), not a block.
//   - stopReason is "toolUse" (not Claude's "tool_use") when mid-tool.
//
// Pi sessions are single files (no Claude-style sub-agent sidechains), so every
// pi session is a root record.

import { watch, type FSWatcher } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { SessionRecord, SessionSource, SessionStatus, SourceEvent } from "./types.ts";

// --- raw on-disk pi session shapes (only the fields we consume) ---

type PiContentBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "image"; data?: string; mimeType?: string }
  | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

interface PiAgentMessage {
  role?: string; // user | assistant | toolResult | bashExecution | custom | ...
  content?: string | PiContentBlock[];
  stopReason?: string; // assistant only: stop | length | toolUse | error | aborted
  // toolResult only:
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  // bashExecution only:
  command?: string;
  // custom only:
  display?: boolean;
}

interface PiEntry {
  type: string; // session | message | model_change | thinking_level_change | ...
  // session header:
  id?: string;
  cwd?: string;
  timestamp?: string;
  // message entries:
  message?: PiAgentMessage;
  [k: string]: unknown;
}

// Status thresholds (ms) — identical posture to the Claude journal source.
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
  turnCount: number;
  toolCallCount: number;
  latestTool: { name: string; target?: string } | null;
  outstandingTools: Map<string, string>; // toolCall id -> name, until its result lands
  transcriptPath: string | null;
}

/** Best-effort human-readable target for a pi tool call; probes common args. */
function toolTarget(args: Record<string, unknown> | undefined): string | undefined {
  if (args == null) return undefined;
  for (const key of ["path", "file_path", "command", "pattern", "query", "url"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** Cap diff text so a giant write doesn't ship megabytes for a ~300px node. */
function cap(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= DIFF_MAX_LINES) return text;
  return lines.slice(0, DIFF_MAX_LINES).join("\n") + `\n… (${lines.length - DIFF_MAX_LINES} more lines)`;
}

/** before/after text for the diff node, per pi edit tool. null for non-edit tools. */
function toolDiff(name: string, args: Record<string, unknown> | undefined): { oldText: string; newText: string } | null {
  if (args == null) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (name) {
    case "edit": {
      // pi's edit takes `edits: [{oldText,newText}]`; older calls used a single
      // top-level oldText/newText pair.
      const edits = Array.isArray(args.edits) ? args.edits : null;
      if (edits != null) {
        const joinField = (key: string) =>
          edits.map((e) => (e != null && typeof e === "object" ? str((e as Record<string, unknown>)[key]) : "")).join("\n");
        return { oldText: cap(joinField("oldText")), newText: cap(joinField("newText")) };
      }
      return { oldText: cap(str(args.oldText)), newText: cap(str(args.newText)) };
    }
    case "write":
      return { oldText: "", newText: cap(str(args.content)) };
    default:
      return null;
  }
}

export interface PiSessionSourceOptions {
  /** Defaults to ~/.pi/agent/sessions. */
  sessionsDir?: string;
  /** Initial backfill window in hours (older files are seeked-to-end). Default 48. */
  backfillHours?: number;
  /** Clock injection for deterministic tests. Default Date.now. */
  now?: () => number;
}

export class PiSessionSource implements SessionSource {
  private readonly sessionsDir: string;
  private readonly backfillHours: number;
  private readonly now: () => number;

  private sessions = new Map<string, SessionAccumulator>();
  private offsets = new Map<string, number>(); // filePath -> bytes consumed
  private filePathToSession = new Map<string, string>(); // filePath -> sessionId (from header)
  private watcher: FSWatcher | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private dirty = new Set<string>(); // files changed since the last flush
  private tick: ReturnType<typeof setInterval> | null = null;
  // Tool events only fire post-backfill — else startup replays thousands of them.
  private live = false;

  constructor(options: PiSessionSourceOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? join(homedir(), ".pi", "agent", "sessions");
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
    this.live = true; // backfill done — tailed toolCalls are now live
    this.watcher = watch(this.sessionsDir, { recursive: true }, (_event, filename) => {
      if (filename == null || !filename.endsWith(".jsonl")) return;
      this.scheduleScan(join(this.sessionsDir, filename));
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

  // A file changed. Mark it dirty and arm a SINGLE flush that takes the whole set.
  // Coalescing by SET — not by re-targeting one shared timer at the latest file — is the
  // whole point, and this source shipped with the broken version the Claude source had
  // already fixed: clearing the pending timer on every change means a write to ANY pi
  // session cancels a pending ingest of ANOTHER, so under a busy fleet only the
  // last-changed file survives each 80ms window. A starved file's session never updates
  // in Podium, so the wake's sessions map has no record for it — and a turn-end that
  // arrives for a session the map doesn't know is dropped outright ("unknown session —
  // no context to judge"). Public so tests can simulate watch events deterministically.
  scheduleScan(filePath: string): void {
    this.dirty.add(filePath);
    if (this.debounce != null) return; // a flush is already armed; it takes the whole set
    this.debounce = setTimeout(() => void this.flushDirty(), 80);
  }

  /** Ingest every file dirtied since the last flush, then emit once. Public so tests can
   *  drive coalescing without depending on the fs watcher's timing. */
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
          console.error(`[pi] ingest failed for ${filePath}:`, err);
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
      files = await this.walk(this.sessionsDir);
    } catch (err) {
      console.error(`[pi] cannot read ${this.sessionsDir}:`, err);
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
        // Old file: still resolve its session id from the header so it appears
        // in the snapshot, then seek to end and watch for new bytes.
        await this.ingestHeaderOnly(file, size);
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

  /** Read only the first line (the session header) of an old file, register the
   *  session, then seek past the whole file so we only tail future appends. */
  private async ingestHeaderOnly(filePath: string, size: number): Promise<void> {
    const handle = await open(filePath, "r");
    try {
      const length = Math.min(size, 8192);
      const buffer = Buffer.allocUnsafe(length);
      await handle.read(buffer, 0, length, 0);
      const firstLine = buffer.toString("utf8").split("\n")[0]?.trim();
      if (firstLine) this.applyEntry(JSON.parse(firstLine) as PiEntry, filePath);
    } catch (err) {
      console.error(`[pi] header read failed for ${filePath}:`, err);
    } finally {
      await handle.close();
    }
    this.offsets.set(filePath, size);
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
        this.applyEntry(JSON.parse(trimmed) as PiEntry, filePath);
      }
    } finally {
      await handle.close();
    }
  }

  private applyEntry(entry: PiEntry, filePath: string): void {
    // The session header is the only entry carrying the session id + cwd; every
    // later entry resolves its session via the file it lives in.
    if (entry.type === "session") {
      if (typeof entry.id !== "string") return;
      this.filePathToSession.set(filePath, entry.id);
      const acc = this.getAcc(entry.id, entry.cwd ?? "");
      acc.transcriptPath = filePath;
      if (entry.cwd != null) acc.cwd = entry.cwd;
      const ts = entry.timestamp != null ? Date.parse(entry.timestamp) : 0;
      if (ts > acc.lastActivity) acc.lastActivity = ts;
      return;
    }

    const sessionId = this.filePathToSession.get(filePath);
    if (sessionId == null) return; // entry before a header (shouldn't happen)
    const acc = this.getAcc(sessionId, "");
    const ts = entry.timestamp != null ? Date.parse(entry.timestamp) : acc.lastActivity;

    if (entry.type !== "message" || entry.message == null) {
      // model_change / thinking_level_change / compaction / … — still a lifesign.
      if (ts > acc.lastActivity) acc.lastActivity = ts;
      return;
    }

    const message = entry.message;
    const role = message.role;
    acc.lastActivity = Math.max(acc.lastActivity, ts);

    switch (role) {
      case "user": {
        acc.turnCount += 1;
        const text = this.extractText(message.content);
        if (text !== "") {
          // A fresh human prompt starts a new exchange — reset exchange-scoped
          // state so the card shows THIS turn only.
          acc.lastPrompt = text;
          acc.lastPromptAt = acc.lastActivity;
          acc.lastText = null;
          acc.latestTool = null;
          acc.toolCallCount = 0;
          acc.lastStopReason = "toolUse"; // optimistic spinner until a stop arrives
        }
        break;
      }
      case "assistant": {
        acc.turnCount += 1;
        if (message.stopReason != null) acc.lastStopReason = message.stopReason;
        const blocks = Array.isArray(message.content) ? message.content : [];
        for (const block of blocks) {
          if (block.type === "text") {
            if (block.text.trim() !== "") acc.lastText = block.text.trim();
          } else if (block.type === "toolCall") {
            acc.outstandingTools.set(block.id, block.name);
            acc.toolCallCount += 1;
            const target = toolTarget(block.arguments);
            acc.latestTool = { name: block.name, target };
            if (this.live) {
              const diff = toolDiff(block.name, block.arguments);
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
          }
          // thinking / image: intentionally not surfaced.
        }
        break;
      }
      case "toolResult": {
        if (typeof message.toolCallId === "string") acc.outstandingTools.delete(message.toolCallId);
        break;
      }
      // bashExecution / custom / branchSummary / compactionSummary: lifesign only.
    }
  }

  /** Plain text of a user message's content (string, or text blocks of an array). */
  private extractText(content: string | PiContentBlock[] | undefined): string {
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    return content
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter((s) => s.trim() !== "")
      .join("\n")
      .trim();
  }

  private getAcc(key: string, cwd: string): SessionAccumulator {
    let acc = this.sessions.get(key);
    if (acc == null) {
      acc = {
        sessionId: key,
        cwd,
        title: null,
        lastActivity: 0,
        lastPromptAt: 0,
        lastStopReason: null,
        lastText: null,
        lastPrompt: null,
        turnCount: 0,
        toolCallCount: 0,
        latestTool: null,
        outstandingTools: new Map(),
        transcriptPath: null,
      };
      this.sessions.set(key, acc);
    } else if (acc.cwd === "" && cwd !== "") {
      acc.cwd = cwd;
    }
    return acc;
  }

  private toRecord(acc: SessionAccumulator): SessionRecord {
    const first = [...acc.outstandingTools.entries()][0];
    return {
      harness: "pi",
      sessionId: acc.sessionId,
      agentId: null,
      parentSessionId: null,
      cwd: acc.cwd,
      gitBranch: null, // pi's session format doesn't record the git branch
      title: acc.title,
      status: this.deriveStatus(acc),
      working: acc.lastStopReason === "toolUse" && this.now() - acc.lastActivity < SPINNER_WINDOW,
      lastActivity: acc.lastActivity,
      lastPromptAt: acc.lastPromptAt,
      lastText: acc.lastText,
      lastPrompt: acc.lastPrompt,
      pendingTool: first != null ? { id: first[0], name: first[1] } : null,
      latestTool: acc.latestTool,
      toolCallCount: acc.toolCallCount,
      isSidechain: false,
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

// Standalone proof: `bun src/source/pi.ts` — ingest real pi sessions and print.
if (import.meta.main) {
  const source = new PiSessionSource();
  await source.start();
  const sessions = source.snapshot();
  console.log(`[podium] pi source — ${sessions.length} sessions from ~/.pi/agent/sessions\n`);
  for (const s of sessions.slice(0, 15)) {
    const repo = s.cwd.split("/").slice(-2).join("/") || "?";
    const flag = s.status === "blocked" ? `⏳ ${s.pendingTool?.name}` : s.status.toUpperCase();
    console.log(`  [${flag}] ${repo}  ${s.lastText?.slice(0, 50) ?? s.lastPrompt?.slice(0, 50) ?? ""}`);
  }
  source.stop();
}
