import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JournalSessionSource } from "../../src/source/journal.ts";
import type { SourceEvent } from "../../src/source/types.ts";

// A fixed clock so status/spinner derivation is deterministic.
const T0 = 1_000_000_000_000;
const clock = (ms: number) => () => ms;

function entry(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

async function withProjects(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "podium-journal-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(dir, relPath);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, content);
    }
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("JournalSessionSource ingestion", () => {
  test("aggregates a session: prompt, response, tool count, transcriptPath", async () => {
    await withProjects(
      {
        "proj-a/s1.jsonl": [
          entry({ type: "user", sessionId: "s1", cwd: "/r/a", gitBranch: "main", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "do the thing" } }),
          entry({ type: "assistant", sessionId: "s1", timestamp: new Date(T0 + 1000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "on it" }, { type: "tool_use", id: "t1", name: "Read", input: { file_path: "x.ts" } }], stop_reason: "tool_use" } }),
          entry({ type: "user", sessionId: "s1", timestamp: new Date(T0 + 2000).toISOString(), toolUseResult: {}, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
          entry({ type: "assistant", sessionId: "s1", timestamp: new Date(T0 + 3000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } }),
        ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 4000) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();

        expect(s).toBeDefined();
        expect(s!.harness).toBe("claude-code");
        expect(s!.sessionId).toBe("s1");
        expect(s!.cwd).toBe("/r/a");
        expect(s!.gitBranch).toBe("main");
        expect(s!.lastPrompt).toBe("do the thing");
        expect(s!.lastText).toBe("done");
        expect(s!.toolCallCount).toBe(1);
        expect(s!.pendingTool).toBeNull(); // tool_result arrived
        expect(s!.status).toBe("working"); // last activity 4s ago, no outstanding tool
        expect(s!.transcriptPath).toBe(join(dir, "proj-a/s1.jsonl"));
      },
    );
  });

  test("an out-of-turn (queue-operation) message updates lastPrompt", async () => {
    // Out-of-turn input is logged as `queue-operation`/enqueue, not a `user`
    // entry. Without handling it the card kept showing the previous prompt.
    await withProjects(
      {
        "p/s3.jsonl": [
          entry({ type: "user", sessionId: "s3", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "first prompt" } }),
          entry({ type: "assistant", sessionId: "s3", timestamp: new Date(T0 + 1000).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "x.ts" } }], stop_reason: "tool_use" } }),
          // user interjects while the assistant is working:
          entry({ type: "queue-operation", operation: "enqueue", sessionId: "s3", timestamp: new Date(T0 + 1500).toISOString(), content: "actually, do this instead" }),
          // a machine-injected background notification must NOT become the prompt:
          entry({ type: "queue-operation", operation: "enqueue", sessionId: "s3", timestamp: new Date(T0 + 1600).toISOString(), content: "<task-notification>\n<task-id>z</task-id>\n</task-notification>" }),
        ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 2000) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();
        expect(s!.lastPrompt).toBe("actually, do this instead");
      },
    );
  });

  test("an unanswered tool_use makes the session blocked", async () => {
    await withProjects(
      {
        "p/s2.jsonl": [
          entry({ type: "user", sessionId: "s2", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "go" } }),
          entry({ type: "assistant", sessionId: "s2", timestamp: new Date(T0 + 500).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "t9", name: "Bash", input: { command: "ls" } }], stop_reason: "tool_use" } }),
        ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 1000) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();
        expect(s!.status).toBe("blocked");
        expect(s!.pendingTool).toEqual({ id: "t9", name: "Bash" });
      },
    );
  });

  test("status buckets honor the injected clock (stale after 30m)", async () => {
    await withProjects(
      {
        "p/s3.jsonl": entry({ type: "user", sessionId: "s3", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "hi" } }) + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, backfillHours: 999, now: clock(T0 + 31 * 60_000) });
        await source.start();
        expect(source.snapshot()[0]!.status).toBe("stale");
        source.stop();
      },
    );
  });

  test("injected user turns (tool results) don't overwrite the human prompt", async () => {
    await withProjects(
      {
        "p/s4.jsonl": [
          entry({ type: "user", sessionId: "s4", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "real prompt" } }),
          entry({ type: "user", sessionId: "s4", timestamp: new Date(T0 + 1).toISOString(), isMeta: true, message: { role: "user", content: "<system-reminder>noise</system-reminder>" } }),
        ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 2) });
        await source.start();
        expect(source.snapshot()[0]!.lastPrompt).toBe("real prompt");
        source.stop();
      },
    );
  });

  test("a sub-agent becomes a first-class record linked to its parent root", async () => {
    await withProjects(
      {
        "p/root.jsonl": entry({ type: "user", sessionId: "root", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "spawn a subagent" } }) + "\n",
        // Sub-agent files carry the PARENT's sessionId; the agentId is in the filename.
        "p/root/subagents/agent-aaa.jsonl": entry({ type: "assistant", sessionId: "root", isSidechain: true, timestamp: new Date(T0 + 100).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "st1", name: "Grep", input: { pattern: "foo" } }], stop_reason: "tool_use" } }) + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 200) });
        await source.start();
        const records = source.snapshot();
        source.stop();

        const root = records.find((r) => r.sessionId === "root");
        const sub = records.find((r) => r.sessionId === "aaa");

        // The root is NOT a sidechain and does NOT absorb the sub-agent's tool.
        expect(root).toBeDefined();
        expect(root!.agentId).toBeNull();
        expect(root!.parentSessionId).toBeNull();
        expect(root!.isSidechain).toBe(false);
        expect(root!.toolCallCount).toBe(0);
        expect(root!.transcriptPath).toBe(join(dir, "p/root.jsonl"));

        // The sub-agent is its own record, keyed by agentId, pointing at the root.
        expect(sub).toBeDefined();
        expect(sub!.agentId).toBe("aaa");
        expect(sub!.parentSessionId).toBe("root");
        expect(sub!.isSidechain).toBe(true);
        expect(sub!.toolCallCount).toBe(1);
        expect(sub!.transcriptPath).toBe(join(dir, "p/root/subagents/agent-aaa.jsonl"));
      },
    );
  });
});

