// agent-spool.ts — the Arbiter agent sink's QUEUE OF RECORD, and the horizon that keeps it small.
//
// WHAT WAS WRONG (observed live 2026-08-08, belief
// 6digit-arbiter/concepts/frag-spool-replay-drowns-a-fresh-seat.md).
//
// The sink was "spool-first": every card was appended to ~/.6digit-cordial/agent-spool.jsonl
// AND pushed onto an in-memory `pending[]`. Delivery drained `pending[]`. The file was never
// read back by anything, ever — it was a write-only receipt wearing the word "durable". Two
// consequences, both of which bit:
//
//   1. A HELD CARD NEVER EXPIRED. The seat sat unmarked for ~23 days; the sink held, the
//      spool grew to 4,076 cards / 3.8 MB, and the moment a fresh Arbiter claimed the seat
//      the whole pile started draining into it twelve at a time. The rate clamp (≥10s
//      between briefs, ≤12 cards each) bounds FLOW, not TOTAL — a throttle on a firehose,
//      not a stop. Every card was history: turn-end pointers at sessions that had long
//      since ended, and lars-direct steers that are awareness-only by law and cannot be
//      acted on at all.
//
//   2. EMPTYING THE SPOOL DID NOT STOP THE DRAIN. The queue was in memory, so the one lever
//      a human reaches for at 3am — truncate the file where the data visibly is — did
//      nothing. Only unloading com.6digit.wake and removing the marker produced silence.
//
// WHAT THIS MODULE IS. The file IS the queue now. `append` writes; `take` reads from a
// durable byte cursor; the cards live nowhere else. Truncating the spool therefore stops a
// flood immediately and by construction: the cursor lands past EOF, resets to 0, and there
// is nothing left to read. That is the property the incident asked for.
//
// THE HORIZON — 4 HOURS, APPLIED AT READ TIME. A card past the horizon is DELETED, never
// delivered and never archived (Lars, 2026-08-08: "We should just delete stuff, Arbiter.
// That's fine."). The number is defended in the header comment on HORIZON_MS below.
//
// THE ONE LINE. What was deleted is reported as a single parenthetical on the next brief —
// a count and the age of the oldest — never the cards. Even that is a convenience, not a
// record: the durable account of what the fleet did lives in git, in prose journals and in
// Podium, all of which outlive any card and answer the question better than a replayed
// pointer does.
//
// SINGLE WRITER. Every organ that uses this lives in one process (com.6digit.wake, see
// index.ts), so the read-modify-write in `compact` is atomic against concurrent appends by
// virtue of the event loop. If a second writing process is ever added, compaction needs a
// real lock — say so here rather than discovering it as data loss.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const STORE_DIR = join(homedir(), ".6digit-cordial");
export const SPOOL_PATH = join(STORE_DIR, "agent-spool.jsonl");

/** The organs that own a lane of the shared spool. Each drains with its own cursor. */
export type SinkId = "turn-end" | "lars-direct";
const SINKS: SinkId[] = ["turn-end", "lars-direct"];

// ── THE HORIZON: 4 HOURS ─────────────────────────────────────────────────────────────
// A code constant, deliberately not env-tunable, for the same reason the rate clamp isn't:
// it is the mechanical backstop that has to survive a misconfiguration.
//
// Why four hours and not four minutes or four days:
//   - A card is a POINTER at a live session ("go look at this now"), not a record. Its
//     entire value decays with the session's liveness.
//   - It has to cover every legitimate blink of the seat with room to spare. A wake-service
//     restart is seconds; a herdr/zmx re-mark is under a minute; a seat handover between
//     Arbiters is minutes. Four hours is orders of magnitude of headroom, so the property
//     everyone actually wants — "a seat that blinks out loses nothing" — is untouched.
//   - It is shorter than a sleep cycle, so an overnight or multi-day gap ALWAYS collapses to
//     one line. That is exactly the case that drowned the seat.
//   - It is longer than any observed single worker turn, so a card still pointing at a
//     session that is genuinely running is never deleted while it is still actionable.
//   - Nothing is lost. `prose session <id>`, the git log and Podium all outlive the card and
//     answer "what happened" better than replaying a four-hour-old pointer would.
export const HORIZON_MS = 4 * 3_600_000;

