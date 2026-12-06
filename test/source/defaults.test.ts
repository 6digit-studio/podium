import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";
import { defaultSessionSources } from "../../src/source/defaults.ts";

// Point the optional sources at paths that don't exist so the always-on set is
// isolated regardless of what's installed on the machine running the tests.
const ABSENT = {
  opencodeDbPath: "/nope/does/not/exist.db",
  devinDbPath: "/nope/does/not/exist-devin.db",
  piSessionsDir: "/nope/no/pi/here",
  ompSessionsDir: "/nope/no/omp/here",
  deepseekSessionsDir: "/nope/no/dsh/here",
  herdrEventsPath: "/nope/no/herdr/events.jsonl",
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

  test("mounts Devin when its DB exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-devin-"));
    const dbPath = join(dir, "sessions.db");
    writeFileSync(dbPath, ""); // existence is all the factory checks
    const mounted = defaultSessionSources({ ...ABSENT, devinDbPath: dbPath });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "devin"]);
    expect(mounted.find((m) => m.harness === "devin")?.label).toBe("Devin");
  });

  test("omits Devin when its DB is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "devin")).toBe(false);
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

  test("mounts DeepSeek when its sessions dir exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-dsh-"));
    const mounted = defaultSessionSources({ ...ABSENT, deepseekSessionsDir: dir });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "deepseek"]);
    expect(mounted.find((m) => m.harness === "deepseek")?.label).toBe("DeepSeek");
  });

  test("omits DeepSeek when its sessions dir is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "deepseek")).toBe(false);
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

  test("mounts Herdr when its events file exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "podium-defaults-herdr-"));
    const eventsPath = join(dir, "events.jsonl");
    writeFileSync(eventsPath, ""); // existence is all the factory checks
    const mounted = defaultSessionSources({ ...ABSENT, herdrEventsPath: eventsPath });
    expect(mounted.map((m) => m.harness)).toEqual(["claude-code", "cursor", "herdr"]);
    expect(mounted.find((m) => m.harness === "herdr")?.label).toBe("Herdr");
  });

  test("omits Herdr when its events file is absent", () => {
    const mounted = defaultSessionSources(ABSENT);
    expect(mounted.some((m) => m.harness === "herdr")).toBe(false);
  });
});
