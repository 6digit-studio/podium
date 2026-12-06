// Session sources — where Podium's session list comes from. Today: the on-disk
// Claude Code journals (JournalSessionSource). Later, a chrome can *enrich* this
// (accurate presence, surface binding) and add cueing — but the read model lives
// here, source-side, so Podium serves real sessions with no chrome attached.

/**
 * Canonical agent harness id. Aligns with prose's `SourceType` vocabulary so
 * read adapters, the API, and (later) the chrome wire stay consistent.
 * `omp` is pi's descendant harness — same on-disk session format, own root
 * (~/.omp/agent/sessions), so it gets its own id rather than folding into `pi`.
 */
export type HarnessId =
  | "claude-code"
  | "codex"
  | "opencode"
  | "cursor"
  | "antigravity"
  | "pi"
  | "omp"
  | "devin"
  | "deepseek"
  | "herdr";

/** Derived liveness/attention status for a session. */
export type SessionStatus =
  | "blocked" // a tool_use with no matching tool_result yet — waiting on the human
  | "working" // recent activity, no outstanding human gate
  | "idle" // no recent activity, process may still be alive
  | "stale"; // no activity for a long while

/**
 * How a session PARTICIPATES in the surfaces Podium feeds. This is CURATION, not
 * security — the hard never-leak boundary is a separate concern (a stream's cwd
 * allow-list). Assigned by the ParticipationSource decorator, read by every consumer.
 *
 * - `main` — human-facing work. Shown on surfaces, feeds the beat stream. (default)
 * - `backplane` — agent/muse coordination (e.g. Victoria). Hidden from display
 *   surfaces AND the beat stream; visible only in a dedicated backplane view.
 * - `test` — throwaway/testing traffic. Suppressed like backplane.
 * - `hidden` — fully off.
 * - `arbiter` — THE session-multiplexer between Lars and the team (one at a time).
 *   Marked at runtime via ParticipationSource.setRole(); that override dies with the
 *   process, so the durable source of truth for WHICH zmx session is the arbiter is
 *   cordial-side (~/.6digit-cordial/arbiter.json — Cordial keeps, Podium marks).
 */
export type SessionRole = "main" | "backplane" | "test" | "hidden" | "arbiter";

/** Aggregated, UI-facing view of one session (what a dashboard renders). */
export interface SessionRecord {
  /** Which agent harness produced this session. Load-bearing once multiple adapters fan in. */
  harness: HarnessId;
  /**
   * The zmx session (the terminal LANE) this agent runs inside, e.g. `supa-e0ada9e2`.
   * The ONE identifier every harness shares — normalized, harness-agnostic, the routing
   * + identity key. Absent until the session's first hook fire carries `$ZMX_SESSION`
   * (a non-zmx session never gets one). Learned via /transitions, attached by the
   * AuthoritativeStatusSource decorator; the journal projection upstream of it has no
   * way to know the lane. Disambiguates same-cwd sessions and lets Codex/Cursor slot in
   * as other `harness` values on the same zmx-keyed record.
   */
  zmxSession?: string;
  /**
   * Alternative identifiers for the same logical session, populated when a
   * dedup/correlation pass merges two projections of one session — e.g. a
   * herdr terminal address (tNNN) grafted onto the surviving agent-db record.
   * Consumers that address sessions by terminal id (hc send tNNN) resolve
   * through this list; sessionId stays the canonical node identity.
   */
  aliases?: string[];
  /** Epoch ms when the underlying session/terminal was created. Sources that
   *  know it (devin db created_at, herdr terminal created_ms) populate it;
   *  dedup uses it as the spawn-time tiebreak when cwd+window is ambiguous. */
  createdAt?: number;
  /** Node identity: the sessionId for a root, the agentId for a sub-agent. */
  sessionId: string;
  /** This record's own agentId if it is a sub-agent transcript; null for a root. */
  agentId: string | null;
  /** Parent/root sessionId if this is a sub-agent; null for a root. Lets a
   *  consumer reconstruct the spawn tree (root ← sub-agents). */
  parentSessionId: string | null;
  cwd: string;
  gitBranch: string | null;
  /** From an `ai-title` entry, if seen. */
  title: string | null;
  status: SessionStatus;
  /** Last assistant stop_reason was "tool_use" AND recent → show the spinner. */
  working: boolean;
  /** Epoch ms — any journal entry (drives liveness/pruning). */
  lastActivity: number;
  /** Epoch ms of the last genuine human prompt (drives camera focus — NOT tool churn). */
  lastPromptAt: number;
  /** Most recent assistant text, for the card subtitle. */
  lastText: string | null;
  /** Most recent genuine human prompt. */
  lastPrompt: string | null;
  /** The unanswered tool_use, if blocked. */
  pendingTool: { name: string; id: string } | null;
  /** Most recent tool_use (matched or not). */
  latestTool: { name: string; target?: string } | null;
  toolCallCount: number;
  isSidechain: boolean;
  turnCount: number;
  /** Absolute path to the root transcript JSONL (for transcript / conversation-tree reads). */
  transcriptPath: string | null;
  /** Participation role — how this session shows up on surfaces. Stamped by the
   *  ParticipationSource decorator; absent upstream of it. Consumers treat a missing
   *  value as `"main"`. */
  role?: SessionRole;
}

