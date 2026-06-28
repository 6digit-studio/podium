import { describe, expect, test } from "bun:test";
import { CompositeSessionSource } from "../../src/source/composite.ts";
import { FakeSource, sessionRecord } from "../support/fake-source.ts";

describe("CompositeSessionSource", () => {
  test("merges snapshots from all children, freshest first", async () => {
    const claude = new FakeSource([sessionRecord("c1", { harness: "claude-code", lastActivity: 100 })]);
    const cursor = new FakeSource([sessionRecord("u1", { harness: "cursor", lastActivity: 200 })]);
    const composite = new CompositeSessionSource([claude, cursor]);
    await composite.start();

    const snap = composite.snapshot();
    composite.stop();

    expect(snap.map((s) => s.sessionId)).toEqual(["u1", "c1"]);
    expect(snap[0]!.harness).toBe("cursor");
  });

  test("re-emits merged snapshot when a child publishes sessions", async () => {
    const claude = new FakeSource([sessionRecord("c1", { lastActivity: 100 })]);
    const cursor = new FakeSource([sessionRecord("u1", { harness: "cursor", lastActivity: 200 })]);
    const composite = new CompositeSessionSource([claude, cursor]);
    await composite.start();

    const seen: string[][] = [];
    composite.subscribe((event) => {
      if (event.kind === "sessions") seen.push(event.sessions.map((s) => s.sessionId));
    });
    claude.emit({ kind: "sessions", sessions: claude.snapshot() });

    composite.stop();
    expect(seen.at(-1)).toEqual(["u1", "c1"]);
  });

  test("coalesces a burst of session snapshots: one leading + one trailing", async () => {
    const claude = new FakeSource([sessionRecord("c1", { lastActivity: 100 })]);
    const composite = new CompositeSessionSource([claude], { coalesceMs: 30 });
    await composite.start();

    let count = 0;
    const unsub = composite.subscribe((event) => {
      if (event.kind === "sessions") count += 1;
    });

    // A burst of five synchronous snapshots — the journal's per-ingest spam.
    for (let i = 0; i < 5; i++) claude.emit({ kind: "sessions", sessions: claude.snapshot() });
    expect(count).toBe(1); // leading edge fired immediately; the rest folded in

    await new Promise((resolve) => setTimeout(resolve, 50)); // past the window
    expect(count).toBe(2); // exactly one trailing catch-up for the whole burst

    unsub();
    composite.stop();
  });

  test("never throttles tool events, even inside the cooldown window", async () => {
    const claude = new FakeSource([sessionRecord("c1")]);
    const composite = new CompositeSessionSource([claude], { coalesceMs: 1000 });
    await composite.start();

    let tools = 0;
    const unsub = composite.subscribe((event) => {
      if (event.kind === "tool") tools += 1;
    });

    claude.emit({ kind: "sessions", sessions: claude.snapshot() }); // opens a long cooldown
    const tool = { sessionId: "c1", tool: "Edit", target: "a.ts", ts: 1 };
    claude.emit({ kind: "tool", tool });
    claude.emit({ kind: "tool", tool });
    expect(tools).toBe(2); // both passed straight through despite the cooldown

    unsub();
    composite.stop();
  });
});
