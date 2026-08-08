// Tests for the agent sink's queue of record: the staleness horizon, the seat-claim
// collapse, and — the one that matters most — that TRUNCATING THE SPOOL STOPS A DRAIN.
//
// Every case here is a property the 2026-08-08 incident proved was absent
// (6digit-arbiter/concepts/frag-spool-replay-drowns-a-fresh-seat.md).

import { describe, expect, test } from "bun:test";
import { compactBuffer, drainBuffer, heldSummary, humanAge, rowSink, type SinkId } from "./agent-spool";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;
const HORIZON = 4 * HOUR;

/** Build a spool buffer from `{sink, ageMs}` rows, oldest first, exactly as `append` writes them. */
function spoolOf(rows: Array<{ sink?: SinkId; ageHours: number; name?: string; tag?: string }>): Buffer {
  return Buffer.from(
    rows
      .map((r) =>
        JSON.stringify({
          name: r.name ?? (r.sink === "lars-direct" ? "lars-direct" : "session-turn-end"),
          tag: r.tag,
          at: NOW - r.ageHours * HOUR,
          ...(r.sink ? { sink: r.sink } : {}),
        }),
      )
      .join("\n") + "\n",
    "utf8",
  );
}

const drain = (buf: Buffer, over: Partial<Parameters<typeof drainBuffer>[0]> = {}) =>
  drainBuffer({ buf, cursor: 0, sink: "turn-end", now: NOW, horizonMs: HORIZON, want: 12, resume: false, ...over });

describe("the horizon deletes at READ time — a held card expires, it is never archived", () => {
  test("cards past the horizon never reach the batch and are counted instead", () => {
    const buf = spoolOf([{ ageHours: 30 }, { ageHours: 5 }, { ageHours: 1, tag: "fresh" }]);
    const out = drain(buf);
    expect(out.cards).toHaveLength(1);
    expect(out.cards[0]!.tag).toBe("fresh");
    expect(out.expired).toBe(2);
    expect(out.oldestHeldAt).toBe(NOW - 30 * HOUR);
  });

  test("a card exactly ON the horizon still ships; one millisecond past it does not", () => {
    const on = drainBuffer({ buf: spoolOf([{ ageHours: 4 }]), cursor: 0, sink: "turn-end", now: NOW, horizonMs: HORIZON, want: 12, resume: false });
    expect(on.cards).toHaveLength(1);
    const past = drainBuffer({ buf: spoolOf([{ ageHours: 4 }]), cursor: 0, sink: "turn-end", now: NOW + 1, horizonMs: HORIZON, want: 12, resume: false });
    expect(past.cards).toHaveLength(0);
    expect(past.expired).toBe(1);
  });

  test("a line with no timestamp is garbage, not evidence — expired, never delivered", () => {
    const buf = Buffer.from(`${JSON.stringify({ name: "session-turn-end", sink: "turn-end" })}\n`, "utf8");
    const out = drain(buf);
    expect(out.cards).toHaveLength(0);
    expect(out.expired).toBe(1);
  });

  test("the cursor advances past expired cards, so they are deleted once and never rescanned", () => {
    const buf = spoolOf([{ ageHours: 30 }, { ageHours: 30 }]);
    const first = drain(buf);
    expect(first.expired).toBe(2);
    expect(first.cursor).toBe(buf.length);
    expect(drain(buf, { cursor: first.cursor }).expired).toBe(0);
  });
});

