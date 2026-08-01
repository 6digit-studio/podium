import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTranscript, TranscriptTail } from "../../src/transcript/reader.ts";

// A representative slice of a real Claude Code transcript (compact JSONL).
const ROOT_JSONL = [
  // mode / metadata lines that must be ignored
  JSON.stringify({ type: "mode", mode: "default", uuid: "m1", sessionId: "root-1" }),
  // a human prompt (string content)
  JSON.stringify({
    type: "user",
    uuid: "u1",
    timestamp: "2026-05-31T16:46:03.458Z",
    sessionId: "root-1",
    cwd: "/Users/lars/src/x",
    message: { role: "user", content: "fix the bug" },
  }),
  // assistant turn: thinking + text + a tool call
  JSON.stringify({
    type: "assistant",
    uuid: "a1",
    timestamp: "2026-05-31T16:46:07.165Z",
    sessionId: "root-1",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "let me look" },
        { type: "text", text: "Reading the file." },
        { type: "tool_use", id: "tu1", name: "Read", input: { path: "x.ts" } },
      ],
    },
  }),
  // user turn carrying only a tool result (mechanical)
  JSON.stringify({
    type: "user",
    uuid: "u2",
    timestamp: "2026-05-31T16:46:08.000Z",
    sessionId: "root-1",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "tu1", content: "file contents here" }],
    },
  }),
  // a system line (ignored)
  JSON.stringify({ type: "system", subtype: "hook", uuid: "s1", sessionId: "root-1" }),
  // a corrupt line (counted as skipped)
  "{not json",
].join("\n");

describe("parseTranscript", () => {
  const doc = parseTranscript(ROOT_JSONL);

  test("keeps only conversation turns, ignoring metadata/system lines", () => {
    expect(doc.messages.map((m) => m.uuid)).toEqual(["u1", "a1", "u2"]);
  });

  test("parses a string user prompt", () => {
    const u1 = doc.messages[0]!;
    expect(u1.role).toBe("user");
    expect(u1.text).toBe("fix the bug");
    expect(u1.isToolResult).toBe(false);
  });

  test("splits assistant text, thinking, and tool calls", () => {
    const a1 = doc.messages[1]!;
    expect(a1.role).toBe("assistant");
    expect(a1.text).toBe("Reading the file.");
    expect(a1.thinking).toBe("let me look");
    expect(a1.toolUses).toEqual([{ id: "tu1", name: "Read", input: { path: "x.ts" } }]);
  });

  test("flags tool-result-only user turns and renders their content", () => {
    const u2 = doc.messages[2]!;
    expect(u2.isToolResult).toBe(true);
    expect(u2.text).toBe("file contents here");
  });

  test("captures session metadata and counts corrupt lines", () => {
    expect(doc.sessionId).toBe("root-1");
    expect(doc.cwd).toBe("/Users/lars/src/x");
    expect(doc.isSubAgent).toBe(false);
    expect(doc.agentId).toBeNull();
    expect(doc.skippedLines).toBe(1);
  });

  test("identifies a sub-agent transcript via isSidechain + agentId", () => {
    const subAgent = parseTranscript(
      JSON.stringify({
        type: "user",
        uuid: "su1",
        isSidechain: true,
        agentId: "ae480606761fdcbac",
        sessionId: "root-1", // sub-agent's sessionId is the PARENT id
        message: { role: "user", content: "do the subtask" },
      }),
    );
    expect(subAgent.isSubAgent).toBe(true);
    expect(subAgent.agentId).toBe("ae480606761fdcbac");
    expect(subAgent.sessionId).toBe("root-1");
  });
});

