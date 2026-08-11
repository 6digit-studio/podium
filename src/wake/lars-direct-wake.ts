// lars-direct-wake.ts — the supervisor's half of the LARS-DIRECT wake: Lars's direct
// messages to any worker, surfaced into the Arbiter's agent sink the moment they happen.
//
// The wake chain (mirrors turn-end-wake exactly): a human prompt is submitted to a worker
// session → its UserPromptSubmit hook POSTs the prompt verbatim to Podium
// (:7878/prompts) → Podium relays it on /events as {kind:"prompt"} → THIS organ applies
// the ATTRIBUTION GATE and delivers the passers as cards into the marked Arbiter
// session's TUI through the same spool-first, clamped agent-sink pattern.
//
// THE ATTRIBUTION GATE IS THE WHOLE TRICK (frag-provenance-marker, inverted — and
// earned the hard way 2026-08-11): a prompt may be called Lars's words ONLY when the
// hook ATTESTED a human submitted it (`source:"human"`). A bare unmarked prompt is no
// evidence of who typed — the bettermaker loop's `herdr agent prompt` paste of
// /bettermaker surfaced as "⚡ lars-direct … — Lars → session" three times and ran real
// uncommissioned work under a false 'Lars said' label. So: programmatic source or an
// ABSENT source never surfaces as Lars (see shouldSurfacePrompt). On top of the
// attestation, the marker filter still applies — 📨 for fleet-routed deliveries
// (Arbiter cues, agent-sink briefs, wakes), 🎙 for voice; a fleet-routed cue pasted by
// hand carries its sentinel and is never Lars-at-this-worker. The narrator's
// readLarsVerbatim (6digit-cordial) uses the marker half of this filter; this organ is
// its proactive twin — instead of the Arbiter polling each session's lastPrompt, the
// steer is pushed the moment it lands
// (belief: 6digit-arbiter/concepts/frag-arbiter-read-lars-direct.md).
//
// Lars's words ride the card VERBATIM — never compressed, never de-watered. The
// de-watering doctrine (turn-end-wake) exists for agent output; what Lars said IS the
// payload here and must survive word for word.
//
// It lives in the STANDALONE WAKE SERVICE (com.6digit.wake) beside turn-end-wake and
// death-wake — a third sibling organ with its own Podium WS and its own clamped sink,
// the same shape death-wake already established. It does NOT double-deliver anything:
// turn-end cards and prompt cards are different event classes with one consumer each.

import { basename } from "node:path";
// The transport-agnostic delivery seam — the same import turn-end-wake uses. This organ
// once read marker.zmxSession directly, which was null under herdr, so it held every card
// with "no arbiter marked". persona-send resolves the seat's ACTIVE road (a herdr pane or
// ACP) from the registry + marker. Same absolute-path import.
import { personaSend, resolvePersona } from "/Users/larsde/src/6digit-cordial/src/bun/persona-send";
import { BACKPLANE_AGENT_WHY, isBackplaneAgentSession } from "./backplane";
// The agent sink's queue of record — the same module and the same shared spool file the
// turn-end organ drains, with this organ's own cursor. See agent-spool.ts for the horizon.
import * as spool from "./agent-spool";

const PODIUM_URL = process.env.CORDIAL_PODIUM_URL ?? "http://127.0.0.1:7878";
// The Cordial signals bus (:6285) — a passing Lars-direct steer is ALSO fired there so
// the War Room signals column shows it. SURFACE-ONLY route (see signals/lars-direct.signal):
// Arbiter delivery stays via this organ's own sink, the same no-double-delivery doctrine
// as session-turn-end. Best-effort — a down bus never blocks the Arbiter delivery.
const SIGNALS_URL = process.env.CORDIAL_SIGNALS_URL ?? "http://127.0.0.1:6285";
const SIGNALS_FIRE_TIMEOUT_MS = Number.parseInt(process.env.CORDIAL_SIGNALS_FIRE_TIMEOUT_MS ?? "2500", 10);
// The spool + its cursors live under ~/.6digit-cordial; agent-spool.ts owns those paths now.
// (Backplane suppression is by IDENTITY now — see backplane.ts. No repo constant here:
// a worker sent to fix Victoria is a worker, and Lars steering it must reach the Arbiter.)
const RECONNECT_MS = 3000;

