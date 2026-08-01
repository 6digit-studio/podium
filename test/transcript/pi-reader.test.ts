import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiTranscriptReader } from "../../src/transcript/pi-reader.ts";
import { parseTranscript } from "../../src/transcript/reader.ts";
import { TranscriptUnavailable } from "../../src/transcript/types.ts";
import { sessionRecord } from "../support/fake-source.ts";

async function withSessionFile(lines: string[], fn: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "podium-pi-reader-"));
  const path = join(dir, "session.jsonl");
  try {
    await writeFile(path, lines.join("\n") + "\n");
    await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const J = (o: Record<string, unknown>) => JSON.stringify(o);
const piSession = (path: string) =>
  sessionRecord("sess-1", { harness: "pi", cwd: "/r", transcriptPath: path });

describe("PiTranscriptReader.discoverTree", () => {
  test("a pi session is a single root conversation, no sub-agents", async () => {
    const reader = new PiTranscriptReader();
    const tree = await reader.discoverTree(piSession("/tmp/x.jsonl"));
    expect(tree.root.id).toBe("sess-1");
    expect(tree.root.kind).toBe("root");
    expect(tree.root.transcriptPath).toBe("/tmp/x.jsonl");
    expect(tree.subAgents).toEqual([]);
  });
});

describe("PiTranscriptReader.readConversation", () => {
  test("transcodes pi JSONL into something parseTranscript understands (text + thinking + tool_use + tool_result)", async () => {
    await withSessionFile(
      [
        J({ type: "session", version: 3, id: "sess-1", cwd: "/r", timestamp: "2026-06-28T00:00:00.000Z" }),
        J({ type: "model_change", id: "x", parentId: null, timestamp: "2026-06-28T00:00:00.500Z", provider: "openrouter", modelId: "z-ai/glm-5.2" }),
        J({ type: "message", id: "a1", parentId: null, timestamp: "2026-06-28T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "do the thing" }] } }),
        J({
          type: "message", id: "a2", parentId: "a1", timestamp: "2026-06-28T00:00:02.000Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "looking" },
              { type: "thinking", thinking: "let me read it" },
              { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
            ],
            stopReason: "toolUse",
          },
        }),
        J({ type: "message", id: "a3", parentId: "a2", timestamp: "2026-06-28T00:00:03.000Z", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "file body" }], isError: false } }),
      ],
      async (path) => {
        const reader = new PiTranscriptReader();
        const { text, transcriptPath } = await reader.readConversation(piSession(path), "sess-1");
        expect(transcriptPath).toBe(path);

        const doc = parseTranscript(text);
        expect(doc.sessionId).toBe("sess-1");
        expect(doc.cwd).toBe("/r");

        const [user, assistant, result] = doc.messages;
        expect(user!.role).toBe("user");
        expect(user!.text).toBe("do the thing");

        expect(assistant!.role).toBe("assistant");
        expect(assistant!.text).toBe("looking");
        expect(assistant!.thinking).toBe("let me read it");
        expect(assistant!.toolUses).toEqual([{ id: "c1", name: "read", input: { path: "a.ts" } }]);

        // pi's separate toolResult message becomes a Claude-style tool_result user turn.
        expect(result!.role).toBe("user");
        expect(result!.isToolResult).toBe(true);
        expect(result!.text).toBe("file body");
      },
    );
  });

  test("renders a bashExecution (`!cmd`) entry as readable user text", async () => {
    await withSessionFile(
      [
        J({ type: "session", version: 3, id: "sess-1", cwd: "/r", timestamp: "2026-06-28T00:00:00.000Z" }),
        J({ type: "message", id: "b1", parentId: null, timestamp: "2026-06-28T00:00:01.000Z", message: { role: "bashExecution", command: "ls -la", output: "total 0", exitCode: 0 } }),
      ],
      async (path) => {
        const reader = new PiTranscriptReader();
        const { text } = await reader.readConversation(piSession(path), "sess-1");
        const doc = parseTranscript(text);
        expect(doc.messages).toHaveLength(1);
        expect(doc.messages[0]!.text).toContain("$ ls -la");
        expect(doc.messages[0]!.text).toContain("total 0");
      },
    );
  });

  test("throws TranscriptUnavailable for a session with no transcript path", async () => {
    const reader = new PiTranscriptReader();
    const noPath = sessionRecord("sess-1", { harness: "pi", transcriptPath: null });
    await expect(reader.readConversation(noPath, "sess-1")).rejects.toBeInstanceOf(TranscriptUnavailable);
  });

  test("throws TranscriptUnavailable for an unknown conversation id", async () => {
    await withSessionFile(
      [J({ type: "session", version: 3, id: "sess-1", cwd: "/r", timestamp: "2026-06-28T00:00:00.000Z" })],
      async (path) => {
        const reader = new PiTranscriptReader();
        await expect(reader.readConversation(piSession(path), "ghost")).rejects.toBeInstanceOf(TranscriptUnavailable);
      },
    );
  });
});
