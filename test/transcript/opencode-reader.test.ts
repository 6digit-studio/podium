import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { OpencodeTranscriptReader } from "../../src/transcript/opencode-reader.ts";
import { parseTranscript } from "../../src/transcript/reader.ts";
import { TranscriptUnavailable } from "../../src/transcript/types.ts";
import { sessionRecord } from "../support/fake-source.ts";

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
  opts: { id: string; projectId: string; parentId?: string | null; directory: string; title: string },
): void {
  db.prepare(
    `INSERT INTO session (id, project_id, parent_id, directory, title, time_created, time_updated, time_archived)
     VALUES (?, ?, ?, ?, ?, 0, 0, NULL)`,
  ).run(opts.id, opts.projectId, opts.parentId ?? null, opts.directory, opts.title);
}

function insertMessage(
  db: Database,
  opts: { id: string; sessionId: string; timeCreated: number; role: "user" | "assistant" },
): void {
  db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    opts.id,
    opts.sessionId,
    opts.timeCreated,
    opts.timeCreated,
    JSON.stringify({ role: opts.role }),
  );
}

function insertPart(
  db: Database,
  opts: {
    id: string;
    messageId: string;
    sessionId: string;
    timeCreated: number;
    data: Record<string, unknown>;
  },
): void {
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(opts.id, opts.messageId, opts.sessionId, opts.timeCreated, opts.timeCreated, JSON.stringify(opts.data));
}

const T0 = 1_700_000_000_000;
const sessionFor = (sessionId: string, cwd = "/r") => sessionRecord(sessionId, { harness: "opencode", cwd });

