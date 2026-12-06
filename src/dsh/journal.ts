// DeepSeek Harness (`dsh`) journal decode — shared by the session source
// (field derivation) and the transcript reader (Claude-shaped transcoding).
//
// Layout: ~/.dsh/sessions/--<sanitized-cwd>--/<session-dir>/session.v4.jsonl.zstd
// The journal is a zstd-compressed, event-sourced JSONL stream. dsh appends a
// new zstd frame per flush, so the file is a concatenated multi-frame stream —
// decompression loops frames via `info: true` until input is consumed
// (same approach as prose's deepseek-session-parser).
//
// Event families that matter here:
//   session                — line 1 header: {id, cwd, createdAt(ms)}
//   session/title          — {title}
//   turn/start             — one per agent turn
//   user/message           — data.source.kind === "user" is a real human turn;
//                            agent-instructions / runtime-context / skill-catalog
//                            / time-context / job notices are injections
//   assistant/message      — data.message.content[] blocks (text survives)
//   tool/call              — {callId, name, arguments(JSON string)}
//   tool/result            — data.message.toolCallId pairs the call
//   agent/inbox/spliced    — data.inserted[] user msgs that may duplicate
//                            user/message events (dedupe by data.id)

import { readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

export interface DshEvent {
  type?: string;
  seq?: number;
  time?: number;
  id?: string;
  cwd?: string;
  createdAt?: number;
  data?: Record<string, unknown>;
}

/** `session-<uuid>` dirs normalize to the bare uuid (matches prose). */
export function normalizeSessionId(id: string): string {
  return id.replace(/^session-/, "");
}

/** dsh writes ms epoch; guard seconds just in case an older schema differs. */
export function eventTimeMs(event: DshEvent): number | null {
  const t = event.time;
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return null;
  return t > 1e11 ? t : t * 1000;
}

function decompressSessionFile(filePath: string): Buffer | null {
  let input: Buffer;
  try {
    input = readFileSync(filePath);
  } catch {
    return null;
  }
  const parts: Buffer[] = [];
  let offset = 0;
  try {
    while (offset < input.length) {
      const result = zstdDecompressSync(input.subarray(offset), { info: true });
      const frame = result as unknown as { buffer: Buffer; engine?: { bytesWritten?: number } };
      parts.push(frame.buffer);
      const consumed = frame.engine?.bytesWritten ?? 0;
      if (consumed <= 0) break;
      offset += consumed;
    }
  } catch {
    return parts.length > 0 ? Buffer.concat(parts) : null;
  }
  return Buffer.concat(parts);
}

/** Decompress + parse the whole journal. Torn tail lines are skipped, not fatal. */
export function readDshEvents(filePath: string): DshEvent[] {
  const buffer = decompressSessionFile(filePath);
  if (buffer == null) return [];
  const out: DshEvent[] = [];
  for (const raw of buffer.toString("utf8").split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    try {
      out.push(JSON.parse(line) as DshEvent);
    } catch {
      // partial trailing frame — skip
    }
  }
  return out;
}

/** Visible text from a dsh content block array; only `text` blocks survive. */
export function textFromBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (block == null || typeof block !== "object") return "";
      const b = block as { type?: unknown; text?: unknown };
      if (b.type !== "text") return "";
      return typeof b.text === "string" ? b.text : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Reasoning blocks → thinking text (null when absent). */
export function thinkingFromBlocks(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content) {
    if (block == null || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown; thinking?: unknown };
    if (b.type !== "reasoning") continue;
    const t = typeof b.thinking === "string" ? b.thinking : typeof b.text === "string" ? b.text : "";
    if (t.trim() !== "") parts.push(t);
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

export function eventData(event: DshEvent): Record<string, unknown> {
  return event.data != null && typeof event.data === "object" ? event.data : {};
}

/** data.source.kind for user/message events; "user" = real human turn. */
export function userMessageKind(event: DshEvent): string | null {
  if (event.type !== "user/message") return null;
  const source = eventData(event).source;
  if (source == null || typeof source !== "object") return null;
  const kind = (source as Record<string, unknown>).kind;
  return typeof kind === "string" ? kind : null;
}

export function isHumanUserMessage(event: DshEvent): boolean {
  return userMessageKind(event) === "user";
}
