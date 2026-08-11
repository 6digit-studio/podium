import { describe, expect, spyOn, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiSessionSource, type WatchFactory } from "../../src/source/pi.ts";
import type { SourceEvent } from "../../src/source/types.ts";

// A fixed clock so status/spinner derivation is deterministic.
const T0 = 1_000_000_000_000;
const clock = (ms: number) => () => ms;

function entry(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

/** A pi session-header line. */
function header(id: string, cwd: string, ts: number): string {
  return entry({ type: "session", version: 3, id, cwd, timestamp: new Date(ts).toISOString() });
}

/** A pi message entry wrapping an AgentMessage. */
function msg(id: string, parentId: string | null, ts: number, message: Record<string, unknown>): string {
  return entry({ type: "message", id, parentId, timestamp: new Date(ts).toISOString(), message });
}

async function withSessions(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "podium-pi-"));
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

describe("PiSessionSource ingestion", () => {
  test("aggregates a session: cwd + prompt + response + tool count from the header-derived id", async () => {
    await withSessions(
      {
        "--r-a--/s1.jsonl":
          [
            header("sess-1", "/r/a", T0),
            msg("a1", null, T0 + 100, { role: "user", content: [{ type: "text", text: "do the thing" }] }),
            msg("a2", "a1", T0 + 1000, {
              role: "assistant",
              content: [
                { type: "text", text: "on it" },
                { type: "toolCall", id: "t1", name: "read", arguments: { path: "x.ts" } },
              ],
              stopReason: "toolUse",
            }),
            msg("a3", "a2", T0 + 2000, {
              role: "toolResult",
              toolCallId: "t1",
              toolName: "read",
              content: [{ type: "text", text: "ok" }],
              isError: false,
            }),
            msg("a4", "a3", T0 + 3000, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
          ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 4000) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();

        expect(s).toBeDefined();
        expect(s!.harness).toBe("pi");
        expect(s!.sessionId).toBe("sess-1");
        expect(s!.cwd).toBe("/r/a");
        expect(s!.lastPrompt).toBe("do the thing");
        expect(s!.lastText).toBe("done");
        expect(s!.toolCallCount).toBe(1);
        expect(s!.pendingTool).toBeNull(); // toolResult arrived
        expect(s!.status).toBe("working"); // last activity 4s ago, no outstanding tool
        expect(s!.transcriptPath).toBe(join(dir, "--r-a--/s1.jsonl"));
      },
    );
  });

  test("an unanswered toolCall makes the session blocked", async () => {
    await withSessions(
      {
        "p/s2.jsonl":
          [
            header("sess-2", "/r", T0),
            msg("b1", null, T0 + 10, { role: "user", content: "go" }),
            msg("b2", "b1", T0 + 500, {
              role: "assistant",
              content: [{ type: "toolCall", id: "t9", name: "bash", arguments: { command: "ls" } }],
              stopReason: "toolUse",
            }),
          ].join("\n") + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 1000) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();
        expect(s!.status).toBe("blocked");
        expect(s!.pendingTool).toEqual({ id: "t9", name: "bash" });
      },
    );
  });

  test("status buckets honor the injected clock (stale after 30m)", async () => {
    await withSessions(
      {
        "p/s3.jsonl": header("sess-3", "/r", T0) + "\n" + msg("c1", null, T0, { role: "user", content: "hi" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, backfillHours: 999, now: clock(T0 + 31 * 60_000) });
        await source.start();
        expect(source.snapshot()[0]!.status).toBe("stale");
        source.stop();
      },
    );
  });
});

