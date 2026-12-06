import { Database } from "bun:sqlite";
import type { SessionRecord } from "../source/types.ts";
import type {
  ConversationRef,
  ConversationTree,
  TranscriptReader,
} from "./types.ts";
import { TranscriptUnavailable } from "./types.ts";

const VIRTUAL_PATH_PREFIX = "db://devin/";

interface SessionRow {
  id: string;
  main_chain_id: number | null;
}

interface SubagentRow {
  agent_id: string;
  chain_node_id: number;
}

interface ChainRow {
  node_id: number;
  created_at: number;
  chat_message: string;
}

interface FlaggedInput {
  messageId: string;
  content: string;
  t: number;
}

export interface DevinTranscriptReaderOptions {
  db: Database;
}

export class DevinTranscriptReader implements TranscriptReader {
  private readonly db: Database;

  constructor(options: DevinTranscriptReaderOptions) {
    this.db = options.db;
  }

  async discoverTree(session: SessionRecord): Promise<ConversationTree> {
    if (session.harness !== "devin") {
      throw new TranscriptUnavailable(session.sessionId, `not a devin session: ${session.harness}`);
    }
    const root = this.sessionRow(session.sessionId);
    if (root == null) {
      throw new TranscriptUnavailable(session.sessionId, "session not found in devin db");
    }
    const subAgents = this.db
      .query<SubagentRow, [string]>(
        `SELECT agent_id, chain_node_id
           FROM subagent_heads
          WHERE session_id = ?
          ORDER BY agent_id`,
      )
      .all(session.sessionId)
      .map((row) => ({
        id: row.agent_id,
        kind: "subagent" as const,
        rootSessionId: session.sessionId,
        parentId: session.sessionId,
        transcriptPath: virtualPath(session.sessionId, row.agent_id),
      }));
    return {
      root: {
        id: session.sessionId,
        kind: "root",
        rootSessionId: session.sessionId,
        parentId: null,
        transcriptPath: virtualPath(session.sessionId, session.sessionId),
      },
      subAgents,
    };
  }

