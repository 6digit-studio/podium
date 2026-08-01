// Normalized transcript model. The on-disk Claude Code JSONL has many entry types
// (mode, permission-mode, file-history-snapshot, system, ai-title, …); Podium cares
// about the conversation itself — user prompts and assistant turns — so the parser
// collapses each relevant line into one of these.
//
// Sub-agents are first-class. A coding agent can spawn sub-agents (Claude Code's
// Task tool), and Claude stores each as its own JSONL under
// `<root-session>/subagents/agent-<agentId>.jsonl`, with entries carrying
// `isSidechain: true`, `agentId` (its own id), and `sessionId` (the PARENT/root id).
// So a conversation can have a parent conversation — modeled here as a tree.

export type TranscriptRole = "user" | "assistant";

export interface ToolUse {
  id: string;
  name: string;
  input: unknown;
}

export interface TranscriptMessage {
  /** The entry's uuid (stable id within the conversation). */
  uuid: string;
  role: TranscriptRole;
  /** ISO timestamp, or null if the entry lacked one. */
  timestamp: string | null;
  /** Visible prose: assistant `text` blocks, or a user string prompt. */
  text: string;
  /** Assistant reasoning (`thinking` blocks), concatenated; null if none. */
  thinking: string | null;
  /** Tool calls the assistant issued in this message. */
  toolUses: ToolUse[];
  /**
   * True when this user turn only carries tool results (the mechanical feedback
   * loop), not a human prompt. Lets consumers hide the noise.
   */
  isToolResult: boolean;
  /**
   * True when this is an out-of-turn / queued human prompt — Claude Code logs it
   * as a `queue-operation` (enqueue), not a `user` entry. Surfaced so it isn't
   * invisible; flagged so consumers can style it and so the parser can drop the
   * queued copy if the same text later reappears as a normal dequeued turn.
   */
  queued?: boolean;
}

export type ConversationKind = "root" | "subagent";

/**
 * Identity + parentage of a single conversation (one transcript file). The thing
 * that makes sub-agents first-class: a conversation can point at its parent.
 *
 * `transcriptPath` is the on-disk JSONL path for file-based harnesses (Claude,
 * Cursor) and a synthesized `db://<harness>/<id>` handle for DB-backed ones
 * (OpenCode). The server's reader — not this field — decides how to resolve
 * the path to actual transcript bytes.
 */
export interface ConversationRef {
  /** Stable id: the sessionId for a root, the agentId for a sub-agent. */
  id: string;
  kind: ConversationKind;
  /** The root session this belongs to (equals `id` when kind === "root"). */
  rootSessionId: string;
  /** Parent conversation id; null for a root, the root id for a sub-agent. */
  parentId: string | null;
  /** Absolute path to this conversation's JSONL, or a virtual handle for DB sources. */
  transcriptPath: string | null;
}

export interface TranscriptDocument {
  messages: TranscriptMessage[];
  /** Last sessionId seen across entries (for a sub-agent, this is the PARENT id). */
  sessionId: string | null;
  /** This conversation's own agentId if it is a sub-agent; null for a root. */
  agentId: string | null;
  /** True if any entry was flagged `isSidechain` (a sub-agent conversation). */
  isSubAgent: boolean;
  /** Last cwd seen across entries, if any. */
  cwd: string | null;
  /** Count of non-blank lines that failed to parse as JSON (corruption / partial writes). */
  skippedLines: number;
}

/** A root conversation together with its sub-agent children. */
export interface ConversationTree {
  root: ConversationRef;
  subAgents: ConversationRef[];
}

/**
 * The seam between Podium's API and harness-specific transcript storage.
 * Each `SessionSource` (Claude Code, Cursor, OpenCode, …) has a matching
 * `TranscriptReader` that knows how to:
 *   1. enumerate the conversation tree (root + sub-agents) for a session, and
 *   2. materialize one conversation's text for `GET /sessions/:id/transcript`.
 *
 * The reader is invoked by the API server; it never touches the network
 * directly. Readers throw `TranscriptUnavailable` when the session has no
 * usable transcript (no file, no DB row) — the server maps that to 409.
 */
export interface TranscriptReader {
  discoverTree(session: import("../source/types.ts").SessionRecord): Promise<ConversationTree>;
  readConversation(
    session: import("../source/types.ts").SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }>;
}

/** Thrown by a TranscriptReader when the requested transcript is not available. */
export class TranscriptUnavailable extends Error {
  constructor(public readonly sessionId: string, message: string) {
    super(message);
    this.name = "TranscriptUnavailable";
  }
}
