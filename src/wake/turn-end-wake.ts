// turn-end-wake.ts — the supervisor's half of the Arbiter TURN-END wake.
//
// The wake chain: a worker session's turn ends → its Stop hook POSTs a transition to
// Podium (:7878/transitions) → Podium emits {kind:"transition", event:"stop"} on its
// /events stream → THIS module gates which turn-ends are surprising enough to wake the
// Arbiter, and delivers the passers as a batched brief into the marked Arbiter session's
// TUI via the zmx-submit wrapper.
//
// It lives in the STANDALONE WAKE SERVICE (com.6digit.wake), sibling to Podium — the SAME
// home as death-wake. The consumer first lived inside cordial's NARRATE process, a
// supervised, churning child: when narrate restarted or died, the wake consumer died with
// it (it was down from ~21:11 on 2026-07-10). It then moved to the cordial supervisor, but
// that still tied wake-ups to the launcher's lifetime. Now it is its OWN always-up launchd
// agent that READS Podium over localhost and outlives the whole presence stack. There must
// be exactly ONE consumer home — two agent sinks would double-deliver.
//
// Ported (not cross-repo imported) from 6digit-cordial/src/bun/{arbiter.ts (agent sink)
// + narrator.ts (turn-end monitor)} so the wake service carries no fragile dependency on a
// cordial module. It parallels death-wake's Podium connection (a raw WS to the standalone
// :7878), and reads the same durable marker + spools to the same ~/.6digit-cordial paths.

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { spawn } from "bun";
import { readArbiterMarker } from "./arbiter-marker";
import { discoverZmxDir } from "./zmx-discover";
// The single source of truth for signal-path inference (cloud Hy3 via OpenRouter) — an
// absolute-path cross-repo import, the same seam persona-send below already uses.
import { signalChat } from "/Users/larsde/src/6digit-cordial/src/bun/signal-inference";
// The transport-agnostic delivery seam. The agent sink no longer hardwires zmx-submit —
// it addresses the "arbiter" PERSONA and persona-send resolves the active transport
// (zmx TUI injection or the ACP hub) from the registry + live markers. Same absolute-path
// cross-repo import as signalChat above; the SEND fork lives once, shared with serve.ts.
import {
  personaSend,
  resolvePersona,
} from "/Users/larsde/src/6digit-cordial/src/bun/persona-send";

// Ensure zmx can find the supacode surface sockets even when launched by launchd. The
// zmx-submit wrapper self-discovers ZMX_DIR in bash (so DELIVERY works regardless), but
// our OWN in-process `zmx list` alive-check needs it in the environment.
if (!process.env.ZMX_DIR) {
  const dir = discoverZmxDir();
  if (dir) {
    process.env.ZMX_DIR = dir;
    console.log(`[turn-end-wake] discovered ZMX_DIR=${dir}`);
  } else {
    console.error("[turn-end-wake] no ZMX_DIR found — zmx is blind; the arbiter alive-check + delivery may not work");
  }
}

const PODIUM_URL = process.env.CORDIAL_PODIUM_URL ?? "http://127.0.0.1:7878";
// The Cordial signals bus (:6285). A gated turn-end is ALSO fired here so the War Room
// signals column can render it as a live active-session tracker (it already re-tags the
// `session-turn-end` family to its own "turn" kind at ingest). This is the SAME turn-end
// the Arbiter sink gets — one source of truth (the Podium stop transition + the wake gate),
// two consumers. Best-effort: a down bus never blocks or breaks the Arbiter delivery.
const SIGNALS_URL = process.env.CORDIAL_SIGNALS_URL ?? "http://127.0.0.1:6285";
const SIGNALS_FIRE_TIMEOUT_MS = Number.parseInt(process.env.CORDIAL_SIGNALS_FIRE_TIMEOUT_MS ?? "2500", 10);
const STORE_DIR = join(homedir(), ".6digit-cordial");
const SPOOL_PATH = join(STORE_DIR, "agent-spool.jsonl");
// Backplane coordination repos (Victoria) never wake the Arbiter (same lens the wall applies).
const VICTORIA_REPO = process.env.CORDIAL_VICTORIA_REPO ?? join(homedir(), "src", "6digit-victoria");
const RECONNECT_MS = 3000;

// The clock period is tunable (how chatty the arbiter's ambient feed is)…
const SINK_CLOCK_MS = Number.parseInt(process.env.CORDIAL_AGENT_SINK_CLOCK_MS ?? "30000", 10);
// …but the max-rate clamp is a CODE CONSTANT, deliberately not env-tunable: the mechanical
// backstop that survives any misconfiguration. No matter what the clock says, the sink will
// never submit more often than this, more cards than this per brief, or buffer more than this.
const CLAMP_MIN_SUBMIT_INTERVAL_MS = 10_000;
const CLAMP_MAX_CARDS_PER_SUBMIT = 12;
const CLAMP_MAX_PENDING = 200;
// Per-session wake de-dup — a session that ends turns rapidly must not spam the Arbiter.
const WAKE_DEDUP_MS = Number.parseInt(process.env.CORDIAL_TURN_WAKE_DEDUP_MS ?? "120000", 10);

// The prose CLI reads the last assistant message off the session journal for us — we do NOT
// reinvent journal parsing (bare `prose`, resolved on PATH exactly like `zmx`; overridable).
const PROSE_BIN = process.env.CORDIAL_PROSE_BIN ?? "prose";
// A hung prose must never wedge the wake service; a slow read just means no tail this card.
const PROSE_READ_TIMEOUT_MS = Number.parseInt(process.env.CORDIAL_PROSE_READ_TIMEOUT_MS ?? "8000", 10);