  async readConversation(
    session: SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }> {
    if (session.harness !== "devin") {
      throw new TranscriptUnavailable(session.sessionId, `not a devin session: ${session.harness}`);
    }
    const leaf = this.chainLeaf(session.sessionId, conversationId);
    if (leaf == null) {
      throw new TranscriptUnavailable(session.sessionId, `conversation not found: ${conversationId}`);
    }
    const rows = this.chainRows(session.sessionId, leaf);
    const flagged = flaggedUserInputs(this.db, session.sessionId);
    const flagEra = flagged.length > 0;
    const flaggedIds = new Set(flagged.map((u) => u.messageId).filter((id) => id !== ""));
    const flaggedContents = new Set(flagged.map((u) => u.content));
    const emittedUserIds = new Set<string>();
    const emittedUserContents = new Set<string>();
    const seen = new Set<string>();
    const out: { t: number; line: Record<string, unknown> }[] = [];

    for (const row of rows) {
      const parsed = parseChatMessage(row.chat_message);
      if (parsed == null) continue;
      const messageId = typeof parsed.message_id === "string" ? parsed.message_id : "";
      const role = parsed.role;
      const content = typeof parsed.content === "string" ? parsed.content : "";
      const t = messageTime(parsed, row.created_at);
      const base = {
        uuid: messageId !== "" ? messageId : `node:${row.node_id}`,
        timestamp: t.iso,
        sessionId: session.sessionId,
        cwd: session.cwd,
        isSidechain: conversationId !== session.sessionId,
        agentId: conversationId !== session.sessionId ? conversationId : null,
      };

      if (role === "user") {
        const text = content.trim();
        if (text === "") continue;
        if (flagEra) {
          const isRealInput =
            (messageId !== "" && flaggedIds.has(messageId)) ||
            (messageId === "" && flaggedContents.has(text));
          if (!isRealInput) continue;
        }
        const key = messageId !== "" ? messageId : `user:${text}:${t.ms}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (messageId !== "") emittedUserIds.add(messageId);
        emittedUserContents.add(text);
        out.push({
          t: t.ms,
          line: {
            ...base,
            type: "user",
            message: { role: "user", content: [{ type: "text", text }] },
          },
        });
        continue;
      }

      if (role === "assistant") {
        const blocks: Record<string, unknown>[] = [];
        const thinking = thinkingText(parsed.thinking);
        if (thinking !== null) blocks.push({ type: "thinking", thinking });
        const text = content.trim();
        if (text !== "") blocks.push({ type: "text", text });
        for (const call of toolCalls(parsed.tool_calls)) {
          blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
        }
        if (blocks.length === 0) continue;
        const key = messageId !== "" ? messageId : `assistant:${row.node_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          t: t.ms,
          line: {
            ...base,
            type: "assistant",
            message: { role: "assistant", content: blocks },
          },
        });
        continue;
      }

      if (role === "tool") {
        const text = content.trim();
        if (text === "") continue;
        const key = messageId !== "" ? messageId : `tool:${row.node_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          t: t.ms,
          line: {
            ...base,
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", content: text }],
            },
          },
        });
      }
    }

    if (flagEra) {
      for (const input of flagged) {
        const alreadyPresent =
          (input.messageId !== "" && emittedUserIds.has(input.messageId)) ||
          (input.messageId === "" && emittedUserContents.has(input.content));
        if (alreadyPresent) continue;
        out.push({
          t: input.t,
          line: {
            uuid: input.messageId !== "" ? input.messageId : `input:${input.t}`,
            timestamp: new Date(input.t).toISOString(),
            sessionId: session.sessionId,
            cwd: session.cwd,
            isSidechain: conversationId !== session.sessionId,
            agentId: conversationId !== session.sessionId ? conversationId : null,
            type: "user",
            message: { role: "user", content: [{ type: "text", text: input.content }] },
          },
        });
      }
    }

    out.sort((a, b) => a.t - b.t);
    const text = out.map((entry) => JSON.stringify(entry.line)).join("\n");
    return {
      text: text === "" ? "" : text + "\n",
      transcriptPath: virtualPath(session.sessionId, conversationId),
    };
  }

  private sessionRow(sessionId: string): SessionRow | null {
    return (
      this.db
        .query<SessionRow, [string]>(
          `SELECT id, main_chain_id
             FROM sessions
            WHERE id = ? AND COALESCE(hidden, 0) = 0
            LIMIT 1`,
        )
        .get(sessionId) ?? null
    );
  }

  private chainLeaf(sessionId: string, conversationId: string): number | null {
    if (conversationId === sessionId) {
      const row = this.sessionRow(sessionId);
      if (row?.main_chain_id != null) return row.main_chain_id;
      const max = this.db
        .query<{ node_id: number | null }, [string]>(
          `SELECT MAX(node_id) AS node_id FROM message_nodes WHERE session_id = ?`,
        )
        .get(sessionId);
      return max?.node_id ?? null;
    }
    const sub = this.db
      .query<{ chain_node_id: number }, [string, string]>(
        `SELECT chain_node_id
           FROM subagent_heads
          WHERE session_id = ? AND agent_id = ?
          LIMIT 1`,
      )
      .get(sessionId, conversationId);
    return sub?.chain_node_id ?? null;
  }

  private chainRows(sessionId: string, leaf: number): ChainRow[] {
    return this.db
      .query<ChainRow, [string, number, string]>(
        `WITH RECURSIVE chain(node_id, parent_node_id, created_at, chat_message) AS (
           SELECT node_id, parent_node_id, created_at, chat_message
             FROM message_nodes
            WHERE session_id = ? AND node_id = ?
           UNION ALL
           SELECT m.node_id, m.parent_node_id, m.created_at, m.chat_message
             FROM message_nodes m
             JOIN chain c ON m.node_id = c.parent_node_id
            WHERE m.session_id = ?
         )
         SELECT node_id, created_at, chat_message
           FROM chain
          ORDER BY node_id ASC`,
      )
      .all(sessionId, leaf, sessionId);
  }
}

function virtualPath(rootId: string, conversationId: string): string {
  return conversationId === rootId
    ? `${VIRTUAL_PATH_PREFIX}${rootId}`
    : `${VIRTUAL_PATH_PREFIX}${rootId}/${conversationId}`;
}

function flaggedUserInputs(db: Database, sessionId: string): FlaggedInput[] {
  const rows = db
    .query<{ created_at: number; chat_message: string }, [string]>(
      `SELECT created_at, chat_message
         FROM message_nodes
        WHERE session_id = ?
          AND json_extract(chat_message, '$.role') = 'user'
          AND json_extract(chat_message, '$.metadata.is_user_input') IN (1, 'true', '1')
          AND length(json_extract(chat_message, '$.content')) > 0
        ORDER BY created_at ASC`,
    )
    .all(sessionId);
  const out: FlaggedInput[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const parsed = parseChatMessage(row.chat_message);
    if (parsed?.role !== "user") continue;
    const content = typeof parsed.content === "string" ? parsed.content.trim() : "";
    if (content === "") continue;
    const t = messageTime(parsed, row.created_at).ms;
    if (!Number.isFinite(t)) continue;
    const messageId = typeof parsed.message_id === "string" ? parsed.message_id : "";
    const key = messageId !== "" ? messageId : `input:${content}:${t}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ messageId, content, t });
  }
  return out;
}

interface ChatMessage {
  role?: string;
  content?: unknown;
  message_id?: string;
  metadata?: { created_at?: string; is_user_input?: unknown };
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

function messageTime(parsed: ChatMessage, createdAt: number): { ms: number; iso: string | null } {
  const iso = typeof parsed.metadata?.created_at === "string" ? parsed.metadata.created_at : null;
  if (iso != null) {
    const ms = Date.parse(iso);
    if (Number.isFinite(ms)) return { ms, iso };
  }
  const ms = Number.isFinite(createdAt) ? createdAt * 1000 : NaN;
  return { ms, iso: Number.isFinite(ms) ? new Date(ms).toISOString() : null };
}

function thinkingText(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (value != null && typeof value === "object") {
    const thinking = (value as Record<string, unknown>).thinking;
    if (typeof thinking === "string" && thinking.trim() !== "") return thinking.trim();
  }
  return null;
}

function toolCalls(value: unknown): { id: string; name: string; input: unknown }[] {
  if (!Array.isArray(value)) return [];
  const out: { id: string; name: string; input: unknown }[] = [];
  for (const item of value) {
    if (item == null || typeof item !== "object") continue;
    const call = item as Record<string, unknown>;
    out.push({
      id: typeof call.id === "string" ? call.id : "",
      name: typeof call.name === "string" ? call.name : "",
      input: call.arguments,
    });
  }
  return out;
}