// The same clock + HARD clamp constants as the turn-end sink ("rate-clamp it like the
// agent sink"). The clamp is deliberately not env-tunable — the mechanical backstop that
// survives any misconfiguration. A burst of Lars typing batches into briefs; no card's
// CONTENT is ever dropped by a dedup (his words are the payload), only buffered/batched.
//
// There is no buffer ceiling: the spool FILE is the queue, so the bound on a pile-up is the
// staleness horizon plus the seat-claim collapse (agent-spool.ts). These cards need it most
// — a lars-direct steer is awareness-only by law, so a replayed one cannot even be acted on.
const SINK_CLOCK_MS = Number.parseInt(process.env.CORDIAL_AGENT_SINK_CLOCK_MS ?? "30000", 10);
const CLAMP_MIN_SUBMIT_INTERVAL_MS = 10_000;
const CLAMP_MAX_CARDS_PER_SUBMIT = spool.RESUME_MAX_CARDS;

// ---------------------------------------------------------------------------
// The provenance filter + gate — pure, exported for tests.
// ---------------------------------------------------------------------------

/**
 * Is this prompt LARS TALKING DIRECTLY to the session? True iff UNMARKED: a leading
 * 📨 is a fleet-routed delivery (persona-send: cues, briefs, wakes) and 🎙 is voice —
 * neither is Lars-at-this-worker. Identical to readLarsVerbatim's filter (cordial).
 */
export function isLarsDirect(prompt: string): boolean {
  return !/^\s*(📨|🎙)/u.test(prompt);
}

/**
 * Is this "prompt" actually HARNESS-INJECTED user-turn content, not a human typing?
 * UserPromptSubmit fires for machine-authored user turns too — a background
 * <task-notification> mis-surfaced as "Lars said" three times on 2026-07-15/16 before
 * this filter existed. The known injected shapes all open with a specific harness tag;
 * we match that EXPLICIT list rather than "any leading <tag>", so a genuine prompt that
 * starts with pasted XML/HTML ("<div> renders wrong…") still surfaces. Extend the list
 * when a new machine shape leaks through — never widen to a generic tag match.
 */
const HARNESS_INJECTED_RE =
  /^\s*<(task-notification|system-reminder|local-command-stdout|local-command-stderr|command-name|command-message|tool[-_]result)\b/;
export function isHarnessInjected(prompt: string): boolean {
  return HARNESS_INJECTED_RE.test(prompt);
}

export type PromptSessionRecord = { sessionId: string; cwd: string; title: string | null; zmxSession?: string };
export type PromptEvent = {
  sessionId: string;
  prompt: string;
  ts: number;
  /** Who the hook could prove submitted this — see SessionPrompt.source. Absent = unattested. */
  source?: "human" | "programmatic";
  cwd?: string;
  zmxSession?: string;
};

// A programmatic paste asserts someone else's voice until a reader proves otherwise.
// The window within which an IDENTICAL re-submission of the same prompt to the same
// session is a REPLAY (double-fire, a paste loop), not a second steer. A duplicate
// steer is the emptiest possible card — the seat already has those words, and
// awareness-only law means it could not have acted on the first copy anyway.
const REPLAY_WINDOW_MS = 30_000;

/**
 * Which ingested prompts surface to the Arbiter. ATTRIBUTION first (the whole trick,
 * since 2026-08-11): a prompt surfaces as Lars's words only when the hook ATTESTS a
 * human submitted it — `source:"programmatic"` (rpc/extension playback, headless
 * `claude -p`) or an ABSENT source (nobody attested who typed) never claims Lars's
 * voice. That is the defect fixed: "⚡ lars-direct … — Lars → session" asserted his
 * voice from a bare unmarked prompt, and a programmatic paste ran real uncommissioned
 * work under a false 'Lars said' label three times.
 * Then PROVENANCE (the marker filter): 📨 = fleet-routed delivery (persona-send) and
 * 🎙 = voice — a fleet-routed cue pasted by hand still carries its sentinel, so it is
 * never Lars-at-this-worker either. Then GENUINENESS (a harness-injected user turn is
 * nobody talking), then the same loop guards as the turn-end gate: never surface Lars
 * talking to the ARBITER itself (the Arbiter already has those words — and a surfaced
 * copy would ride a delivery whose own hook re-fires), and never surface the backplane
 * agent's own traffic (by IDENTITY — a worker in her repo is a worker; see backplane.ts).
 * An UNKNOWN session is fine here — the hook carries cwd in-band, so the card can be
 * labeled without a Podium record (CHILD_SESSION claudes write no journal).
 */