/**
 * Ceiling on what a RESUMED drain may deliver — one brief's worth. After a hold (the seat
 * was unmarked, dead, or undeliverable) the backlog is collapsed to the newest few cards
 * plus the one line; everything older is deleted even if it is inside the horizon.
 *
 * The horizon alone does not close the hole: WAKE_DEDUP_MS lets each session card every two
 * minutes, so a busy fleet can pile up four figures of perfectly fresh cards inside four
 * hours. Without this cap a 3h59m outage still replays hundreds of briefs into the seat.
 * With it, seat-claim costs at most one brief and one line, whatever the backlog.
 */
export const RESUME_MAX_CARDS = 12;

/** Compact the file once it is bigger than this. The spool is a 4-hour window, not an archive. */
const COMPACT_BYTES = 256 * 1024;

/** A spooled line: the card, flattened, plus the two fields this module stamps. */
export type SpoolRow = Record<string, unknown> & { at?: number; sink?: string; name?: string };

// ---------------------------------------------------------------------------
// Pure core — exported for tests, no filesystem.
// ---------------------------------------------------------------------------

/**
 * Which sink a line belongs to. Lines written before this module existed carry no `sink`,
 * so fall back to the family name the two organs already stamped: lars-direct wrote
 * `name:"lars-direct"`, turn-end wrote `name:"session-turn-end"`.
 */
export function rowSink(row: SpoolRow): SinkId {
  if (row.sink === "turn-end" || row.sink === "lars-direct") return row.sink;
  return row.name === "lars-direct" ? "lars-direct" : "turn-end";
}

export type DrainResult = {
  /** Cards to deliver, oldest-first. Never more than `want`. */
  cards: SpoolRow[];
  /** Byte offset to commit ONLY once delivery succeeded. */
  cursor: number;
  /** Cards deleted for being past the horizon. */
  expired: number;
  /** Fresh cards deleted because a resumed drain collapsed the backlog. */
  shed: number;
  /** `at` of the oldest card this pass deleted (expired or shed). null when none was. */
  oldestHeldAt: number | null;
  /** The cursor was past EOF — the file was truncated or rotated under us. */
  didReset: boolean;
};

/**
 * Read the next batch out of a spool buffer. Pure: byte offsets in, byte offset out.
 *
 * Byte offsets, not string indices — a lars-direct card carries Lars's words verbatim and a
 * turn-end card carries the worker's, so multibyte is the norm, not the edge case.
 *
 * A trailing PARTIAL line (an append caught mid-write) is left unconsumed: only lines
 * terminated by \n are eligible, and the cursor never advances past one that isn't.
 */
export function drainBuffer(opts: {
  buf: Buffer;
  cursor: number;
  sink: SinkId;
  now: number;
  horizonMs: number;
  want: number;
  /** True when the sink has not delivered since it last held — i.e. this IS the seat-claim. */
  resume: boolean;
}): DrainResult {
  const { buf, sink, now, horizonMs, want, resume } = opts;
  const didReset = opts.cursor > buf.length;
  const start = didReset ? 0 : Math.max(0, opts.cursor);

  let expired = 0;
  let oldestHeldAt: number | null = null;
  const held = (at: number | null): void => {
    if (at != null && (oldestHeldAt == null || at < oldestHeldAt)) oldestHeldAt = at;
  };

  // Candidates: fresh, ours, parseable. `end` is the absolute offset just past the line.
  const candidates: Array<{ row: SpoolRow; end: number }> = [];
  // Where the cursor may advance to if we consume nothing deliverable — past everything we
  // have already decided about (other sinks, expired cards, junk), so we never rescan them.
  let decidedTo = start;

  let off = start;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl === -1) break; // partial trailing line — leave it for the next pass
    const end = nl + 1;
    const raw = buf.subarray(off, nl).toString("utf8").trim();
    off = end;
    if (raw === "") {
      decidedTo = end;
      continue;
    }
    let row: SpoolRow;
    try {
      row = JSON.parse(raw) as SpoolRow;
    } catch {
      decidedTo = end; // unparseable line is a reading, not an exception — step over it
      continue;
    }
    if (rowSink(row) !== sink) {
      decidedTo = end; // the other organ's card; its own cursor will take it
      continue;
    }
    const at = typeof row.at === "number" ? row.at : null;
    if (at == null || now - at > horizonMs) {
      expired++;
      held(at);
      decidedTo = end;
      continue;
    }
    candidates.push({ row, end });
    // STOP AT THE BATCH BOUNDARY in steady state. Scanning on would push `decidedTo` past
    // cards we are NOT delivering this tick — every later line belonging to the other organ
    // or past the horizon would drag the cursor with it, and the undelivered candidates
    // between here and there would be swallowed unread. (Measured against the synthetic
    // 4,076-card backlog: 3,494 turn-end cards, 12 delivered, cursor at EOF, the rest gone.)
    // A resumed drain deliberately consumes everything, so it keeps scanning.
    if (!resume && candidates.length >= want) break;
  }

  if (candidates.length === 0) {
    return { cards: [], cursor: decidedTo, expired, shed: 0, oldestHeldAt, didReset };
  }

  if (resume) {
    // Seat-claim: the whole backlog is consumed in one pass. Deliver the NEWEST `want` —
    // those still point at something — and delete the rest.
    const keep = candidates.slice(Math.max(0, candidates.length - want));
    const shedRows = candidates.slice(0, Math.max(0, candidates.length - want));
    for (const c of shedRows) held(typeof c.row.at === "number" ? c.row.at : null);
    return {
      cards: keep.map((c) => c.row),
      // Everything scanned is decided; the last complete line is the new cursor.
      cursor: Math.max(decidedTo, candidates[candidates.length - 1]!.end),
      expired,
      shed: shedRows.length,
      oldestHeldAt,
      didReset,
    };
  }

  // Steady state: plain FIFO take. What is left stays on the file for the next tick.
  const take = candidates.slice(0, want);
  return {
    cards: take.map((c) => c.row),
    cursor: Math.max(decidedTo, take[take.length - 1]!.end),
    expired,
    shed: 0,
    oldestHeldAt,
    didReset,
  };
}

