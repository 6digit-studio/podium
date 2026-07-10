import { describe, expect, test } from "bun:test";
import { AuthoritativeStatusSource } from "../../src/source/authoritative-status.ts";
import type { SessionRecord, SessionSource, SourceEvent } from "../../src/source/types.ts";

// A minimal inner source: fixed snapshot, no live events.
function fakeInner(records: SessionRecord[]): SessionSource {
  return {
    start: async () => {},
    stop: () => {},
    snapshot: () => records,
    subscribe: () => () => {},
  };
}

function rec(sessionId: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    harness: "claude-code", sessionId, agentId: null, parentSessionId: null,
    cwd: "/x", gitBranch: null, title: null, status: "working", working: true,
    lastActivity: 0, lastPromptAt: 0, lastText: null, lastPrompt: null,
    pendingTool: null, latestTool: null, toolCallCount: 0, isSidechain: false,
    turnCount: 0, transcriptPath: null, ...over,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("AuthoritativeStatusSource — death detection", () => {
  test("a beating session that goes silent (no stop) → emits a dead transition", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "s1", event: "beat", ts: Date.now() });
    await sleep(80); // past hangMs; the sweep should fire

    const dead = events.filter((e) => e.kind === "transition" && e.transition.event === "dead");
    expect(dead.length).toBe(1);
    expect((dead[0] as { transition: { sessionId: string } }).transition.sessionId).toBe("s1");
    // Idempotent — doesn't re-emit for the same death.
    await sleep(40);
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(1);
    src.stop();
  });

  test("a clean stop AFTER the last beat → never declared dead", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    const t = Date.now();
    src.record({ sessionId: "s2", event: "beat", ts: t });
    src.record({ sessionId: "s2", event: "stop", ts: t + 1 }); // ended cleanly
    await sleep(80);

    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(0);
    src.stop();
  });

  test("a fresh beat resurrects — a later beat clears the dead flag and re-arms", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "s3", event: "beat", ts: Date.now() });
    await sleep(60);
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(1);

    src.record({ sessionId: "s3", event: "beat", ts: Date.now() }); // resurrected
    await sleep(60); // silent again → dead a second time
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(2);
    src.stop();
  });
});
