import { describe, expect, test } from "bun:test";
import {
  composePromptBrief,
  isHarnessInjected,
  isLarsDirect,
  isPromptReplay,
  shouldSurfacePrompt,
  type PromptCard,
  type PromptEvent,
} from "./lars-direct-wake";

const event = (overrides: Partial<PromptEvent> = {}): PromptEvent => ({
  sessionId: "worker-1",
  prompt: "please fix the parser first",
  ts: 1000,
  // The 2026-08-11 contract: a prompt may only be called Lars's with an ATTESTED
  // human source — hooks now POST it; tests default to the attested interactive case.
  source: "human",
  cwd: "/Users/larsde/src/koru",
  ...overrides,
});

describe("the provenance filter — the whole trick", () => {
  test("an UNMARKED prompt is Lars talking to the worker directly", () => {
    expect(isLarsDirect("please fix the parser first")).toBe(true);
    expect(isLarsDirect("  leading whitespace still counts")).toBe(true);
  });

  test("a 📨 (fleet-routed) or 🎙 (voice) prompt is NOT Lars-direct", () => {
    expect(isLarsDirect("📨 SIGNALS — 2 card(s) on your agent sink")).toBe(false);
    expect(isLarsDirect("🎙 spoken instruction")).toBe(false);
    expect(isLarsDirect("  📨 marker after whitespace")).toBe(false);
  });

  test("a marker mid-prompt does not disqualify — only a LEADING sentinel is provenance", () => {
    expect(isLarsDirect("tell the worker to send 📨 style cues")).toBe(true);
  });
});

describe("the genuineness filter — harness-injected user turns are nobody talking", () => {
  // The exact shape that mis-surfaced as "Lars said" three times (2026-07-15/16):
  // a background-task completion fires UserPromptSubmit like a human prompt would.
  const taskNotification =
    "<task-notification>\n<task-id>b17h38vdx</task-id>\n<tool-use-id>toolu_01JWZ</tool-use-id>\n" +
    "<output-file>/tmp/tasks/b17h38vdx.output</output-file>\n<status>completed</status>\n" +
    "<summary>Background command finished</summary>\n</task-notification>";

  test("a <task-notification> is harness-injected, never Lars", () => {
    expect(isHarnessInjected(taskNotification)).toBe(true);
  });

  test("other machine shapes are too: system-reminder, local-command output, tool results", () => {
    expect(isHarnessInjected("<system-reminder>context low</system-reminder>")).toBe(true);
    expect(isHarnessInjected("<local-command-stdout>ok</local-command-stdout>")).toBe(true);
    expect(isHarnessInjected("<local-command-stderr>boom</local-command-stderr>")).toBe(true);
    expect(isHarnessInjected("<command-name>/foo</command-name>")).toBe(true);
    expect(isHarnessInjected("<tool_result>…</tool_result>")).toBe(true);
    expect(isHarnessInjected("  <task-notification>leading whitespace</task-notification>")).toBe(true);
  });

  test("a REAL prompt is not — even one that starts with pasted XML/HTML", () => {
    expect(isHarnessInjected("please fix the parser first")).toBe(false);
    expect(isHarnessInjected("<div> renders wrong on the wall, look at this markup")).toBe(false);
    expect(isHarnessInjected("look at this <task-notification> we mis-surfaced")).toBe(false); // mid-prompt mention
  });

  test("the gate skips a harness-injected turn even though the hook attested a human submit", () => {
    const session = { sessionId: "worker-1", cwd: "/Users/larsde/src/koru", title: "koru", zmxSession: "supa-worker" };
    const { surface, why } = shouldSurfacePrompt(event({ prompt: taskNotification, source: "human" }), session, null);
    expect(surface).toBe(false);
    expect(why).toContain("harness-injected");
  });
});

