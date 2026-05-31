import { describe, expect, test } from "bun:test";
import {
  decodeId,
  parseActivity,
  parseFlag,
  parseSessionsResponse,
  rowToSession,
  type StringRow,
} from "../../src/contract/wire.ts";

describe("parseFlag", () => {
  test("'1' and 'true' are true; everything else is false", () => {
    expect(parseFlag("1")).toBe(true);
    expect(parseFlag("true")).toBe(true);
    expect(parseFlag("0")).toBe(false);
    expect(parseFlag("")).toBe(false);
    expect(parseFlag(undefined)).toBe(false);
  });
});

describe("decodeId", () => {
  test("percent-decodes wire ids", () => {
    expect(decodeId("%2Ftmp%2Frepo")).toBe("/tmp/repo");
  });
  test("returns raw value on malformed escapes rather than throwing", () => {
    expect(decodeId("%zz")).toBe("%zz");
  });
  test("undefined becomes empty string", () => {
    expect(decodeId(undefined)).toBe("");
  });
});

describe("parseActivity", () => {
  test("known activities pass through", () => {
    expect(parseActivity("busy")).toBe("busy");
    expect(parseActivity("awaiting_input")).toBe("awaiting_input");
    expect(parseActivity("idle")).toBe("idle");
  });
  test("unknown / missing collapses to 'unknown'", () => {
    expect(parseActivity("running")).toBe("unknown");
    expect(parseActivity(undefined)).toBe("unknown");
  });
});

describe("rowToSession", () => {
  const fullRow: StringRow = {
    surfaceID: "surf-1",
    repo: "%2FUsers%2Flars%2Fsrc%2Fsupacode",
    worktree: "%2FUsers%2Flars%2Fsrc%2Fsupacode-wt",
    tab: "tab-1",
    agent: "claude",
    activity: "awaiting_input",
    sessionId: "claude-abc",
    transcriptPath: "/Users/lars/.claude/projects/x/claude-abc.jsonl",
    lastNotification: "Done; open the PR?",
    hasUnseen: "1",
  };

  test("maps a full row, decoding ids and the unseen flag", () => {
    expect(rowToSession(fullRow)).toEqual({
      surfaceID: "surf-1",
      repo: "/Users/lars/src/supacode",
      worktree: "/Users/lars/src/supacode-wt",
      tab: "tab-1",
      agent: "claude",
      activity: "awaiting_input",
      sessionId: "claude-abc",
      transcriptPath: "/Users/lars/.claude/projects/x/claude-abc.jsonl",
      lastNotification: "Done; open the PR?",
      hasUnseen: true,
    });
  });

  test("empty optional columns become null (unbound session)", () => {
    const row: StringRow = { surfaceID: "surf-2", sessionId: "", transcriptPath: "" };
    const session = rowToSession(row);
    expect(session.sessionId).toBeNull();
    expect(session.transcriptPath).toBeNull();
    expect(session.lastNotification).toBeNull();
    expect(session.hasUnseen).toBe(false);
  });

  test("throws loudly on a row missing surfaceID", () => {
    expect(() => rowToSession({ agent: "claude" })).toThrow(/missing surfaceID/);
  });
});

describe("parseSessionsResponse", () => {
  test("maps ok responses to sessions", () => {
    const sessions = parseSessionsResponse({
      ok: true,
      data: [{ surfaceID: "a" }, { surfaceID: "b" }],
    });
    expect(sessions.map((s) => s.surfaceID)).toEqual(["a", "b"]);
  });

  test("throws on ok:false, surfacing the chrome error", () => {
    expect(() => parseSessionsResponse({ ok: false, error: "nope" })).toThrow(/nope/);
  });

  test("throws when data is not an array", () => {
    expect(() => parseSessionsResponse({ ok: true })).toThrow(/missing data array/);
  });
});
