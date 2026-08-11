import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { defaultSessionSources } from "../../src/source/defaults.ts";

// Point the optional sources at paths that don't exist so the always-on set is
// isolated regardless of what's installed on the machine running the tests.
const ABSENT = {
  opencodeDbPath: "/nope/does/not/exist.db",
  piSessionsDir: "/nope/no/pi/here",
  ompSessionsDir: "/nope/no/omp/here",
};

describe("defaultSessionSources", () => {
  test("always mounts Claude Code + Cursor", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor"]);
  });

  test("mounts OpenCode when its DB exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-"));
    const dbPath = join(dir, "opencode.db");
    writeFileSync(dbPath, ""); // existence is all the factory checks
    const mounted = defaultSessionSources({ ...ABSENT, opencodeDbPath: dbPath });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "opencode"]);
    expect(mounted.find((m) => m.harness === "opencode")?.label).toBe("OpenCode");
  });

  test("omits OpenCode when its DB is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "opencode")).toBe(false);
  });

  test("mounts pi when its sessions dir exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-pi-"));
    const mounted = defaultSessionSources({ ...ABSENT, piSessionsDir: dir });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "pi"]);
    expect(mounted.find((m) => m.harness === "pi")?.label).toBe("pi");
  });

  test("omits pi when its sessions dir is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "pi")).toBe(false);
  });

  test("mounts omp when its sessions dir exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-omp-"));
    const mounted = defaultSessionSources({ ...ABSENT, ompSessionsDir: dir });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "omp"]);
    expect(mounted.find((m) => m.harness === "omp")?.label).toBe("OMP");
  });

  test("omits omp when its sessions dir is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "omp")).toBe(false);
  });
});