describe("JournalSessionSource live events", () => {
  test("emits a sessions snapshot on change and tool events after backfill", async () => {
    await withProjects(
      {
        "p/s5.jsonl": entry({ type: "user", sessionId: "s5", cwd: "/r", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "start" } }) + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 100) });
        await source.start(); // backfill — must NOT emit a tool event for nothing

        const events: SourceEvent[] = [];
        source.subscribe((e) => events.push(e));

        // Append a live tool call and drive ingest directly (no fs-watch race).
        const path = join(dir, "p/s5.jsonl");
        const { appendFile } = await import("node:fs/promises");
        await appendFile(
          path,
          entry({ type: "assistant", sessionId: "s5", timestamp: new Date(T0 + 200).toISOString(), message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" } }], stop_reason: "tool_use" } }) + "\n",
        );
        await source.ingestPath(path);

        source.stop();

        const toolEvents = events.filter((e) => e.kind === "tool");
        expect(toolEvents).toHaveLength(1);
        const tool = toolEvents[0]!;
        expect(tool.kind).toBe("tool");
        if (tool.kind === "tool") {
          expect(tool.tool).toMatchObject({ sessionId: "s5", tool: "Edit", target: "a.ts", oldText: "x", newText: "y" });
        }
      },
    );
  });

  test("a change to one file does not cancel a pending ingest of another", async () => {
    // Regression: scheduleScan used a single shared timer re-targeted at the
    // latest file, so two files changing in the same window left only the last
    // one ingested — deferring the other session's emit until activity lulled.
    await withProjects(
      {
        "p/a.jsonl": entry({ type: "user", sessionId: "a", cwd: "/r/a", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "prompt A" } }) + "\n",
        "p/b.jsonl": entry({ type: "user", sessionId: "b", cwd: "/r/b", timestamp: new Date(T0).toISOString(), message: { role: "user", content: "prompt B" } }) + "\n",
      },
      async (dir) => {
        const source = new JournalSessionSource({ projectsDir: dir, now: clock(T0 + 100) });
        // Simulate the watcher seeing both files change in the same window.
        source.scheduleScan(join(dir, "p/a.jsonl"));
        source.scheduleScan(join(dir, "p/b.jsonl"));
        await source.flushDirty(); // deterministic flush of the whole dirty set
        source.stop();

        const ids = source.snapshot().map((s) => s.sessionId).sort();
        expect(ids).toEqual(["a", "b"]); // BOTH ingested — neither dropped
      },
    );
  });
});
