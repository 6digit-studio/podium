import { describe, expect, test } from "bun:test";
import { AuthoritativeStatusSource } from "../../src/source/authoritative-status.ts";
import type { SessionRecord, SessionSource, SourceEvent } from "../../src/source/types.ts";

// A minimal inner source: fixed snapshot, no live events.
function fakeInner(records: SessionRecord[]): SessionSource {
  return {
    start: async () => {},
    stop: () => {},
    snapshot: () => records,
    subscribe: () => () => {},
  };
}

function rec(sessionId: string, over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    harness: "claude-code", sessionId, agentId: null, parentSessionId: null,
    cwd: "/x", gitBranch: null, title: null, status: "working", working: true,
    lastActivity: 0, lastPromptAt: 0, lastText: null, lastPrompt: null,
    pendingTool: null, latestTool: null, toolCallCount: 0, isSidechain: false,
    turnCount: 0, transcriptPath: null, ...over,
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("AuthoritativeStatusSource — death detection", () => {
  test("a beating session that goes silent (no stop) → emits a dead transition", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "s1", event: "beat", ts: Date.now() });
    await sleep(80); // past hangMs; the sweep should fire

    const dead = events.filter((e) => e.kind === "transition" && e.transition.event === "dead");
    expect(dead.length).toBe(1);
    expect((dead[0] as { transition: { sessionId: string } }).transition.sessionId).toBe("s1");
    // Idempotent — doesn't re-emit for the same death.
    await sleep(40);
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(1);
    src.stop();
  });

  test("a clean stop AFTER the last beat → never declared dead", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    const t = Date.now();
    src.record({ sessionId: "s2", event: "beat", ts: t });
    src.record({ sessionId: "s2", event: "stop", ts: t + 1 }); // ended cleanly
    await sleep(80);

    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(0);
    src.stop();
  });

  test("a fresh beat resurrects — a later beat clears the dead flag and re-arms", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "s3", event: "beat", ts: Date.now() });
    await sleep(60);
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(1);

    src.record({ sessionId: "s3", event: "beat", ts: Date.now() }); // resurrected
    await sleep(60); // silent again → dead a second time
    expect(events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length).toBe(2);
    src.stop();
  });

  // 2026-08-12 — the FOURTH false "SESSION DIED" of the day. A session doing long
  // generative work (a survey sub-agent, a design thread mid-think) can sit beat-less
  // and tool-less past hangMs while genuinely alive: it neither fires a tool-start
  // (no tool in flight) nor a beat (no tool finished) for minutes at a time. The old
  // detector declared "dead" on the FIRST sweep past hangMs; the session then resumed
  // and kept working, so four false death-wakes hit the Arbiter. Fix: a session must
  // be observed quiet past hangMs across `deathConfirm` CONSECUTIVE sweeps before it
  // is declared dead, and any beat/tool-start/stop resets the count. A real crash
  // never beats again, so confirmation only delays genuine detection by
  // deathCheckMs * (confirm-1). This test pins the recover-before-confirm class:
  // a stall that crosses hangMs, then a fresh beat, must produce NO death.
  test("regression — stall past hangMs, then recover with a fresh beat (before confirm): NO death", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), {
      hangMs: 30,
      deathCheckMs: 20,
      deathConfirm: 5, // wide confirm so the stall never reaches threshold before recovery
    });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "recover", event: "beat", ts: Date.now() }); // arms, starts hang window
    await sleep(100); // past hangMs, several sweeps accumulate suspects but < confirm
    expect(deadCount(events)).toBe(0); // NOT dead yet — waiting on confirmation

    src.record({ sessionId: "recover", event: "beat", ts: Date.now() }); // recovers — resets suspects
    await sleep(60); // now silent again, but the fresh beat restarted everything
    expect(deadCount(events)).toBe(0);
    src.stop();
  });

  // Same class, opposite tail: a stall that does NOT recover — stays quiet past hangMs
  // across the full confirm window — must STILL be declared dead. Proves the debounce
  // only delays genuine crash detection, never suppresses it.
  test("regression — sustained silence past hangMs AND confirm: death still fires (real hang preserved)", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), {
      hangMs: 30,
      deathCheckMs: 20,
      deathConfirm: 3,
    });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "sustained", event: "beat", ts: Date.now() });
    await sleep(150); // past hangMs and past 3 consecutive confirm sweeps

    expect(deadCount(events)).toBe(1);
    src.stop();
  });


  // The three gate cases from the 2026-07-11 false-positive fix, stated exactly as
  // the incident named them: beat/stop is a per-session ARM/DISARM state machine.
  function deadCount(events: SourceEvent[]): number {
    return events.filter((e) => e.kind === "transition" && e.transition.event === "dead").length;
  }

  test("gate case 1 — beat, then stop, then silence past threshold: NO death alert", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    const t = Date.now();
    src.record({ sessionId: "gate1", event: "beat", ts: t });
    src.record({ sessionId: "gate1", event: "stop", ts: t + 1 });
    await sleep(80); // well past hangMs

    expect(deadCount(events)).toBe(0);
    src.stop();
  });

  test("gate case 2 — beat, then silence past threshold with NO stop: death alert STILL fires (real crash/hang preserved)", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    src.record({ sessionId: "gate2", event: "beat", ts: Date.now() });
    await sleep(80);

    expect(deadCount(events)).toBe(1);
    src.stop();
  });

  test("gate case 3 — beat, stop, beat (new turn), then silence with no stop: death alert fires (re-arm)", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    const t = Date.now();
    src.record({ sessionId: "gate3", event: "beat", ts: t });
    src.record({ sessionId: "gate3", event: "stop", ts: t + 1 });
    await sleep(15); // well under hangMs — no death yet
    expect(deadCount(events)).toBe(0);

    src.record({ sessionId: "gate3", event: "beat", ts: Date.now() }); // new turn re-arms
    await sleep(80); // this turn goes silent with no stop
    expect(deadCount(events)).toBe(1);
    src.stop();
  });

  // The exact bug found live 2026-07-11 (session 75F2029A-B335-484E-92FE-BE5E18D8A0E3):
  // hooks stamp `ts` inside their own short-lived subprocess at POST time, not at the
  // real tool/turn-completion moment. Under concurrent load a `beat`'s subprocess can be
  // scheduled late enough that its `ts` NUMERICALLY EXCEEDS a `stop` recorded afterward,
  // even though the stop was the last thing actually processed. The old `stop >= beatTs`
  // comparison trusted that client clock and false-positived; arm/disarm must be by
  // processing order instead, so a stop disarms even when its `ts` is smaller than the
  // beat that (in real server processing order) preceded it.
  test("regression — a stop whose ts is SMALLER than the prior beat's ts (subprocess-jitter) still disarms", async () => {
    const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
    const events: SourceEvent[] = [];
    src.subscribe((e) => events.push(e));
    await src.start();

    const t = Date.now();
    // Processed in this order — beat, then stop — but the stop's OWN ts is smaller,
    // exactly the subprocess-jitter shape from the live incident (a delayed hook
    // subprocess samples a later wall-clock ts than one that runs promptly afterward).
    src.record({ sessionId: "jitter", event: "beat", ts: t });
    src.record({ sessionId: "jitter", event: "stop", ts: t - 500 });
    await sleep(80); // past hangMs relative to the beat's ts

    expect(deadCount(events)).toBe(0);
    src.stop();
  });

  // 2026-07-11 — a second death-wake false-positive class: a session waiting on a
  // long subprocess (e.g. an 8-minute no-cache regression suite) makes NO
  // PostToolUse beats until the tool finishes, so the beat-silence window alone
  // false-positives "died mid-turn" while it's genuinely alive and working. Fixed
  // by tracking tool-in-flight via a PreToolUse "tool-start" signal, independent of
  // (and layered on top of) the existing armed/disarmed state machine.
  describe("tool-in-flight suppression", () => {
    test("beat, then tool-start, then silence past threshold: NO death (tool in-flight = alive)", async () => {
      const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
      const events: SourceEvent[] = [];
      src.subscribe((e) => events.push(e));
      await src.start();

      const t = Date.now();
      src.record({ sessionId: "tif1", event: "beat", ts: t }); // arms + starts the hang window
      src.record({ sessionId: "tif1", event: "tool-start", ts: t + 1 }); // long tool begins
      await sleep(80); // well past hangMs — a long tool call is still running

      expect(deadCount(events)).toBe(0);
      src.stop();
    });

    test("beat, tool-start, beat (tool done), then silence past threshold: death fires (genuinely silent now)", async () => {
      const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
      const events: SourceEvent[] = [];
      src.subscribe((e) => events.push(e));
      await src.start();

      const t = Date.now();
      src.record({ sessionId: "tif2", event: "beat", ts: t });
      src.record({ sessionId: "tif2", event: "tool-start", ts: t + 1 });
      src.record({ sessionId: "tif2", event: "beat", ts: t + 2 }); // tool finished — in-flight cleared
      await sleep(80); // now genuinely silent

      expect(deadCount(events)).toBe(1);
      src.stop();
    });

    test("beat, then silence with no tool-start and no stop: death fires (real hang between tools)", async () => {
      const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
      const events: SourceEvent[] = [];
      src.subscribe((e) => events.push(e));
      await src.start();

      src.record({ sessionId: "tif3", event: "beat", ts: Date.now() });
      await sleep(80); // no tool-start ever arrived — this is the pre-existing hang case

      expect(deadCount(events)).toBe(1);
      src.stop();
    });

    test("stop, then silence: NO death (disarmed — existing behavior, unaffected by tool tracking)", async () => {
      const src = new AuthoritativeStatusSource(fakeInner([]), { hangMs: 30, deathCheckMs: 10 });
      const events: SourceEvent[] = [];
      src.subscribe((e) => events.push(e));
      await src.start();

      const t = Date.now();
      src.record({ sessionId: "tif4", event: "beat", ts: t });
      src.record({ sessionId: "tif4", event: "tool-start", ts: t + 1 });
      src.record({ sessionId: "tif4", event: "stop", ts: t + 2 }); // turn ended cleanly
      await sleep(80);

      expect(deadCount(events)).toBe(0);
      src.stop();
    });
  });
});