// Compression model + endpoint live in the shared signal-inference module (cloud Hy3 via
// OpenRouter — the single source of truth for ALL signal-path inference; no local LM Studio
// anywhere in the signal path). It reads its config at CALL time, so a re-config takes
// effect without a restart and tests can vary SIGNAL_INFER_URL / SIGNAL_INFER_MODEL per case.
// Cloud round-trips run slower than the old localhost call, hence the wider default timeout.
const DEFAULT_COMPRESS_TIMEOUT_MS = 15_000;

// The compressor is a DE-WATERER, nothing more. This prompt bakes the doctrine in explicitly:
// state WHAT was said tersely, keep the final ask VERBATIM, and NEVER judge/rank/filter — the
// taste call (done vs blocked vs asking) belongs to the Arbiter, made on these faithful words.
const COMPRESS_PROMPT = `You compress a coding agent's last message into a lean gist for a supervisor to triage. You DE-WATER ONLY.

Your entire job: state, tersely and faithfully, WHAT the message said. Output two things:
1. A 1-2 sentence GIST of what was said — strip filler, preamble, restated context, and decoration; keep the substance.
2. If the message contains an explicit ask or question directed at the reader (e.g. "want me to write the registry spec?"), reproduce that ask/question VERBATIM — word for word, unchanged — on its own line. Never paraphrase it away. If there is no such ask, omit this.

HARD RULES — this is doctrine:
- DE-WATER ONLY. You must NEVER judge, rank, filter, or decide what is important, relevant, done, blocked, or urgent. Whether this turn matters is NOT your call — that is the reader's judgment, made on your faithful words. If catching it needs taste, that is the reader's call, not yours.
- Preserve the final ask/question VERBATIM. The actionable bit must survive exactly as written.
- No hallucination. State only what is actually in the message. If the message has no clear content, say exactly "No clear content." — do not invent.
- Output ONLY the gist and (if present) the verbatim ask. No headers, no labels, no preamble, no commentary about what you are doing.`;

/**
 * A card tail plus the ONE fact the reader needs about it: are these the worker's own words,
 * or a machine's summary of them? Anything that renders a tail must carry this flag through —
 * an unmarked paraphrase is the bug this type exists to make unrepresentable.
 */
export type Tail = { text: string; compressed: boolean };

/**
 * The verbatim threshold. At or below this many characters the message ships EXACTLY as the
 * worker wrote it and no LLM is consulted at all; above it, compression is allowed — and
 * whatever comes back is marked as not-verbatim on the card.
 *
 * Read at CALL time so a re-config takes effect without a restart and tests can vary it.
 */
