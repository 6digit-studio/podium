import { afterEach, describe, expect, test } from "bun:test";
import { compressLastAssistantMessage, composeBrief, extractLastAssistantFromProseText, shouldWakeArbiter, type Card } from "./turn-end-wake";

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

describe("enriched card — last assistant message rides below the header", () => {
  test("with-tail: the RAW last message surfaces IN FULL in the delivered brief", () => {
    const msg = "All five war-room branches are clean, each exactly +1/-0.\n\nQuestion: should I merge them now, or wait for review?";
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "abc", lastMessage: msg }],
      0,
    );
    // Header still present…
    expect(brief).toContain("⚡ session-turn-end = koru (measured)");
    expect(brief).toContain("· zmx:supa-e0ada9e2");
    // …and the last message is delivered verbatim, in full (multi-line, no truncation).
    expect(brief).toContain("↳ last message ⤵");
    expect(brief).toContain(msg);
    expect(brief).toContain("should I merge them now, or wait for review?");
  });

  test("fallback-no-tail: a card without lastMessage renders cleanly, no marker", () => {
    const brief = composeBrief(
      [{ name: "session-turn-end", kind: "measured", value: "koru", zmxSession: "supa-e0ada9e2", harnessSessionId: "abc" }],
      0,
    );
    expect(brief).toContain("⚡ session-turn-end = koru (measured)");
    expect(brief).not.toContain("↳ last message");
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

describe("compressLastAssistantMessage — signal-inference de-watering, raw is the floor", () => {
  const realFetch = globalThis.fetch;
  const savedEnv: Record<string, string | undefined> = {
    SIGNAL_INFER_URL: process.env.SIGNAL_INFER_URL,
    SIGNAL_INFER_MODEL: process.env.SIGNAL_INFER_MODEL,
    SIGNAL_COMPRESS_TIMEOUT_MS: process.env.SIGNAL_COMPRESS_TIMEOUT_MS,
    SIGNAL_COMPRESS_DISABLE: process.env.SIGNAL_COMPRESS_DISABLE,
  };

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // A fake completions endpoint that echoes whatever `content` we hand it, and records the
  // request so we can assert what was sent (model, and the RAW message as the user content).
  const chatServer = (content: string, opts: { status?: number } = {}) => {
    const seen: { url?: string; body?: any } = {};
    globalThis.fetch = (async (url: any, init: any) => {
      seen.url = String(url);
      seen.body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: opts.status ?? 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    return seen;
  };

  const raw =
    "I went through all five war-room branches and each one is clean, exactly +1/-0, tests green across the board after the rebase.\n\n" +
    "Want me to write the registry spec next, or land these merges first?";

  test("compressed-happy-path: the LLM's de-watered gist replaces the raw on the card", async () => {
    const compressed = "Reviewed five war-room branches; all clean (+1/-0) and green after rebase.\nWant me to write the registry spec next, or land these merges first?";
    const seen = chatServer(compressed);
    const out = await compressLastAssistantMessage(raw);
    expect(out).toBe(compressed);
    // The RAW message is what we hand the model to de-water (user turn), not a pre-chewed one.
    const userTurn = seen.body.messages.find((m: any) => m.role === "user");
    expect(userTurn.content).toBe(raw);
  });

  test("verbatim-final-ask: the final question survives compression word-for-word", async () => {
    // The model is instructed to keep the ask verbatim; assert the exact question rides through
    // the card unchanged (the actionable bit must never be paraphrased away).
    const compressed = "Reviewed five war-room branches; all clean and green.\nWant me to write the registry spec next, or land these merges first?";
    chatServer(compressed);
    const out = await compressLastAssistantMessage(raw);
    expect(out).toContain("Want me to write the registry spec next, or land these merges first?");
  });

  test("configurable endpoint + model are honored (shared signal-inference config)", async () => {
    process.env.SIGNAL_INFER_URL = "http://localhost:9999/v1/chat/completions";
    process.env.SIGNAL_INFER_MODEL = "some/override-model";
    const seen = chatServer("gist.");
    await compressLastAssistantMessage(raw);
    expect(seen.url).toBe("http://localhost:9999/v1/chat/completions");
    expect(seen.body.model).toBe("some/override-model");
  });

  test("fallback-on-error: a non-2xx response falls back to the RAW message", async () => {
    chatServer("ignored", { status: 500 });
    const out = await compressLastAssistantMessage(raw);
    expect(out).toBe(raw);
  });

  test("fallback-on-unreachable: fetch throwing (endpoint down) falls back to the RAW message", async () => {
    globalThis.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const out = await compressLastAssistantMessage(raw);
    expect(out).toBe(raw);
  });

  test("fallback-on-garbage: an empty/malformed completion falls back to the RAW message", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as unknown as typeof fetch;
    const out = await compressLastAssistantMessage(raw);
    expect(out).toBe(raw);
  });

  test("fallback-on-timeout: a hung endpoint aborts and falls back to the RAW message", async () => {
    process.env.SIGNAL_COMPRESS_TIMEOUT_MS = "40";
    // Honor the abort signal — reject when the timeout fires, exactly like a real aborted fetch.
    globalThis.fetch = ((_url: any, init: any) =>
      new Promise((_resolve, reject) => {
        const signal: AbortSignal | undefined = init?.signal;
        signal?.addEventListener("abort", () => reject(new Error("The operation was aborted.")));
      })) as unknown as typeof fetch;
    const started = Date.now();
    const out = await compressLastAssistantMessage(raw);
    // Fell back to raw, and did so promptly (near the timeout, not hanging indefinitely).
    expect(out).toBe(raw);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("disable switch: SIGNAL_COMPRESS_DISABLE=1 ships raw without ever calling the LLM", async () => {
    process.env.SIGNAL_COMPRESS_DISABLE = "1";
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const out = await compressLastAssistantMessage(raw);
    expect(out).toBe(raw);
    expect(called).toBe(false);
  });

  test("empty input short-circuits to raw (no LLM call for an empty message)", async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(await compressLastAssistantMessage("")).toBe("");
    expect(await compressLastAssistantMessage("   ")).toBe("   ");
    expect(called).toBe(false);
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
    const r = shouldWakeArbiter(undefined, now, "arb-id", "supa-arb", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("unknown session");
  });

  test("LOOP GUARD: the arbiter's own claude session id never wakes it", () => {
    const r = shouldWakeArbiter(sess("arb-id", "/Users/x/src/koru"), now, "arb-id", "supa-arb", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("loop guard");
  });

  test("LOOP GUARD: the arbiter's own zmx lane never wakes it (Cursor w/ null claudeSessionId)", () => {
    const r = shouldWakeArbiter(
      sess("cursor-conv-id", "/Users/x/src/6digit-arbiter", "Arbiter", "supa-arb"),
      now,
      null,
      "supa-arb",
      new Map(),
    );
    expect(r.wake).toBe(false);
    expect(r.why).toContain("zmx lane");
  });

  test("ACP LOOP GUARD: the ACP arbiter's own harness session id never wakes it", () => {
    // Under ACP transport the arbiter is a satellite-spawned claude session whose turn-ends
    // post to Podium under a claude uuid that is NOT the zmx marker's — only the persona
    // registry's live harnessSessionId identifies it. Its own turn must never wake it.
    const r = shouldWakeArbiter(
      sess("acp-claude-uuid", "/Users/x/src/6digit-war-room", "War Room Orientation", "launcher-supervision"),
      now,
      "arb-id", // zmx marker claude id — deliberately different
      "supa-arb", // zmx lane — deliberately different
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
      "supa-arb",
      new Map(),
      null, // no ACP identity resolved yet
    );
    expect(r.wake).toBe(true);
  });

  test("a non-arbiter session in a work repo wakes", () => {
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru", "fix parser", "supa-worker"), now, "arb-id", "supa-arb", new Map());
    expect(r.wake).toBe(true);
  });

  test("backplane (Victoria) repo never wakes", () => {
    const r = shouldWakeArbiter(sess("v", `${process.env.HOME}/src/6digit-victoria`), now, "arb-id", "supa-arb", new Map());
    expect(r.wake).toBe(false);
    expect(r.why).toContain("backplane");
  });

  test("de-dupes a recent wake for the same session", () => {
    const seen = new Map<string, number>([["worker-1", now]]);
    const r = shouldWakeArbiter(sess("worker-1", "/Users/x/src/koru"), now + 1000, "arb-id", "supa-arb", seen);
    expect(r.wake).toBe(false);
    expect(r.why).toContain("de-duped");
  });
});