describe("seat-claim collapses the backlog — at most one brief, whatever the pile", () => {
  test("4000 stale cards deliver ZERO cards and one summary — the incident, inverted", () => {
    const buf = spoolOf(Array.from({ length: 4000 }, (_, i) => ({ ageHours: 24 + i / 500 })));
    const out = drain(buf, { resume: true });
    expect(out.cards).toHaveLength(0);
    expect(out.expired).toBe(4000);
    expect(out.cursor).toBe(buf.length);
    expect(heldSummary(out, NOW)).toContain("4000 card(s) held while the seat was empty");
  });

  test("4000 FRESH cards still cost one brief: the newest 12, the rest deleted", () => {
    // The horizon alone does not close this — WAKE_DEDUP_MS lets a busy fleet pile up four
    // figures of perfectly fresh cards inside four hours.
    const buf = spoolOf(Array.from({ length: 4000 }, (_, i) => ({ ageHours: 3 - i / 4000, tag: `c${i}` })));
    const out = drain(buf, { resume: true });
    expect(out.cards).toHaveLength(12);
    expect(out.cards.map((c) => c.tag)).toEqual(Array.from({ length: 12 }, (_, i) => `c${3988 + i}`));
    expect(out.shed).toBe(3988);
    expect(out.cursor).toBe(buf.length);
  });

  test("a BLINK loses nothing: a small fresh backlog delivers in full", () => {
    // The property the fix must not break — a seat that drops out for a restart and comes
    // straight back gets every card it missed.
    const buf = spoolOf([{ ageHours: 0.01, tag: "a" }, { ageHours: 0.005, tag: "b" }]);
    const out = drain(buf, { resume: true });
    expect(out.cards.map((c) => c.tag)).toEqual(["a", "b"]);
    expect(out.shed).toBe(0);
    expect(out.expired).toBe(0);
    expect(heldSummary(out, NOW)).toBeNull();
  });

  test("steady state is plain FIFO — a live burst is signal, not backlog, and is not shed", () => {
    const buf = spoolOf(Array.from({ length: 30 }, (_, i) => ({ ageHours: 0.5, tag: `c${i}` })));
    const first = drain(buf, { resume: false });
    expect(first.cards.map((c) => c.tag)).toEqual(Array.from({ length: 12 }, (_, i) => `c${i}`));
    expect(first.shed).toBe(0);
    const second = drain(buf, { resume: false, cursor: first.cursor });
    expect(second.cards.map((c) => c.tag)).toEqual(Array.from({ length: 12 }, (_, i) => `c${12 + i}`));
    expect(second.shed).toBe(0);
  });

  test("REGRESSION: a steady take never advances the cursor past cards it did not deliver", () => {
    // The cursor used to be `max(end of last delivered, end of last line we stepped over)`,
    // and the scan ran to EOF — so any later line belonging to the other organ or past the
    // horizon dragged the cursor with it and silently ate every undelivered card in between.
    // Measured against the synthetic backlog: 3,494 turn-end cards in, 12 delivered, rest gone.
    const buf = spoolOf([
      ...Array.from({ length: 3 }, (_, i) => ({ sink: "turn-end" as const, ageHours: 0.1, tag: `t${i}` })),
      { sink: "lars-direct" as const, ageHours: 0.1, tag: "other" },
      { sink: "turn-end" as const, ageHours: 40, tag: "stale" },
      ...Array.from({ length: 3 }, (_, i) => ({ sink: "turn-end" as const, ageHours: 0.1, tag: `t${3 + i}` })),
    ]);
    const first = drain(buf, { want: 2 });
    expect(first.cards.map((c) => c.tag)).toEqual(["t0", "t1"]);
    // Nothing beyond the batch boundary has been looked at, so nothing beyond it is lost.
    expect(first.expired).toBe(0);
    const rest: string[] = [];
    let cursor = first.cursor;
    for (let i = 0; i < 5; i++) {
      const d = drain(buf, { want: 2, cursor });
      cursor = d.cursor;
      for (const c of d.cards) rest.push(String(c.tag));
    }
    expect(rest).toEqual(["t2", "t3", "t4", "t5"]);
  });
});