/** Compact ages for the one line: `45s`, `12m`, `5h`, `23d`. */
export function humanAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/**
 * THE ONE LINE. What the sink deleted, named — never the cards themselves.
 *
 * Returns null when nothing was deleted, which is the normal case and must stay silent: a
 * brief that reports "0 held" on every tick teaches the eye to skip the line that matters.
 */
export function heldSummary(d: Pick<DrainResult, "expired" | "shed" | "oldestHeldAt">, now: number): string | null {
  const n = d.expired + d.shed;
  if (n <= 0) return null;
  const age = d.oldestHeldAt != null ? `, oldest ${humanAge(now - d.oldestHeldAt)} ago` : "";
  return `(${n} card(s) held while the seat was empty${age} — deleted, not archived. The durable record is git, prose and Podium.)`;
}

// ---------------------------------------------------------------------------
// Filesystem seam.
// ---------------------------------------------------------------------------

/** Append a card. The ONLY way a card enters the sink — there is no in-memory copy. */
export function append(sink: SinkId, card: Record<string, unknown>, now = Date.now()): void {
  mkdirSync(STORE_DIR, { recursive: true });
  appendFileSync(SPOOL_PATH, JSON.stringify({ ...card, at: now, sink }) + "\n");
}

function readCursor(sink: SinkId): number {
  try {
    const n = Number.parseInt(readFileSync(join(STORE_DIR, `agent-spool.${sink}.cursor`), "utf8").trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    // No cursor yet (first run, or a human deleted it). Start at 0 and let the horizon plus
    // the resume cap bound what that costs — the first flush of a process is always a
    // resume, so a pre-existing pile collapses to one brief and one line.
    return 0;
  }
}

/** Commit ONLY after the brief was actually delivered. A failed send leaves the cards on the file. */
export function commitCursor(sink: SinkId, cursor: number): void {
  try {
    mkdirSync(STORE_DIR, { recursive: true });
    writeFileSync(join(STORE_DIR, `agent-spool.${sink}.cursor`), String(cursor));
  } catch (err) {
    console.error(`[agent-spool] cursor write failed for ${sink}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Read the next batch for `sink`. Never throws: a missing or unreadable spool is an empty
 * queue, which is the honest reading, not an exception.
 */
export function take(opts: { sink: SinkId; want: number; resume: boolean; now?: number; horizonMs?: number }): DrainResult {
  const now = opts.now ?? Date.now();
  let buf: Buffer;
  try {
    buf = readFileSync(SPOOL_PATH);
  } catch {
    buf = Buffer.alloc(0);
  }
  const cursor = readCursor(opts.sink);
  const out = drainBuffer({
    buf,
    cursor,
    sink: opts.sink,
    now,
    horizonMs: opts.horizonMs ?? HORIZON_MS,
    want: opts.want,
    resume: opts.resume,
  });
  if (out.didReset) {
    // The lever that failed at 3am now works, loudly. Say it so the log proves it worked.
    console.log(`[agent-spool] ${opts.sink}: spool shorter than the cursor (${cursor} > ${buf.length}) — emptied or rotated, drain reset to 0`);
    commitCursor(opts.sink, 0);
  }
  return out;
}

/**
 * Drop everything past the horizon from the file itself, so the spool stays a horizon-wide
 * window rather than growing into the 3.8 MB archive that started all this.
 *
 * Only lines BELOW EVERY sink's cursor are eligible — an undelivered card is never removed
 * by housekeeping, only by the horizon at read time, where it gets counted and reported. The
 * surviving cursors are then shifted down by exactly the bytes removed beneath them.
 *
 * The obvious stricter rule — "compact only when every cursor is at EOF" — is unsatisfiable
 * in practice and was measured to be: two sinks share one file, so a sink's cursor only
 * reaches EOF when the file's LAST line happens to be one it consumed. With both organs
 * appending, that is almost never true simultaneously, and the file grows forever.
 *
 * Safe without a lock because there is exactly ONE writing process (com.6digit.wake, see
 * index.ts) and this read-modify-write is synchronous, so no append can interleave. A second
 * writing process would need a real lock — say so here rather than discovering it as loss.
 */
export function compact(now = Date.now(), horizonMs = HORIZON_MS): { removed: number; keptBytes: number } | null {
  let buf: Buffer;
  try {
    if (statSync(SPOOL_PATH).size < COMPACT_BYTES) return null;
    buf = readFileSync(SPOOL_PATH);
  } catch {
    return null;
  }
  let floor = buf.length;
  for (const s of SINKS) floor = Math.min(floor, readCursor(s));
  const plan = compactBuffer({ buf, floor, now, horizonMs });
  if (plan.removed === 0) return null;
  try {
    writeFileSync(SPOOL_PATH, plan.out);
  } catch (err) {
    console.error(`[agent-spool] compaction failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  // Every removed byte lay beneath every cursor, so each shifts down by the same amount.
  for (const s of SINKS) commitCursor(s, Math.max(0, readCursor(s) - plan.removedBytes));
  console.log(`[agent-spool] compacted: ${plan.removed} delivered card(s) past the ${humanAge(horizonMs)} horizon deleted (${buf.length} → ${plan.out.length} bytes)`);
  return { removed: plan.removed, keptBytes: plan.out.length };
}

/**
 * Which bytes compaction may drop. Pure, exported for tests.
 *
 * `floor` is the LOWEST cursor across the sinks: nothing at or above it has been delivered
 * to everyone yet, so nothing at or above it is eligible however stale it looks. Because
 * every removed byte lies beneath every cursor, the caller can shift all cursors down by the
 * one `removedBytes` total.
 */
export function compactBuffer(opts: { buf: Buffer; floor: number; now: number; horizonMs: number }): {
  out: Buffer;
  removed: number;
  removedBytes: number;
} {
  const { buf, floor, now, horizonMs } = opts;
  const kept: Buffer[] = [];
  let removed = 0;
  let removedBytes = 0;
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    const end = nl === -1 ? buf.length : nl + 1;
    const line = buf.subarray(off, end);
    const raw = buf.subarray(off, nl === -1 ? buf.length : nl).toString("utf8").trim();
    off = end;
    // Above the floor the line is still owed to somebody — keep it, whatever its age.
    if (end > floor) {
      kept.push(line);
      continue;
    }
    let at: number | null = null;
    if (raw !== "") {
      try {
        const row = JSON.parse(raw) as SpoolRow;
        at = typeof row.at === "number" ? row.at : null;
      } catch {
        at = null;
      }
    }
    // Delivered AND past the horizon → garbage, per the ruling. Blank and unparseable lines
    // below the floor go too: they can never be delivered to anyone.
    if (at == null || now - at > horizonMs) {
      removed++;
      removedBytes += line.length;
      continue;
    }
    kept.push(line);
  }
  return { out: Buffer.concat(kept), removed, removedBytes };
}