/**
 * A live tool_use, emitted the moment it's tailed (NOT during backfill). Drives
 * the consumer's soundscape / edit nodes.
 */
export interface ToolEvent {
  sessionId: string;
  tool: string; // Edit | Write | Bash | Read | …
  target: string | null;
  ts: number;
  /** For edit tools only: the before/after text driving a diff node (capped). */
  oldText?: string | null;
  newText?: string | null;
}

/**
 * An AUTHORITATIVE session transition, ingested from outside the disk projection
 * (a Claude Code Stop hook POSTing to Podium). The hook stays DUMB — it reports
 * only that a turn ended, with no content and no judgment. Classification (done vs
 * a prose question vs paused) and gating (is this surprising?) stay with the reader.
 */
export type SessionTransition = {
  sessionId: string;
  /**
   * The zmx lane (`$ZMX_SESSION`, e.g. `supa-e0ada9e2`) the hook fired from, when present.
   * Carries the harness-agnostic lane↔conversation pairing so Podium can attach it to the
   * session's record on the first hook fire. Omitted by a non-zmx session (never empty).
   * Ingested only; never present on an emitted "dead" transition.
   */
  zmxSession?: string;
  /**
   * - "stop" — a Stop hook: the turn ended cleanly (ingested).
   * - "beat" — a PostToolUse hook: a tool call FINISHED, session alive/churning (ingested).
   * - "tool-start" — a PreToolUse hook: a tool call STARTED (ingested). Marks the
   *   session tool-in-flight so death-detection doesn't mistake a long-running tool
   *   (no PostToolUse beats until it finishes) for silence. Cleared by the matching
   *   "beat" (tool done) or by "stop".
   * - "dead" — EMITTED by the death detector when a beating session goes silent
   *   without a clean stop (crashed/hung). Never ingested.
   */
  event: "stop" | "beat" | "tool-start" | "dead";
  ts: number; // epoch ms the transition happened
};

/**
 * WHO submitted the prompt — the attribution evidence the lars-direct wake organ
 * gates on (deficit it used to hand-wave: "unmarked ⇒ Lars" with no proof of who
 * typed; a programmatic paste asserted his voice three times on 2026-08-11).
 *
 * Set by the HOOK at ingest time from harness-truth the hook can actually prove:
 *   - Claude Code UserPromptSubmit: "human" for an interactive TUI prompt,
 *     "programmatic" for headless `claude -p` / SDK invocations.
 *   - OMP's extension `input` event: its InputSource taxonomy maps
 *     interactive → "human"; rpc / extension → "programmatic".
 *   - Absent = UNVERIFIED: nobody attested who typed, so readers must not
 *     attribute it to Lars. The wake organ treats absence as not-Lars.
 */
export type PromptSource = "human" | "programmatic";

/**
 * An incoming PROMPT to a session, ingested from a UserPromptSubmit hook
 * (POST /prompts). Same dumb-hook doctrine as SessionTransition: the hook reports
 * the prompt verbatim with no judgment — PROVENANCE classification (a leading 📨 =
 * fleet-routed cue, 🎙 = voice, unmarked = Lars talking to the session directly,
 * and only when `source` attests a human) and gating stay with the reader
 * (the lars-direct wake organ).
 */
export type SessionPrompt = {
  sessionId: string;
  /** The submitted prompt text, verbatim (leading provenance marker included). */
  prompt: string;
  /**
   * Who submitted it, per the hook's own provenance (see PromptSource). Absent
   * means the hook could not attest — never read as Lars's voice.
   */
  source?: PromptSource;
  /**
   * The session's cwd as the hook saw it. Carried in-band because a hook can fire
   * for a session the journal projection doesn't know (e.g. CHILD_SESSION claudes
   * write no journal) — the reader must be able to label the card without a record.
   */
  cwd?: string;
  /** The zmx lane the hook fired from, when present (same as SessionTransition). */
  zmxSession?: string;
  ts: number; // epoch ms the prompt was submitted
};

/** Events a source pushes: a fresh snapshot, a live tool call, a transition, or an
 *  ingested human prompt (server-relayed — see SessionPrompt). */
export type SourceEvent =
  | { kind: "sessions"; sessions: SessionRecord[] }
  | { kind: "tool"; tool: ToolEvent }
  | { kind: "transition"; transition: SessionTransition }
  | { kind: "prompt"; prompt: SessionPrompt };

/** What Podium reads sessions from. A chrome may later enrich/extend this. */
export interface SessionSource {
  start(): Promise<void>;
  stop(): void;
  /** All known sessions, freshest first. */
  snapshot(): SessionRecord[];
  /** Subscribe to live source events. Returns an unsubscribe function. */
  subscribe(listener: (event: SourceEvent) => void): () => void;
}