describe("THE SPOOL FILE IS THE QUEUE — emptying it stops a drain dead", () => {
  test("truncating the spool resets the cursor and yields nothing, immediately", () => {
    const buf = spoolOf(Array.from({ length: 500 }, () => ({ ageHours: 0.1 })));
    const primed = drain(buf, { resume: false });
    expect(primed.cards).toHaveLength(12);
    // `: > agent-spool.jsonl` — the lever a human reaches for at 3am.
    const out = drain(Buffer.alloc(0), { cursor: primed.cursor });
    expect(out.cards).toHaveLength(0);
    expect(out.didReset).toBe(true);
    expect(out.cursor).toBe(0);
    expect(heldSummary(out, NOW)).toBeNull();
  });

  test("shrinking the spool below the cursor resets the drain and re-reads what is there", () => {
    const full = spoolOf([{ ageHours: 0.1, tag: "a" }, { ageHours: 0.1, tag: "b" }, { ageHours: 0.1, tag: "c" }]);
    const first = drain(full, { want: 2 });
    expect(first.cards.map((c) => c.tag)).toEqual(["a", "b"]);
    // A human hand-edits the file down while the drain is mid-flight.
    const trimmed = spoolOf([{ ageHours: 0.1, tag: "z" }]);
    const out = drain(trimmed, { cursor: first.cursor });
    expect(out.didReset).toBe(true);
    expect(out.cards.map((c) => c.tag)).toEqual(["z"]);
  });

  test("THE LIMIT, stated: a rewrite that is not SHORTER is indistinguishable from an append", () => {
    // A byte cursor can only detect a file that shrank. Someone who rewrites the spool to the
    // same length in place gets read as "nothing new", and someone who rewrites it LONGER gets
    // read as an append. The documented lever is `: > agent-spool.jsonl` — empty it — and that
    // is the case the test above pins. This test exists so nobody discovers the boundary by
    // being surprised by it at 3am.
    const before = spoolOf([{ ageHours: 0.1, tag: "a" }]);
    const consumed = drain(before, { want: 1 });
    expect(consumed.cursor).toBe(before.length);
    const sameLength = spoolOf([{ ageHours: 0.1, tag: "z" }]);
    expect(sameLength.length).toBe(before.length);
    const out = drain(sameLength, { cursor: consumed.cursor });
    expect(out.didReset).toBe(false);
    expect(out.cards).toHaveLength(0);
  });
});

describe("two organs, one file, two cursors", () => {
  test("each sink takes only its own cards and steps over the other's", () => {
    const buf = spoolOf([
      { sink: "turn-end", ageHours: 0.1, tag: "t1" },
      { sink: "lars-direct", ageHours: 0.1, tag: "l1" },
      { sink: "turn-end", ageHours: 0.1, tag: "t2" },
    ]);
    expect(drain(buf).cards.map((c) => c.tag)).toEqual(["t1", "t2"]);
    expect(drain(buf, { sink: "lars-direct" }).cards.map((c) => c.tag)).toEqual(["l1"]);
  });

  test("a stale card is counted by ITS OWN sink only — no double reporting of a deletion", () => {
    const buf = spoolOf([
      { sink: "turn-end", ageHours: 40 },
      { sink: "lars-direct", ageHours: 40 },
    ]);
    expect(drain(buf).expired).toBe(1);
    expect(drain(buf, { sink: "lars-direct" }).expired).toBe(1);
  });

  test("lines written before the cursor existed route by their family name", () => {
    expect(rowSink({ name: "lars-direct", at: 1 })).toBe("lars-direct");
    expect(rowSink({ name: "session-turn-end", at: 1 })).toBe("turn-end");
    // An explicit stamp always wins over the fallback.
    expect(rowSink({ name: "lars-direct", sink: "turn-end", at: 1 })).toBe("turn-end");
  });
});

describe("byte-offset discipline — cards carry Lars's words, so multibyte is the norm", () => {
  test("the cursor lands on a byte boundary a multibyte card can be resumed from", () => {
    const buf = spoolOf([{ ageHours: 0.1, tag: "📨 first — naïve" }, { ageHours: 0.1, tag: "🎙 second" }]);
    const first = drain(buf, { want: 1 });
    expect(first.cards[0]!.tag).toBe("📨 first — naïve");
    expect(first.cursor).toBeGreaterThan(0);
    const second = drain(buf, { want: 1, cursor: first.cursor });
    expect(second.cards[0]!.tag).toBe("🎙 second");
    expect(second.cursor).toBe(buf.length);
  });

  test("a half-written trailing line is left alone until it is complete", () => {
    const whole = spoolOf([{ ageHours: 0.1, tag: "a" }]);
    const torn = Buffer.concat([whole, Buffer.from('{"name":"session-turn-end","at":179999', "utf8")]);
    const out = drain(torn);
    expect(out.cards.map((c) => c.tag)).toEqual(["a"]);
    expect(out.cursor).toBe(whole.length); // the partial line is NOT consumed
    // …and once the append finishes, it is picked up.
    const finished = Buffer.concat([whole, spoolOf([{ ageHours: 0.1, tag: "b" }])]);
    expect(drain(finished, { cursor: out.cursor }).cards.map((c) => c.tag)).toEqual(["b"]);
  });

  test("an unparseable line is a reading, not an exception — stepped over, never fatal", () => {
    const buf = Buffer.concat([Buffer.from("{not json\n", "utf8"), spoolOf([{ ageHours: 0.1, tag: "a" }])]);
    const out = drain(buf);
    expect(out.cards.map((c) => c.tag)).toEqual(["a"]);
  });
});

