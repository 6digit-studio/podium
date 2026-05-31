import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockChromeContract } from "../../src/contract/mock.ts";
import type { Session } from "../../src/contract/types.ts";
import { MemoryAuditLog } from "../../src/api/audit.ts";
import { PodiumServer } from "../../src/api/server.ts";

const TOKEN = "test-token-abc";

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

let contract: MockChromeContract;
let audit: MemoryAuditLog;
let server: PodiumServer;
let base: string;

beforeEach(() => {
  contract = new MockChromeContract([session("surface-a"), session("surface-b", { activity: "busy" })]);
  audit = new MemoryAuditLog(false);
  server = new PodiumServer({ contract, token: TOKEN, audit, port: 0 });
  base = server.url.replace(/\/$/, "");
});

afterEach(() => {
  server.stop();
});

function authed(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
}

describe("auth", () => {
  test("/health is reachable without a token", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test("protected routes 401 without a token", async () => {
    const res = await fetch(`${base}/sessions`);
    expect(res.status).toBe(401);
  });

  test("protected routes 401 with the wrong token", async () => {
    const res = await fetch(`${base}/sessions`, { headers: { authorization: "Bearer nope" } });
    expect(res.status).toBe(401);
  });
});

describe("GET /sessions", () => {
  test("returns the live sessions", async () => {
    const res = await authed("/sessions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; sessions: Session[] };
    expect(body.ok).toBe(true);
    expect(body.sessions.map((s) => s.surfaceID)).toEqual(["surface-a", "surface-b"]);
  });

  test("GET /sessions/:id returns one, 404 for unknown", async () => {
    expect((await authed("/sessions/surface-a")).status).toBe(200);
    expect((await authed("/sessions/ghost")).status).toBe(404);
  });
});

describe("POST /sessions/:id/input", () => {
  test("relays to the contract and records an audit entry", async () => {
    const res = await authed("/sessions/surface-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "ship it", submit: true }),
    });
    expect(res.status).toBe(200);
    expect(contract.sentInputs).toEqual([{ surfaceID: "surface-a", text: "ship it", submit: true }]);
    expect(audit.entries).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({ surfaceID: "surface-a", text: "ship it", submit: true, ok: true });
  });

  test("defaults submit to true when omitted", async () => {
    await authed("/sessions/surface-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hi" }),
    });
    expect(contract.sentInputs[0]!.submit).toBe(true);
  });

  test("400 on missing text", async () => {
    const res = await authed("/sessions/surface-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ submit: true }),
    });
    expect(res.status).toBe(400);
  });

  test("502 + failure audit when the contract rejects the surface", async () => {
    contract.rejectInputFor.add("surface-a");
    const res = await authed("/sessions/surface-a/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "x" }),
    });
    expect(res.status).toBe(502);
    expect(audit.entries[0]).toMatchObject({ ok: false });
  });
});

describe("GET /sessions/:id/transcript", () => {
  test("409 when the session is not bound to a transcript", async () => {
    const res = await authed("/sessions/surface-a/transcript");
    expect(res.status).toBe(409);
  });

  test("returns parsed messages for a bound session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-api-"));
    const path = join(dir, "root-1.jsonl");
    try {
      await writeFile(
        path,
        [
          JSON.stringify({ type: "user", uuid: "u1", sessionId: "root-1", message: { role: "user", content: "hello" } }),
          JSON.stringify({
            type: "assistant",
            uuid: "a1",
            sessionId: "root-1",
            message: { role: "assistant", content: [{ type: "text", text: "hi there" }] },
          }),
        ].join("\n") + "\n",
      );
      contract.setSessions([session("surface-a", { transcriptPath: path, sessionId: "root-1" })]);

      const res = await authed("/sessions/surface-a/transcript");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { messages: { uuid: string; text: string }[] };
      expect(body.messages.map((m) => m.uuid)).toEqual(["u1", "a1"]);

      const tailed = await authed("/sessions/surface-a/transcript?tail=1");
      const tailedBody = (await tailed.json()) as { messages: { uuid: string }[] };
      expect(tailedBody.messages.map((m) => m.uuid)).toEqual(["a1"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("GET /sessions/:id/conversations", () => {
  test("returns the root + sub-agent tree", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-api-"));
    const rootPath = join(dir, "root-1.jsonl");
    const subDir = join(dir, "root-1", "subagents");
    try {
      await writeFile(rootPath, "");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(subDir, { recursive: true });
      await writeFile(join(subDir, "agent-aaa.jsonl"), "");
      contract.setSessions([session("surface-a", { transcriptPath: rootPath })]);

      const res = await authed("/sessions/surface-a/conversations");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { root: { id: string }; subAgents: { id: string; parentId: string }[] };
      expect(body.root.id).toBe("root-1");
      expect(body.subAgents).toEqual([
        expect.objectContaining({ id: "aaa", parentId: "root-1", kind: "subagent" }),
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("WS /events", () => {
  test("rejects an unauthenticated upgrade", async () => {
    const res = await fetch(`${base}/events`);
    expect(res.status).toBe(401);
  });

  test("relays contract events to connected clients", async () => {
    const wsBase = base.replace(/^http/, "ws");
    const ws = new WebSocket(`${wsBase}/events?token=${TOKEN}`);

    const received: unknown[] = [];
    const gotEvent = new Promise<void>((resolve, reject) => {
      ws.addEventListener("message", (e) => {
        received.push(JSON.parse(String((e as MessageEvent).data)));
        resolve();
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("ws open error")));
    });

    contract.emit({ kind: "liveness", surfaceID: "surface-a", live: true, lastActivityAt: "2026-05-31T18:00:00Z" });
    await gotEvent;

    expect(received).toEqual([
      { kind: "liveness", surfaceID: "surface-a", live: true, lastActivityAt: "2026-05-31T18:00:00Z" },
    ]);
    ws.close();
  });
});
