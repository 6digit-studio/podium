import { afterEach, describe, expect, test } from "bun:test";
import { trimTailForBrief, composeBrief, extractLastAssistantFromProseText, isQuietCandidate, isTurnEnd, shouldWakeArbiter, type Card } from "./turn-end-wake";

const card = (name: string, value?: number | string): Card => ({ name, kind: "measured", value });

describe("agent sink brief", () => {
  test("one line per card, signed", () => {
    const brief = composeBrief([card("commit_spike", 3), card("regime-change", "hard-detour")], null);
    expect(brief).toContain("SIGNALS — 2 card(s) on your agent sink:");
    expect(brief).toContain("⚡ commit_spike = 3 (measured)");
    expect(brief).toContain("⚡ regime-change = hard-detour (measured)");
    expect(brief).toContain("— cordial signals bus (agent sink)");
    expect(brief).not.toContain("held while the seat was empty");
  });

  test("what the horizon deleted is named in ONE line, never as cards", () => {
    const brief = composeBrief([card("survivor")], "(4076 card(s) held while the seat was empty, oldest 23d ago — deleted, not archived. The durable record is git, prose and Podium.)");
    expect(brief).toContain("4076 card(s) held while the seat was empty, oldest 23d ago");
    expect(brief).toContain("⚡ survivor");
  });

  test("a seat-claim brief can be ZERO cards and the one line — that is the whole point", () => {
    const brief = composeBrief([], "(4076 card(s) held while the seat was empty, oldest 23d ago — deleted, not archived. The durable record is git, prose and Podium.)");
    expect(brief).toContain("SIGNALS — 0 card(s) on your agent sink:");
    expect(brief).toContain("4076 card(s) held while the seat was empty");
    expect(brief).not.toContain("⚡");
    // One line of body. A brief that reported the cards would run to hundreds.
    expect(brief.split("\n")).toHaveLength(3);
  });

  test("card carries the compact identity tail: zmx lane (primary) + harness session id", () => {
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "3a46f24f-1111-2222-3333-444455556666" }],
      null,
    );
    expect(brief).toContain("· zmx:supa-e0ada9e2");
    expect(brief).toContain("· sid:3a46f24f-1111-2222-3333-444455556666");
  });

  test("a card with no session identity omits the tail entirely (no dangling separators)", () => {
    const brief = composeBrief([card("commit_spike", 3)], null);
    expect(brief).not.toContain("zmx:");
    expect(brief).not.toContain("sid:");
  });
});

describe("enriched card — last assistant message rides below the header", () => {
  test("with-tail: the RAW last message surfaces IN FULL in the delivered brief", () => {
    const msg = "All five war-room branches are clean, each exactly +1/-0.\n\nQuestion: should I merge them now, or wait for review?";
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "abc", lastMessage: msg }],
      null,
    );
    // Header still present…
    expect(brief).toContain("⚡ session-turn-end = koru (measured)");
    expect(brief).toContain("· zmx:supa-e0ada9e2");
    // …and the last message is delivered verbatim, in full (multi-line, no truncation),
    // labelled as the worker's own words.
    expect(brief).toContain("↳ last message (verbatim) ⤵");
    expect(brief).toContain(msg);
    expect(brief).toContain("should I merge them now, or wait for review?");
    expect(brief).not.toContain("trimmed");
  });

  test("fallback-no-tail: a card without lastMessage renders cleanly, no marker", () => {
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "abc" }],
      null,
    );
    expect(brief).toContain("⚡ session-turn-end = koru (measured)");
    expect(brief).not.toContain("↳ last message");
  });

  test("a TRIMMED tail says it is trimmed, names the cut, and points at the full tail", () => {
    // The Arbiter quotes these tails to Lars. A trimmed tail read as complete is a misquote
    // two hops later — so the label and the cut count are load-bearing, not decoration.
    const brief = composeBrief(
      [
        {
          name: "session-turn-end",
          kind: "measured",
          value: "koru",
          harnessSessionId: "3a46f24f-1111-2222-3333-444455556666",
          lastMessage: "So: land it or hold?",
          lastMessageTrimmed: true,
          lastMessageCutChars: 14231,
        },
      ],
      null,
    );
    expect(brief).toContain("(verbatim, trimmed — 14231 chars cut");
    expect(brief).toContain("full tail: prose session 3a46f24f-1111-2222-3333-444455556666");
    expect(brief).toContain("So: land it or hold?"); // still his words
  });

  test("a short worker message reaches the brief as his exact word, unmarked", () => {
    // The regression that started this: a literal PONG must arrive as PONG.
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", harnessSessionId: "abc", lastMessage: "PONG" }],
      null,
    );
    expect(brief).toContain("↳ last message (verbatim) ⤵\nPONG");
    expect(brief).not.toContain("keepalive");
    expect(brief).not.toContain("trimmed");
  });
});

