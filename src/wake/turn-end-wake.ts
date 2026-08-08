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

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { spawn } from "bun";
import { BACKPLANE_AGENT_WHY, isBackplaneAgentSession } from "./backplane";
import { readArbiterMarker } from "./arbiter-marker";
import { discoverZmxDir } from "./zmx-discover";
// The agent sink's queue of record. The spool FILE holds the cards; this module owns the
// cursor, the staleness horizon and the seat-claim collapse. See its header for the
// incident that moved the queue out of memory and onto disk.
import * as spool from "./agent-spool";
// NOTE: no inference import here, deliberately. The Arbiter's feed contains NO model output
// — see trimTailForBrief below for the ruling that removed it.
// The transport-agnostic delivery seam. The agent sink no longer hardwires zmx-submit —
// it addresses the "arbiter" PERSONA and persona-send resolves the active transport
// (zmx TUI injection or the ACP hub) from the registry + live markers. An absolute-path
// cross-repo import; the SEND fork lives once, shared with serve.ts.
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
// Which harnesses have been seen reporting their own turn-ends (see reportingHarnesses).
const REPORTING_HARNESSES_PATH = join(STORE_DIR, "wake-reporting-harnesses.json");

/** The remembered set, or an empty one on a first run / unreadable file. Never throws. */
function loadReportingHarnesses(): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(REPORTING_HARNESSES_PATH, "utf8"));
    if (Array.isArray(raw)) return new Set(raw.filter((h): h is string => typeof h === "string"));
  } catch {
    /* first run, or unreadable — re-learn from observation */
  }
  return new Set();
}
// Backplane coordination agents (Victoria) never wake the Arbiter — by IDENTITY, not by
// cwd. See backplane.ts for why the old cwd lens swallowed every commissioned worker in
// her repo while never once matching her.
const RECONNECT_MS = 3000;

// The clock period is tunable (how chatty the arbiter's ambient feed is)…
const SINK_CLOCK_MS = Number.parseInt(process.env.CORDIAL_AGENT_SINK_CLOCK_MS ?? "30000", 10);
// …but the max-rate clamp is a CODE CONSTANT, deliberately not env-tunable: the mechanical
// backstop that survives any misconfiguration. No matter what the clock says, the sink will
// never submit more often than this or more cards than this per brief.
//
// There is no buffer ceiling any more because there is no buffer: the spool FILE is the
// queue (agent-spool.ts), so the equivalent bound is the staleness horizon plus the
// seat-claim collapse, both applied at read time.
const CLAMP_MIN_SUBMIT_INTERVAL_MS = 10_000;
const CLAMP_MAX_CARDS_PER_SUBMIT = spool.RESUME_MAX_CARDS;
// Per-session wake de-dup — a session that ends turns rapidly must not spam the Arbiter.
const WAKE_DEDUP_MS = Number.parseInt(process.env.CORDIAL_TURN_WAKE_DEDUP_MS ?? "120000", 10);

// The prose CLI reads the last assistant message off the session journal for us — we do NOT
// reinvent journal parsing (bare `prose`, resolved on PATH exactly like `zmx`; overridable).
const PROSE_BIN = process.env.CORDIAL_PROSE_BIN ?? "prose";
// A hung prose must never wedge the wake service; a slow read just means no tail this card.
const PROSE_READ_TIMEOUT_MS = Number.parseInt(process.env.CORDIAL_PROSE_READ_TIMEOUT_MS ?? "8000", 10);

// ── THE ARBITER'S FEED CARRIES NO MODEL OUTPUT (Lars + Arbiter, 2026-08-02) ──────
// This file used to hand a long last message to an LLM and ship the summary as the tail.
// Two rulings killed that, in order:
//   1. never silently paraphrase — a literal "PONG" arrived as "Sent PONG as a
//      keepalive/connectivity acknowledgment", and once as "No clear content.";
//   2. and then: no semantic compression in the feed AT ALL. The marked-compression path
//      still fell back to the full raw whenever the model failed, so a 3k-word review
//      shipped a ~15k-char tail and flooded the brief — the failure mode it was supposed
//      to prevent, arriving by the fallback door.
// What replaced it is a VERBATIM TRIM: the worker's own words, cut at a paragraph
// boundary, with the cut named on the card. No model, no network, no cost, no latency,
// and nothing in the Arbiter's feed that the worker did not actually write. The full
// message is always one `prose session <id>` away — the card is a peek, never the record.