describe("shouldSurfacePrompt — gate", () => {
  const session = { sessionId: "worker-1", cwd: "/Users/larsde/src/koru", title: "koru", zmxSession: "supa-worker" };

  test("surfaces an attested-human unmarked worker prompt", () => {
    const { surface, why } = shouldSurfacePrompt(event(), session, "arbiter-claude-id");
    expect(surface).toBe(true);
    expect(why).toContain("Lars direct");
  });

  test("skips marked prompts", () => {
    expect(shouldSurfacePrompt(event({ prompt: "📨 routed" }), session, null).surface).toBe(false);
    expect(shouldSurfacePrompt(event({ prompt: "🎙 voice" }), session, null).surface).toBe(false);
  });

  test("loop guard: never surfaces Lars talking to the ARBITER itself (claude id)", () => {
    const { surface, why } = shouldSurfacePrompt(event({ sessionId: "arbiter-claude-id" }), undefined, "arbiter-claude-id");
    expect(surface).toBe(false);
    expect(why).toContain("loop guard");
  });

  // The zmx-LANE arm that used to sit beside the id guard died with zmx on 2026-08-08
  // (mark-self writes no lane, so it could never match). It was ALSO the only thing
  // covering this organ's real defect: the caller read `marker.claudeSessionId` directly,
  // which is null under a pi or OMP seat, so the id guard was a no-op for those harnesses
  // and the lane arm was silently carrying the loop protection. The caller now resolves
  // the seat through persona-send, which returns whichever *SessionId the ACTIVE harness
  // stamped — so the ONE remaining guard holds for all of them.
  test("loop guard holds whatever harness the seat runs under — it is one id, resolved by the seam", () => {
    for (const seatId of ["arbiter-claude-uuid", "019fc26d-e7ef-7000-9349-8cc54080e7bd", "pi-seat-id"]) {
      const r = shouldSurfacePrompt(event({ sessionId: seatId }), undefined, seatId);
      expect(r.surface).toBe(false);
      expect(r.why).toContain("loop guard");
    }
  });

  // Same 2026-08-03 correction as the turn-end gate: backplane is WHO, not WHERE. Lars
  // steering a worker inside Victoria's repo is Lars steering a worker — the old cwd lens
  // dropped exactly that (37efb67a, "profile picture generation … fucking fallbacks").
  test("the BACKPLANE AGENT's own session never surfaces (identity, not cwd)", () => {
    const victoria = event({ sessionId: "cordial-victoria-2026-08-03T05-38-03-699Z" });
    const r = shouldSurfacePrompt(victoria, undefined, null);
    expect(r.surface).toBe(false);
    expect(r.why).toContain("backplane agent");
  });

  test("REGRESSION: Lars steering a WORKER inside the backplane repo DOES surface", () => {
    const worker = event({ sessionId: "37efb67a-c15d-4d77-9e8d-8b7d3bfbe4a5", cwd: `${process.env.HOME}/src/6digit-victoria` });
    expect(shouldSurfacePrompt(worker, undefined, null).surface).toBe(true);
  });

  test("an UNKNOWN session still surfaces — the hook carries cwd in-band", () => {
    const { surface } = shouldSurfacePrompt(event(), undefined, "arbiter-claude-id");
    expect(surface).toBe(true);
  });
});

describe("the attribution gate — WHO typed is the evidence (2026-08-11)", () => {
  const session = { sessionId: "worker-1", cwd: "/Users/larsde/src/koru", title: "koru", zmxSession: "supa-worker" };

  test("THE DEFECT: a programmatic paste NEVER surfaces as Lars — even unmarked", () => {
    // The bettermaker loop: `herdr agent prompt` typed /bettermaker into a fresh pane;
    // the monitor surfaced it as "⚡ lars-direct … — Lars → session", and two sessions
    // ran real uncommissioned work under a false 'Lars said' label.
    const { surface, why } = shouldSurfacePrompt(event({ prompt: "/bettermaker", source: "programmatic" }), session, null);
    expect(surface).toBe(false);
    expect(why).toContain("programmatic");
  });

  test("a programmatic paste stays silent even when it carries a Lars-style marker", () => {
    // Attribution beats the marker filter: this was NOT typed by a human, so no reading
    // of its text may turn it into Lars's voice.
    expect(shouldSurfacePrompt(event({ source: "programmatic" }), session, null).surface).toBe(false);
    expect(shouldSurfacePrompt(event({ prompt: "📨 routed", source: "programmatic" }), session, null).surface).toBe(false);
    expect(shouldSurfacePrompt(event({ prompt: "🎙 voice", source: "programmatic" }), session, null).surface).toBe(false);
  });

  test("an UNATTESTED prompt never surfaces — no evidence of who typed is not Lars", () => {
    // The old law ("unmarked ⇒ Lars") with no source field is exactly the defect. A
    // hook that could not certify who submitted must not assert his voice either.
    const { surface, why } = shouldSurfacePrompt(event({ source: undefined }), session, null);
    expect(surface).toBe(false);
    expect(why).toContain("unattested");
  });

  test("an attested-human, marked prompt is still fleet-routed, not Lars", () => {
    // A fleet-routed cue pasted by hand carries its sentinel: the marker is the address.
    expect(shouldSurfacePrompt(event({ prompt: "📨 routed", source: "human" }), session, null).surface).toBe(false);
    expect(shouldSurfacePrompt(event({ prompt: "🎙 voice", source: "human" }), session, null).surface).toBe(false);
  });

  test("an attested-human unmarked prompt surfaces (the whole point of the lane)", () => {
    expect(shouldSurfacePrompt(event({ source: "human" }), session, null).surface).toBe(true);
  });

  test("the loop and backplane guards still hold under the new contract", () => {
    expect(shouldSurfacePrompt(event({ sessionId: "arbiter-claude-id", source: "human" }), undefined, "arbiter-claude-id").surface).toBe(false);
    expect(shouldSurfacePrompt(event({ sessionId: "cordial-victoria-2026-08-03T05-38-03-699Z", source: "human" }), undefined, null).surface).toBe(false);
  });
});

