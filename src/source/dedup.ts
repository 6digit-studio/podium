import type {
  SessionRecord,
  SessionSource,
  SourceEvent,
} from "./types.ts";

// Heuristic correlation window: a herdr terminal's last-heard time and its
// agent-db session's last journal activity should land close together when
// they describe the same live session. Generous enough for idle drift,
// tight enough that two same-cwd sessions an hour apart don't collide.
const DEDUP_WINDOW_MS = 30 * 60_000;
// createdAt gets a wider window than activity: pane spawn and session
// create drift further apart than live-activity timestamps do. Resumed
// sessions still can't match on createdAt (old create vs new pane) —
// the activity window covers them when they wake; ambiguity-refusal
// stays strict either way.
const CREATEDAT_WINDOW_MS = 2 * 60 * 60_000;
// Second correlation signal (Lars-ratified fix, 2026-12-06): agent-db
// last_activity_at LAGS terminal activity — devin writes on turn boundaries
// while herdr reports continuously — so the activity window alone misses
// most merges. createdAt (pane spawn ≈ session create) doesn't lag; a
// same-harness+cwd candidate within the window of EITHER signal is a match.
const HERDR_ADDRESS = /^t[0-9a-z]{1,4}$/i;

// Title correlation (2026-12-09 fleet-burst fix): workers minted together in
// one cwd all land inside CREATEDAT_WINDOW_MS with near-identical createdAt
// gaps, so the decisive-closest tiebreak cannot choose — every pane stayed
// unmerged and the wall double-rendered the whole fleet. The pane's title is
// "<harness>: <slug title prefix>" — strip the harness prefix, then require
// equality or a prefix relation either way (both sides truncate differently).
// Exactly one title-match among the candidates wins; anything else falls
// through to the createdAt tiebreak, then to keep-both.
const MIN_TITLE_MATCH = 10;
function normTitle(title: string | null | undefined, harness: string): string {
  return (title ?? "")
    .replace(new RegExp(`^${harness}:\\s*`, "i"), "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}
function titlesCorrelate(a: string, b: string): boolean {
  if (a.length < MIN_TITLE_MATCH || b.length < MIN_TITLE_MATCH) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function isAgentTerminal(s: SessionRecord): boolean {
  return HERDR_ADDRESS.test(s.sessionId) && s.harness !== "herdr";
}

/**
 * DedupSessionSource — collapses the double-render of one logical session:
 * a herdr terminal record (tNNN) and its agent-db record (uuid) describe the
 * same session. v1 heuristic per commission: same harness + same cwd +
 * lastActivity within DEDUP_WINDOW_MS, and ONLY when exactly one candidate
 * matches (ambiguity → keep both; false negatives beat false positives).
 * The surviving record is the agent-db one — it carries transcriptPath,
 * prompts, and tool events the herdr projection lacks.
 */
export class DedupSessionSource implements SessionSource {
  constructor(private readonly inner: SessionSource) {}

  start(): Promise<void> {
    return this.inner.start();
  }

  stop(): void {
    this.inner.stop();
  }

  snapshot(): SessionRecord[] {
    return this.dedup(this.inner.snapshot());
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    return this.inner.subscribe((event) => {
      listener(event.kind === "sessions" ? { ...event, sessions: this.dedup(event.sessions) } : event);
    });
  }

  private dedup(records: SessionRecord[]): SessionRecord[] {
    const terminals = records.filter(isAgentTerminal);
    if (terminals.length === 0) return records;
    const others = records.filter((r) => !isAgentTerminal(r));
    const drop = new Set<string>();
    // sessionId → merged record: the agent-db survivor keeps its rich fields
    // (transcriptPath, prompts, tools) and grafts the terminal's address into
    // aliases + the freshest lastActivity, so comms can still address tNNN.
    const merged = new Map<string, SessionRecord>();
    for (const t of terminals) {
      const candidates = others.filter(
        (d) =>
          d.harness === t.harness &&
          d.cwd !== "" &&
          d.cwd === t.cwd &&
          (Math.abs(d.lastActivity - t.lastActivity) <= DEDUP_WINDOW_MS ||
            (d.createdAt != null &&
              t.createdAt != null &&
              Math.abs(d.createdAt - t.createdAt) <= CREATEDAT_WINDOW_MS)),
      );
      if (candidates.length === 0) continue;
      let d: SessionRecord | undefined;
      if (candidates.length === 1) {
        d = candidates[0];
      } else {
        // Title first: in a same-cwd mint burst it is the only signal that
        // separates the true survivor from its siblings.
        const paneTitle = normTitle(t.title, t.harness);
        const titled = candidates.filter((c) =>
          titlesCorrelate(paneTitle, normTitle(c.title, c.harness)),
        );
        if (titled.length === 1) {
          d = titled[0];
        } else if (t.createdAt != null && titled.length === 0) {
        // Spawn-time tiebreak: among same-cwd/window candidates, the session
        // created closest to the terminal's own created_ms is the match —
        // only when decisively closest (<= half the runner-up gap) so a
        // near-tie still keeps both rather than guessing wrong.
        const ranked = candidates
          .filter((c) => c.createdAt != null)
          .map((c) => ({ c, gap: Math.abs(c.createdAt! - t.createdAt!) }))
          .sort((a, b) => a.gap - b.gap);
        const top = ranked[0];
        const runnerUp = ranked[1];
        if (
          top != null &&
          (runnerUp == null || top.gap <= runnerUp.gap / 2)
        ) {
          d = top.c;
        }
        }
      }
      if (!d) continue;
      drop.add(t.sessionId);
      merged.set(d.sessionId, {
        ...d,
        lastActivity: Math.max(d.lastActivity, t.lastActivity),
        // The pane's parent linkage (fleet tree: worker pane → seat pane)
        // survives the merge when the agent-db record doesn't carry its own.
        parentSessionId: d.parentSessionId ?? t.parentSessionId,
        aliases: [...new Set([...(d.aliases ?? []), t.sessionId, ...(t.aliases ?? [])])],
      });
    }
    if (drop.size === 0) return records;
    return records
      .filter((r) => !drop.has(r.sessionId))
      .map((r) => merged.get(r.sessionId) ?? r);
  }
}