/** Longest tail we ship whole: at or below this, the message rides exactly as written. */
function verbatimMaxChars(): number {
  const n = Number.parseInt(process.env.SIGNAL_VERBATIM_MAX_CHARS ?? "1000", 10);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
}

/** Hard ceiling on a TRIMMED tail. Slightly above the verbatim limit so a trim can keep a
 *  whole final paragraph rather than dropping it for a few characters. */
function trimMaxChars(): number {
  const n = Number.parseInt(process.env.SIGNAL_TAIL_TRIM_MAX_CHARS ?? "1200", 10);
  return Number.isFinite(n) && n > 0 ? n : 1200;
}

/** How many trailing paragraphs a trimmed tail may keep — the conclusion, not the essay.
 *  Env-tunable and read at call time, like the two size knobs above: these three shape the
 *  same feed and a reader tuning it should not have to discover that one of them is a code
 *  constant (Arbiter ruling 2026-08-02). */
function trimMaxParagraphs(): number {
  const n = Number.parseInt(process.env.SIGNAL_TAIL_MAX_PARAGRAPHS ?? "4", 10);
  return Number.isFinite(n) && n > 0 ? n : 4;
}

/**
 * A card tail plus the facts the reader needs about it: are these the worker's exact words in
 * full, or the tail end of them — and if trimmed, how much was cut. Anything that renders a
 * tail carries this through, so an unlabelled or unattributed tail is unrepresentable.
 *
 * `text` is ALWAYS a literal substring of what the worker wrote. There is no path that puts
 * generated prose in this field.
 */
export type Tail = { text: string; trimmed: boolean; cutChars: number };

/**
 * The tail for a raw last assistant message — pure, synchronous, no network.
 *
 *   • at or below the verbatim threshold → the message exactly as written;
 *   • above it → the LAST few paragraphs, cut at a paragraph boundary and capped, marked
 *     `trimmed` with the number of characters removed so the card can say what it dropped.
 *
 * We keep the END rather than the beginning: a worker's conclusion, verdict and final ask
 * live at the bottom of the message, which is precisely what a supervisor triages on.
 *
 * A single trailing paragraph longer than the cap has no boundary to cut at, so it is cut
 * mid-paragraph — at a line break where one exists, else on the character. Still the worker's
 * words, still marked, still counted.
 */