export function shouldSurfacePrompt(
  event: PromptEvent,
  session: PromptSessionRecord | undefined,
  arbiterClaudeId: string | null,
): { surface: boolean; why: string } {
  if (event.source === "programmatic")
    return { surface: false, why: "programmatic input (herdr prompt / send-keys / headless claude -p / SDK) — not Lars's voice" };
  if (event.source == null)
    return { surface: false, why: "unattested input source — no evidence of who typed; only an attested human prompt may be Lars" };
  if (!isLarsDirect(event.prompt)) return { surface: false, why: "marked (📨/🎙) — fleet-routed, not Lars" };
  if (isHarnessInjected(event.prompt)) return { surface: false, why: "harness-injected user turn (task-notification/system tag) — not a human prompt" };
  if (arbiterClaudeId && event.sessionId === arbiterClaudeId) {
    return { surface: false, why: "arbiter's own session (loop guard)" };
  }
  // The zmx-lane arm that stood here died with zmx on 2026-08-08: mark-self no longer
  // writes a lane, so its comparison value was permanently null. See shouldWakeArbiter
  // for where its protection went (the sink refuses an unguardable seat outright).
  if (isBackplaneAgentSession(event.sessionId) || isBackplaneAgentSession(session?.sessionId))
    return { surface: false, why: BACKPLANE_AGENT_WHY };
  return { surface: true, why: "attested human prompt, unmarked — Lars direct to a worker" };
}

/**
 * The replay guard: a prompt already surfaced for this session within REPLAY_WINDOW_MS,
 * identical text, is a machine re-fire (double-submit, paste loop), not a second steer.
 * Keeps the map trimmed to the window and returns whether the event is such a replay.
 */
export function isPromptReplay(
  recent: Map<string, { text: string; ts: number }>,
  event: PromptEvent,
  now: number,
  windowMs: number = REPLAY_WINDOW_MS,
): boolean {
  const prev = recent.get(event.sessionId);
  if (prev != null && prev.text === event.prompt && now - prev.ts <= windowMs) return true;
  recent.set(event.sessionId, { text: event.prompt, ts: now });
  return false;
}

// ---------------------------------------------------------------------------
// Card + brief — the prompt rides VERBATIM below the header.
// ---------------------------------------------------------------------------

export type PromptCard = {
  /** Session label (title ?? repo basename). */
  label: string;
  /** Repo basename, for the glance line. */
  repo: string;
  cwd: string;
  /** What Lars said, verbatim. */
  prompt: string;
  zmxSession?: string;
  harnessSessionId: string;
  ts: number;
};

function describePromptCard(c: PromptCard): string {
  const zmx = c.zmxSession ? ` · zmx:${c.zmxSession}` : "";
  const header = `⚡ lars-direct = ${c.label} (measured) · via lars-direct-wake — Lars → ${c.repo} (${c.cwd})${zmx} · sid:${c.harnessSessionId}`;
  // The addressee line is load-bearing: the Arbiter confused session-addressed steers
  // for direct address (Lars, 2026-07-18). Say it in words on every card, not via glyphs.
  return `${header}\n    ↳ Lars said — TO THAT SESSION, not to you (awareness only) ⤵\n${c.prompt}`;
}

/**
 * One submitted brief per clock period — same envelope the turn-end sink uses, including
 * the ONE LINE naming what the horizon deleted (never the cards). A zero-card brief that
 * carries only that line is the seat-claim case working as designed.
 */
export function composePromptBrief(cards: PromptCard[], held: string | null): string {
  const lines = cards.map(describePromptCard);
  const body = lines.length ? `\n${lines.join("\n")}` : "";
  const missed = held ? `\n${held}` : "";
  return `SIGNALS — ${cards.length} card(s) on your agent sink (Lars direct steers):${body}${missed}\n` + `— cordial signals bus (agent sink)`;
}

// ---------------------------------------------------------------------------
// The War Room fire — surface-only (route in signals/lars-direct.signal), so the wall
// shows the steer without double-delivering it. Identity only, never the prompt text —
// the wall is glanced from 10 feet; the words live on the Arbiter's card and in Podium.
// ---------------------------------------------------------------------------

function promptSignalName(harnessSessionId: string): string {
  const hex = String(harnessSessionId).replace(/[^0-9a-f]/gi, "").slice(0, 8);
  return hex.length >= 6 ? `lars-direct.${hex}` : "lars-direct";
}