function verbatimMaxChars(): number {
  const n = Number.parseInt(process.env.SIGNAL_VERBATIM_MAX_CHARS ?? "1000", 10);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

/**
 * The tail for a raw last assistant message.
 *
 * THE RULING (Lars 2026-08-02) — this function used to hand the raw message to an LLM and ship
 * the LLM's output as the tail, unmarked. A worker's literal `PONG` reached the Arbiter as
 * "Sent PONG as a keepalive/connectivity acknowledgment", and once as "No clear content." —
 * a flat lie about a message that had perfectly clear content. Calling the raw "the floor on
 * failure" hid the real behaviour: on SUCCESS the worker's words were replaced, silently, and
 * the Arbiter had no way to know it was reading a paraphrase.
 *
 * So:
 *   • at or below the verbatim threshold → the worker's EXACT words, no LLM, no cost, no risk;
 *   • above it → compression is allowed, but the result is MARKED `compressed: true` so the
 *     card says plainly that it is not verbatim and names how to get the raw (prose);
 *   • any failure, or a degenerate//non-shortening answer → the raw, verbatim.
 *
 * Never a silent paraphrase, at any length. The full raw always stays reachable via
 * `prose session <id>` — the card is a peek, never the record.
 *
 * Endpoint/model come from the shared module (env: SIGNAL_INFER_URL / SIGNAL_INFER_MODEL);
 * timeout via SIGNAL_COMPRESS_TIMEOUT_MS; SIGNAL_COMPRESS_DISABLE=1 forces verbatim always.
 */
export async function compressLastAssistantMessage(raw: string): Promise<Tail> {
  const verbatim = (text: string): Tail => ({ text, compressed: false });
  if (!raw || !raw.trim()) return verbatim(raw);
  if (process.env.SIGNAL_COMPRESS_DISABLE === "1") return verbatim(raw);
  // THE THRESHOLD: short messages are already their own gist. Compressing "PONG" cannot
  // make it terser — it can only make it wrong, and it bills us for the privilege.
  if (raw.trim().length <= verbatimMaxChars()) return verbatim(raw);

  const timeoutMs = Number.parseInt(process.env.SIGNAL_COMPRESS_TIMEOUT_MS ?? String(DEFAULT_COMPRESS_TIMEOUT_MS), 10);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const out = await signalChat({
      temperature: 0,
      messages: [
        { role: "system", content: COMPRESS_PROMPT },
        { role: "user", content: raw },
      ],
      signal: controller.signal,
    });
    const gist = out.trim();
    // "No clear content." about a message we KNOW has content is the compressor lying, not a
    // finding — it reached the Arbiter that way at least once. A tail that says nothing is
    // strictly worse than the words themselves, so refuse it and ship the raw.
    if (!gist || /^no clear content\.?$/i.test(gist)) return verbatim(raw);
    // A "compression" that didn't shorten anything bought nothing and cost accuracy.
    if (gist.length >= raw.trim().length) return verbatim(raw);
    return { text: gist, compressed: true };
  } catch {
    // Unreachable endpoint, non-2xx, abort (timeout), empty content, network error — all → raw.
    return verbatim(raw);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Card — the minimal shape the brief needs (a subset of cordial's StoredFiring).
// The turn-end monitor is the only producer, so we set exactly these fields.
// ---------------------------------------------------------------------------
export type Card = {
  name: string;
  kind: "measured" | "sensed";
  value?: number | string;
  unit?: string;
  note?: string;
  ticket?: number;
  source?: string;
  repo?: string;
  /** The subject session's zmx LANE (harness-agnostic, the routing + identity key). */
  zmxSession?: string;
  /** The subject session's harness-native id (the conversation → prose/journal lookup). */
  harnessSessionId?: string;
  /**
   * The subject session's LAST ASSISTANT MESSAGE — the peek at WHAT was said so the Arbiter
   * can classify the turn (done vs a prose question vs blocked) WITHOUT a separate
   * zmx-history/journal read. VERBATIM by default: at or below the verbatim threshold these
   * are the worker's exact words and no LLM ever saw them. Omitted entirely when the journal
   * isn't written yet. The full raw message always stays reachable via `prose session <id>`.
   */
  lastMessage?: string;
  /**
   * TRUE only when `lastMessage` is a machine summary rather than the worker's own words.
   * The card renders a loud not-verbatim marker in that case — a reader must never mistake a
   * paraphrase for a quote (Lars 2026-08-02: a literal "PONG" arrived as "Sent PONG as a
   * keepalive/connectivity acknowledgment"). Absent/false means: these are the actual words.
   */
  lastMessageCompressed?: boolean;
};

/**
 * A COMPACT identity tail welded to the card line: `· zmx:<lane> · sid:<harnessSessionId>`.
 * The lane is the primary, normalized key; the harness id points at the actual work. This
 * is what makes digging into a signal one lookup: card's zmx → Podium record →
 * harnessSessionId → `prose session <id>` + `zmx history/zmx-submit <lane>`. Omitted
 * entirely when neither is known (a card about an unresolved session).
 */
function identityTail(c: Card): string {
  const zmx = c.zmxSession ? ` · zmx:${c.zmxSession}` : "";
  const sid = c.harnessSessionId ? ` · sid:${c.harnessSessionId}` : "";
  return `${zmx}${sid}`;
}

function describeCard(c: Card): string {
  const val = c.value !== undefined && c.value !== null && c.value !== "" ? ` = ${c.value}${c.unit ? " " + c.unit : ""}` : "";
  const tk = c.ticket !== undefined && c.ticket !== null ? ` ticket #${c.ticket}` : "";
  const src = c.source ? ` · via ${c.source}` : "";
  const note = c.note ? ` — ${c.note}` : "";
  const header = `⚡ ${c.name}${val} (${c.kind}${tk})${src}${note}${identityTail(c)}`;
  // The last assistant message rides BELOW the card header — the peek that lets the Arbiter
  // classify done/blocked/asked-a-question without a separate read. Omitted entirely when
  // unavailable (journal not yet written).
  //
  // THE LABEL IS NOT DECORATION. A verbatim tail is the worker's own words and says so; a
  // compressed tail says, loudly, that it is a machine summary and names the one command that
  // returns the real words. The Arbiter quotes these tails to Lars, so an unmarked paraphrase
  // becomes a fabricated quote two hops later — which is exactly what happened on 2026-08-02.
  const said = c.lastMessage
    ? c.lastMessageCompressed
      ? `\n    ↳ last message — ⚠ MACHINE SUMMARY, NOT VERBATIM${c.harnessSessionId ? ` · raw: prose session ${c.harnessSessionId}` : ""} ⤵\n${c.lastMessage}`
      : `\n    ↳ last message (verbatim) ⤵\n${c.lastMessage}`
    : "";
  return `${header}${said}`;
}

/** One submitted brief per clock period: header, one line per card, signature. */
export function composeBrief(cards: Card[], droppedUnderFlood: number): string {
  const lines = cards.map(describeCard);
  const overflow = droppedUnderFlood > 0 ? `\n(+${droppedUnderFlood} older card(s) dropped under flood — full record in ${SPOOL_PATH})` : "";
  return `SIGNALS — ${cards.length} card(s) on your agent sink:\n${lines.join("\n")}${overflow}\n` + `— cordial signals bus (agent sink)`;
}

/** `zmx list` prints one `name=<session>\tpid=...` line per live session. */
async function zmxSessionAlive(name: string): Promise<boolean> {
  const proc = spawn(["zmx", "list"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) {
    throw new Error(`zmx list exited ${proc.exitCode}: ${(await new Response(proc.stderr).text()).trim()}`);
  }
  return out.split("\n").some((l) => l.trim().startsWith(`name=${name}\t`) || l.trim() === `name=${name}`);
}

// ---------------------------------------------------------------------------
// Last-assistant-message enrichment — the peek that lets the Arbiter classify a
// turn WITHOUT a separate zmx-history read. We lean on prose (which already extracts
// last messages from journals) rather than re-parsing JSONL here.
// ---------------------------------------------------------------------------

/**
 * Pull the RAW last assistant message out of `prose session … --turns 1 --json`'s `.text`.
 * prose renders `<header block>\n\n[<iso>] <ROLE>:\n<verbatim content>`; with `--turns 1`
 * there is exactly one message block after the header's blank line. Returns null when the
 * last message wasn't the assistant (user/tool tail) or the shape isn't what we expect —
 * a null here just means "ship the card without a tail" (graceful fallback), never a throw.
 */
export function extractLastAssistantFromProseText(text: string): string | null {
  if (!text) return null;
  const marker = text.match(/\n\n\[[^\]\n]+\] ([A-Z]+):\n/);
  if (!marker || marker.index === undefined) return null;
  if (marker[1] !== "ASSISTANT") return null; // last message wasn't the assistant → no tail
  const content = text.slice(marker.index + marker[0].length).replace(/\n+$/, "");
  return content.length > 0 ? content : null;
}

/**
 * The subject session's last assistant message, RAW and in full — shells to prose (a
 * pure verbatim read, no LLM), never touching journal internals ourselves. Returns null on
 * ANY failure (no journal yet, prose missing, timeout, unexpected shape) so a card always
 * ships — enrichment is best-effort, never a gate.
 *
 * SUMMARIZER SEAM (now filled) — the raw message is DE-WATERED through the signal-inference
 * model (`compressLastAssistantMessage`) into a terse gist + the verbatim final ask before it rides
 * on the card. The compression is best-effort ON TOP of the raw: if the LLM is unreachable,
 * errors, times out, or returns garbage, we fall straight back to the RAW message (the floor).
 * De-watering ONLY — it never pre-chews judgment or decides relevance: whether a session is
 * done, blocked, or asking a question stays the ARBITER's call, made on the (de-watered) words.
 */
export async function readLastAssistantMessage(harnessSessionId: string): Promise<Tail | null> {
  if (!harnessSessionId) return null;
  // BOUNDED RETRY (Lars 2026-08-01): the pi extension fires agent_settled the moment
  // the response is done, but the journal's last-message write can lag a beat — so a
  // single prose read at stop-time can come back empty and the card ships with NO
  // payload ('the payload there is nothing in the message'). Retry a few times with a
  // short gap: journal flush trails the signal, and the message appears a moment later.
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await readOnce(harnessSessionId);
    if (found != null) return found;
    if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
  }
  return null;
}

async function readOnce(harnessSessionId: string): Promise<Tail | null> {
  try {
    const proc = spawn([PROSE_BIN, "session", harnessSessionId, "--turns", "1", "--json"], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* already exited */
      }
    }, PROSE_READ_TIMEOUT_MS);
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    clearTimeout(timer);
    if (code !== 0) return null;
    let json: { text?: string };
    try {
      json = JSON.parse(out);
    } catch {
      return null;
    }
    if (!json.text) return null;
    const raw = extractLastAssistantFromProseText(json.text);
    if (raw == null) return null;
    // Verbatim below the threshold (no LLM at all); above it, a MARKED machine summary.
    return await compressLastAssistantMessage(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The War Room tracker fire — a gated turn-end also lands on the Cordial signals bus
// (:6285/signal), which the War Room signals column reads. One source of truth: this
// fires from the SAME gate + point as the Arbiter-sink push, so the wall and the Arbiter
// never diverge. Best-effort ONLY — a down/slow bus is swallowed, never blocking or
// breaking the Arbiter delivery.
// ---------------------------------------------------------------------------

/**
 * A stable per-session instance suffix so distinct sessions FOLD to one War Room card
 * (family "session-turn-end") while the ×N badge counts distinct sessions. The bus's and
 * the War Room's `family()` both strip a trailing `.<hex6+>`, so `session-turn-end.<8hex>`
 * resolves to the declared family for routing AND folds for display. Bare name when we
 * have no id to key on.
 */
function turnSignalName(harnessSessionId: string | undefined): string {
  const hex = String(harnessSessionId ?? "").replace(/[^0-9a-f]/gi, "").slice(0, 8);
  return hex.length >= 6 ? `session-turn-end.${hex}` : "session-turn-end";
}

async function fireTurnEndToBus(cwd: string, label: string, zmxSession: string | undefined, harnessSessionId: string | undefined): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIGNALS_FIRE_TIMEOUT_MS);
  try {
    const res = await fetch(`${SIGNALS_URL}/signal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: turnSignalName(harnessSessionId),
        kind: "measured",
        value: label,
        face: "in",
        // Glanceable subtitle: which repo turned. The full last message stays reachable to
        // the Arbiter (its sink brief) and via prose — the wall tracker shows identity, not a
        // transcript dump.
        note: `turn ended · ${basename(cwd)}`,
        source: "turn-end-monitor",
        repo: basename(cwd),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[turn-end-wake] signals bus rejected turn-end for ${label} (${res.status})`);
    }
  } catch (err) {
    // Bus down / timeout / network — the War Room tracker just misses this tick; the Arbiter
    // sink is unaffected. Never throw into the transition handler.
    console.error(`[turn-end-wake] signals bus fire failed for ${label}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// The gate — which turn-ends are surprising enough to wake the Arbiter. Conservative
// v1 (loop-guard + backplane + dedup), the tunable smart part over the dumb Stop hook.
// ---------------------------------------------------------------------------

type SessionRecord = { sessionId: string; cwd: string; title: string | null; zmxSession?: string; lastActivity?: number; working?: boolean };
type SessionTransition = { sessionId: string; event: "stop" | "beat" | "dead"; ts: number };

export function shouldWakeArbiter(
  session: SessionRecord | undefined,
  ts: number,
  arbiterClaudeId: string | null,
  arbiterZmxSession: string | null,
  lastWokeForSession: Map<string, number>,
  arbiterHarnessId: string | null = null,
): { wake: boolean; why: string } {
  if (!session) return { wake: false, why: "unknown session — no context to judge" };
  // LOOP GUARD: never wake the Arbiter about its OWN turn-ends. Delivering a wake INTO the
  // arbiter starts a turn whose end would wake again → runaway loop. Match the marker's
  // authoritative claude session id EXACTLY — not cwd, which would wrongly silence any
  // non-Arbiter session opened in the Arbiter's repo.
  if (arbiterClaudeId && session.sessionId === arbiterClaudeId) {
    return { wake: false, why: "arbiter's own session (loop guard)" };
  }
  // ACP LOOP GUARD: the ACP arbiter is a satellite-spawned claude session whose turn-ends
  // ALSO post to Podium — but under a different claude uuid than the zmx marker's, so the
  // guard above misses it. The persona registry carries the ACP session's LIVE harness id
  // (refreshed by the satellite each respawn); exclude it exactly the same way. Without this,
  // every brief the sink delivers over ACP would trigger a turn that wakes the arbiter again.
  if (arbiterHarnessId && session.sessionId === arbiterHarnessId) {
    return { wake: false, why: "arbiter's own ACP session (loop guard)" };
  }
  // Harness-agnostic guard (Cursor/Composer): when claudeSessionId is null the id guard
  // above is a no-op, but the marked zmx LANE still identifies the Arbiter's shell.
  if (arbiterZmxSession && session.zmxSession === arbiterZmxSession) {
    return { wake: false, why: "arbiter's own zmx lane (loop guard)" };
  }
  if (session.cwd.startsWith(VICTORIA_REPO)) return { wake: false, why: "backplane repo" };
  const last = lastWokeForSession.get(session.sessionId) ?? 0;
  if (ts - last < WAKE_DEDUP_MS) return { wake: false, why: "de-duped (recent wake for this session)" };
  return { wake: true, why: "main-session turn end" };
}

// ---------------------------------------------------------------------------
// startTurnEndWake — the whole organ: Podium WS (sessions map + stop transitions),
// the gate, the durable-spooled agent sink, the clamped zmx-submit delivery.
// ---------------------------------------------------------------------------

export function startTurnEndWake(): { stop: () => void } {
  const sessions = new Map<string, SessionRecord>();
  const lastWokeForSession = new Map<string, number>();
  const pending: Card[] = [];
  let droppedUnderFlood = 0;
  let lastSubmitAt = 0;
  let submitting = false;
  let lastHoldReason: string | null = null;

  // --- the agent sink (spool-first, clamp, deliver) ---
  function push(card: Card): void {
    // Spool FIRST — the durable record exists even if delivery never happens (arbiter
    // unmarked, dead, or the flood clamp drops the in-memory copy). A dead/unmarked
    // Arbiter loses nothing; held briefs retry when it returns.
    try {
      mkdirSync(STORE_DIR, { recursive: true });
      appendFileSync(SPOOL_PATH, JSON.stringify({ ...card, at: Date.now() }) + "\n");
    } catch (err) {
      console.error(`[turn-end-wake] agent spool append FAILED for ${card.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
    pending.push(card);
    // Memory clamp: a producer flood keeps spooling durably but cannot grow the buffer
    // without bound. Oldest go first, and the next brief SAYS so.
    while (pending.length > CLAMP_MAX_PENDING) {
      pending.shift();
      droppedUnderFlood++;
    }
  }

  function hold(reason: string): void {
    if (lastHoldReason !== reason) {
      lastHoldReason = reason;
      console.log(`[turn-end-wake] agent sink holding ${pending.length} card(s) — ${reason}`);
    }
  }

  async function flush(): Promise<void> {
    if (submitting || pending.length === 0) return;
    // Resolve the arbiter persona live — the active transport (zmx | acp) and its
    // coordinates re-read every tick, so a re-pointed registry/marker takes effect with
    // no restart. persona-send owns the actual dispatch; here we only gate + hold.
    const r = resolvePersona("arbiter");
    if (r.transport === "zmx") {
      // zmx: hold when the marked TUI lane is gone (a dead/unmarked arbiter loses nothing —
      // spooled briefs retry when it returns).
      if (!r.zmxSession) return hold("no arbiter marked");
      let alive: boolean;
      try {
        alive = await zmxSessionAlive(r.zmxSession);
      } catch (err) {
        return hold(`zmx list failed (${err instanceof Error ? err.message : String(err)})`);
      }
      if (!alive) return hold(`arbiter ${r.zmxSession} not alive in zmx list`);
    } else if (r.transport === "herdr") {
      // herdr: hold when the marked pane is gone. Deliverability itself (is the pane in
      // `herdr agent list`?) is persona-send's job — its deliverHerdr validates against the
      // API's own inventory and fails loud if the marker is stale, which puts the cards back
      // on the buffer for the next tick. Here we only gate on the coordinate existing.
      if (!r.herdrPane) return hold("no herdr pane marked");
    } else {
      // acp: hold when the persona has no hub coordinates…
      if (!r.acp) return hold("no ACP arbiter coords");
      // …and — critically — REFUSE to deliver to an ACP arbiter whose live harness id we
      // don't know. Without it the loop guard (shouldWakeArbiter) can't exclude the ACP
      // arbiter's OWN turn-ends, so every brief we deliver would trigger a turn that wakes
      // the arbiter again → runaway loop. Failing loud + holding is the only safe default;
      // the satellite stamps harnessSessionId into the acp marker on each spawn.
      if (!r.harnessSessionId)
        return hold("ACP arbiter has no harnessSessionId (satellite not stamping) — holding to avoid a wake loop");
    }
    // The rate clamp proper: even a misconfigured 100ms clock can't beat this.
    if (Date.now() - lastSubmitAt < CLAMP_MIN_SUBMIT_INTERVAL_MS) return;
    lastHoldReason = null;

    const batch = pending.splice(0, CLAMP_MAX_CARDS_PER_SUBMIT);
    const dropped = droppedUnderFlood;
    droppedUnderFlood = 0;
    const brief = composeBrief(batch, dropped);
    submitting = true;
    lastSubmitAt = Date.now();
    try {
      // Delivery via the transport-agnostic seam. Under zmx it spawns the zmx-submit wrapper
      // (which types the brief + a settled lone CR and re-arms ?1002/?1006 mouse-tracking);
      // under acp it lands the brief as a war-room-sourced prompt on the Convex hub.
      const sent = await personaSend("arbiter", brief);
      if (!sent.ok) {
        // Delivery failed — cards go BACK on the front of the buffer (standing state, not
        // evaporating asks) and the next tick retries.
        pending.unshift(...batch);
        droppedUnderFlood += dropped;
        console.error(`[turn-end-wake] persona-send to arbiter via ${sent.transport} failed: ${sent.error}`);
        return;
      }
      console.log(`[turn-end-wake] delivered ${batch.length} card(s) to arbiter via ${sent.transport}${dropped ? ` (+${dropped} dropped under flood)` : ""}`);
    } catch (err) {
      pending.unshift(...batch);
      droppedUnderFlood += dropped;
      console.error(`[turn-end-wake] agent sink delivery threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      submitting = false;
    }
  }

  // --- the turn-end monitor (gate → enrich → push) ---
  async function onTransition(t: SessionTransition): Promise<void> {
    if (t.event !== "stop") return;
    const session = sessions.get(t.sessionId);
    const marker = readArbiterMarker();
    const arbiterClaudeId = marker?.claudeSessionId ?? null; // live loop-guard identity (zmx)
    // pi-harness loop-guard identity: a pi Arbiter has no claudeSessionId — the marker
    // carries piSessionId instead (same Podium sessionId, different harness env). The
    // guard matches whichever the seat actually runs under.
    const arbiterPiId = marker?.piSessionId ?? null;
    const arbiterZmxSession = marker?.zmxSession ?? null;
    // The ACP arbiter's live harness (claude) uuid, resolved from the persona registry —
    // the loop-guard identity for the ACP transport (see shouldWakeArbiter). null when the
    // active transport is zmx or the satellite hasn't stamped it yet.
    const arbiterHarnessId = resolvePersona("arbiter").harnessSessionId ?? null;
    const { wake, why } = shouldWakeArbiter(session, t.ts, arbiterClaudeId ?? arbiterPiId, arbiterZmxSession, lastWokeForSession, arbiterHarnessId);
    if (!wake || !session) {
      console.log(`[turn-end-wake] ${t.sessionId} — not waking: ${why}`);
      return;
    }
    // Mark the dedup BEFORE the async prose read — otherwise two rapid stops both slip the
    // gate while the first is still reading. Identity/gating is decided here, synchronously.
    lastWokeForSession.set(t.sessionId, t.ts);
    const label = session.title ?? basename(session.cwd);
    // Enrich the DUMB Stop signal HERE in the engine: attach the RAW last assistant message
    // so the card can be classified without a separate read. Best-effort — a null (journal
    // not yet written, no journal for this session) just ships the card WITHOUT the tail.
    const tail = await readLastAssistantMessage(session.sessionId);
    push({
      name: "session-turn-end",
      kind: "measured",
      value: label,
      note: `turn ended — ${basename(session.cwd)}${session.title ? ` · ${session.title}` : ""} (${session.cwd})`,
      source: "turn-end-monitor",
      repo: "6digit-cordial",
      // Normalized lane (primary key) + harness-native id (prose/journal lookup), carried
      // as the compact identity tail so a signal resolves back to the actual work.
      zmxSession: session.zmxSession,
      harnessSessionId: session.sessionId,
      lastMessage: tail?.text,
      lastMessageCompressed: tail?.compressed,
    });
    // Same gated turn-end → the War Room active-session tracker (Cordial signals bus).
    // Fire-and-forget, best-effort: never gates or delays the Arbiter sink push above.
    void fireTurnEndToBus(session.cwd, label, session.zmxSession, session.sessionId);
    // Say WHICH kind of tail shipped — an operator reading this log should be able to tell a
    // quote from a summary without opening the spool.
    console.log(
      `[turn-end-wake] woke arbiter for ${t.sessionId} (${label})${tail ? (tail.compressed ? " (+last message: MACHINE SUMMARY)" : " (+last message: verbatim)") : ""}`,
    );
  }

  // --- the Podium connection (parallels death-wake: raw WS to standalone :7878) ---
  // `ws` is the ACTIVE socket. `pending` is a replacement opened MAKE-BEFORE-BREAK during a
  // forced cycle: the old socket keeps draining transitions until the new one is live, so a
  // reconnect can never open a window in which Podium broadcasts a stop to nobody. Both
  // sockets run the same message handler while they overlap — a duplicate stop is harmless
  // (the gate de-dups per session), a DROPPED stop is not.
  let ws: WebSocket | null = null;
  let pendingSocket: WebSocket | null = null;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** Silence a socket completely before discarding it, so its onclose can't schedule a rival reconnect. */
  function retire(sock: WebSocket | null): void {
    if (sock == null) return;
    sock.onopen = null;
    sock.onmessage = null;
    sock.onclose = null;
    sock.onerror = null;
    try {
      sock.close();
    } catch {
      /* already gone */
    }
  }

  /**
   * The ONE frame handler, shared by the active socket and by a make-before-break replacement
   * while the two overlap. Deliberately socket-agnostic: which socket carried a stop is
   * irrelevant, and a stop seen twice during an overlap is de-duped by the gate.
   */
  function handleFrame(event: MessageEvent | Event): void {
    // TRANSPORT liveness (frames) and STOP-PATH liveness (transitions) are DIFFERENT signals,
    // and the watchdog below tracks them separately. Podium floods sessions+tool frames every
    // ~5s, so frames prove only that the socket is draining — they do NOT prove the transition
    // channel survived (the 2026-07 failure: 55 minutes of frames, zero stops). But their
    // ABSENCE does prove the socket is dead, which is the one thing the old stop-only watchdog
    // could not tell apart from a merely quiet fleet.
    lastFrameAt = Date.now();
    let msg: {
      kind?: string;
      sessions?: Array<{ sessionId: string; cwd: string; title: string | null; zmxSession?: string; lastActivity?: number; working?: boolean }>;
      transition?: { event?: string; sessionId?: string; ts?: number };
    };
    try {
      msg = JSON.parse(String((event as MessageEvent).data));
    } catch {
      return;
    }
    if (msg.kind === "sessions" && Array.isArray(msg.sessions)) {
      // Snapshot (on connect) + deltas — keep the map fresh so the gate has context and
      // each card can carry the session's normalized zmx lane. Keep the full record so
      // the journal-quiet scanner can see lastActivity + working (pi sessions whose
      // turn-ends never fire a Stop hook are detected HERE, not via transitions).
      for (const s of msg.sessions)
        sessions.set(s.sessionId, { sessionId: s.sessionId, cwd: s.cwd, title: s.title ?? null, zmxSession: s.zmxSession, lastActivity: s.lastActivity, working: s.working });
      return;
    }
    if (msg.kind === "transition" && msg.transition?.sessionId && msg.transition.event === "stop") {
      // A real stop proves the transition channel is intact — clear the strikes the quiet
      // scanner has been accumulating against it.
      synthesizedStrikes = 0;
      // Fire-and-forget: the enrichment (prose read) is async; the push lands when it
      // returns. The spool + buffer tolerate the loose ordering under rapid transitions.
      void onTransition({ sessionId: String(msg.transition.sessionId), event: "stop", ts: typeof msg.transition.ts === "number" ? msg.transition.ts : Date.now() });
    }
  }

  /** Wire a freshly-created socket's close/error handling; shared by both open paths. */
  function wireLifecycle(sock: WebSocket): void {
    sock.onclose = () => {
      if (pendingSocket === sock) pendingSocket = null;
      if (ws !== sock) return; // a retired/overlapping socket closing is expected, not an outage
      ws = null;
      lastFrameAt = 0;
      if (stopped || reconnectTimer != null) return;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, RECONNECT_MS);
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* already closing */
      }
    };
  }

  function connect(): void {
    if (stopped) return;
    const sock = new WebSocket(`${PODIUM_URL.replace(/^http/, "ws")}/events`);
    ws = sock;
    sock.onopen = () => {
      lastFrameAt = Date.now();
      console.log(`[turn-end-wake] watching Podium ${PODIUM_URL} for turn-ends`);
    };
    sock.onmessage = handleFrame;
    wireLifecycle(sock);
  }

  /**
   * Cycle the Podium socket WITHOUT a deaf window. The old watchdog closed the socket and
   * reconnected 3s later; Podium's /events is a live fan-out with no replay, so every stop
   * broadcast inside that gap was lost forever. Measured on 2026-08-01: 11 of 25 stops POSTed
   * across one forced reconnect never reached this process. So: open the replacement FIRST,
   * keep the old socket draining transitions until the new one is live, and only then retire it.
   */
  function forceReconnect(reason: string): void {
    if (stopped || pendingSocket != null) return;
    console.error(`[turn-end-wake] ${reason} — cycling the Podium socket (make-before-break)`);
    const old = ws;
    const sock = new WebSocket(`${PODIUM_URL.replace(/^http/, "ws")}/events`);
    pendingSocket = sock;
    sock.onopen = () => {
      lastFrameAt = Date.now();
      pendingSocket = null;
      // The replacement is live — NOW the old socket can go, with its handlers silenced so
      // its close doesn't schedule a rival reconnect.
      if (old !== sock) retire(old);
      ws = sock;
      console.log(`[turn-end-wake] watching Podium ${PODIUM_URL} for turn-ends (cycled)`);
    };
    // Until promotion BOTH sockets feed the same handler: a duplicate stop is de-duped by the
    // gate, a missed one is gone for good.
    sock.onmessage = handleFrame;
    wireLifecycle(sock);
  }

  // ── THE WATCHDOG, THIRD ATTEMPT (Lars 2026-08-01) ──
  // History, because both earlier versions were wrong in opposite directions:
  //   v1 tracked ANY frame. Podium floods sessions/tool frames every ~5s, so a socket that
  //      was draining the flood while DROPPING transitions read as alive forever — the
  //      14:10 process: 55 minutes, zero fires, zero deliveries.
  //   v2 tracked the STOP TRANSITION and forced a reconnect after 15s without one. But "no
  //      stop in 15s" is the NORMAL state of a quiet fleet, so it fired constantly (112 fires
  //      in one log), and each fire closed the socket and reconnected 3s later. Podium's
  //      /events is a live fan-out with NO replay, so every stop broadcast inside that gap
  //      was lost. Measured: 11 of 25 stops POSTed across one forced reconnect never arrived.
  //      The watchdog meant to protect the turn-end path had become its main source of loss.
  //
  // v3 splits the two signals that v1 and v2 each collapsed into one:
  //   TRANSPORT death — no frames at all for FRAME_SILENCE_MS. Podium ticks sessions every
  //      ~5s, so silence really is death, and unlike v2 a quiet FLEET is not a quiet SOCKET.
  //   STOP-PATH death — frames flowing but transitions gone. The evidence is not "no stop
  //      arrived", it is "a stop was OWED and never arrived": the journal-quiet scanner below
  //      already detects exactly that and synthesizes one. Repeated synthesis while the
  //      transport is healthy means the transition channel specifically is dead, so we cycle
  //      after STOP_PATH_STRIKES of them — and no wake is lost while we wait, because each
  //      synthesized stop already produced its card.
  // Both cycle via forceReconnect (make-before-break), so a fire can no longer cost a stop.
  let lastFrameAt = 0;
  let synthesizedStrikes = 0;
  const FRAME_SILENCE_MS = Number.parseInt(process.env.CORDIAL_TURN_WAKE_FRAME_SILENCE_MS ?? "30000", 10);
  const STOP_PATH_STRIKES = Number.parseInt(process.env.CORDIAL_TURN_WAKE_STOP_STRIKES ?? "3", 10);
  const watchdog = setInterval(() => {
    if (stopped) return;
    if (lastFrameAt !== 0 && Date.now() - lastFrameAt > FRAME_SILENCE_MS) {
      lastFrameAt = 0;
      forceReconnect(`no Podium frame for ${FRAME_SILENCE_MS}ms — transport is dead`);
      return;
    }
    if (synthesizedStrikes >= STOP_PATH_STRIKES) {
      synthesizedStrikes = 0;
      forceReconnect(`${STOP_PATH_STRIKES} turn-ends synthesized with no stop transition — the transition channel looks dead`);
    }
  }, 5000);
  console.log(
    `[turn-end-wake] watchdog armed (transport: no frame for ${FRAME_SILENCE_MS}ms; stop-path: ${STOP_PATH_STRIKES} synthesized turn-ends; both cycle make-before-break)`,
  );

  // ── THE JOURNAL-QUIET SCANNER (Lars 2026-08-01 — pi sessions never fire Stop hooks) ──
  // The wake delivers a card only when Podium emits a stop transition, and Podium emits
  // those only when something POSTs /transitions. Claude Code sessions fire the Stop
  // hook; PI sessions have NO hook — so a pi session's turn-end simply never arrives as
  // a transition, and the wake stays silent even though the session finished and journaled.
  // That is the "sessions around us stop without reporting" Lars saw (comical, koru-pi).
  //
  // This scanner reads the sessions map (fed by the WS snapshot, which carries
  // lastActivity + working): when a session WAS working and its lastActivity goes quiet
  // past the threshold, we synthesize a stop for it — the hook-less fallback, keyed on
  // the same "was working, went quiet" signal death-wake uses for crashes, but for
  // ordinary turn-ends. A clean transition arriving later dedups naturally (the gate
  // checks lastWokeForSession).
  const QUIET_MS = Number.parseInt(process.env.CORDIAL_TURN_QUIET_MS ?? "45000", 10);
  const quietScanner = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    for (const [sessionId, rec] of sessions) {
      if (!rec.working || !rec.lastActivity) continue; // not mid-turn, or no clock
      if (now - rec.lastActivity < QUIET_MS) continue; // still turning
      // Was working, went quiet past the threshold, no stop arrived. Synthesize one.
      sessions.set(sessionId, { ...rec, working: false });
      console.log(`[turn-end-wake] journal-quiet: ${sessionId} working→idle ${Math.round((now - rec.lastActivity) / 1000)}s no stop — synthesizing`);
      // A synthesized stop is a stop that was OWED and never arrived — the only honest
      // evidence that the transition channel (not merely the fleet) has gone quiet. The
      // watchdog cycles the socket after STOP_PATH_STRIKES of these; the card itself is
      // already safe, so counting strikes costs no wake.
      synthesizedStrikes++;
      void onTransition({ sessionId, event: "stop", ts: now });
    }
  }, Math.min(QUIET_MS, 15000));
  console.log(`[turn-end-wake] journal-quiet scanner armed (working→quiet ${QUIET_MS}ms)`);

  connect();
  const timer = setInterval(() => void flush(), Math.max(SINK_CLOCK_MS, CLAMP_MIN_SUBMIT_INTERVAL_MS));
  console.log(
    `[turn-end-wake] agent sink live (clock ${SINK_CLOCK_MS}ms, clamp: ≥${CLAMP_MIN_SUBMIT_INTERVAL_MS}ms between submits, ≤${CLAMP_MAX_CARDS_PER_SUBMIT} cards/brief, ≤${CLAMP_MAX_PENDING} buffered)`,
  );

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      clearInterval(watchdog);
      clearInterval(quietScanner);
      if (reconnectTimer != null) clearTimeout(reconnectTimer);
      // Both the active socket and any half-open make-before-break replacement.
      retire(ws);
      retire(pendingSocket);
    },
  };
}
