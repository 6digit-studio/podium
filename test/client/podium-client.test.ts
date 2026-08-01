import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockChromeContract } from "../../src/contract/mock.ts";
import type { Session } from "../../src/contract/types.ts";
import { PodiumServer } from "../../src/api/server.ts";
import { PodiumClient, type SubscribeHandlers, type SubscribeOptions } from "../../src/client/podium-client.ts";
import { FileTranscriptReader } from "../../src/transcript/index.ts";
import { FakeSource, sessionRecord } from "../support/fake-source.ts";

const TOKEN = "loop-token";

function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("timeout"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

let source: FakeSource;
let server: PodiumServer;
let client: PodiumClient;

beforeEach(() => {
  source = new FakeSource([sessionRecord("s-a"), sessionRecord("s-b", { status: "working" })]);
});

afterEach(() => {
  server?.stop();
});

function startWith(chrome?: MockChromeContract): void {
  server = new PodiumServer({
    source,
    chrome,
    token: TOKEN,
    port: 0,
    transcriptReaders: { "claude-code": new FileTranscriptReader() },
  });
  client = new PodiumClient({ baseUrl: server.url, token: TOKEN });
}

describe("PodiumClient (full loop: client → server → source)", () => {
  test("listSessions / getSession round-trip", async () => {
    startWith();
    expect((await client.listSessions()).map((s) => s.sessionId)).toEqual(["s-a", "s-b"]);
    expect((await client.getSession("s-a")).sessionId).toBe("s-a");
  });

  test("a bad token throws a 401", async () => {
    startWith();
    const bad = new PodiumClient({ baseUrl: server.url, token: "wrong" });
    await expect(bad.listSessions()).rejects.toThrow(/401/);
  });

  test("sendInput cues through the chrome binding", async () => {
    const surface: Session = {
      surfaceID: "surf-1",
      repo: "/r",
      worktree: "/r",
      tab: "t",
      agent: "claude",
      activity: "idle",
      sessionId: "s-a",
      transcriptPath: null,
      lastNotification: null,
      hasUnseen: false,
    };
    const chrome = new MockChromeContract([surface]);
    startWith(chrome);
    await client.sendInput("s-a", "go ahead");
    expect(chrome.sentInputs).toEqual([{ surfaceID: "surf-1", text: "go ahead", submit: true }]);
  });

  test("sendInput throws a 501 when Podium is read-only (no chrome)", async () => {
    startWith();
    await expect(client.sendInput("s-a", "x")).rejects.toThrow(/501/);
  });

  test("getTranscript reads + tails a bound session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-client-"));
    const path = join(dir, "s-a.jsonl");
    try {
      await writeFile(
        path,
        [
          JSON.stringify({ type: "user", uuid: "u1", sessionId: "s-a", message: { role: "user", content: "a" } }),
          JSON.stringify({ type: "user", uuid: "u2", sessionId: "s-a", message: { role: "user", content: "b" } }),
        ].join("\n") + "\n",
      );
      source.setSessions([sessionRecord("s-a", { transcriptPath: path })]);
      startWith();
      expect((await client.getTranscript("s-a")).messages.map((m) => m.uuid)).toEqual(["u1", "u2"]);
      expect((await client.getTranscript("s-a", { tail: 1 })).messages.map((m) => m.uuid)).toEqual(["u2"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("subscribe gets the snapshot on connect, then live deltas, then stops on close", async () => {
    startWith();
    const events: string[] = [];
    let opened = false;
    const sub = client.subscribe({
      onEvent: (e) => events.push(e.kind),
      onOpen: () => {
        opened = true;
      },
    });

    await waitFor(() => opened);
    await waitFor(() => events.length >= 1);
    expect(events[0]).toBe("sessions"); // snapshot-on-connect

    source.emit({ kind: "tool", tool: { sessionId: "s-a", tool: "Read", target: null, ts: 1 } });
    await waitFor(() => events.includes("tool"));

    sub.close();
    await new Promise((r) => setTimeout(r, 30));
    source.emit({ kind: "tool", tool: { sessionId: "s-a", tool: "Bash", target: null, ts: 2 } });
    await new Promise((r) => setTimeout(r, 30));
    const toolCount = events.filter((k) => k === "tool").length;
    expect(toolCount).toBe(1); // the post-close emit was not delivered
  });
});

// A hand-driven WebSocket so tests own the socket lifecycle — including the
// half-open case a real socket can't be coaxed into on demand: open succeeds,
// then messages silently stop with no `close`/`error` ever firing.
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0; // CONNECTING
  private listeners: Record<string, Array<(e: unknown) => void>> = {};

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
    setTimeout(() => this.fireOpen(), 0); // async open, like the real thing
  }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    (this.listeners[type] ??= []).push(cb);
  }
  private dispatch(type: string, e: unknown): void {
    for (const cb of this.listeners[type] ?? []) cb(e);
  }
  fireOpen(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1; // OPEN
    this.dispatch("open", {});
  }
  fireMessage(data: unknown): void {
    this.dispatch("message", { data: JSON.stringify(data) });
  }
  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3; // CLOSED
    this.dispatch("close", {});
  }
}

describe("PodiumClient.subscribe liveness watchdog (half-open reconnect)", () => {
  function subscribeWithMock(handlers: SubscribeHandlers, options: SubscribeOptions) {
    MockWebSocket.instances = [];
    const client = new PodiumClient({
      baseUrl: "http://127.0.0.1:1",
      token: TOKEN,
      webSocketImpl: MockWebSocket as unknown as typeof WebSocket,
    });
    return client.subscribe(handlers, options);
  }

  test("a silently half-open socket is detected and force-reconnected", async () => {
    // Regression pin: before the watchdog, a socket that opened and then went
    // silent (no `close`/`error`) left the surface frozen on its last snapshot
    // forever — the "nodes stop updating, refresh fixes it" bug. The server
    // pushes a snapshot every ~5s, so sustained silence == a dead socket.
    let staleSilentMs = 0;
    const sub = subscribeWithMock(
      { onEvent: () => {}, onStale: (ms) => (staleSilentMs = ms) },
      { staleTimeoutMs: 30, staleCheckIntervalMs: 10, reconnectDelayMs: 1 },
    );
    try {
      await waitFor(() => MockWebSocket.instances[0]?.readyState === 1); // first socket opened
      // ...then it goes silent. The watchdog should force it closed and reconnect.
      await waitFor(() => MockWebSocket.instances.length >= 2, 500);
      expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2);
      expect(MockWebSocket.instances[0]?.readyState).toBe(3); // old socket was force-closed
      expect(staleSilentMs).toBeGreaterThan(30);
    } finally {
      sub.close();
    }
  });

  test("a socket that keeps receiving messages is never force-reconnected", async () => {
    let stale = 0;
    const sub = subscribeWithMock(
      { onEvent: () => {}, onStale: () => (stale += 1) },
      { staleTimeoutMs: 60, staleCheckIntervalMs: 10, reconnectDelayMs: 1 },
    );
    try {
      await waitFor(() => MockWebSocket.instances[0]?.readyState === 1);
      // Keep the socket alive with a message every 20ms — silence never reaches 60ms.
      const pulse = setInterval(() => {
        MockWebSocket.instances[0]?.fireMessage({ kind: "sessions", sessions: [] });
      }, 20);
      await new Promise((r) => setTimeout(r, 150));
      clearInterval(pulse);
      expect(MockWebSocket.instances.length).toBe(1); // no reconnect
      expect(stale).toBe(0);
    } finally {
      sub.close();
    }
  });
});
