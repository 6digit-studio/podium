import { describe, expect, test } from "bun:test";
import { composeBrief, shouldWakeArbiter, type Card } from "./turn-end-wake";

const card = (name: string, value?: number | string): Card => ({ name, kind: "measured", value });

describe("agent sink brief", () => {
  test("one line per card, signed", () => {
    const brief = composeBrief([card("commit_spike", 3), card("regime-change", "hard-detour")], 0);
    expect(brief).toContain("SIGNALS — 2 card(s) on your agent sink:");
    expect(brief).toContain("⚡ commit_spike = 3 (measured)");
    expect(brief).toContain("⚡ regime-change = hard-detour (measured)");
    expect(brief).toContain("— cordial signals bus (agent sink)");
    expect(brief).not.toContain("dropped under flood");
  });

  test("flood drops are named in the brief, never silent", () => {
    const brief = composeBrief([card("survivor")], 42);
    expect(brief).toContain("+42 older card(s) dropped under flood");
  });

  test("card carries the compact identity tail: zmx lane (primary) + harness session id", () => {
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "3a46f24f-1111-2222-3333-444455556666" }],
      0,
    );
    expect(brief).toContain("· zmx:supa-e0ada9e2");
    expect(brief).toContain("· sid:3a46f24f-1111-2222-3333-444455556666");
  });

  test("a card with no session identity omits the tail entirely (no dangling separators)", () => {
    const brief = composeBrief([card("commit_spike", 3)], 0);
    expect(brief).not.toContain("zmx:");
    expect(brief).not.toContain("sid:");
  });
});

describe("turn-end gate (shouldWakeArbiter)", () => {
  const sess = (sessionId: string, cwd: string, title: string | null = null) => ({ sessionId, cwd, title });
  const now = 1_000_000;

  test("unknown session → no wake (no context to judge)", () => {
    const r = shouldWakeArbiter(undefined, now, "arb-id", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("unknown session");
  });

  test("LOOP GUARD: the arbiter's own claude session id never wakes it", () => {
    const r = shouldWakeArbiter(sess("arb-id", "/Users/x/src/koru"), now, "arb-id", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("loop guard");
  });

  test("a non-arbiter session in a work repo wakes", () => {
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru", "fix parser"), now, "arb-id", new Map());
    expect(r.wake).toBe(true);
  });

  test("backplane (Victoria) repo never wakes", () => {
    const r = shouldWakeArbiter(sess("v", `${process.env.HOME}/src/6digit-victoria`), now, "arb-id", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("backplane");
  });

  test("de-dupes a recent wake for the same session", () => {
    const seen = new Map<string, number>([["worker-1", now]]);
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru"), now + 1000, "arb-id", seen);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("de-duped");
  });
});
