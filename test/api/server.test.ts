import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockChromeContract } from "../../src/contract/mock.ts";
import type { Session } from "../../src/contract/types.ts";
import { MemoryAuditLog } from "../../src/api/audit.ts";
import { PodiumServer } from "../../src/api/server.ts";
import { FileTranscriptReader } from "../../src/transcript/index.ts";
import { FakeSource, sessionRecord } from "../support/fake-source.ts";

const TOKEN = "test-token-abc";

let source: FakeSource;
let audit: MemoryAuditLog;
let server: PodiumServer;
let base: string;

function start(chrome?: MockChromeContract): void {
  server = new PodiumServer({
    source,
    chrome,
    token: TOKEN,
    audit,
    port: 0,
    transcriptReaders: { "claude-code": new FileTranscriptReader() },
  });
  base = server.url.replace(/\/$/, "");
}

beforeEach(() => {
  source = new FakeSource([sessionRecord("s-a"), sessionRecord("s-b", { status: "working" })]);
  audit = new MemoryAuditLog(false);
});

afterEach(() => {
  server?.stop();
});

function authed(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
}

describe("auth", () => {
  test("/health is open; protected routes need a valid token", async () => {
    start();
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/sessions`, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  });
});

describe("GET /sessions", () => {
  test("returns the source snapshot", async () => {
    start();
    const body = (await (await authed("/sessions")).json()) as {
      sessions: { sessionId: string; harness: string }[];
    };
    expect(body.sessions.map((s) => s.sessionId)).toEqual(["s-a", "s-b"]);
    expect(body.sessions.every((s) => s.harness === "claude-code")).toBe(true);
  });

  test("GET /sessions/:id finds by sessionId; 404 otherwise", async () => {
    start();
    expect((await authed("/sessions/s-a")).status).toBe(200);
    expect((await authed("/sessions/ghost")).status).toBe(404);
  });
});

describe("POST /sessions/:id/input", () => {
  test("501 when no chrome is attached (read-only)", async () => {
    start();
    const res = await authed("/sessions/s-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(501);
  });

  test("cues via the chrome's sessionId→surfaceID binding, and audits", async () => {
    const surface: Session = {
      surfaceID: "surf-1",
      repo: "/repo",
      worktree: "/repo",
      tab: "t",
      agent: "claude",
      activity: "idle",
      sessionId: "s-a", // binds surface ↔ session
      transcriptPath: null,
      lastNotification: null,
      hasUnseen: false,
    };
    const chrome = new MockChromeContract([surface]);
    start(chrome);

    const res = await authed("/sessions/s-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ship it", submit: true }),
    });
    expect(res.status).toBe(200);
    expect(chrome.sentInputs).toEqual([{ surfaceID: "surf-1", text: "ship it", submit: true }]);
    expect(audit.entries[0]).toMatchObject({ surfaceID: "surf-1", ok: true });
  });

  test("409 when the session has no bound chrome surface", async () => {
    const chrome = new MockChromeContract([]); // no surfaces
    start(chrome);
    const res = await authed("/sessions/s-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(res.status).toBe(409);
  });
});

describe("GET /sessions/:id/transcript", () => {
  test("409 unbound; returns + tails messages when bound", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-api-"));
    const path = join(dir, "s-a.jsonl");
    try {
      start();
      expect((await authed("/sessions/s-a/transcript")).status).toBe(409); // unbound
      await writeFile(
        path,
        [
          JSON.stringify({ type: "user", uuid: "u1", sessionId: "s-a", message: { role: "user", content: "hello" } }),
          JSON.stringify({ type: "assistant", uuid: "a1", sessionId: "s-a", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }),
        ].join("\n") + "\n",
      );
      source.setSessions([sessionRecord("s-a", { transcriptPath: path })]);

      const all = (await (await authed("/sessions/s-a/transcript")).json()) as { messages: { uuid: string }[] };
      expect(all.messages.map((m) => m.uuid)).toEqual(["u1", "a1"]);
      const tailed = (await (await authed("/sessions/s-a/transcript?tail=1")).json()) as { messages: { uuid: string }[] };
      expect(tailed.messages.map((m) => m.uuid)).toEqual(["a1"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /sessions/:id/conversations", () => {
  test("returns the root + sub-agent tree", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-api-"));
    const rootPath = join(dir, "s-a.jsonl");
    try {
      await writeFile(rootPath, "");
      await mkdir(join(dir, "s-a", "subagents"), { recursive: true });
      await writeFile(join(dir, "s-a", "subagents", "agent-aaa.jsonl"), "");
      source.setSessions([sessionRecord("s-a", { transcriptPath: rootPath })]);
      start();

      const body = (await (await authed("/sessions/s-a/conversations")).json()) as {
        root: { id: string };
        subAgents: { id: string; parentId: string }[];
      };
      expect(body.root.id).toBe("s-a");
      expect(body.subAgents).toEqual([expect.objectContaining({ id: "aaa", parentId: "s-a" })]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("WS /events", () => {
  test("rejects an unauthenticated upgrade", async () => {
    start();
    expect((await fetch(`${base}/events`)).status).toBe(401);
  });

  test("sends a snapshot on connect, then relays source deltas", async () => {
    start();
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/events?token=${TOKEN}`);
    const received: SourceEventLike[] = [];
    const got = (n: number) =>
      new Promise<void>((resolve, reject) => {
        const check = () => (received.length >= n ? resolve() : setTimeout(check, 5));
        check();
        setTimeout(() => reject(new Error("ws timeout")), 1000);
      });

    ws.addEventListener("message", (e) => received.push(JSON.parse(String((e as MessageEvent).data))));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws open error")));
    });

    await got(1);
    expect(received[0]!.kind).toBe("sessions"); // snapshot-on-connect

    source.emit({ kind: "tool", tool: { sessionId: "s-a", tool: "Edit", target: "x.ts", ts: 1 } });
    await got(2);
    expect(received[1]).toMatchObject({ kind: "tool", tool: { sessionId: "s-a", tool: "Edit" } });
    ws.close();
  });
});