describe("PiSessionSource live events", () => {
  test("emits a sessions snapshot and tool events (with edit diff) after backfill", async () => {
    await withSessions(
      {
        "p/s5.jsonl": header("sess-5", "/r", T0) + "\n" + msg("d1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 100) });
        await source.start(); // backfill — must NOT emit a tool event for nothing

        const events: SourceEvent[] = [];
        source.subscribe((e) => events.push(e));

        const path = join(dir, "p/s5.jsonl");
        const { appendFile } = await import("node:fs/promises");
        await appendFile(
          path,
          msg("d2", "d1", T0 + 200, {
            role: "assistant",
            content: [{ type: "toolCall", id: "t1", name: "edit", arguments: { path: "a.ts", edits: [{ oldText: "x", newText: "y" }] } }],
            stopReason: "toolUse",
          }) + "\n",
        );
        await source.ingestPath(path);
        source.stop();

        const toolEvents = events.filter((e) => e.kind === "tool");
        expect(toolEvents).toHaveLength(1);
        const tool = toolEvents[0]!;
        if (tool.kind === "tool") {
          expect(tool.tool).toMatchObject({ sessionId: "sess-5", tool: "edit", target: "a.ts", oldText: "x", newText: "y" });
        }
      },
    );
  });

  test("a change to one pi session does not cancel a pending ingest of another", async () => {
    // Regression (2026-08-01): this source shipped with the single-shared-timer debounce the
    // Claude source had already replaced — every scheduleScan cleared the pending timer and
    // re-pointed it at the newest file, so under a busy pi fleet only the last-changed file
    // in each 80ms window was ever ingested. A starved file's session never reaches Podium's
    // snapshot, and the wake DROPS a turn-end whose session it has no record of ("unknown
    // session — no context to judge"), so a real pi turn-end could vanish before enrichment.
    await withSessions(
      {
        "p/a.jsonl": header("sess-a", "/r/a", T0) + "\n" + msg("m1", null, T0 + 10, { role: "user", content: "prompt A" }) + "\n",
        "p/b.jsonl": header("sess-b", "/r/b", T0) + "\n" + msg("m1", null, T0 + 10, { role: "user", content: "prompt B" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 100) });
        // Both files change inside one debounce window, as a busy fleet does constantly.
        source.scheduleScan(join(dir, "p/a.jsonl"));
        source.scheduleScan(join(dir, "p/b.jsonl"));
        await source.flushDirty(); // deterministic flush of the whole dirty set
        source.stop();
        const ids = source.snapshot().map((s) => s.sessionId).sort();
        expect(ids).toEqual(["sess-a", "sess-b"]); // BOTH ingested — neither starved
      },
    );
  });
});

