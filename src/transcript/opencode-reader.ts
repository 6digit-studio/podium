import { Database } from "bun:sqlite";
import type { SessionRecord } from "../source/types.ts";
import { parseTranscript } from "./reader.ts";
import type {
  ConversationRef,
  ConversationTree,
  TranscriptReader,
} from "./types.ts";
import { TranscriptUnavailable } from "./types.ts";

const VIRTUAL_PATH_PREFIX = "db://opencode/";

interface SessionRow {
  id: string;
  parent_id: string | null;
}

interface MessageRow {
  id: string;
  time_created: number;
  role: string | null;
}

interface PartRow {
  id: string;
  type: string | null;
  text: string | null;
  tool: string | null;
  call_id: string | null;
  tool_status: string | null;
  tool_input: string | null;
}

export interface OpencodeTranscriptReaderOptions {
  db: Database;
}

export class OpencodeTranscriptReader implements TranscriptReader {
  private readonly db: Database;

  constructor(options: OpencodeTranscriptReaderOptions) {
    this.db = options.db;
  }

  async discoverTree(session: SessionRecord): Promise<ConversationTree> {
    if (session.harness !== "opencode") {
      throw new TranscriptUnavailable(session.sessionId, `not an opencode session: ${session.harness}`);
    }
    const root = this.sessionRow(session.sessionId);
    if (root == null) {
      throw new TranscriptUnavailable(session.sessionId, "session not found in opencode db");
    }
    const projectId = this.projectIdFor(session.sessionId);
    if (projectId == null) {
      return {
        root: this.refFor(root),
        subAgents: [],
      };
    }
    const siblings = this.db
      .query<SessionRow, [string]>(
        `SELECT id, parent_id FROM session
          WHERE project_id = ? AND time_archived IS NULL`,
      )
      .all(projectId);
    const subAgents: ConversationRef[] = siblings
      .filter((s) => s.parent_id === session.sessionId && s.id !== session.sessionId)
      .map((s) => this.refFor(s));
    return { root: this.refFor(root), subAgents };
  }

  async readConversation(
    session: SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }> {
    if (session.harness !== "opencode") {
      throw new TranscriptUnavailable(session.sessionId, `not an opencode session: ${session.harness}`);
    }
    const exists = this.db
      .query<{ id: string }, [string]>(`SELECT id FROM session WHERE id = ? LIMIT 1`)
      .get(conversationId);
    if (exists == null) {
      throw new TranscriptUnavailable(session.sessionId, `conversation not found: ${conversationId}`);
    }
    const messages = this.db
      .query<MessageRow, [string]>(
        `SELECT id, time_created, json_extract(data, '$.role') AS role
           FROM message
          WHERE session_id = ?
          ORDER BY time_created ASC`,
      )
      .all(conversationId);
    const lines: string[] = [];
    const isSubagent = conversationId !== session.sessionId;
    for (const message of messages) {
      const parts = this.db
        .query<PartRow, [string]>(
          `SELECT id,
                  json_extract(data, '$.type') AS type,
                  json_extract(data, '$.text') AS text,
                  json_extract(data, '$.tool') AS tool,
                  json_extract(data, '$.callID') AS call_id,
                  json_extract(data, '$.state.status') AS tool_status,
                  json_extract(data, '$.state.input') AS tool_input
             FROM part
            WHERE message_id = ?
            ORDER BY time_created ASC`,
        )
        .all(message.id);
      const line = synthesizeMessageLine({
        messageId: message.id,
        timeCreated: message.time_created,
        role: message.role,
        parts,
        sessionId: session.sessionId,
        agentId: isSubagent ? conversationId : null,
        isSidechain: isSubagent,
        cwd: session.cwd,
      });
      if (line != null) lines.push(JSON.stringify(line));
    }
    return {
      text: lines.join("\n") + (lines.length > 0 ? "\n" : ""),
      transcriptPath: virtualPath(conversationId),
    };
  }

  private sessionRow(id: string): SessionRow | null {
    return (
      this.db
        .query<SessionRow, [string]>(`SELECT id, parent_id FROM session WHERE id = ? LIMIT 1`)
        .get(id) ?? null
    );
  }

  private projectIdFor(sessionId: string): string | null {
    const row = this.db
      .query<{ project_id: string }, [string]>(`SELECT project_id FROM session WHERE id = ? LIMIT 1`)
      .get(sessionId);
    return row?.project_id ?? null;
  }

  private refFor(row: SessionRow): ConversationRef {
    return {
      id: row.id,
      kind: row.parent_id == null ? "root" : "subagent",
      rootSessionId: row.parent_id ?? row.id,
      parentId: row.parent_id,
      transcriptPath: virtualPath(row.id),
    };
  }
}

function virtualPath(conversationId: string): string {
  return `${VIRTUAL_PATH_PREFIX}${conversationId}`;
}

interface SynthesizeArgs {
  messageId: string;
  timeCreated: number;
  role: string | null;
  parts: PartRow[];
  sessionId: string;
  agentId: string | null;
  isSidechain: boolean;
  cwd: string;
}

function synthesizeMessageLine(args: SynthesizeArgs): Record<string, unknown> | null {
  const role = args.role;
  if (role !== "user" && role !== "assistant") return null;
  const blocks: Record<string, unknown>[] = [];
  for (const part of args.parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "reasoning" && typeof part.text === "string" && part.text.trim() !== "") {
      blocks.push({ type: "thinking", thinking: part.text });
    } else if (part.type === "tool" && part.call_id != null && typeof part.tool === "string") {
      const input = part.tool_input != null ? safeParse(part.tool_input) : null;
      blocks.push({ type: "tool_use", id: part.call_id, name: part.tool, input });
    }
  }
  return {
    uuid: args.messageId,
    timestamp: new Date(args.timeCreated).toISOString(),
    sessionId: args.sessionId,
    cwd: args.cwd,
    isSidechain: args.isSidechain,
    agentId: args.agentId,
    type: role,
    message: {
      role,
      content: blocks,
    },
  };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
