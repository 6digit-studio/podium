// Parsing and tailing Claude Code transcript JSONL — pure where possible.
//
// Entry shapes (verified against real transcripts):
//   user      → message.role "user"; content is a string prompt OR an array of
//               tool_result blocks (mechanical feedback, flagged isToolResult).
//   assistant → message.role "assistant"; content is an array of text / thinking /
//               tool_use blocks.
//   everything else (mode, system, ai-title, file-history-snapshot, …) is ignored.
// Every entry also carries: uuid, timestamp, sessionId, cwd, isSidechain, agentId.

import { open, stat } from "node:fs/promises";
import type {
  ToolUse,
  TranscriptDocument,
  TranscriptMessage,
  TranscriptRole,
} from "./types.ts";

interface RawEntry {
  type?: string;
  uuid?: string;
  timestamp?: string;
  sessionId?: string;
  cwd?: string;
  isSidechain?: boolean;
  agentId?: string;
  // queue-operation entries (out-of-turn input) carry these instead of `message`.
  operation?: string;
  content?: unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  message?: any;
}

/** Render a tool_result's `content` (string, or array of text blocks) to plain text. */
function renderResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block != null && typeof block === "object" && typeof block.text === "string"
          ? block.text
          : "",
      )
      .filter((s) => s !== "")
      .join("\n");
  }
  return "";
}

/** Collapse one raw entry into a TranscriptMessage, or null if it isn't a conversation turn. */
function normalize(raw: RawEntry): TranscriptMessage | null {
  // Out-of-turn / queued human input: Claude Code logs it as a `queue-operation`
  // (enqueue) with the text in a top-level `content` string — NOT a `user` entry
  // with a `message`. Without this it's invisible until (and unless) it's later
  // dequeued and re-logged as a normal user turn — and cancelled ones never are.
  if (raw.type === "queue-operation") {
    if (raw.operation !== "enqueue") return null;
    const text = typeof raw.content === "string" ? raw.content.trim() : "";
    // <task-notification> enqueues are machine-injected (background-task
    // completions), not a human prompt.
    if (text === "" || text.startsWith("<task-notification")) return null;
    return {
      uuid: typeof raw.uuid === "string" ? raw.uuid : "",
      role: "user",
      timestamp: typeof raw.timestamp === "string" ? raw.timestamp : null,
      text,
      thinking: null,
      toolUses: [],
      isToolResult: false,
      queued: true,
    };
  }

  const message = raw.message;
  if (message == null) return null;
  const role: unknown = message.role ?? raw.type;
  if (role !== "user" && role !== "assistant") return null;

  const texts: string[] = [];
  const thinkings: string[] = [];
  const toolUses: ToolUse[] = [];
  let isToolResult = false;

  const content = message.content;
  if (typeof content === "string") {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block == null || typeof block !== "object") continue;
      switch (block.type) {
        case "text":
          if (typeof block.text === "string") texts.push(block.text);
          break;
        case "thinking":
          if (typeof block.thinking === "string") thinkings.push(block.thinking);
          break;
        case "tool_use":
          toolUses.push({
            id: typeof block.id === "string" ? block.id : "",
            name: typeof block.name === "string" ? block.name : "",
            input: block.input,
          });
          break;
        case "tool_result": {
          isToolResult = true;
          const rendered = renderResultContent(block.content);
          if (rendered !== "") texts.push(rendered);
          break;
        }
      }
    }
  }

  return {
    uuid: typeof raw.uuid === "string" ? raw.uuid : "",
    role: role as TranscriptRole,
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : null,
    text: texts.join("\n").trim(),
    thinking: thinkings.length > 0 ? thinkings.join("\n").trim() : null,
    toolUses,
    isToolResult,
  };
}

/** Parse a whole transcript file's text into a structured document. Pure. */
export function parseTranscript(text: string): TranscriptDocument {
  const messages: TranscriptMessage[] = [];
  let sessionId: string | null = null;
  let agentId: string | null = null;
  let cwd: string | null = null;
  let isSubAgent = false;
  let skippedLines = 0;

  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let raw: RawEntry;
    try {
      raw = JSON.parse(line) as RawEntry;
    } catch {
      skippedLines += 1;
      continue;
    }
    if (typeof raw.sessionId === "string") sessionId = raw.sessionId;
    if (typeof raw.agentId === "string") agentId = raw.agentId;
    if (typeof raw.cwd === "string") cwd = raw.cwd;
    if (raw.isSidechain === true) isSubAgent = true;
    const message = normalize(raw);
    if (message != null) messages.push(message);
  }

  // A queued message that was actually delivered reappears verbatim as a normal
  // user turn (at the dequeue point). Drop the queued copy in that case so it
  // isn't shown twice — keep it only when it never reappeared (cancelled before
  // delivery, which is otherwise the sole record of what the user typed).
  const deliveredPrompts = new Set(
    messages.filter((m) => !m.queued && !m.isToolResult && m.role === "user" && m.text !== "").map((m) => m.text),
  );
  const deduped = messages.filter((m) => !(m.queued && deliveredPrompts.has(m.text)));

  return { messages: deduped, sessionId, agentId, isSubAgent, cwd, skippedLines };
}

export interface TranscriptTailOptions {
  /** How often to check the file for growth. */
  pollMs?: number;
}

/**
 * Tails a transcript file, emitting each new TranscriptMessage as lines are
 * appended. Offset-based and resilient to truncation/rotation. By default it
 * starts from the current end of file (only *new* messages); pass
 * `{ fromStart: true }` to `start` to replay existing content first.
 */
export class TranscriptTail {
  private offset = 0;
  private partial = "";
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly listeners = new Set<(message: TranscriptMessage) => void>();

  constructor(
    private readonly path: string,
    private readonly options: TranscriptTailOptions = {},
  ) {}

  onMessage(listener: (message: TranscriptMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async start(opts: { fromStart?: boolean } = {}): Promise<void> {
    if (!opts.fromStart) {
      try {
        const info = await stat(this.path);
        this.offset = info.size;
      } catch {
        this.offset = 0;
      }
    }
    await this.poll();
    this.timer = setInterval(() => void this.poll(), this.options.pollMs ?? 250);
  }

  stop(): void {
    if (this.timer != null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
  }

  /** Read from the file once. Public so tests can drive it deterministically. */
  async poll(): Promise<void> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.path, "r");
    } catch {
      return; // file not present yet; next tick retries
    }
    try {
      const info = await handle.stat();
      if (info.size < this.offset) {
        // Truncated or rotated — restart from the top.
        this.offset = 0;
        this.partial = "";
      }
      if (info.size === this.offset) return;
      const length = info.size - this.offset;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, this.offset);
      this.offset = info.size;
      this.partial += buffer.toString("utf8");

      const lines = this.partial.split("\n");
      this.partial = lines.pop() ?? ""; // trailing partial line (no newline yet)
      for (const line of lines) {
        if (line.trim() === "") continue;
        let raw: RawEntry;
        try {
          raw = JSON.parse(line) as RawEntry;
        } catch {
          continue;
        }
        const message = normalize(raw);
        if (message != null) this.dispatch(message);
      }
    } finally {
      await handle.close();
    }
  }

  private dispatch(message: TranscriptMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}
