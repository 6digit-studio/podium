import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLANNED_EXIT_WINDOW_MS, shouldWakeOnDeath } from "./death-wake";
import { lastPlannedExit } from "./planned-exit";

describe("death-wake gate (shouldWakeOnDeath)", () => {
  const now = 1_000_000;

  test("a real silent death wakes the Arbiter", () => {
    const r = shouldWakeOnDeath("worker-1", "arb-id", now, new Map(), null);
    expect(r.wake).toBe(true);
    expect(r.why).toContain("silent death");
  });

  test("LOOP GUARD: the Arbiter's own dead session never self-wakes", () => {
    const r = shouldWakeOnDeath("arb-id", "arb-id", now, new Map(), null);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("own session");
  });

  test("RECYCLE: a planned exit within the window suppresses the wake", () => {
    // recycle stamped the ledger 5s ago, then killed the TUI — this is a baton-pass, not a crash.
    const r = shouldWakeOnDeath("recycler", "arb-id", now, new Map(), now - 5_000);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("planned exit");
  });

  test("RECYCLE: suppresses even at the detector's full heartbeat-gap latency (2026-07-17 leak)", () => {
    // The death-detect fires only after PODIUM_HANG_MS + sweep — a clean recycle's card
    // arrived ~5.5min post-stamp and leaked past the old fixed 120s window. Pin: a stamp
    // as old as hang-threshold + sweep must still read as a recycle.
    const r = shouldWakeOnDeath("recycler", "arb-id", now, new Map(), now - (300_000 + 30_000));
    expect(r.wake).toBe(false);
    expect(r.why).toContain("planned exit");
  });

  test("a STALE planned exit (older than the window) does NOT mask a later real death", () => {
    const r = shouldWakeOnDeath("worker-1", "arb-id", now, new Map(), now - (PLANNED_EXIT_WINDOW_MS + 1));
    expect(r.wake).toBe(true);
  });

  test("de-dupes a recent wake for the same session", () => {
    const seen = new Map<string, number>([["worker-1", now]]);
    const r = shouldWakeOnDeath("worker-1", "arb-id", now + 1_000, seen, null);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("de-duped");
  });
});

describe("planned-exit ledger reader (lastPlannedExit)", () => {
  test("returns the most recent ts for a session; ignores other sessions and junk lines", () => {
    const p = join(tmpdir(), "podium-planned-exits-reader.test.jsonl");
    writeFileSync(
      p,
      `{"sessionId":"s1","ts":100}\n` +
        `garbage not json\n` +
        `{"sessionId":"s2","ts":200}\n` +
        `{"sessionId":"s1","ts":300}\n`,
    );
    try {
      expect(lastPlannedExit("s1", p)).toBe(300);
      expect(lastPlannedExit("s2", p)).toBe(200);
      expect(lastPlannedExit("never-exited", p)).toBeNull();
    } finally {
      rmSync(p, { force: true });
    }
  });

  test("a missing ledger yields null (nothing was ever a planned exit)", () => {
    expect(lastPlannedExit("x", join(tmpdir(), "podium-planned-exits-does-not-exist.jsonl"))).toBeNull();
  });

  test("end-to-end: a ledgered recycle within the window is suppressed via the reader", () => {
    const p = join(tmpdir(), "podium-planned-exits-e2e.test.jsonl");
    const now = 5_000_000;
    writeFileSync(p, `{"sessionId":"recycler","ts":${now - 3_000}}\n`);
    try {
      const stamped = lastPlannedExit("recycler", p);
      expect(shouldWakeOnDeath("recycler", "arb-id", now, new Map(), stamped).wake).toBe(false);
      // A different session that never stamped this ledger still wakes.
      const notStamped = lastPlannedExit("crasher", p);
      expect(shouldWakeOnDeath("crasher", "arb-id", now, new Map(), notStamped).wake).toBe(true);
    } finally {
      rmSync(p, { force: true });
    }
  });
});