async function fireLarsDirectToBus(card: PromptCard): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SIGNALS_FIRE_TIMEOUT_MS);
  try {
    const res = await fetch(`${SIGNALS_URL}/signal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: promptSignalName(card.harnessSessionId),
        kind: "measured",
        value: card.label,
        face: "in",
        note: `Lars → ${card.repo}`,
        source: "lars-direct-wake",
        repo: card.repo,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`[lars-direct-wake] signals bus rejected lars-direct for ${card.label} (${res.status})`);
    }
  } catch (err) {
    console.error(`[lars-direct-wake] signals bus fire failed for ${card.label}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// startLarsDirectWake — the whole organ: Podium WS (sessions map + prompt events),
// the provenance gate, the durable-spooled agent sink, the clamped persona-send delivery.
// ---------------------------------------------------------------------------

export function startLarsDirectWake(): { stop: () => void } {
  const sessions = new Map<string, PromptSessionRecord>();
  // Replay guard state: sessionId → last SURFACED steer (see isPromptReplay).
  const recentPrompts = new Map<string, { text: string; ts: number }>();
  // No in-memory queue — the spool file is it (agent-spool.ts). `resuming` is the
  // seat-claim flag: true until the first successful delivery, re-armed by every hold.
  let resuming = true;
  let lastSubmitAt = 0;
  let submitting = false;
  let lastHoldReason: string | null = null;

  // --- the agent sink (spool IS the queue; horizon at read time; clamped delivery) ---
  function push(card: PromptCard): void {
    try {
      // `name` stays on the line: it is what the War Room and every forensic reader of the
      // spool key on, and what identifies pre-cursor lines to the sink router.
      spool.append("lars-direct", { name: "lars-direct", ...card });
    } catch (err) {
      console.error(`[lars-direct-wake] agent spool append FAILED for ${card.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function hold(reason: string): void {
    resuming = true;
    if (lastHoldReason !== reason) {
      lastHoldReason = reason;
      console.log(`[lars-direct-wake] agent sink holding — ${reason}`);
    }
  }

  async function flush(): Promise<void> {
    if (submitting) return;
    // Read from the FILE first — the horizon deletes stale steers on the way out, and a
    // seat-claim collapses the rest to the newest few plus one line. A steer that has gone
    // stale is the emptiest card the sink can carry: it is awareness-only by law, so the
    // seat could not have acted on it even when it was fresh.
    const now = Date.now();
    const drained = spool.take({ sink: "lars-direct", want: CLAMP_MAX_CARDS_PER_SUBMIT, resume: resuming, now });
    const held = spool.heldSummary(drained, now);
    if (drained.cards.length === 0 && held == null) return;
    // Resolve the arbiter persona live — the same seam turn-end-wake uses. This organ
    // once read marker.zmxSession directly, which was null under herdr, so it held every
    // card with "no arbiter marked"; persona-send resolves the ACTIVE road.
    const r = resolvePersona("arbiter");
    if (r.transport === "herdr") {
      // herdr: hold when the marked pane is gone; deliverability is persona-send's job.
      if (!r.herdrPane) return hold("no herdr pane marked");
    } else {
      if (!r.acp) return hold("no ACP arbiter coords");
    }
    // Same refusal as the turn-end sink, for the same reason: a seat we cannot identify
    // cannot be loop-guarded, and a wake loop is unrecoverable while a hold is not.
    if (!r.harnessSessionId)
      return hold(`arbiter on ${r.transport} has no resolvable session id — holding to avoid a wake loop`);
    if (Date.now() - lastSubmitAt < CLAMP_MIN_SUBMIT_INTERVAL_MS) return;
    lastHoldReason = null;

    const batch = drained.cards as unknown as PromptCard[];
    const brief = composePromptBrief(batch, held);
    submitting = true;
    lastSubmitAt = Date.now();
    try {
      const sent = await personaSend("arbiter", brief);
      if (!sent.ok) {
        // Cursor uncommitted → the cards are still on the file and the next tick retries.
        console.error(`[lars-direct-wake] persona-send to arbiter via ${sent.transport} failed: ${sent.error}`);
        return;
      }
      spool.commitCursor("lars-direct", drained.cursor);
      resuming = false;
      console.log(
        `[lars-direct-wake] delivered ${batch.length} card(s) to arbiter via ${sent.transport}${drained.expired || drained.shed ? ` (+${drained.expired + drained.shed} stale card(s) deleted, not delivered)` : ""}`,
      );
    } catch (err) {
      console.error(`[lars-direct-wake] agent sink delivery threw: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      submitting = false;
    }
  }

  // --- the prompt monitor (provenance gate → push) ---
  function onPrompt(event: PromptEvent): void {
    const session = sessions.get(event.sessionId);
    // THE SEAT'S IDENTITY COMES FROM THE SEAM, not from one field of the marker. This read
    // was `marker?.claudeSessionId ?? null`, which is null the moment the Arbiter runs under
    // pi or OMP — so the loop guard below was a no-op for those harnesses and the only thing
    // catching it was the zmx-lane arm, which is now gone. resolvePersona returns whichever
    // *SessionId the active harness stamped (SEAT-CONTRACT §1.4), so the guard holds across
    // all three and across the next one.
    const arbiterSessionId = resolvePersona("arbiter").seatSessionId ?? null;
    const { surface, why } = shouldSurfacePrompt(event, session, arbiterSessionId);
    if (!surface) {
      // Log identity + reason; NEVER the prompt text — the log is read by humans, not
      // the seat, and the words themselves are not the point of the miss.
      console.log(`[lars-direct-wake] ${event.sessionId} — not surfacing: ${why}`);
      return;
    }
    // The replay guard runs only on prompts that PASSED the gate — a duplicate of a
    // surfaced steer is a machine re-fire, a duplicate of a silent one is nothing.
    if (isPromptReplay(recentPrompts, event, Date.now())) {
      console.log(`[lars-direct-wake] ${event.sessionId} — replay dropped (identical steer already surfaced within ${REPLAY_WINDOW_MS}ms)`);
      return;
    }
    // cwd in-band from the hook beats the Podium record (a journal-less session has none).
    const cwd = event.cwd ?? session?.cwd ?? "(unknown cwd)";
    const repo = basename(cwd);
    const card: PromptCard = {
      label: session?.title ?? repo,
      repo,
      cwd,
      prompt: event.prompt,
      zmxSession: event.zmxSession ?? session?.zmxSession,
      harnessSessionId: event.sessionId,
      ts: event.ts,
    };
    push(card);
    void fireLarsDirectToBus(card);
    console.log(`[lars-direct-wake] surfaced Lars-direct steer to ${event.sessionId} (${card.label})`);
  }

  // --- the Podium connection (parallels turn-end-wake: raw WS to standalone :7878) ---
  let ws: WebSocket | null = null;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function connect(): void {
    if (stopped) return;
    ws = new WebSocket(`${PODIUM_URL.replace(/^http/, "ws")}/events`);
    ws.onopen = () => console.log(`[lars-direct-wake] watching Podium ${PODIUM_URL} for Lars-direct prompts`);
    ws.onmessage = (event) => {
      let msg: {
        kind?: string;
        sessions?: Array<{ sessionId: string; cwd: string; title: string | null; zmxSession?: string }>;
        prompt?: { sessionId?: string; prompt?: string; ts?: number; source?: string; cwd?: string; zmxSession?: string };
      };
      try {
        msg = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      if (msg.kind === "sessions" && Array.isArray(msg.sessions)) {
        for (const s of msg.sessions)
          sessions.set(s.sessionId, { sessionId: s.sessionId, cwd: s.cwd, title: s.title ?? null, zmxSession: s.zmxSession });
        return;
      }
      if (msg.kind === "prompt" && msg.prompt?.sessionId && typeof msg.prompt.prompt === "string" && msg.prompt.prompt !== "") {
        onPrompt({
          sessionId: String(msg.prompt.sessionId),
          prompt: msg.prompt.prompt,
          ts: typeof msg.prompt.ts === "number" ? msg.prompt.ts : Date.now(),
          source: msg.prompt.source === "programmatic" || msg.prompt.source === "human" ? msg.prompt.source : undefined,
          cwd: typeof msg.prompt.cwd === "string" && msg.prompt.cwd !== "" ? msg.prompt.cwd : undefined,
          zmxSession: typeof msg.prompt.zmxSession === "string" && msg.prompt.zmxSession !== "" ? msg.prompt.zmxSession : undefined,
        });
      }
    };
    ws.onclose = () => {
      if (!stopped) reconnectTimer = setTimeout(connect, RECONNECT_MS);
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        /* already closing */
      }
    };
  }

  connect();
  const timer = setInterval(() => void flush(), Math.max(SINK_CLOCK_MS, CLAMP_MIN_SUBMIT_INTERVAL_MS));
  console.log(
    `[lars-direct-wake] agent sink live (clock ${SINK_CLOCK_MS}ms, clamp: ≥${CLAMP_MIN_SUBMIT_INTERVAL_MS}ms between submits, ≤${CLAMP_MAX_CARDS_PER_SUBMIT} cards/brief; queue of record is ${spool.SPOOL_PATH}, horizon ${spool.humanAge(spool.HORIZON_MS)})`,
  );

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      if (reconnectTimer != null) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
    },
  };
}