describe("the one line", () => {
  test("silent when nothing was deleted — a '0 held' on every brief teaches the eye to skip it", () => {
    expect(heldSummary({ expired: 0, shed: 0, oldestHeldAt: null }, NOW)).toBeNull();
  });

  test("names the count and the age of the oldest, and says the record lives elsewhere", () => {
    const line = heldSummary({ expired: 4000, shed: 76, oldestHeldAt: NOW - 23 * 24 * HOUR }, NOW)!;
    expect(line).toContain("4076 card(s) held while the seat was empty, oldest 23d ago");
    expect(line).toContain("deleted, not archived");
    expect(line).toContain("git, prose and Podium");
  });

  test("ages read as a human would say them", () => {
    expect(humanAge(45_000)).toBe("45s");
    expect(humanAge(20 * 60_000)).toBe("20m");
    expect(humanAge(5 * HOUR)).toBe("5h");
    expect(humanAge(23 * 24 * HOUR)).toBe("23d");
  });
});

describe("compaction — the file is a horizon-wide window, not an archive", () => {
  test("drops delivered cards past the horizon and reports the byte shift", () => {
    const buf = spoolOf([{ ageHours: 40, tag: "old" }, { ageHours: 1, tag: "recent" }]);
    const out = compactBuffer({ buf, floor: buf.length, now: NOW, horizonMs: HORIZON });
    expect(out.removed).toBe(1);
    expect(out.out.length).toBe(buf.length - out.removedBytes);
    expect(out.out.toString("utf8")).toContain("recent");
    expect(out.out.toString("utf8")).not.toContain('"old"');
  });

  test("NEVER removes an undelivered card, however stale it looks", () => {
    // Housekeeping does not get to delete what the horizon has not yet counted and reported.
    const buf = spoolOf([{ ageHours: 40, tag: "a" }, { ageHours: 40, tag: "b" }]);
    const out = compactBuffer({ buf, floor: 0, now: NOW, horizonMs: HORIZON });
    expect(out.removed).toBe(0);
    expect(out.out.length).toBe(buf.length);
  });

  test("the floor is the LOWEST cursor — a lagging sink protects the tail from the other's compaction", () => {
    // The stricter rule this replaced ("compact only when every cursor is at EOF") is
    // unsatisfiable with two sinks sharing one file, and left the spool growing forever.
    const buf = spoolOf([
      { sink: "turn-end", ageHours: 40, tag: "delivered-to-both" },
      { sink: "lars-direct", ageHours: 40, tag: "still-owed" },
    ]);
    const firstLineEnd = buf.indexOf(0x0a) + 1;
    const out = compactBuffer({ buf, floor: firstLineEnd, now: NOW, horizonMs: HORIZON });
    expect(out.removed).toBe(1);
    expect(out.removedBytes).toBe(firstLineEnd);
    expect(out.out.toString("utf8")).toContain("still-owed");
  });

  test("a compacted file plus a shifted cursor resumes on the same card", () => {
    const buf = spoolOf([{ ageHours: 40, tag: "gone" }, { ageHours: 1, tag: "next" }, { ageHours: 1, tag: "after" }]);
    const cursorBefore = buf.indexOf(0x0a) + 1; // delivered the stale one, nothing else
    const out = compactBuffer({ buf, floor: cursorBefore, now: NOW, horizonMs: HORIZON });
    const resumed = drainBuffer({
      buf: out.out,
      cursor: cursorBefore - out.removedBytes,
      sink: "turn-end",
      now: NOW,
      horizonMs: HORIZON,
      want: 12,
      resume: false,
    });
    expect(resumed.cards.map((c) => c.tag)).toEqual(["next", "after"]);
  });
});