describe("OpencodeTranscriptReader.discoverTree", () => {
  test("returns the root + its sub-agent children, all with virtual db:// paths", async () => {
    const db = freshDb();
    insertSession(db, { id: "root", projectId: "p1", directory: "/r", title: "root" });
    insertSession(db, { id: "sub1", projectId: "p1", parentId: "root", directory: "/r", title: "sub1" });
    insertSession(db, { id: "sub2", projectId: "p1", parentId: "root", directory: "/r", title: "sub2" });
    insertSession(db, { id: "unrelated", projectId: "p2", directory: "/elsewhere", title: "x" });

    const reader = new OpencodeTranscriptReader({ db });
    const tree = await reader.discoverTree(sessionFor("root"));
    expect(tree.root.id).toBe("root");
    expect(tree.root.kind).toBe("root");
    expect(tree.root.transcriptPath).toBe("db://opencode/root");
    expect(tree.subAgents.map((c) => c.id).sort()).toEqual(["sub1", "sub2"]);
    for (const child of tree.subAgents) {
      expect(child.parentId).toBe("root");
      expect(child.transcriptPath).toMatch(/^db:\/\/opencode\//);
    }
  });

  test("throws TranscriptUnavailable for a non-opencode session", async () => {
    const db = freshDb();
    insertSession(db, { id: "s", projectId: "p1", directory: "/r", title: "s" });
    const reader = new OpencodeTranscriptReader({ db });
    await expect(reader.discoverTree(sessionRecord("s"))).rejects.toBeInstanceOf(TranscriptUnavailable);
  });

  test("throws TranscriptUnavailable when the session id is not in the db", async () => {
    const db = freshDb();
    const reader = new OpencodeTranscriptReader({ db });
    await expect(reader.discoverTree(sessionFor("ghost"))).rejects.toBeInstanceOf(TranscriptUnavailable);
  });
});

describe("OpencodeTranscriptReader.readConversation", () => {
  test("synthesizes JSONL parseable by parseTranscript (text + reasoning + tool_use)", async () => {
    const db = freshDb();
    insertSession(db, { id: "s1", projectId: "p1", directory: "/r", title: "do it" });
    insertMessage(db, { id: "m1", sessionId: "s1", timeCreated: T0, role: "user" });
    insertPart(db, {
      id: "p1",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0,
      data: { type: "text", text: "do the thing" },
    });
    insertMessage(db, { id: "m2", sessionId: "s1", timeCreated: T0 + 1000, role: "assistant" });
    insertPart(db, {
      id: "p2",
      messageId: "m2",
      sessionId: "s1",
      timeCreated: T0 + 1000,
      data: { type: "text", text: "looking" },
    });
    insertPart(db, {
      id: "p3",
      messageId: "m2",
      sessionId: "s1",
      timeCreated: T0 + 1100,
      data: { type: "reasoning", text: "let me check the file" },
    });
    insertPart(db, {
      id: "p4",
      messageId: "m2",
      sessionId: "s1",
      timeCreated: T0 + 1200,
      data: {
        type: "tool",
        tool: "read",
        callID: "c1",
        state: { status: "completed", input: { filePath: "/r/a.ts" } },
      },
    });

    const reader = new OpencodeTranscriptReader({ db });
    const { text, transcriptPath } = await reader.readConversation(sessionFor("s1"), "s1");
    expect(transcriptPath).toBe("db://opencode/s1");

    const doc = parseTranscript(text);
    expect(doc.messages.map((m) => ({ uuid: m.uuid, role: m.role }))).toEqual([
      { uuid: "m1", role: "user" },
      { uuid: "m2", role: "assistant" },
    ]);
    const user = doc.messages[0]!;
    const assistant = doc.messages[1]!;
    expect(user.text).toBe("do the thing");
    expect(assistant.text).toBe("looking");
    expect(assistant.thinking).toBe("let me check the file");
    expect(assistant.toolUses).toEqual([{ id: "c1", name: "read", input: { filePath: "/r/a.ts" } }]);
  });

  test("skips step-start / step-finish / patch / file / snapshot / compaction parts", async () => {
    const db = freshDb();
    insertSession(db, { id: "s1", projectId: "p1", directory: "/r", title: "t" });
    insertMessage(db, { id: "m1", sessionId: "s1", timeCreated: T0, role: "user" });
    insertPart(db, {
      id: "p1",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0,
      data: { type: "text", text: "the visible part" },
    });
    insertPart(db, {
      id: "p2",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0 + 1,
      data: { type: "step-start", snapshot: "abc" },
    });
    insertPart(db, {
      id: "p3",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0 + 2,
      data: { type: "patch", hash: "h", files: ["/r/x"] },
    });
    insertPart(db, {
      id: "p4",
      messageId: "m1",
      sessionId: "s1",
      timeCreated: T0 + 3,
      data: {
        type: "file",
        filename: "x.md",
        url: "file:///r/x.md",
        source: { text: { value: "@x.md" } },
      },
    });

    const reader = new OpencodeTranscriptReader({ db });
    const { text } = await reader.readConversation(sessionFor("s1"), "s1");
    const doc = parseTranscript(text);
    expect(doc.messages).toHaveLength(1);
    expect(doc.messages[0]!.text).toBe("the visible part");
  });

  test("sub-agent conversation can be read independently with its own id", async () => {
    const db = freshDb();
    insertSession(db, { id: "root", projectId: "p1", directory: "/r", title: "root" });
    insertSession(db, { id: "sub", projectId: "p1", parentId: "root", directory: "/r", title: "sub" });
    insertMessage(db, { id: "ms", sessionId: "sub", timeCreated: T0, role: "user" });
    insertPart(db, {
      id: "ps",
      messageId: "ms",
      sessionId: "sub",
      timeCreated: T0,
      data: { type: "text", text: "do the subtask" },
    });

    const reader = new OpencodeTranscriptReader({ db });
    const { text, transcriptPath } = await reader.readConversation(sessionFor("root"), "sub");
    expect(transcriptPath).toBe("db://opencode/sub");
    const doc = parseTranscript(text);
    expect(doc.messages[0]!.text).toBe("do the subtask");
    expect(doc.isSubAgent).toBe(true);
  });

  test("transcriptPath is the synthesized db://opencode/<id> handle (not a real file)", async () => {
    const db = freshDb();
    insertSession(db, { id: "x", projectId: "p1", directory: "/r", title: "x" });
    insertMessage(db, { id: "m", sessionId: "x", timeCreated: T0, role: "user" });
    insertPart(db, {
      id: "p",
      messageId: "m",
      sessionId: "x",
      timeCreated: T0,
      data: { type: "text", text: "hi" },
    });
    const reader = new OpencodeTranscriptReader({ db });
    const { transcriptPath } = await reader.readConversation(sessionFor("x"), "x");
    expect(transcriptPath).toBe("db://opencode/x");
    expect(transcriptPath?.startsWith("/")).toBe(false);
  });

  test("empty session (no messages) returns an empty string with the virtual path", async () => {
    const db = freshDb();
    insertSession(db, { id: "x", projectId: "p1", directory: "/r", title: "x" });
    const reader = new OpencodeTranscriptReader({ db });
    const { text, transcriptPath } = await reader.readConversation(sessionFor("x"), "x");
    expect(text).toBe("");
    expect(transcriptPath).toBe("db://opencode/x");
  });

  test("throws TranscriptUnavailable for a missing conversation id", async () => {
    const db = freshDb();
    insertSession(db, { id: "x", projectId: "p1", directory: "/r", title: "x" });
    const reader = new OpencodeTranscriptReader({ db });
    await expect(reader.readConversation(sessionFor("x"), "ghost")).rejects.toBeInstanceOf(TranscriptUnavailable);
  });
});
