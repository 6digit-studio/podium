import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { OpencodeSessionSource } from "../../src/source/opencode.ts";
import type { SourceEvent } from "../../src/source/types.ts";

const T0 = 1_700_000_000_000;
const clock = (ms: number) => () => ms;

function freshDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE project (
      id TEXT PRIMARY KEY,
      worktree TEXT NOT NULL,
      name TEXT
    );
    CREATE TABLE session (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      directory TEXT NOT NULL,
      title TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `);
  return db;
}

function insertSession(
  db: Database,
  opts: {
    id: string;
    projectId: string;
    parentId?: string | null;
    directory: string;
    title: string;
    timeCreated: number;
    timeUpdated: number;
    timeArchived?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.projectId,
    opts.parentId ?? null,
    opts.directory,
    opts.title,
    opts.timeCreated,
    opts.timeUpdated,
    opts.timeArchived ?? null,
  );
}

function insertMessage(
  db: Database,
  opts: { id: string; sessionId: string; timeCreated: number; timeUpdated: number; role: "user" | "assistant" },
): void {
  db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.sessionId,
    opts.timeCreated,
    opts.timeUpdated,
    JSON.stringify({ role: opts.role, time: { created: opts.timeCreated } }),
  );
}

function insertPart(
  db: Database,
  opts: {
    id: string;
    messageId: string;
    sessionId: string;
    timeCreated: number;
    timeUpdated: number;
    data: Record<string, unknown>;
  },
): void {
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(opts.id, opts.messageId, opts.sessionId, opts.timeCreated, opts.timeUpdated, JSON.stringify(opts.data));
}

describe("OpencodeSessionSource ingestion", () => {
  test("aggregates a user prompt + assistant text + completed tool", async () => {
    const db = freshDb();
    insertSession(db, {
      id: "s1",
      projectId: "p1",
      directory: "/r/a",
      title: "do the thing",
      timeCreated: T0,
      timeUpdated: T0 + 3000,
    });
    insertMessage(db, { id: "m1", sessionId: "s1", timeCreated: T0, timeUpdated: T0, role: "user" });
    insertPart(db, {
      id: "pt1",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0,
      timeUpdated: T0,
      data: { type: "text", text: "do the thing" },
    });
    insertMessage(db, { id: "m2", sessionId: "s1", timeCreated: T0 + 1000, timeUpdated: T0 + 3000, role: "assistant" });
    insertPart(db, {
      id: "pt2",
      messageId: "m2",
      sessionId: "s1",
      timeCreated: T0 + 1000,
      timeUpdated: T0 + 1000,
      data: { type: "text", text: "on it" },
    });
    insertPart(db, {
      id: "pt3",
      messageId: "m2",
      sessionId: "s1",
      timeCreated: T0 + 2000,
      timeUpdated: T0 + 3000,
      data: {
        type: "tool",
        tool: "read",
        callID: "c1",
        state: { status: "completed", input: { filePath: "/r/a/x.ts" } },
      },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0 + 4000) });
    await source.start();
    const [s] = source.snapshot();
    source.stop();

    expect(s).toBeDefined();
    expect(s!.harness).toBe("opencode");
    expect(s!.sessionId).toBe("s1");
    expect(s!.cwd).toBe("/r/a");
    expect(s!.gitBranch).toBeNull();
    expect(s!.lastPrompt).toBe("do the thing");
    expect(s!.lastText).toBe("on it");
    expect(s!.toolCallCount).toBe(1);
    expect(s!.pendingTool).toBeNull();
    expect(s!.transcriptPath).toBeNull();
  });

  test("an outstanding tool call is `working`, not `blocked` (autonomous execution, not a human gate)", async () => {
    const db = freshDb();
    insertSession(db, {
      id: "s2",
      projectId: "p1",
      directory: "/r",
      title: "go",
      timeCreated: T0,
      timeUpdated: T0 + 500,
    });
    insertMessage(db, { id: "m1", sessionId: "s2", timeCreated: T0, timeUpdated: T0, role: "assistant" });
    insertPart(db, {
      id: "pt1",
      messageId: "m1",
      sessionId: "s2",
      timeCreated: T0 + 500,
      timeUpdated: T0 + 500,
      data: { type: "tool", tool: "bash", callID: "c9", state: { status: "running", input: { command: "ls" } } },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0 + 1000) });
    await source.start();
    const [s] = source.snapshot();
    source.stop();

    expect(s!.status).toBe("working");
    expect(s!.working).toBe(true);
    // pendingTool still surfaces *which* tool is outstanding; the status just no
    // longer claims the human is being waited on.
    expect(s!.pendingTool).toEqual({ id: "c9", name: "bash" });
    expect(s!.toolCallCount).toBe(1);
  });

  test("a sub-agent becomes a first-class record linked to its parent root", async () => {
    const db = freshDb();
    insertSession(db, {
      id: "root",
      projectId: "p1",
      directory: "/r",
      title: "main",
      timeCreated: T0,
      timeUpdated: T0 + 100,
    });
    insertSession(db, {
      id: "child",
      projectId: "p1",
      parentId: "root",
      directory: "/r",
      title: "subtask",
      timeCreated: T0 + 50,
      timeUpdated: T0 + 100,
    });
    insertMessage(db, { id: "m-root", sessionId: "root", timeCreated: T0, timeUpdated: T0, role: "user" });
    insertPart(db, {
      id: "pt-root",
      messageId: "m-root",
      sessionId: "root",
      timeCreated: T0,
      timeUpdated: T0,
      data: { type: "text", text: "spawn" },
    });
    insertMessage(db, { id: "m-child", sessionId: "child", timeCreated: T0 + 50, timeUpdated: T0 + 100, role: "assistant" });
    insertPart(db, {
      id: "pt-child",
      messageId: "m-child",
      sessionId: "child",
      timeCreated: T0 + 50,
      timeUpdated: T0 + 100,
      data: { type: "tool", tool: "grep", callID: "c1", state: { status: "completed", input: { pattern: "foo" } } },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0 + 200) });
    await source.start();
    const records = source.snapshot();
    source.stop();

    const root = records.find((r) => r.sessionId === "root");
    const child = records.find((r) => r.sessionId === "child");
    expect(root).toBeDefined();
    expect(root!.agentId).toBeNull();
    expect(root!.parentSessionId).toBeNull();
    expect(root!.isSidechain).toBe(false);
    expect(root!.toolCallCount).toBe(0);
    expect(child).toBeDefined();
    expect(child!.agentId).toBe("child");
    expect(child!.parentSessionId).toBe("root");
    expect(child!.isSidechain).toBe(true);
    expect(child!.toolCallCount).toBe(1);
    expect(child!.transcriptPath).toBeNull();
  });

  test("archived sessions are excluded from the snapshot", async () => {
    const db = freshDb();
    insertSession(db, {
      id: "live",
      projectId: "p1",
      directory: "/r",
      title: "live",
      timeCreated: T0,
      timeUpdated: T0,
    });
    insertSession(db, {
      id: "dead",
      projectId: "p1",
      directory: "/r",
      title: "dead",
      timeCreated: T0,
      timeUpdated: T0,
      timeArchived: T0,
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0) });
    await source.start();
    const ids = source.snapshot().map((r) => r.sessionId);
    source.stop();

    expect(ids).toEqual(["live"]);
  });

  test("knownRepos returns the distinct cwds", async () => {
    const db = freshDb();
    insertSession(db, { id: "a", projectId: "p1", directory: "/r/x", title: "x", timeCreated: T0, timeUpdated: T0 });
    insertSession(db, { id: "b", projectId: "p1", directory: "/r/y", title: "y", timeCreated: T0, timeUpdated: T0 });
    insertSession(db, { id: "c", projectId: "p1", directory: "/r/x", title: "x2", timeCreated: T0, timeUpdated: T0 });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0) });
    await source.start();
    expect(source.knownRepos()).toEqual(["/r/x", "/r/y"]);
    source.stop();
  });

  test("tool events are NOT emitted during backfill but ARE after start", async () => {
    const db = freshDb();
    insertSession(db, { id: "s", projectId: "p1", directory: "/r", title: "t", timeCreated: T0, timeUpdated: T0 });
    insertMessage(db, { id: "m", sessionId: "s", timeCreated: T0, timeUpdated: T0, role: "assistant" });
    insertPart(db, {
      id: "pt",
      messageId: "m",
      sessionId: "s",
      timeCreated: T0,
      timeUpdated: T0,
      data: { type: "tool", tool: "read", callID: "backfill-1", state: { status: "pending", input: { filePath: "a" } } },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0 + 5000) });
    const events: SourceEvent[] = [];
    source.subscribe((e) => events.push(e));
    await source.start();

    const backfillToolEvents = events.filter((e) => e.kind === "tool");
    expect(backfillToolEvents).toHaveLength(0);

    insertPart(db, {
      id: "pt2",
      messageId: "m",
      sessionId: "s",
      timeCreated: T0 + 100,
      timeUpdated: T0 + 6000,
      data: { type: "tool", tool: "edit", callID: "live-1", state: { status: "pending", input: { file_path: "b" } } },
    });
    source.poll();
    const liveToolEvents = events.filter((e) => e.kind === "tool");
    expect(liveToolEvents).toHaveLength(1);
    expect(liveToolEvents[0]).toMatchObject({
      kind: "tool",
      tool: { sessionId: "s", tool: "edit", target: "b" },
    });
    source.stop();
  });

  test("per-session cursor: a new part for session A does not re-process session B's old parts", async () => {
    const db = freshDb();
    insertSession(db, { id: "a", projectId: "p1", directory: "/r/a", title: "a", timeCreated: T0, timeUpdated: T0 });
    insertSession(db, { id: "b", projectId: "p1", directory: "/r/b", title: "b", timeCreated: T0, timeUpdated: T0 });
    insertMessage(db, { id: "ma", sessionId: "a", timeCreated: T0, timeUpdated: T0, role: "user" });
    insertPart(db, {
      id: "pa",
      messageId: "ma",
      sessionId: "a",
      timeCreated: T0,
      timeUpdated: T0,
      data: { type: "text", text: "a prompt" },
    });
    insertMessage(db, { id: "mb", sessionId: "b", timeCreated: T0, timeUpdated: T0, role: "user" });
    insertPart(db, {
      id: "pb",
      messageId: "mb",
      sessionId: "b",
      timeCreated: T0,
      timeUpdated: T0,
      data: { type: "text", text: "b prompt" },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0) });
    await source.start();
    const a1 = source.snapshot().find((r) => r.sessionId === "a");
    const b1 = source.snapshot().find((r) => r.sessionId === "b");
    expect(a1!.turnCount).toBe(1);
    expect(b1!.turnCount).toBe(1);

    insertPart(db, {
      id: "pa2",
      messageId: "ma",
      sessionId: "a",
      timeCreated: T0 + 10,
      timeUpdated: T0 + 10,
      data: { type: "text", text: "a follow-up" },
    });
    source.poll();
    const a2 = source.snapshot().find((r) => r.sessionId === "a");
    const b2 = source.snapshot().find((r) => r.sessionId === "b");
    expect(a2!.turnCount).toBe(2);
    expect(b2!.turnCount).toBe(1);
    source.stop();
  });

  test("a part written in the SAME millisecond as the cursor max is not dropped", async () => {
    // Regression for the cursor-boundary bug: the tail used `time_updated > cursor`,
    // so a part committed in the same ms as the current cursor max (but visible only to
    // a later poll) was excluded forever. The live DB has 44 real (non-migration)
    // collision groups where 2+ parts in a session share an exact time_updated ms.
    const db = freshDb();
    insertSession(db, { id: "s", projectId: "p1", directory: "/r", title: "t", timeCreated: T0, timeUpdated: T0 + 1000 });
    insertMessage(db, { id: "m", sessionId: "s", timeCreated: T0, timeUpdated: T0 + 1000, role: "assistant" });
    insertPart(db, {
      id: "pt1",
      messageId: "m",
      sessionId: "s",
      timeCreated: T0 + 1000,
      timeUpdated: T0 + 1000,
      data: { type: "tool", tool: "read", callID: "c1", state: { status: "completed", input: { filePath: "a" } } },
    });

    const source = new OpencodeSessionSource({ db, backfillMinutes: 999, now: clock(T0 + 2000) });
    await source.start();
    expect(source.snapshot()[0]!.toolCallCount).toBe(1);

    // Second tool call, distinct callID, committed at the SAME ms as the cursor max.
    insertPart(db, {
      id: "pt2",
      messageId: "m",
      sessionId: "s",
      timeCreated: T0 + 1000,
      timeUpdated: T0 + 1000,
      data: { type: "tool", tool: "bash", callID: "c2", state: { status: "completed", input: { command: "ls" } } },
    });
    source.poll();
    expect(source.snapshot()[0]!.toolCallCount).toBe(2);

    // And a no-op poll must not re-count the boundary parts.
    source.poll();
    expect(source.snapshot()[0]!.toolCallCount).toBe(2);
    source.stop();
  });

  test("missing db path is a no-op (source disabled, no throw)", async () => {
    const source = new OpencodeSessionSource({ dbPath: "/nonexistent/path/does/not/exist.db", now: clock(T0) });
    await expect(source.start()).resolves.toBeUndefined();
    expect(source.snapshot()).toEqual([]);
    source.stop();
  });
});
