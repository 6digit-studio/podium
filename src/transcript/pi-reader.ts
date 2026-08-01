// Transcript reader for `pi` sessions. Pi stores one JSONL file per session
// with its own entry vocabulary (see source/pi.ts), so — exactly like the
// OpenCode reader — we transcode pi's lines into the Claude-shaped JSONL the
// central `parseTranscript` understands, rather than teaching the parser a
// second dialect.
//
// Mapping (pi → Claude block shape):
//   user message            → user line, text blocks
//   assistant message       → assistant line; text/thinking pass through;
//                             toolCall → tool_use {id,name,input}
//   toolResult message      → user line carrying a tool_result block (so it's
//                             flagged isToolResult, matching Claude semantics)
//   bashExecution (`!cmd`)  → user line, a fenced "$ cmd / output" text block
//   custom (display:true)   → user line, its text content
//
// Pi sessions are single files with no sub-agent sidechains, so the tree is just
// a root conversation.

import { readFile } from "node:fs/promises";
import type { SessionRecord } from "../source/types.ts";
import type { ConversationRef, ConversationTree, TranscriptReader } from "./types.ts";
import { TranscriptUnavailable } from "./types.ts";

interface PiContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}

interface PiAgentMessage {
  role?: string;
  content?: string | PiContentBlock[];
  stopReason?: string;
  toolCallId?: string;
  isError?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
  display?: boolean;
}

interface PiEntry {
  type: string;
  id?: string;
  cwd?: string;
  timestamp?: string;
  message?: PiAgentMessage;
}

export class PiTranscriptReader implements TranscriptReader {
  async discoverTree(session: SessionRecord): Promise<ConversationTree> {
    return { root: rootRef(session), subAgents: [] };
  }

  async readConversation(
    session: SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }> {
    if (session.transcriptPath == null) {
      throw new TranscriptUnavailable(session.sessionId, "no transcript path");
    }
    if (conversationId !== session.sessionId) {
      throw new TranscriptUnavailable(session.sessionId, `unknown conversation: ${conversationId}`);
    }
    let raw: string;
    try {
      raw = await readFile(session.transcriptPath, "utf8");
    } catch (cause) {
      throw new TranscriptUnavailable(session.sessionId, `transcript not readable: ${(cause as Error).message}`);
    }
    return { text: transcode(raw, session), transcriptPath: session.transcriptPath };
  }
}

function rootRef(session: SessionRecord): ConversationRef {
  return {
    id: session.sessionId,
    kind: "root",
    rootSessionId: session.sessionId,
    parentId: null,
    transcriptPath: session.transcriptPath,
  };
}

/** Transcode a pi JSONL session into Claude-shaped JSONL lines. */
function transcode(raw: string, session: SessionRecord): string {
  let sessionId = session.sessionId;
  let cwd = session.cwd || null;
  const out: string[] = [];

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    let entry: PiEntry;
    try {
      entry = JSON.parse(trimmed) as PiEntry;
    } catch {
      continue; // parseTranscript counts JSON failures; here we just skip
    }

    if (entry.type === "session") {
      if (typeof entry.id === "string") sessionId = entry.id;
      if (typeof entry.cwd === "string") cwd = entry.cwd;
      continue;
    }
    if (entry.type !== "message" || entry.message == null) continue;

    const claude = toClaudeLine(entry, sessionId, cwd);
    if (claude != null) out.push(JSON.stringify(claude));
  }

  return out.join("\n") + (out.length > 0 ? "\n" : "");
}

function toClaudeLine(
  entry: PiEntry,
  sessionId: string,
  cwd: string | null,
): Record<string, unknown> | null {
  const message = entry.message!;
  const base = {
    uuid: typeof entry.id === "string" ? entry.id : "",
    timestamp: typeof entry.timestamp === "string" ? entry.timestamp : null,
    sessionId,
    cwd,
    isSidechain: false,
    agentId: null,
  };

  switch (message.role) {
    case "user":
      return { ...base, type: "user", message: { role: "user", content: userContent(message.content) } };

    case "assistant": {
      const blocks: Record<string, unknown>[] = [];
      if (Array.isArray(message.content)) {
        for (const b of message.content) {
          if (b.type === "text" && typeof b.text === "string" && b.text.trim() !== "") {
            blocks.push({ type: "text", text: b.text });
          } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim() !== "") {
            blocks.push({ type: "thinking", thinking: b.thinking });
          } else if (b.type === "toolCall" && typeof b.id === "string" && typeof b.name === "string") {
            blocks.push({ type: "tool_use", id: b.id, name: b.name, input: b.arguments ?? {} });
          }
        }
      }
      return {
        ...base,
        type: "assistant",
        message: { role: "assistant", content: blocks, stop_reason: message.stopReason ?? null },
      };
    }

    case "toolResult":
      return {
        ...base,
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: message.toolCallId ?? "",
              is_error: message.isError === true,
              content: message.content ?? "",
            },
          ],
        },
      };

    case "bashExecution": {
      const cmd = typeof message.command === "string" ? message.command : "";
      const output = typeof message.output === "string" ? message.output : "";
      const text = "```\n$ " + cmd + (output ? `\n${output}` : "") + "\n```";
      return { ...base, type: "user", message: { role: "user", content: [{ type: "text", text }] } };
    }

    case "custom": {
      if (message.display !== true) return null; // hidden extension state — not conversation
      const text = userPlainText(message.content);
      if (text === "") return null;
      return { ...base, type: "user", message: { role: "user", content: [{ type: "text", text }] } };
    }

    default:
      return null;
  }
}

/** A user message's content, as Claude-shaped blocks (text/image preserved). */
function userContent(content: string | PiContentBlock[] | undefined): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return [];
  const blocks: Record<string, unknown>[] = [];
  for (const b of content) {
    if (b.type === "text" && typeof b.text === "string") {
      blocks.push({ type: "text", text: b.text });
    } else if (b.type === "image") {
      blocks.push({ type: "image", source: { data: b.data, media_type: b.mimeType } });
    }
  }
  return blocks;
}

/** Flatten content to plain text (for bashExecution / custom rendering). */
function userPlainText(content: string | PiContentBlock[] | undefined): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .filter((s) => s.trim() !== "")
    .join("\n")
    .trim();
}
