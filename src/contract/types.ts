// The chrome contract (Layer 1), as Podium consumes it. Transport-agnostic:
// `MockChromeContract` and `UnixSocketChromeContract` both implement this.
// See docs/supacode-contract.md for the wire protocol behind it.

/** Agent presence, as reported by the chrome's hook pipeline. */
export type Activity = "busy" | "awaiting_input" | "idle" | "unknown";

/** One live agent session a chrome is hosting. */
export interface Session {
  /** The chrome's stable identity for the terminal surface. Load-bearing. */
  surfaceID: string;
  /** Decoded repo path (wire value is percent-encoded). */
  repo: string;
  /** Decoded worktree path (wire value is percent-encoded). */
  worktree: string;
  tab: string;
  agent: string;
  activity: Activity;
  /** Claude's own session id; null until the binding cornerstone is wired. */
  sessionId: string | null;
  /** Absolute path to the transcript JSONL; null until bound. */
  transcriptPath: string | null;
  /** Most recent notification body (e.g. the turn's final output), if any. */
  lastNotification: string | null;
  /** Whether the session has unseen notifications (wire: "1"/"0"). */
  hasUnseen: boolean;
}

export interface SendInputArgs {
  surfaceID: string;
  text: string;
  /** Whether to submit (press Enter) after typing. */
  submit: boolean;
}

/**
 * Live events relayed from the chrome. The chrome is the only thing that sees
 * the PTY, so `liveness` (the agent's working-animation heartbeat) can only come
 * from here — the transcript file gives content, this gives "alive right now."
 */
export type ContractEvent =
  | { kind: "presence"; surfaceID: string; activity: Activity; at: string }
  | { kind: "notification"; surfaceID: string; body: string; at: string }
  | { kind: "liveness"; surfaceID: string; live: boolean; lastActivityAt: string };

/**
 * What a terminal chrome must implement to be a Podium host. supacode is the
 * first implementer; another chrome implementing this plugs into the same Podium.
 */
export interface ChromeContract {
  /** Enumerate every live session the chrome hosts. */
  listSessions(): Promise<Session[]>;
  /** Cue a session: type text into its surface, optionally submitting. Throws on failure. */
  sendInput(args: SendInputArgs): Promise<void>;
  /** Subscribe to live events. Returns an unsubscribe function. */
  subscribe(listener: (event: ContractEvent) => void): () => void;
  /** Release any held resources (sockets, timers). */
  close(): void;
}