describe("parseTranscript — out-of-turn / queued input", () => {
  // Claude Code logs out-of-turn input as a `queue-operation` (enqueue) with the
  // text in a top-level `content` string — NOT a `user` entry. Cancelled ones are
  // never re-logged, so without surfacing the enqueue they are invisible.
  test("surfaces a cancelled (never-redelivered) out-of-turn message", () => {
    const doc = parseTranscript(
      [
        JSON.stringify({ type: "user", uuid: "u1", sessionId: "s", message: { role: "user", content: "first" } }),
        JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-06-29T11:00:00Z", sessionId: "s", content: "wait, also check this" }),
        JSON.stringify({ type: "queue-operation", operation: "remove", timestamp: "2026-06-29T11:00:05Z", sessionId: "s" }),
      ].join("\n"),
    );
    const queued = doc.messages.filter((m) => m.queued);
    expect(queued.length).toBe(1);
    expect(queued[0]!.role).toBe("user");
    expect(queued[0]!.text).toBe("wait, also check this");
    expect(queued[0]!.isToolResult).toBe(false);
  });

  test("ignores machine-injected <task-notification> enqueues", () => {
    const doc = parseTranscript(
      JSON.stringify({ type: "queue-operation", operation: "enqueue", sessionId: "s", content: "<task-notification>\n<task-id>abc</task-id>\n</task-notification>" }),
    );
    expect(doc.messages.length).toBe(0);
  });

  test("ignores dequeue/remove operations (no content)", () => {
    const doc = parseTranscript(
      [
        JSON.stringify({ type: "queue-operation", operation: "dequeue", sessionId: "s" }),
        JSON.stringify({ type: "queue-operation", operation: "remove", sessionId: "s" }),
      ].join("\n"),
    );
    expect(doc.messages.length).toBe(0);
  });

  test("dedupes a queued message that is later delivered verbatim as a normal turn", () => {
    // enqueue → (dequeued at turn boundary) re-logged verbatim as a real user turn.
    // The queued copy must be dropped so it isn't shown twice; the delivered turn stays.
    const doc = parseTranscript(
      [
        JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp: "2026-06-29T11:00:00Z", sessionId: "s", content: "do the thing" }),
        JSON.stringify({ type: "assistant", uuid: "a1", sessionId: "s", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }),
        JSON.stringify({ type: "queue-operation", operation: "dequeue", timestamp: "2026-06-29T11:00:10Z", sessionId: "s" }),
        JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-06-29T11:00:10Z", sessionId: "s", message: { role: "user", content: "do the thing" } }),
      ].join("\n"),
    );
    const matches = doc.messages.filter((m) => m.text === "do the thing");
    expect(matches.length).toBe(1);
    expect(matches[0]!.queued).toBeFalsy(); // the delivered turn is kept, not the queued copy
  });
});

describe("TranscriptTail", () => {
  test("emits only newly-appended messages by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-tail-"));
    const path = join(dir, "t.jsonl");
    try {
      const existing = JSON.stringify({
        type: "user",
        uuid: "old",
        sessionId: "s",
        message: { role: "user", content: "old prompt" },
      });
      await writeFile(path, existing + "\n");

      const tail = new TranscriptTail(path, { pollMs: 10 });
      const seen: string[] = [];
      tail.onMessage((m) => seen.push(m.uuid));
      await tail.start(); // starts at EOF — "old" should NOT replay

      // Append a partial line, then complete it across two polls.
      await appendFile(path, '{"type":"assistant","uuid":"new1","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}');
      await tail.poll();
      expect(seen).toEqual([]); // no newline yet → buffered, not emitted

      await appendFile(path, "\n");
      await tail.poll();
      expect(seen).toEqual(["new1"]);

      tail.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fromStart replays existing content", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-tail-"));
    const path = join(dir, "t.jsonl");
    try {
      await writeFile(
        path,
        JSON.stringify({
          type: "user",
          uuid: "old",
          sessionId: "s",
          message: { role: "user", content: "old prompt" },
        }) + "\n",
      );
      const tail = new TranscriptTail(path, { pollMs: 10 });
      const seen: string[] = [];
      tail.onMessage((m) => seen.push(m.uuid));
      await tail.start({ fromStart: true });
      expect(seen).toEqual(["old"]);
      tail.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
