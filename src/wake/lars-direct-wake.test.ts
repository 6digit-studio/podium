import { describe, expect, test } from "bun:test";
import { composePromptBrief, isLarsDirect, shouldSurfacePrompt, type PromptCard, type PromptEvent } from "./lars-direct-wake";

const event = (overrides: Partial<PromptEvent> = {}): PromptEvent => ({
  sessionId: "worker-1",
  prompt: "please fix the parser first",
  ts: 1000,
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

describe("shouldSurfacePrompt — gate", () => {
  const session = { sessionId: "worker-1", cwd: "/Users/larsde/src/koru", title: "koru", zmxSession: "supa-worker" };

  test("surfaces an unmarked worker prompt", () => {
    const { surface, why } = shouldSurfacePrompt(event(), session, "arbiter-claude-id", "supa-arbiter");
    expect(surface).toBe(true);
    expect(why).toContain("Lars direct");
  });

  test("skips marked prompts", () => {
    expect(shouldSurfacePrompt(event({ prompt: "📨 routed" }), session, null, null).surface).toBe(false);
    expect(shouldSurfacePrompt(event({ prompt: "🎙 voice" }), session, null, null).surface).toBe(false);
  });

  test("loop guard: never surfaces Lars talking to the ARBITER itself (claude id)", () => {
    const { surface, why } = shouldSurfacePrompt(event({ sessionId: "arbiter-claude-id" }), undefined, "arbiter-claude-id", null);
    expect(surface).toBe(false);
    expect(why).toContain("loop guard");
  });

  test("loop guard: matches the arbiter's zmx lane too (harness-agnostic — event lane OR record lane)", () => {
    expect(shouldSurfacePrompt(event({ zmxSession: "supa-arbiter" }), undefined, null, "supa-arbiter").surface).toBe(false);
    const arbiterRecord = { ...session, zmxSession: "supa-arbiter" };
    expect(shouldSurfacePrompt(event(), arbiterRecord, null, "supa-arbiter").surface).toBe(false);
  });

  test("backplane repo never surfaces (same lens as the turn-end gate)", () => {
    const victoria = event({ cwd: `${process.env.HOME}/src/6digit-victoria/notes` });
    expect(shouldSurfacePrompt(victoria, undefined, null, null).surface).toBe(false);
  });

  test("an UNKNOWN session still surfaces — the hook carries cwd in-band", () => {
    const { surface } = shouldSurfacePrompt(event(), undefined, "arbiter-claude-id", "supa-arbiter");
    expect(surface).toBe(true);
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
    const brief = composePromptBrief([card({ prompt: msg })], 0);
    expect(brief).toContain("SIGNALS — 1 card(s) on your agent sink (Lars direct steers):");
    expect(brief).toContain("⚡ lars-direct = koru (measured)");
    expect(brief).toContain("Lars → koru (/Users/larsde/src/koru)");
    expect(brief).toContain("· zmx:supa-worker");
    expect(brief).toContain("· sid:3a46f24f-1111-2222-3333-444455556666");
    expect(brief).toContain("↳ Lars said ⤵");
    expect(brief).toContain(msg); // verbatim, no truncation, no de-watering
    expect(brief).toContain("— cordial signals bus (agent sink)");
  });

  test("flood drops are named in the brief, never silent", () => {
    const brief = composePromptBrief([card()], 7);
    expect(brief).toContain("+7 older card(s) dropped under flood");
  });
});