describe("the fallback sweep — the dead-watcher backup (2026-08-11)", () => {
  // A watcher that NEVER delivers events — the exact failure that froze the omp journal
  // source and left the seat's voice blank with nothing in any log to say why. A real
  // recursive fs watch on macOS can silently drop events or close on its own; the sweep
  // is the size/mtime check that keeps Podium truthful anyway, and it FAILS LOUD.
  const deadWatch: WatchFactory = () =>
    ({ on: () => {}, close: () => {} }) as unknown as FSWatcher;

  test("the sweep ingests an append the dead watcher never reported", async () => {
    await withSessions(
      {
        "p/s7.jsonl": header("sess-7", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000), watch: deadWatch });
        await source.start();
        expect(source.snapshot()[0]!.lastText).toBeNull();

        await appendFile(join(dir, "p/s7.jsonl"), msg("m2", "m1", T0 + 2, { role: "assistant", content: [{ type: "text", text: "on it" }], stopReason: "stop" }) + "\n");
        // The watcher never fired — no dirty set, no debounce. The sweep must find it by size.
        await source.sweepOnce();
        expect(source.snapshot()[0]!.lastText).toBe("on it");
        source.stop();
      },
    );
  });

  test("FAILS LOUD: a sweep that catches a watcher-missed change logs the fallback line and re-arms", async () => {
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errs.push(args.map(String).join(" "));
    });
    try {
      await withSessions(
        {
          "p/s8.jsonl": header("sess-8", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
        },
        async (dir) => {
          const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000), watch: deadWatch });
          await source.start();
          await appendFile(join(dir, "p/s8.jsonl"), msg("m2", "m1", T0 + 2, { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }) + "\n");
          await source.sweepOnce();
          expect(source.snapshot()[0]!.lastText).toBe("done");
          source.stop();
        },
      );
      // The fail-loud line names the dead watcher and the fact the sweep carried the data.
      expect(errs.some((l) => l.includes("FALLBACK SWEEP") && l.includes("dead or dropping"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  test("the sweep discovers a NEW session file the watcher never reported", async () => {
    await withSessions(
      {
        "p/s9.jsonl": header("sess-9", "/r", T0) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000), watch: deadWatch });
        await source.start();
        expect(source.snapshot()).toHaveLength(1);
        await writeFile(join(dir, "p/s10.jsonl"), header("sess-10", "/r", T0) + "\n" + msg("n1", null, T0 + 1, { role: "user", content: "new kid" }) + "\n");
        await source.sweepOnce();
        expect(source.snapshot().map((s) => s.sessionId).sort()).toEqual(["sess-10", "sess-9"]);
        source.stop();
      },
    );
  });

  test("the sweep no-ops on an unchanged tree — no error, no mutation", async () => {
    await withSessions(
      {
        "p/s11.jsonl": header("sess-11", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "steady" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000), watch: deadWatch });
        await source.start();
        const before = source.snapshot();
        await source.sweepOnce();
        await source.sweepOnce();
        expect(source.snapshot()).toEqual(before); // idempotent
        source.stop();
      },
    );
  });

  test("a LIVE watcher event is the fast path — sweep and scheduleScan never double-count", async () => {
    // The watcher's deterministic twin (scheduleScan + flushDirty, exactly what the real
    // watch callback does) is the fast path; the sweep then finds nothing unconsumed and
    // stays silent — no fail-loud line, no double ingest.
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errs.push(args.map(String).join(" "));
    });
    try {
      await withSessions(
        {
          "p/s12.jsonl": header("sess-12", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
        },
        async (dir) => {
          const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000) });
          await source.start(); // real watch armed; the append below follows the live path
          await appendFile(join(dir, "p/s12.jsonl"), msg("m2", "m1", T0 + 2, { role: "assistant", content: [{ type: "text", text: "fast" }], stopReason: "stop" }) + "\n");
          source.scheduleScan(join(dir, "p/s12.jsonl")); // the watcher callback, deterministically
          await source.flushDirty();
          await source.sweepOnce();
          expect(source.snapshot()[0]!.lastText).toBe("fast");
          expect(errs.filter((l) => l.includes("FALLBACK SWEEP"))).toHaveLength(0); // watcher was healthy
          source.stop();
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("FAILS LOUD once per dead-watcher EPISODE — not once per sweep", async () => {
    // A persistent dead watcher must not bury the log with the same line every 5s:
    // one loud line per episode, while the sweep keeps ingesting on every pass.
    const errs: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errs.push(args.map(String).join(" "));
    });
    try {
      await withSessions(
        {
          "p/s14.jsonl": header("sess-14", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
        },
        async (dir) => {
          const source = new PiSessionSource({ sessionsDir: dir, now: clock(T0 + 60_000), watch: deadWatch });
          await source.start();
          const path = join(dir, "p/s14.jsonl");

          await appendFile(path, msg("m2", "m1", T0 + 2, { role: "assistant", content: [{ type: "text", text: "one" }], stopReason: "stop" }) + "\n");
          await source.sweepOnce(); // episode 1, first miss → logs
          expect(errs.filter((l) => l.includes("FALLBACK SWEEP"))).toHaveLength(1);

          // The watcher stays dead; more appends, more sweeps — the DATA keeps flowing,
          // the loud line does not repeat (the true overload pending, the episode held).
          await appendFile(path, msg("m3", "m2", T0 + 3, { role: "assistant", content: [{ type: "text", text: "two" }], stopReason: "stop" }) + "\n");
          await source.sweepOnce();
          await appendFile(path, msg("m4", "m3", T0 + 4, { role: "assistant", content: [{ type: "text", text: "three" }], stopReason: "stop" }) + "\n");
          await source.sweepOnce();
          expect(source.snapshot()[0]!.lastText).toBe("three"); // every append ingested
          expect(errs.filter((l) => l.includes("FALLBACK SWEEP"))).toHaveLength(1); // but ONE loud line
          source.stop();
        },
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("the omp harness rides the same live + sweep machinery, tagged omp", async () => {
    await withSessions(
      {
        "p/s13.jsonl": header("omp-sess-13", "/r", T0) + "\n" + msg("m1", null, T0 + 1, { role: "user", content: "start" }) + "\n",
      },
      async (dir) => {
        const source = new PiSessionSource({ sessionsDir: dir, harness: "omp", now: clock(T0 + 60_000) });
        await source.start();
        expect(source.snapshot()[0]!.harness).toBe("omp");
        expect(source.snapshot()[0]!.sessionId).toBe("omp-sess-13");
        // Live path for the omp root: the same scheduleScan→flushDirty the recursive
        // watch drives — a real omp journal append lands the same way.
        await appendFile(join(dir, "p/s13.jsonl"), msg("m2", "m1", T0 + 2, { role: "assistant", content: [{ type: "text", text: "omp turn" }], stopReason: "stop" }) + "\n");
        source.scheduleScan(join(dir, "p/s13.jsonl"));
        await source.flushDirty();
        expect(source.snapshot()[0]!.lastText).toBe("omp turn");
        source.stop();
      },
    );
  });
});
