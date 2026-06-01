import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { defaultSessionSources } from "../../src/source/defaults.ts";

describe("defaultSessionSources", () => {
  test("always mounts Claude Code + Cursor", () => {
    const mounted = defaultSessionSources({ opencodeDbPath: "/nope/does/not/exist.db" });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor"]);
  });

  test("mounts OpenCode when its DB exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-"));
    const dbPath = join(dir, "opencode.db");
    writeFileSync(dbPath, ""); // existence is all the factory checks
    const mounted = defaultSessionSources({ opencodeDbPath: dbPath });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "opencode"]);
    expect(mounted.find((m) => m.harness === "opencode")?.label).toBe("OpenCode");
  });

  test("omits OpenCode when its DB is absent", () => {
    const mounted = defaultSessionSources({ opencodeDbPath: "/definitely/not/here.db" });
    expect(mounted.some((m) => m.harness === "opencode")).toBe(false);
  });
});