describe("extractLastAssistantFromProseText", () => {
  const proseText = (role: string, content: string) =>
    `=== Claude Code session abc (13s ago, last message 2026-07-12T13:19:27.343Z) ===\n` +
    `# full id:  abc-full\n# path:     /x/abc.jsonl\n# entry:    cli\n# messages: 1 of 10 (tail 1)\n\n` +
    `[2026-07-12T13:19:27.343Z] ${role}:\n${content}\n`;

  test("pulls the raw assistant content out of prose's --turns 1 --json text", () => {
    const out = extractLastAssistantFromProseText(proseText("ASSISTANT", "Done — committed and pushed.\nReady for the next slice."));
    expect(out).toBe("Done — committed and pushed.\nReady for the next slice.");
  });

  test("returns null when the last message was NOT the assistant (no tail)", () => {
    expect(extractLastAssistantFromProseText(proseText("USER", "please fix the parser"))).toBeNull();
  });

  test("returns null on empty/malformed text (graceful fallback, never a throw)", () => {
    expect(extractLastAssistantFromProseText("")).toBeNull();
    expect(extractLastAssistantFromProseText("garbage with no message block")).toBeNull();
  });
});

describe("trimTailForBrief — the feed carries the worker's words, whole or trimmed, never a summary", () => {
  const savedEnv: Record<string, string | undefined> = {
    SIGNAL_VERBATIM_MAX_CHARS: process.env.SIGNAL_VERBATIM_MAX_CHARS,
    SIGNAL_TAIL_TRIM_MAX_CHARS: process.env.SIGNAL_TAIL_TRIM_MAX_CHARS,
    SIGNAL_TAIL_MAX_PARAGRAPHS: process.env.SIGNAL_TAIL_MAX_PARAGRAPHS,
  };
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const para = (tag: string, n: number) => `${tag}: ` + "x".repeat(n);

  test("VERBATIM below the threshold: a short message rides exactly as written", () => {
    const out = trimTailForBrief("PONG");
    expect(out.text).toBe("PONG"); // his exact word, not a description of it
    expect(out.trimmed).toBe(false);
    expect(out.cutChars).toBe(0);
  });

  test("VERBATIM at the boundary: exactly-at-limit is not trimmed", () => {
    process.env.SIGNAL_VERBATIM_MAX_CHARS = "20";
    const exactly20 = "12345678901234567890";
    const out = trimTailForBrief(exactly20);
    expect(out.text).toBe(exactly20);
    expect(out.trimmed).toBe(false);
  });

  test("ABOVE the threshold: keeps the LAST paragraphs, cut at a paragraph boundary", () => {
    // Six paragraphs; the trim keeps the tail end, because a worker's verdict and final ask
    // live at the BOTTOM of the message — that is what a supervisor triages on.
    const paras = [para("one", 300), para("two", 300), para("three", 300), para("four", 200), para("five", 200), "So: land it or hold?"];
    const raw = paras.join("\n\n");
    const out = trimTailForBrief(raw);
    expect(out.trimmed).toBe(true);
    expect(out.text.endsWith("So: land it or hold?")).toBe(true); // the final ask survives
    expect(out.text).not.toContain("one:"); // the head is gone
    expect(raw).toContain(out.text); // …and what remains is a LITERAL substring of his words
    expect(out.text.length).toBeLessThanOrEqual(1200);
  });

  test("the trim respects the cap and the paragraph limit", () => {
    const raw = Array.from({ length: 12 }, (_, i) => para(`p${i}`, 250)).join("\n\n");
    const out = trimTailForBrief(raw);
    expect(out.text.length).toBeLessThanOrEqual(1200);
    expect(out.text.split(/\n\s*\n/).length).toBeLessThanOrEqual(4);
    expect(raw).toContain(out.text);
  });

  test("cutChars names exactly what was dropped", () => {
    const raw = Array.from({ length: 8 }, (_, i) => para(`p${i}`, 250)).join("\n\n");
    const out = trimTailForBrief(raw);
    expect(out.cutChars).toBe(raw.trim().length - out.text.length);
    expect(out.cutChars).toBeGreaterThan(0);
  });

  test("a single over-long paragraph has no boundary to cut at — still trimmed, still his words", () => {
    const raw = "y".repeat(5000);
    const out = trimTailForBrief(raw);
    expect(out.trimmed).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(1200);
    expect(raw).toContain(out.text);
    expect(out.cutChars).toBeGreaterThan(0);
  });

  test("the 3k-word review that started this ruling no longer floods the brief", () => {
    // The regression: a ~15k-char tail shipped whole because compression fell back to raw.
    const review = Array.from({ length: 40 }, (_, i) => para(`section ${i}`, 350)).join("\n\n");
    expect(review.length).toBeGreaterThan(14000);
    const out = trimTailForBrief(review);
    expect(out.text.length).toBeLessThanOrEqual(1200);
    expect(out.trimmed).toBe(true);
  });

  test("SIGNAL_TAIL_MAX_PARAGRAPHS is honored, read at call time", () => {
    const raw = Array.from({ length: 10 }, (_, i) => para(`p${i}`, 100)).join("\n\n");
    process.env.SIGNAL_TAIL_MAX_PARAGRAPHS = "2";
    expect(trimTailForBrief(raw).text.split(/\n\s*\n/).length).toBe(2);
    // Changed between calls with no restart — the knob is read per call, like the size knobs.
    process.env.SIGNAL_TAIL_MAX_PARAGRAPHS = "5";
    expect(trimTailForBrief(raw).text.split(/\n\s*\n/).length).toBe(5);
  });

  test("an over-long paragraph prefers a sentence boundary when one is right there", () => {
    process.env.SIGNAL_TAIL_TRIM_MAX_CHARS = "300";
    // The slice lands mid-sentence; a sentence end sits just inside the tidy window, so the
    // cut starts at the next sentence rather than mid-word.
    const raw = "z".repeat(2000) + " broken off here. Then a clean sentence starts. " + "w".repeat(200);
    const out = trimTailForBrief(raw);
    expect(out.trimmed).toBe(true);
    expect(out.text.startsWith("Then a clean sentence starts.")).toBe(true);
    expect(raw).toContain(out.text); // still a literal substring of his words
  });

  test("no boundary within the tidy window: cut flat, still marked and counted", () => {
    process.env.SIGNAL_TAIL_TRIM_MAX_CHARS = "300";
    const raw = "q".repeat(3000); // no punctuation, no newlines, nowhere to cut politely
    const out = trimTailForBrief(raw);
    expect(out.trimmed).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(300);
    expect(out.cutChars).toBe(3000 - out.text.length);
    expect(raw).toContain(out.text);
  });

  test("empty input is returned untouched", () => {
    expect(trimTailForBrief("")).toEqual({ text: "", trimmed: false, cutChars: 0 });
    expect(trimTailForBrief("   ")).toEqual({ text: "   ", trimmed: false, cutChars: 0 });
  });

  test("NO network on any path — the feed contains no model output, ever", async () => {
    let called = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    try {
      trimTailForBrief("PONG");
      trimTailForBrief(Array.from({ length: 20 }, (_, i) => para(`p${i}`, 300)).join("\n\n"));
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("turn-end gate (shouldWakeArbiter)", () => {
  const sess = (
    sessionId: string,
    cwd: string,
    title: string | null = null,
    zmxSession?: string,
  ) => ({ sessionId, cwd, title, zmxSession });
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

  test("OMP LOOP GUARD: the OMP arbiter's own session id never wakes it", () => {
    // OMP is pi's descendant — no *_SESSION_ID env, so mark-self derives the id from the
    // on-disk journal and passes it through the same arbiterClaudeId slot. Its own
    // turn-ends must never wake it (the OMP self-wake loop this guard closes).
    const r = shouldWakeArbiter(
      sess("019fc26d-e7ef-7000-9349-8cc54080e7bd", "/Users/larsde/src/6digit-arbiter", "6digit-arbiter"),
      now,
      "019fc26d-e7ef-7000-9349-8cc54080e7bd", // the OMP-derived arbiter id
      new Map(),
    );
    expect(r.wake).toBe(false);
    expect(r.why).toContain("loop guard");
  });

  // WHERE THE THIRD GUARD ARM WENT (2026-08-08). There used to be a zmx-LANE arm here for
  // a seat whose marker carried no session id (a Cursor/Composer Arbiter): match the lane
  // instead. It died with zmx — mark-self stopped writing a lane, so its comparison value
  // was permanently null and the arm could not fire. The case it covered is now refused
  // one level up: the sink will not DELIVER to a seat it cannot identify (see flush's
  // "no resolvable session id" hold), so an unguardable seat holds its cards rather than
  // risking the loop. This pins the consequence that matters — with no identity resolved,
  // the gate no longer silently passes the Arbiter's own turn-end as a wakeable worker.
  test("with NO arbiter identity resolved, the gate cannot exclude the seat — the sink must not deliver", () => {
    const r = shouldWakeArbiter(sess("cursor-conv-id", "/Users/x/src/6digit-arbiter", "Arbiter"), now, null, new Map());
    // Nothing here can tell this apart from a worker; that is exactly why delivery is
    // refused upstream instead of being gated here on a field nobody writes any more.
    expect(r.wake).toBe(true);
    expect(r.why).toContain("main-session turn end");
  });

  test("ACP LOOP GUARD: the ACP arbiter's own harness session id never wakes it", () => {
    // Under ACP transport the arbiter is a satellite-spawned claude session whose turn-ends
    // post to Podium under a claude uuid that is NOT the marker's — only the persona
    // registry's live harnessSessionId identifies it. Its own turn must never wake it.
    const r = shouldWakeArbiter(
      sess("acp-claude-uuid", "/Users/x/src/6digit-war-room", "War Room Orientation", "launcher-supervision"),
      now,
      "arb-id", // the marker's own seat id — deliberately different
      new Map(),
      "acp-claude-uuid", // arbiterHarnessId (ACP session's live uuid)
    );
    expect(r.wake).toBe(false);
    expect(r.why).toContain("ACP session");
  });

  test("ACP guard is inert when harnessId unknown (null) — a real worker still wakes", () => {
    const r = shouldWakeArbiter(
      sess("worker-x", "/Users/x/src/6digit-war-room", "some work", "supa-worker"),
      now,
      "arb-id",
      new Map(),
      null, // no ACP identity resolved yet
    );
    expect(r.wake).toBe(true);
  });

  test("a non-arbiter session in a work repo wakes", () => {
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru", "fix parser", "supa-worker"), now, "arb-id", new Map());
    expect(r.wake).toBe(true);
  });

  // ── BACKPLANE IS AN IDENTITY, NOT A GROUND (2026-08-03) ────────────────────────
  // The gate used to suppress by cwd prefix on ~/src/6digit-victoria. That lens never
  // once matched Victoria (cordial parks her journal outside every root Podium scans, so
  // she is not a SessionRecord at all) and matched every WORKER sent into her repo — the
  // commissioned fix-session 019fc624 landed 9304f1d and its turn-end was swallowed.
  // Both directions are pinned below: the fabric stays silent, work on the fabric reports.
  test("the BACKPLANE AGENT never wakes — Victoria's own minted session, wherever she runs", () => {
    const r = shouldWakeArbiter(
      sess("cordial-victoria-2026-08-03T05-38-03-699Z", `${process.env.HOME}/src/6digit-victoria`),
      now,
      "arb-id",
      new Map(),
    );
    expect(r.wake).toBe(false);
    expect(r.why).toContain("backplane agent");
  });

  test("the backplane agent stays silent even outside her repo — identity, not cwd", () => {
    const r = shouldWakeArbiter(
      sess("cordial-victoria-2026-08-03T05-38-03-699Z", "/Users/larsde/src/6digit-cordial"),
      now,
      "arb-id",
      new Map(),
    );
    expect(r.wake).toBe(false);
    expect(r.why).toContain("backplane agent");
  });

  test("REGRESSION: a COMMISSIONED WORKER in the backplane repo WAKES (019fc624, the swallowed landing)", () => {
    // The exact session and cwd the old cwd guard stamped "backplane repo" in wake.out.log
    // while it was landing a real commit. A worker carries a harness uuid, never the mint.
    const r = shouldWakeArbiter(
      sess("019fc624-e63e-7000-b126-b17271732309", `${process.env.HOME}/src/6digit-victoria`, "flywheel-fix"),
      now,
      "arb-id",
      new Map(),
    );
    expect(r.wake).toBe(true);
    expect(r.why).toContain("main-session turn end");
  });

  test("a worker in a SUBDIR of the backplane repo wakes too (worktrees are work)", () => {
    const r = shouldWakeArbiter(
      sess("51c8dabc-f859-4d7a-ad64-cde16d294745", `${process.env.HOME}/src/6digit-victoria/concepts`),
      now,
      "arb-id",
      new Map(),
    );
    expect(r.wake).toBe(true);
  });

  test("de-dupes a recent wake for the same session", () => {
    const seen = new Map<string, number>([["worker-1", now]]);
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru"), now + 1000, "arb-id", seen);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("de-duped");
  });
});

describe("isTurnEnd — finished vs wedged (Arbiter ruling: scanner-wedge-vs-finished)", () => {
  test("a hook-fired stop is ALWAYS a turn-end — the worker asserted it", () => {
    // Enrichment stays best-effort on this path: a missing tail must never block a wake the
    // worker itself reported.
    expect(isTurnEnd(false, true).turnEnd).toBe(true);
    expect(isTurnEnd(false, false).turnEnd).toBe(true);
    expect(isTurnEnd(false, false).why).toContain("hook-fired");
  });

  test("synthesized + terminal assistant message = finished but hook-less → wake", () => {
    // This is the scanner's whole purpose: pi sessions fire no Stop hook, so a finished
    // session would otherwise never reach the Arbiter.
    const r = isTurnEnd(true, true);
    expect(r.turnEnd).toBe(true);
    expect(r.why).toContain("finished but hook-less");
  });

  test("synthesized + NO terminal assistant message = wedged/slow → NEVER a wake", () => {
    // A healthy long-thinking turn routinely outlasts QUIET_MS. Carding it as a turn-end
    // would make the brief lie about the fleet; wedges are death-wake's business.
    const r = isTurnEnd(true, false);
    expect(r.turnEnd).toBe(false);
    expect(r.why).toContain("not a turn-end");
  });
});

describe("isQuietCandidate — the scanner's trigger, after it was found to be unsatisfiable", () => {
  const QUIET = 45_000;
  const now = 1_000_000;

  test("REGRESSION: the old trigger could never fire — working decays at 18s, quiet starts at 45s", () => {
    // pi.ts:454 / journal.ts:480 both compute working as `age < SPINNER_WINDOW (18s)`, so a
    // session 45s quiet ALWAYS reports working:false. The old condition asked for
    // `working === true && age >= 45s` and fired zero times in its lifetime. The latch is
    // what makes the trigger satisfiable at all.
    const quietRec = { working: false, lastActivity: now - 60_000 }; // as Podium truly reports it
    expect(isQuietCandidate(quietRec, now - 60_000, now, QUIET)).toBe(true);
  });

  test("never seen mid-turn → not a candidate (we only chase turns we watched start)", () => {
    expect(isQuietCandidate({ working: false, lastActivity: now - 60_000 }, undefined, now, QUIET)).toBe(false);
  });

  test("still working right now → not a candidate", () => {
    expect(isQuietCandidate({ working: true, lastActivity: now - 60_000 }, now - 60_000, now, QUIET)).toBe(false);
  });

  test("not quiet long enough → not a candidate", () => {
    expect(isQuietCandidate({ working: false, lastActivity: now - 10_000 }, now - 20_000, now, QUIET)).toBe(false);
  });

  test("no clock or no record → not a candidate (never guess without evidence)", () => {
    expect(isQuietCandidate({ working: false }, now - 60_000, now, QUIET)).toBe(false);
    expect(isQuietCandidate(undefined, now - 60_000, now, QUIET)).toBe(false);
  });
});

describe("card origin — a card says which path produced it", () => {
  test("a hook-fired card carries no inference marker", () => {
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", source: "turn-end-monitor", harnessSessionId: "abc", origin: "hook" }],
      null,
    );
    expect(brief).not.toContain("inferred");
  });

  test("a synthesized card says INFERRED on its face, not just in a log", () => {
    // The Arbiter had to ask which path caught a live opencode card; answering took log
    // archaeology plus a source read. The card now answers for itself.
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "opencode-thing", source: "turn-end-monitor", harnessSessionId: "ses_x", origin: "journal-quiet" }],
      null,
    );
    expect(brief).toContain("· inferred (journal-quiet, no hook)");
  });
});
