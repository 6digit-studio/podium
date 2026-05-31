import { describe, expect, test } from "bun:test";
import { MockChromeContract } from "../../src/contract/mock.ts";
import type { ContractEvent, Session } from "../../src/contract/types.ts";

function session(surfaceID: string, overrides: Partial<Session> = {}): Session {
  return {
    surfaceID,
    repo: "/repo",
    worktree: "/repo",
    tab: "tab",
    agent: "claude",
    activity: "idle",
    sessionId: null,
    transcriptPath: null,
    lastNotification: null,
    hasUnseen: false,
    ...overrides,
  };
}

describe("MockChromeContract", () => {
  test("listSessions returns an independent copy (no aliasing the internal list)", async () => {
    const mock = new MockChromeContract([session("a")]);
    const first = await mock.listSessions();
    first[0]!.activity = "busy";
    const second = await mock.listSessions();
    expect(second[0]!.activity).toBe("idle");
  });

  test("sendInput records the input for a known surface", async () => {
    const mock = new MockChromeContract([session("a")]);
    await mock.sendInput({ surfaceID: "a", text: "ship it", submit: true });
    expect(mock.sentInputs).toEqual([{ surfaceID: "a", text: "ship it", submit: true }]);
  });

  test("sendInput throws for an unknown surface", async () => {
    const mock = new MockChromeContract([session("a")]);
    await expect(mock.sendInput({ surfaceID: "ghost", text: "x", submit: false })).rejects.toThrow(
      /unknown surface/,
    );
  });

  test("sendInput throws for a surface flagged to reject", async () => {
    const mock = new MockChromeContract([session("a")]);
    mock.rejectInputFor.add("a");
    await expect(mock.sendInput({ surfaceID: "a", text: "x", submit: false })).rejects.toThrow(
      /refusing input/,
    );
    expect(mock.sentInputs).toHaveLength(0);
  });

  test("subscribe receives emitted events until unsubscribed", () => {
    const mock = new MockChromeContract();
    const received: ContractEvent[] = [];
    const unsubscribe = mock.subscribe((e) => received.push(e));

    mock.emit({ kind: "presence", surfaceID: "a", activity: "busy", at: "t0" });
    mock.emit({ kind: "liveness", surfaceID: "a", live: true, lastActivityAt: "t1" });
    unsubscribe();
    mock.emit({ kind: "presence", surfaceID: "a", activity: "idle", at: "t2" });

    expect(received).toEqual([
      { kind: "presence", surfaceID: "a", activity: "busy", at: "t0" },
      { kind: "liveness", surfaceID: "a", live: true, lastActivityAt: "t1" },
    ]);
  });
});