export function trimTailForBrief(raw: string): Tail {
  const whole = (text: string): Tail => ({ text, trimmed: false, cutChars: 0 });
  if (!raw || !raw.trim()) return whole(raw);
  const body = raw.trim();
  if (body.length <= verbatimMaxChars()) return whole(body === raw ? raw : body);

  const cap = trimMaxChars();
  const maxParagraphs = trimMaxParagraphs();
  const paragraphs = body.split(/\n\s*\n/);
  const kept: string[] = [];
  let total = 0;
  for (let i = paragraphs.length - 1; i >= 0 && kept.length < maxParagraphs; i--) {
    const p = paragraphs[i]!;
    const cost = total === 0 ? p.length : p.length + 2; // the "\n\n" we'd re-add
    if (total + cost > cap) break;
    kept.unshift(p);
    total += cost;
  }

  let text: string;
  if (kept.length > 0) {
    text = kept.join("\n\n");
  } else {
    // The final paragraph alone overruns the cap, so there is no boundary to honour — cut it
    // and say so (Arbiter 2026-08-02: cut-and-marked is correct here). We still take the
    // cheap tidy-ups when they are sitting right there: start at a line break, else at the
    // first sentence end, but only if one appears in the first stretch of the slice — a
    // boundary hunted far into the text would throw away content to buy neatness.
    const last = paragraphs[paragraphs.length - 1]!;
    const slice = last.slice(Math.max(0, last.length - cap));
    const TIDY_WINDOW = 200; // how far in we'll look before giving up and cutting flat
    const nl = slice.indexOf("\n");
    if (nl >= 0 && nl < TIDY_WINDOW) {
      text = slice.slice(nl + 1).trimStart();
    } else {
      const sentence = slice.slice(0, TIDY_WINDOW).search(/[.!?]["')\]]?\s/);
      text = (sentence >= 0 ? slice.slice(sentence).replace(/^[^\s]*\s+/, "") : slice).trimStart();
    }
  }
  const cutChars = body.length - text.length;
  // A "trim" that removed nothing is just the whole message — don't claim a cut we didn't make.
  if (cutChars <= 0) return whole(body);
  return { text, trimmed: true, cutChars };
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
   * TRUE when `lastMessage` is the TAIL END of a longer message rather than the whole of it.
   * Always still the worker's literal words — the feed carries no machine summaries — but the
   * reader is told, and told how much was dropped, so a trimmed tail is never mistaken for a
   * complete one.
   */
  lastMessageTrimmed?: boolean;
  /** Characters removed by the trim; rendered on the card so the cut is named, never implied. */
  lastMessageCutChars?: number;
  /**
   * WHICH PATH produced this card. "hook" = the worker reported its own turn-end. "journal-quiet"
   * = nothing reported and the scanner INFERRED the turn-end from the journal going quiet with a
   * terminal assistant message — a checked guess, not the worker's word.
   *
   * Added 2026-08-02 because the Arbiter had to ask which path caught a live opencode card, and
   * answering took log archaeology plus a read of the source. A card that cannot say where it
   * came from makes its own provenance unfalsifiable, which is the whole failure family this
   * organ keeps hitting. Absent on older spooled cards.
   */
  origin?: "hook" | "journal-quiet";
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
  // A synthesized card is an INFERENCE that passed the terminal-state check, not a report from
  // the worker. Say so on the face of the card: the Arbiter weighs the two differently, and a
  // guess that reads like a report is the misquote problem one level up.
  const origin = c.origin === "journal-quiet" ? " · inferred (journal-quiet, no hook)" : "";
  const note = c.note ? ` — ${c.note}` : "";
  const header = `⚡ ${c.name}${val} (${c.kind}${tk})${src}${origin}${note}${identityTail(c)}`;
  // The last assistant message rides BELOW the card header — the peek that lets the Arbiter
  // classify done/blocked/asked-a-question without a separate read. Omitted entirely when
  // unavailable (journal not yet written).
  //
  // THE LABEL IS NOT DECORATION. Both tails are the worker's literal words; the label says
  // whether they are ALL of them. The Arbiter quotes these tails to Lars, so a trimmed tail
  // read as complete is a misquote two hops later — hence the cut is named, with the one
  // command that returns the whole thing.
  const said = c.lastMessage
    ? c.lastMessageTrimmed
      ? `\n    ↳ last message (verbatim, trimmed — ${c.lastMessageCutChars ?? 0} chars cut${c.harnessSessionId ? ` · full tail: prose session ${c.harnessSessionId}` : ""}) ⤵\n${c.lastMessage}`
      : `\n    ↳ last message (verbatim) ⤵\n${c.lastMessage}`
    : "";
  return `${header}${said}`;
}

/**
 * One submitted brief per clock period: header, one line per card, signature.
 *
 * `held` is the ONE LINE naming what the sink deleted on the way here — a count and the age
 * of the oldest, never the cards (agent-spool.ts owns the wording). A brief may carry it
 * with ZERO cards: that is precisely the seat-claim case, where the entire backlog was past
 * the horizon and the honest report is one sentence rather than three hundred briefs.
 */
export function composeBrief(cards: Card[], held: string | null): string {
  const lines = cards.map(describeCard);
  const body = lines.length ? `\n${lines.join("\n")}` : "";
  const missed = held ? `\n${held}` : "";
  return `SIGNALS — ${cards.length} card(s) on your agent sink:${body}${missed}\n` + `— cordial signals bus (agent sink)`;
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
 * The message is then sized for the brief by `trimTailForBrief` — whole if short, else its
 * last few paragraphs, marked. That step is pure and local: no model is consulted anywhere on
 * this path, so what reaches the Arbiter is always the worker's own words. Judgment stays the
 * ARBITER's — this layer only decides how much of the message fits on a card.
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
    // Whole if short; above the threshold, a MARKED verbatim trim. Never a summary.
    return trimTailForBrief(raw);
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

type SessionRecord = { sessionId: string; cwd: string; title: string | null; zmxSession?: string; lastActivity?: number; working?: boolean; harness?: string };
type SessionTransition = {
  sessionId: string;
  event: "stop" | "beat" | "dead";
  ts: number;
  /**
   * TRUE when the journal-quiet scanner invented this stop because no hook ever fired, rather
   * than a worker actually reporting a turn-end. A synthesized stop is a GUESS and must earn
   * its wake by proving the turn finished — see the terminal-state check in onTransition.
   */
  synthesized?: boolean;
};

/**
 * Is this stop a real TURN-END, or a session that merely went quiet?
 *
 * THE RULING (Arbiter 2026-08-02, queue: scanner-wedge-vs-finished). A hook-fired stop is the
 * worker ASSERTING its turn ended — always a turn-end, and enrichment stays best-effort.
 * A SYNTHESIZED stop is the journal-quiet scanner GUESSING from "was working, went quiet",
 * which cannot tell a finished hook-less session from one that is thinking slowly or wedged
 * (healthy long-thinking turns routinely outlast QUIET_MS).
 *
 * The tiebreaker is the journal's terminal state: a terminal ASSISTANT message means the
 * worker had its say and the turn is over. Without one, no stop was ever owed — so no card,
 * because a wedge dressed as a turn-end lies about the fleet. Wedges belong to death-wake and
 * the fleet board.
 */
/**
 * Has this session gone quiet after having been seen mid-turn?
 *
 * The scanner used to ask `rec.working === true && age >= QUIET_MS`, reading `working`
 * INSTANTANEOUSLY off the latest Podium frame. Both sources compute `working` as
 * `stopReason is a tool call && age < SPINNER_WINDOW (18s)`, so `working` is already false by
 * 18s — while the scanner wanted it still true at 45s. The two conditions could never hold at
 * the same moment, and the scanner built to catch hook-less pi turn-ends fired exactly zero
 * times in its lifetime (verified against the whole wake log, 2026-08-02).
 *
 * The fix is to latch the observation instead of sampling it: remember WHEN we last saw the
 * session working, then fire on quiet. `sawWorkingAt` is that memory. This only decides that a
 * session is a CANDIDATE — isTurnEnd still decides whether it finished or is merely wedged.
 */
export function isQuietCandidate(
  rec: { working?: boolean; lastActivity?: number } | undefined,
  sawWorkingAt: number | undefined,
  now: number,
  quietMs: number,
): boolean {
  if (rec == null || sawWorkingAt === undefined) return false;
  if (rec.working === true) return false; // still turning right now
  if (!rec.lastActivity) return false; // no clock to judge quiet against
  return now - rec.lastActivity >= quietMs;
}

export function isTurnEnd(synthesized: boolean, hasTerminalAssistantMessage: boolean): { turnEnd: boolean; why: string } {
  if (!synthesized) return { turnEnd: true, why: "hook-fired stop — the worker reported its own turn-end" };
  if (hasTerminalAssistantMessage) return { turnEnd: true, why: "synthesized, terminal assistant message — finished but hook-less" };
  return { turnEnd: false, why: "synthesized, no terminal assistant message — slow/thinking/wedged, not a turn-end" };
}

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
  if (isBackplaneAgentSession(session.sessionId)) return { wake: false, why: BACKPLANE_AGENT_WHY };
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
  // When we last SAW a session mid-turn. Latched from the frames, because `working` decays
  // after ~18s and cannot be sampled at quiet-time — see isQuietCandidate.
  const sawWorkingAt = new Map<string, number>();
  // Harnesses observed POSTing at least one real stop. The journal-quiet scanner stands down
  // for these — see the scanner's header for why guessing at a harness that reports is
  // strictly worse than staying quiet.
  //
  // DURABLE, because the knowledge is slower to earn than the process is to restart: a fresh
  // process knows nothing, and until a harness's first stop arrives the scanner would guess at
  // it again. Measured — a restart at 01:14 produced exactly one false turn-end for a
  // claude-code session at 01:15, before claude-code's first stop taught the set. Learning
  // that survives the restart closes that window; the file is a cache of observations, still
  // never a hardcoded list.
  const reportingHarnesses = loadReportingHarnesses();
  function rememberReportingHarness(harness: string): void {
    reportingHarnesses.add(harness);
    try {
      mkdirSync(STORE_DIR, { recursive: true });
      writeFileSync(REPORTING_HARNESSES_PATH, JSON.stringify([...reportingHarnesses]));
    } catch (err) {
      console.error(`[turn-end-wake] could not persist reporting harnesses (${err instanceof Error ? err.message : String(err)}) — the next restart will re-learn`);
    }
  }
  // The sink has NO in-memory queue. Cards live on the spool file and nowhere else, so
  // truncating ~/.6digit-cordial/agent-spool.jsonl stops a drain dead — the lever a human
  // reaches for at 3am is now the lever that works. See agent-spool.ts for the whole story.
  //
  // `resuming` is the seat-claim flag: true until the first successful delivery, and set
  // again by every hold. It survives a failed send on purpose — a send that threw did not
  // reach the seat, so the next attempt is still the claim.
  let resuming = true;
  let lastSubmitAt = 0;
  let submitting = false;
  let lastHoldReason: string | null = null;

  // --- the agent sink (spool IS the queue; horizon at read time; clamped delivery) ---
  function push(card: Card): void {
    try {
      spool.append("turn-end", card);
    } catch (err) {
      console.error(`[turn-end-wake] agent spool append FAILED for ${card.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function hold(reason: string): void {
    // A hold means the seat is not there. Whatever piles up during it is a BACKLOG, and the
    // return is a seat-claim — so re-arm the collapse.
    resuming = true;
    if (lastHoldReason !== reason) {
      lastHoldReason = reason;
      console.log(`[turn-end-wake] agent sink holding — ${reason}`);
    }
  }

  async function flush(): Promise<void> {
    if (submitting) return;
    // READ FIRST, and read from the FILE. A drain that finds nothing costs one small
    // readFileSync and never touches persona resolution or spawns `zmx list`.
    //
    // The horizon is applied HERE, at read time: cards past it are deleted on the way out of
    // the file, never delivered, never archived. On a seat-claim the rest of the backlog is
    // collapsed to the newest RESUME_MAX_CARDS. Both are reported as ONE line, never as cards.
    const now = Date.now();
    const drained = spool.take({ sink: "turn-end", want: CLAMP_MAX_CARDS_PER_SUBMIT, resume: resuming, now });
    const held = spool.heldSummary(drained, now);
    if (drained.cards.length === 0 && held == null) {
      // Nothing to say. Still advance past whatever we stepped over (other sink's lines,
      // junk) so the next pass doesn't rescan it — but only when the seat could have taken
      // it, otherwise a hold would silently eat cards it never delivered.
      return;
    }
    // Resolve the arbiter persona live — the active transport (zmx | herdr | acp) and its
    // coordinates re-read every tick, so a re-pointed registry/marker takes effect with
    // no restart. persona-send owns the actual dispatch; here we only gate + hold.
    const r = resolvePersona("arbiter");
    if (r.transport === "zmx") {
      // zmx: hold when the marked TUI lane is gone. A seat that blinks out loses nothing
      // inside the horizon — the cards are still on the file and the next tick retries.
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
      // API's own inventory and fails loud if the marker is stale, which leaves the cursor
      // uncommitted so the cards are still on the file for the next tick. Here we only gate
      // on the coordinate existing.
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

    const batch = drained.cards as Card[];
    const brief = composeBrief(batch, held);
    submitting = true;
    lastSubmitAt = Date.now();
    try {
      // Delivery via the transport-agnostic seam. Under zmx it spawns the zmx-submit wrapper
      // (which types the brief + a settled lone CR and re-arms ?1002/?1006 mouse-tracking);
      // under acp it lands the brief as a war-room-sourced prompt on the Convex hub.
      const sent = await personaSend("arbiter", brief);
      if (!sent.ok) {
        // Delivery failed. The cursor is NOT committed, so the cards are still on the file
        // (standing state, not evaporating asks) and the next tick retries them.
        console.error(`[turn-end-wake] persona-send to arbiter via ${sent.transport} failed: ${sent.error}`);
        return;
      }
      // Delivered — only now does the queue actually move.
      spool.commitCursor("turn-end", drained.cursor);
      resuming = false;
      console.log(
        `[turn-end-wake] delivered ${batch.length} card(s) to arbiter via ${sent.transport}${drained.expired || drained.shed ? ` (+${drained.expired + drained.shed} stale card(s) deleted, not delivered)` : ""}`,
      );
    } catch (err) {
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
    // omp-harness loop-guard identity: OMP is pi's descendant (same Podium sessionId,
    // own root). mark-self derives its id from the on-disk journal and stamps it
    // here; the id guard below therefore excludes the OMP Arbiter's own turn-ends
    // the same way it does pi's — closing the OMP self-wake loop.
    const arbiterOmpId = marker?.ompSessionId ?? null;
    const arbiterZmxSession = marker?.zmxSession ?? null;
    // The ACP arbiter's live harness (claude) uuid, resolved from the persona registry —
    // the loop-guard identity for the ACP transport (see shouldWakeArbiter). null when the
    // active transport is zmx or the satellite hasn't stamped it yet.
    const arbiterHarnessId = resolvePersona("arbiter").harnessSessionId ?? null;
    const { wake, why } = shouldWakeArbiter(session, t.ts, arbiterClaudeId ?? arbiterPiId ?? arbiterOmpId, arbiterZmxSession, lastWokeForSession, arbiterHarnessId);
    if (!wake || !session) {
      console.log(`[turn-end-wake] ${t.sessionId} — not waking: ${why}`);
      return;
    }
    // Mark the dedup BEFORE the async prose read — otherwise two rapid stops both slip the
    // gate while the first is still reading. Identity/gating is decided here, synchronously.
    const prevWoke = lastWokeForSession.get(t.sessionId);
    lastWokeForSession.set(t.sessionId, t.ts);
    const label = session.title ?? basename(session.cwd);
    // Enrich the DUMB Stop signal HERE in the engine: attach the RAW last assistant message
    // so the card can be classified without a separate read. Best-effort — a null (journal
    // not yet written, no journal for this session) just ships the card WITHOUT the tail.
    const tail = await readLastAssistantMessage(session.sessionId);

    // ── FINISHED vs WEDGED (Arbiter ruling 2026-08-02: scanner-wedge-vs-finished) ──────
    // Only for SYNTHESIZED stops. The scanner fires on "was working, went quiet", which
    // cannot by itself tell a hook-less session that FINISHED from one that is merely slow,
    // thinking, or wedged mid-turn — a healthy long-thinking turn routinely outlasts
    // QUIET_MS. Waking on both makes the card lie about the fleet: a wedge arrives dressed
    // as a turn-end.
    //
    // The tiebreaker is the journal's TERMINAL STATE, which is exactly what the tail read
    // above already establishes: a terminal ASSISTANT message means the worker had its say
    // and the turn is over → wake. No terminal assistant entry (the tail is a user turn, a
    // tool result, or nothing yet) means no stop was ever owed → NOT a turn-end → no card.
    // Wedges are death-wake's and the fleet board's business, not this organ's.
    //
    // A real hook-fired stop is unaffected: the worker ASSERTED the turn ended, so
    // enrichment stays best-effort and a missing tail never blocks the wake.
    const verdict = isTurnEnd(t.synthesized === true, tail != null);
    if (!verdict.turnEnd) {
      // Release the dedup we just took — this was not a wake, and a genuine stop arriving
      // moments later must not be swallowed as a duplicate of a decision we didn't make.
      if (prevWoke === undefined) lastWokeForSession.delete(t.sessionId);
      else lastWokeForSession.set(t.sessionId, prevWoke);
      console.log(`[turn-end-wake] possible-wedge: ${t.sessionId} (${label}) — not waking: ${verdict.why}`);
      return;
    }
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
      lastMessageTrimmed: tail?.trimmed,
      lastMessageCutChars: tail?.cutChars,
      origin: t.synthesized === true ? "journal-quiet" : "hook",
    });
    // Same gated turn-end → the War Room active-session tracker (Cordial signals bus).
    // Fire-and-forget, best-effort: never gates or delays the Arbiter sink push above.
    void fireTurnEndToBus(session.cwd, label, session.zmxSession, session.sessionId);
    // Say WHICH kind of tail shipped — an operator reading this log should be able to tell a
    // quote from a summary without opening the spool.
    console.log(
      `[turn-end-wake] woke arbiter for ${t.sessionId} (${label})${tail ? (tail.trimmed ? ` (+last message: verbatim, trimmed −${tail.cutChars} chars)` : " (+last message: verbatim)") : ""}`,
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
      sessions?: Array<{ sessionId: string; cwd: string; title: string | null; zmxSession?: string; lastActivity?: number; working?: boolean; harness?: string }>;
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
      for (const s of msg.sessions) {
        sessions.set(s.sessionId, { sessionId: s.sessionId, cwd: s.cwd, title: s.title ?? null, zmxSession: s.zmxSession, lastActivity: s.lastActivity, working: s.working, harness: s.harness });
        // LATCH the mid-turn observation. `working` is only true for ~18s after the last
        // journal write, so the quiet scanner cannot sample it 45s later — it has to
        // remember (see isQuietCandidate).
        if (s.working === true) sawWorkingAt.set(s.sessionId, Date.now());
      }
      return;
    }
    if (msg.kind === "transition" && msg.transition?.sessionId && msg.transition.event === "stop") {
      // A real stop proves the transition channel is intact — clear the strikes the quiet
      // scanner has been accumulating against it.
      synthesizedStrikes = 0;
      // …and this session reported for itself, so it is not a scanner candidate. Dropping the
      // latch here is what keeps the scanner to its actual job: sessions that never report.
      const stopped = String(msg.transition.sessionId);
      sawWorkingAt.delete(stopped);
      // LEARN which harnesses report for themselves. One real stop from any session of a
      // harness proves that harness has a working stop mechanism, and the scanner stands down
      // for all of them — see reportingHarnesses. Observed, never hardcoded: a new harness
      // gets covered until it demonstrates otherwise.
      const h = sessions.get(stopped)?.harness;
      if (h && !reportingHarnesses.has(h)) {
        rememberReportingHarness(h);
        console.log(`[turn-end-wake] harness "${h}" reports its own turn-ends — journal-quiet scanner stands down for it (remembered)`);
      }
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

  // ── THE JOURNAL-QUIET SCANNER — for harnesses with NO stop mechanism at all ──────────
  //
  // WHAT THIS IS NOT (corrected 2026-08-02, Arbiter ruling). It was written and commented as
  // the fallback for "pi sessions, which have NO hook". That is no longer true and the claim
  // had to go: pi ships ~/.pi/agent/extensions/podium-turn-signal.ts and fires real stops on
  // agent_settled — measured, 10 distinct pi sessions have POSTed stops. Worse, the trigger
  // never worked: it asked for `working === true` at QUIET_MS (45s), while both sources
  // compute `working` as `age < SPINNER_WINDOW (18s)`. Those cannot both hold, and the
  // scanner fired ZERO times in its entire lifetime — a dead path advertising a job it was
  // not doing, which is the silent-failure class this codebase keeps paying for.
  //
  // WHAT IT IS. There ARE harnesses with no stop mechanism whatsoever: of the 4 opencode
  // sessions Podium currently knows, NONE has ever POSTed a stop, versus claude-code and pi
  // which both do. For those sessions a turn-end genuinely never arrives as a transition, and
  // this scanner is the only thing that would ever card them. It also catches a stop lost in
  // transit (Podium down when the hook fired, the hook's 2s POST timing out).
  //
  // It is NOT the answer to a dead transport — that is the watchdog's job, and conflating the
  // two is what produced the reconnect-storm bug.
  //
  // HOW IT TRIGGERS NOW. The mid-turn observation is LATCHED from the frames (sawWorkingAt)
  // instead of sampled at quiet-time, so the decayed `working` flag no longer makes the
  // condition unsatisfiable. And "went quiet" remains a CANDIDATE, never a verdict: every stop
  // from here is marked `synthesized`, and onTransition makes it prove the turn actually ended
  // (a terminal assistant message) before any card ships. A clean transition arriving later
  // dedups naturally (the gate checks lastWokeForSession).
  //
  // AND IT STANDS DOWN FOR ANY HARNESS THAT REPORTS. Measured the first time the fixed trigger
  // ran (2026-08-02): it fired on a claude-code session that was MID-TURN, whose journal ended
  // in an ordinary assistant text message — and the terminal-state check passed it as
  // "finished", producing exactly the false turn-end this scanner is forbidden to produce.
  // That is not a tuning problem: in a journal, a mid-turn assistant message is INDISTINGUISH-
  // ABLE from a finished one (Podium agreed — pendingTool was null, the session simply hadn't
  // called its next tool yet). The only reliable end-of-turn signal for such a harness is its
  // own stop hook, which claude-code and pi both have and both use.
  //
  // So the scanner covers only harnesses that have never been observed reporting a stop (of
  // the 4 opencode sessions Podium knows, none ever has). One real stop from any session of a
  // harness retires the guesswork for that whole harness, permanently, in this process.
  // Learned by observation, never a hardcoded list.
  const QUIET_MS = Number.parseInt(process.env.CORDIAL_TURN_QUIET_MS ?? "45000", 10);
  const quietScanner = setInterval(() => {
    if (stopped) return;
    const now = Date.now();
    for (const [sessionId, seenAt] of [...sawWorkingAt]) {
      const rec = sessions.get(sessionId);
      // A harness that reports its own turn-ends needs no guess, and guessing produces the
      // false turn-end documented above. Drop the latch and never look at it again.
      if (rec?.harness && reportingHarnesses.has(rec.harness)) {
        sawWorkingAt.delete(sessionId);
        continue;
      }
      if (!isQuietCandidate(rec, seenAt, now, QUIET_MS)) continue;
      // Seen mid-turn, now quiet past the threshold, and no stop ever arrived. Propose a
      // stop — the terminal-state check in onTransition decides turn-end vs wedge.
      // Clear the latch either way: this candidate has had its one chance, and re-proposing
      // it every tick would spam the check for a session that simply ended long ago.
      sawWorkingAt.delete(sessionId);
      console.log(`[turn-end-wake] journal-quiet: ${sessionId} quiet ${Math.round((now - (rec?.lastActivity ?? now)) / 1000)}s with no stop — checking terminal state`);
      // A synthesized stop is a stop that was OWED and never arrived — the only honest
      // evidence that the transition channel (not merely the fleet) has gone quiet. The
      // watchdog cycles the socket after STOP_PATH_STRIKES of these; the card itself is
      // already safe, so counting strikes costs no wake.
      synthesizedStrikes++;
      void onTransition({ sessionId, event: "stop", ts: now, synthesized: true });
    }
  }, Math.min(QUIET_MS, 15000));
  console.log(`[turn-end-wake] journal-quiet scanner armed (working→quiet ${QUIET_MS}ms)`);

  connect();
  const timer = setInterval(() => {
    void flush();
    // Housekeeping, NOT part of delivery: keep the file a horizon-wide window rather than an
    // archive. It has to ride the clock, not a successful send — the case where the spool is
    // fat is exactly the case where nothing is being delivered, so hanging compaction off a
    // delivery leaves the biggest files alone forever. No-ops (one stat) unless the spool is
    // over the threshold AND every sink is caught up.
    spool.compact();
  }, Math.max(SINK_CLOCK_MS, CLAMP_MIN_SUBMIT_INTERVAL_MS));
  console.log(
    `[turn-end-wake] agent sink live (clock ${SINK_CLOCK_MS}ms, clamp: ≥${CLAMP_MIN_SUBMIT_INTERVAL_MS}ms between submits, ≤${CLAMP_MAX_CARDS_PER_SUBMIT} cards/brief; queue of record is ${spool.SPOOL_PATH}, horizon ${spool.humanAge(spool.HORIZON_MS)})`,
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
