// DeepSeek Harness (`dsh`) transcript reader.
//
// The journal is a zstd-compressed event stream (see src/dsh/journal.ts). This
// reader materializes one conversation as Claude-shaped JSONL — the same
// envelope DevinTranscriptReader emits — so the shared parseTranscript tail
// handles it unchanged:
//   user/message(kind=user)   → user text line
//   agent/inbox/spliced       → recovered user lines (deduped by message id)
//   assistant/message         → assistant line (text + thinking blocks)
//   tool/call                 → assistant line with a tool_use block
//   tool/result               → user line with a tool_result block
// Lines sort by event time; uuid falls back to seq/index for stability.

import type { SessionRecord } from "../source/types.ts";
import {
  eventData,
  eventTimeMs,
  isHumanUserMessage,
  readDshEvents,
  textFromBlocks,
  thinkingFromBlocks,
  userMessageKind,
  type DshEvent,
} from "../dsh/journal.ts";
import type {
  ConversationRef,
  ConversationTree,
  TranscriptReader,
} from "./types.ts";
import { TranscriptUnavailable } from "./types.ts";

export class DeepseekTranscriptReader implements TranscriptReader {
  async discoverTree(session: SessionRecord): Promise<ConversationTree> {
    if (session.harness !== "deepseek") {
      throw new TranscriptUnavailable(session.sessionId, `not a deepseek session: ${session.harness}`);
    }
    if (session.transcriptPath == null) {
      throw new TranscriptUnavailable(session.sessionId, "no journal path on session record");
    }
    const root: ConversationRef = {
      id: session.sessionId,
      kind: "root",
      rootSessionId: session.sessionId,
      parentId: null,
      transcriptPath: session.transcriptPath,
    };
    return { root, subAgents: [] };
  }

  async readConversation(
    session: SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }> {
    if (session.harness !== "deepseek") {
      throw new TranscriptUnavailable(session.sessionId, `not a deepseek session: ${session.harness}`);
    }
    if (session.transcriptPath == null) {
      throw new TranscriptUnavailable(session.sessionId, "no journal path on session record");
    }
    if (conversationId !== session.sessionId) {
      throw new TranscriptUnavailable(session.sessionId, `conversation not found: ${conversationId}`);
    }

    const events = readDshEvents(session.transcriptPath);
    if (events.length === 0) {
      throw new TranscriptUnavailable(session.sessionId, "journal empty or unreadable");
    }

    const seenUserIds = new Set<string>();
    const pendingInbox: { msg: Record<string, unknown>; t: number }[] = [];
    const out: { t: number; seq: number; line: Record<string, unknown> }[] = [];

    const base = (event: DshEvent, uuid: string, t: number) => ({
      uuid,
      timestamp: new Date(t).toISOString(),
      sessionId: session.sessionId,
      cwd: session.cwd,
      isSidechain: false,
      agentId: null,
    });

    events.forEach((event, index) => {
      const t = eventTimeMs(event) ?? 0;
      const seq = typeof event.seq === "number" ? event.seq : index;

      if (isHumanUserMessage(event)) {
        const data = eventData(event);
        const id = typeof data.id === "string" ? data.id : "";
        if (id !== "") seenUserIds.add(id);
        const text = textFromBlocks(data.content).trim();
        if (text === "") return;
        out.push({
          t,
          seq,
          line: {
            ...base(event, id !== "" ? id : `user:${seq}`, t),
            type: "user",
            message: { role: "user", content: [{ type: "text", text }] },
          },
        });
        return;
      }

      if (event.type === "agent/inbox/spliced") {
        const inserted = eventData(event).inserted;
        if (!Array.isArray(inserted)) return;
        for (const m of inserted) {
          if (m == null || typeof m !== "object") continue;
          const rec = m as Record<string, unknown>;
          const source = rec.source;
          const kind =
            source != null && typeof source === "object"
              ? (source as Record<string, unknown>).kind
              : null;
          if (kind !== "user") continue;
          pendingInbox.push({ msg: rec, t });
        }
        return;
      }

      if (event.type === "assistant/message") {
        const data = eventData(event);
        const message =
          data.message != null && typeof data.message === "object"
            ? (data.message as Record<string, unknown>)
            : null;
        if (message == null) return;
        const content = message.content;
        const blocks: Record<string, unknown>[] = [];
        const thinking = thinkingFromBlocks(content);
        if (thinking != null) blocks.push({ type: "thinking", thinking });
        const text = textFromBlocks(content).trim();
        if (text !== "") blocks.push({ type: "text", text });
        if (blocks.length === 0) return;
        const id = typeof message.id === "string" && message.id !== "" ? message.id : `asst:${seq}`;
        out.push({
          t,
          seq,
          line: {
            ...base(event, id, t),
            type: "assistant",
            message: { role: "assistant", content: blocks },
          },
        });
        return;
      }

      if (event.type === "tool/call") {
        const data = eventData(event);
        const callId = typeof data.callId === "string" && data.callId !== "" ? data.callId : `call:${seq}`;
        const name = typeof data.name === "string" && data.name !== "" ? data.name : "tool";
        let input: unknown = null;
        if (typeof data.arguments === "string") {
          try {
            input = JSON.parse(data.arguments);
          } catch {
            input = data.arguments;
          }
        }
        out.push({
          t,
          seq,
          line: {
            ...base(event, callId, t),
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", id: callId, name, input }],
            },
          },
        });
        return;
      }

      if (event.type === "tool/result") {
        const data = eventData(event);
        const message =
          data.message != null && typeof data.message === "object"
            ? (data.message as Record<string, unknown>)
            : null;
        if (message == null) return;
        const callId =
          (typeof message.toolCallId === "string" ? message.toolCallId : null) ??
          (message.source != null && typeof message.source === "object"
            ? (((message.source as Record<string, unknown>).callId as string | undefined) ?? null)
            : null) ??
          `result:${seq}`;
        const text = textFromBlocks(message.content).trim();
        if (text === "") return;
        out.push({
          t,
          seq,
          line: {
            ...base(event, `result:${callId}`, t),
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: callId, content: text }],
            },
          },
        });
      }
    });

    // Recover user turns that only ever arrived via inbox splices.
    for (const { msg, t } of pendingInbox) {
      const id = typeof msg.id === "string" ? msg.id : "";
      if (id !== "" && seenUserIds.has(id)) continue;
      const text = textFromBlocks(msg.content).trim();
      if (text === "") continue;
      out.push({
        t,
        seq: Number.MAX_SAFE_INTEGER,
        line: {
          ...base({ type: "user/message" }, id !== "" ? id : `inbox:${t}`, t),
          type: "user",
          message: { role: "user", content: [{ type: "text", text }] },
        },
      });
    }

    out.sort((a, b) => a.t - b.t || a.seq - b.seq);
    const text = out.map((entry) => JSON.stringify(entry.line)).join("\n");
    return {
      text: text === "" ? "" : text + "\n",
      transcriptPath: session.transcriptPath,
    };
  }
}