describe("POST /prompts", () => {
  test("relays an ingested prompt to /events verbatim (markers included)", async () => {
    start();
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/events?token=${TOKEN}`);
    const received: SourceEventLike[] = [];
    const got = (n: number) =>
      new Promise<void>((resolve, reject) => {
        const check = () => (received.length >= n ? resolve() : setTimeout(check, 5));
        check();
        setTimeout(() => reject(new Error("ws timeout")), 1000);
      });
    ws.addEventListener("message", (e) => received.push(JSON.parse(String((e as MessageEvent).data))));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws open error")));
    });
    await got(1); // snapshot-on-connect

    const res = await authed("/prompts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-a", prompt: "📨 routed cue", ts: 42, cwd: "/tmp/w", zmxSession: "supa-abc" }),
    });
    expect(res.status).toBe(200);
    await got(2);
    // Verbatim relay — the 📨 marker survives; provenance judgment is the reader's, not Podium's.
    expect(received[1]).toMatchObject({
      kind: "prompt",
      prompt: { sessionId: "s-a", prompt: "📨 routed cue", ts: 42, cwd: "/tmp/w", zmxSession: "supa-abc" },
    });
    ws.close();
  });

  test("rejects a missing sessionId or empty prompt; garbage ts falls back to server-now", async () => {
    start();
    const post = (body: unknown) =>
      authed("/prompts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ prompt: "hi" })).status).toBe(400);
    expect((await post({ sessionId: "s-a", prompt: "" })).status).toBe(400);
    expect((await post({ sessionId: "s-a" })).status).toBe(400);
    expect((await post({ sessionId: "s-a", prompt: "hi", ts: "not-a-clock" })).status).toBe(200);
  });

  test("relays an ATTESTED source (human/programmatic) and drops a junk one", async () => {
    start();
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/events?token=${TOKEN}`);
    const received: SourceEventLike[] = [];
    const got = (n: number) =>
      new Promise<void>((resolve, reject) => {
        const check = () => (received.length >= n ? resolve() : setTimeout(check, 5));
        check();
        setTimeout(() => reject(new Error("ws timeout")), 1000);
      });
    ws.addEventListener("message", (e) => received.push(JSON.parse(String((e as MessageEvent).data))));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws open error")));
    });
    await got(1); // snapshot-on-connect

    const post = (body: unknown) =>
      authed("/prompts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // programmatic — the bettermaker/`herdr agent prompt` shape that must never read as Lars
    expect((await post({ sessionId: "s-b", prompt: "/bettermaker", source: "programmatic" })).status).toBe(200);
    // human — keyboard stream
    expect((await post({ sessionId: "s-c", prompt: "please fix the parser", source: "human" })).status).toBe(200);
    // junk source is DROPPED (absent) — the reader must never read a junk value as a person
    expect((await post({ sessionId: "s-d", prompt: "hi", source: "definitely-lars" })).status).toBe(200);
    await got(4);
    expect(received[1]).toMatchObject({ kind: "prompt", prompt: { sessionId: "s-b", prompt: "/bettermaker", source: "programmatic" } });
    expect(received[2]).toMatchObject({ kind: "prompt", prompt: { sessionId: "s-c", prompt: "please fix the parser", source: "human" } });
    // junk source = the key is STRIPPED entirely, so no reader can mistake it for an attestation
    expect(received[3]).toMatchObject({ kind: "prompt", prompt: { sessionId: "s-d", prompt: "hi" } });
    const prompt3 = (received[3] as { prompt?: Record<string, unknown> }).prompt ?? {};
    expect("source" in prompt3).toBe(false);
    ws.close();
  });
});

interface SourceEventLike {
  kind: string;
  [k: string]: unknown;
}