describe("the replay guard — an identical re-submission is a machine re-fire, not a second steer", () => {
  const recent = new Map<string, { text: string; ts: number }>();

  test("a fresh steer is recorded and not a replay", () => {
    expect(isPromptReplay(recent, event({ prompt: "fix the parser", ts: 1000 }), 1000)).toBe(false);
  });

  test("the same prompt to the same session inside the window IS a replay", () => {
    expect(isPromptReplay(recent, event({ prompt: "fix the parser", ts: 5000 }), 5000)).toBe(true);
  });

  test("a DIFFERENT prompt is not a replay", () => {
    expect(isPromptReplay(recent, event({ prompt: "now fix the tests", ts: 6000 }), 6000)).toBe(false);
  });

  test("an identical prompt to a DIFFERENT session is not a replay", () => {
    expect(isPromptReplay(recent, event({ sessionId: "worker-2", prompt: "fix the parser", ts: 6001 }), 6001)).toBe(false);
  });

  test("the window expires — the same prompt later is a NEW steer", () => {
    expect(isPromptReplay(recent, event({ prompt: "fix the parser", ts: 1000 + 31_000 }), 1000 + 31_000)).toBe(false);
  });
});

describe("prompt brief — Lars's words ride verbatim", () => {
  const card = (overrides: Partial<PromptCard> = {}): PromptCard => ({
    label: "koru",
    repo: "koru",
    cwd: "/Users/larsde/src/koru",
    prompt: "I think we can publish it",
    harnessSessionId: "3a46f24f-1111-2222-3333-444455556666",
    zmxSession: "supa-worker",
    ts: 1000,
    ...overrides,
  });

  test("header carries identity; the prompt is delivered verbatim, in full, multi-line", () => {
    const msg = "two things:\n1. publish the post\n2. don't touch the parser yet";
    const brief = composePromptBrief([card({ prompt: msg })], null);
    expect(brief).toContain("SIGNALS — 1 card(s) on your agent sink (Lars direct steers):");
    expect(brief).toContain("⚡ lars-direct = koru (measured)");
    expect(brief).toContain("Lars → koru (/Users/larsde/src/koru)");
    expect(brief).toContain("· zmx:supa-worker");
    expect(brief).toContain("· sid:3a46f24f-1111-2222-3333-444455556666");
    expect(brief).toContain("↳ Lars said — TO THAT SESSION, not to you (awareness only) ⤵");
    expect(brief).toContain(msg); // verbatim, no truncation, no de-watering
    expect(brief).toContain("— cordial signals bus (agent sink)");
  });

  test("what the horizon deleted is named in ONE line, never as cards", () => {
    const brief = composePromptBrief([card()], "(7 card(s) held while the seat was empty, oldest 9h ago — deleted, not archived. The durable record is git, prose and Podium.)");
    expect(brief).toContain("7 card(s) held while the seat was empty, oldest 9h ago");
  });

  test("a seat-claim brief is ZERO steers and the one line — a stale steer is awareness-only anyway", () => {
    const brief = composePromptBrief([], "(412 card(s) held while the seat was empty, oldest 23d ago — deleted, not archived. The durable record is git, prose and Podium.)");
    expect(brief).toContain("SIGNALS — 0 card(s) on your agent sink (Lars direct steers):");
    expect(brief).not.toContain("⚡");
    expect(brief.split("\n")).toHaveLength(3);
  });
});
