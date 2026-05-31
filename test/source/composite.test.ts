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
});
