import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockChromeContract } from "../../src/contract/mock.ts";
import type { Session } from "../../src/contract/types.ts";
import { PodiumServer } from "../../src/api/server.ts";
import { PodiumClient } from "../../src/client/podium-client.ts";

const TOKEN = "loop-token";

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

function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("timeout waiting for condition"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

let contract: MockChromeContract;
let server: PodiumServer;
let client: PodiumClient;

beforeEach(() => {
  contract = new MockChromeContract([session("surface-a"), session("surface-b", { activity: "busy" })]);
  server = new PodiumServer({ contract, token: TOKEN, port: 0 });
  client = new PodiumClient({ baseUrl: server.url, token: TOKEN });
});

afterEach(() => {
  server.stop();
});

describe("PodiumClient (full loop: client → server → mock contract)", () => {
  test("listSessions round-trips", async () => {
    const sessions = await client.listSessions();
    expect(sessions.map((s) => s.surfaceID)).toEqual(["surface-a", "surface-b"]);
  });

  test("getSession returns one", async () => {
    expect((await client.getSession("surface-a")).surfaceID).toBe("surface-a");
  });

  test("a bad token surfaces as a thrown 401", async () => {
    const bad = new PodiumClient({ baseUrl: server.url, token: "wrong" });
    await expect(bad.listSessions()).rejects.toThrow(/401/);
  });

  test("sendInput reaches the contract", async () => {
    await client.sendInput("surface-a", "go ahead");
    expect(contract.sentInputs).toEqual([{ surfaceID: "surface-a", text: "go ahead", submit: true }]);
  });

  test("sendInput with submit:false is honored", async () => {
    await client.sendInput("surface-a", "draft", { submit: false });
    expect(contract.sentInputs[0]!.submit).toBe(false);
  });

  test("getTranscript reads + tails a bound session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-client-"));
    const path = join(dir, "root-1.jsonl");
    try {
      await writeFile(
        path,
        [
          JSON.stringify({ type: "user", uuid: "u1", sessionId: "root-1", message: { role: "user", content: "a" } }),
          JSON.stringify({ type: "user", uuid: "u2", sessionId: "root-1", message: { role: "user", content: "b" } }),
        ].join("\n") + "\n",
      );
      contract.setSessions([session("surface-a", { transcriptPath: path, sessionId: "root-1" })]);

      const all = await client.getTranscript("surface-a");
      expect(all.messages.map((m) => m.uuid)).toEqual(["u1", "u2"]);
      expect(all.conversation.kind).toBe("root");

      const tailed = await client.getTranscript("surface-a", { tail: 1 });
      expect(tailed.messages.map((m) => m.uuid)).toEqual(["u2"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("subscribe receives live events and stops after close", async () => {
    const received: string[] = [];
    let opened = false;
    const sub = client.subscribe({
      onEvent: (e) => received.push(e.kind),
      onOpen: () => {
        opened = true;
      },
    });

    await waitFor(() => opened);
    contract.emit({ kind: "presence", surfaceID: "surface-a", activity: "busy", at: "t0" });
    await waitFor(() => received.length === 1);
    expect(received).toEqual(["presence"]);

    sub.close();
    // After close, give the socket a moment; further emits must not be delivered.
    await new Promise((r) => setTimeout(r, 30));
    contract.emit({ kind: "presence", surfaceID: "surface-a", activity: "idle", at: "t1" });
    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(["presence"]);
  });
});
