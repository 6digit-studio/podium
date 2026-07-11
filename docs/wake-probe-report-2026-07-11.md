# Wake-probe investigation report — why self-minted zmx sessions never reach Podium, and why the turn-end wake is dead (2026-07-11)

Diagnose-and-report only. Nothing in the Stop hook, Podium, or `settings.json` was
modified. Investigator: a zmx-minted Fable session (`wake-probe`, session id
`70EFAB50-8E55-4EBF-9F43-2AA0273D5063`) — which turned out to be a second specimen
of the same disease it was sent to diagnose. Specimen `launcher-gov`
(`5C860E4C-4FD0-4B63-BF27-AD95453B4220`) left alive and untouched.

## TL;DR — two independent root causes, both SHOWN

1. **The read-model gap (why minted sessions never appear in `/sessions`):**
   a zmx-minted `claude` inherits the *minting* Claude session's environment,
   including **`CLAUDE_CODE_CHILD_SESSION=1`**. With that variable set, an
   *interactive* Claude Code session **writes no transcript `.jsonl` at all** —
   and Podium's read model is a pure projection of the journal files, so the
   session is structurally invisible. Removing that one variable at mint time
   fixes it (verified end-to-end: the scrubbed probe journaled and appeared in
   Podium immediately).

2. **The wake gap (why no turn-end wake ever fires — for ANY session):**
   `~/.claude/hooks/podium-turn-signal.sh` — rewritten 2026-07-11 00:15 — is a
   structural no-op. Its `python3 - … <<'PY'` heredoc **replaces the hook's
   stdin**, so the payload JSON Claude Code pipes in is unreachable;
   `json.load(sys.stdin)` hits EOF, the `except` does `sys.exit(0)`, and the
   `>/dev/null 2>&1 || true` wrapper swallows every trace. **No stop or beat has
   been POSTed to Podium by any session since 00:15.** The last successful
   turn-end card in the agent spool is ~21:11 the previous evening, before the
   rewrite.

On top of (2), the wake *consumer* (cordial's narrator/turn-end-monitor +
agent-sink) has been down since ~21:11 Jul 10, and the `launcher-gov` worker's own
task removed `com.6digit.cordial-supervisor` from launchd — so even a correct POST
currently has no listener that delivers a wake.

## H1 vs H2 verdict

- **H1 ("the hook never fires in a zmx mint") — TRUE in a modified form.** The
  hook is loaded and invoked normally (nothing about zmx prevents
  `~/.claude/settings.json` hooks; same `$HOME`), but the script itself never
  POSTs, for *every* session, minted or not. SHOWN: piping a valid payload
  through the real script produced no broadcast (twice, with a live WS listener
  attached), while a direct `curl` POST was broadcast instantly.
- **H2 ("Podium drops transitions for unregistered sessions") — HALF-TRUE, and
  not the wake-killer.** The brief's probe: `POST /transitions` with
  `sessionId:"probe-wake-xyz"` returned `{"ok":true}` and the transition **was
  broadcast** on `WS /events` (verified with a listener for an equivalent probe,
  `curl-selftest-3`). So the *wake path* does NOT depend on journaling — the
  turn-end-monitor would have heard it. But the *read model* does:
  `AuthoritativeStatusSource.record()` (src/source/authoritative-status.ts:81)
  only stores a status override keyed by sessionId; `snapshot()` maps over the
  journal-derived inner source, so an unknown sessionId never becomes a session
  record and `GET /sessions/:id` stays 404. The stop for an unregistered session
  is accepted, broadcast, and then invisible.

## Evidence chain (all run 2026-07-11, 06:10–06:30 local)

- **Hook + wiring read:** Stop → `podium-turn-signal.sh` (stop) and PostToolUse →
  `podium-turn-signal.sh beat` are wired globally in `~/.claude/settings.json`.
  The script parses `session_id` from stdin and POSTs `{sessionId,event,ts}` to
  `:7878/transitions`.
- **The stdin bug, reproduced in the open:** running the script's python body
  with stderr visible dies with `json.decoder.JSONDecodeError: Expecting value:
  line 1 column 1 (char 0)` — empty stdin, because the `<<'PY'` heredoc is
  python's stdin and the script text has already been consumed when
  `json.load(sys.stdin)` runs. The piped payload never reaches python at all
  (the heredoc redirection displaces it).
- **Hook mtime vs last wake:** hook rewritten Jul 11 00:15; last
  `session-turn-end` card in `~/.6digit-cordial/agent-spool.jsonl` at ~21:11
  Jul 10. The wake died with the rewrite (and the consumer stack went quiet the
  same evening).
- **Specimen state:** `launcher-gov` completed a full clean turn (~04:21 local,
  "Cogitated for 14m 35s", detailed final report in scrollback) — the Stop hook
  had its chance and nothing arrived. It has **no `.jsonl` anywhere** (checked
  case-insensitively across all of `~/.claude/projects`), only
  `…/-Users-larsde-src-6digit/5C860E4C-…/tool-results/` — so tool-result
  spillover files ARE written while the transcript is suppressed.
- **The investigator is specimen #2:** this session (also zmx-minted, also
  uppercase `uuidgen` id) has no journal either, and its env carries the
  Arbiter's `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_BRIDGE_SESSION_ID`,
  `CLAUDECODE=1`, `CLAUDE_CODE_CHILD_SESSION=1` — inherited via `zmx run` from
  the minting session's shell.
- **Controlled mint experiments** (throwaway probes in the scratchpad, all killed
  and their journals deleted afterward):
  - `claude -p --session-id <UPPER>` and `<lower>`: **both journaled.** Uppercase
    ids are NOT the problem; print mode journals even with the child-env set.
  - Interactive zmx mint, env as inherited (mirrors the specimen): full turn
    completed, **no journal**.
  - Interactive zmx mint with `env -u CLAUDECODE -u CLAUDE_CODE_CHILD_SESSION
    -u CLAUDE_CODE_BRIDGE_SESSION_ID -u CLAUDE_CODE_SESSION_ID
    -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_SSE_PORT`: **journaled**, and
    `GET /sessions/cccccccc-…` served the record immediately (live tail ingest
    works; no restart needed).
  - Isolation probe removing **only `CLAUDE_CODE_CHILD_SESSION`**: **journaled.**
    That single variable is sufficient to suppress interactive journaling.
    (Whether it's the only sufficient one among the set was not exhaustively
    tested; it is the one that matters.)
- **What I injected into Podium** (in-memory only, gone on Podium's next
  restart; nothing on disk): stop transitions for `probe-wake-xyz` (the brief's
  probe) and `curl-selftest-3`; attempted-but-never-POSTed hook self-tests
  `hook-selftest-probe`, `hook-selftest-2`, `hook-debug-4`. Four probe zmx
  sessions (`probe-jrnl`, `probe-ctrl`, `probe-clean`, `probe-iso`) were created
  and killed; their scratchpad journal files were deleted. Podium may hold the
  two probe session records in memory until its next restart.

## The parked-text anomaly (`delete the deploy launchd template`)

**Origin not conclusively determined, but tightly bounded — and it does NOT share
a root with the Podium gap.** What the evidence supports:

- **Injection window:** the worker's turn ended ~02:21Z; the Arbiter first
  observed the parked text in a read-back at 02:34:35Z. The Arbiter's tool
  stream has a clean gap 02:18:42Z → 02:34:34Z — no Arbiter tool call sent it
  (checked every tool_use in the window; the string never appears as an outgoing
  command anywhere in its journal, only as observation/discussion afterward).
- **All automation that can type into sessions was provably down:** the
  narrator/Victoria/agent-sink stack had been quiet since ~21:11 Jul 10
  (spool timestamps; `narrator.log` untouched since Jul 8), and the agent-sink
  only ever delivers to the *marked* session (`supa-bce93aac…`, the Arbiter),
  never to workers. No cron. Podium's death-wake path was impossible (no beats
  since the hook broke). Victoria is exonerated.
- **The signature matches un-settled input, not a submitted turn:** text parked
  in the Ink input box with no submit is exactly what a bracketed paste (newline
  kept literal) or a `text\r`-as-paste burst produces — the very failure mode
  `zmx-submit` exists to avoid.
- **One premise in the brief deserves a push-back:** "Lars cannot reach minted
  sessions" is not mechanically true — `zmx attach launcher-gov` works from any
  shell with zmx on PATH, and the session name was in the Arbiter's report. The
  text is a terse, human-shaped imperative that responds *directly* to the
  worker's on-screen flag ("You may want to delete/neuter it"), which at that
  time was visible **only** in the worker's own PTY — whoever wrote it had read
  the worker's screen. No shell history or scrollback shows an attach, but an
  interactive attach leaves neither. I found no evidence of a routing/wake
  LOOP — no delivery mechanism was even running — so ranked explanations:
  (1) a human attached/pasted and it didn't submit; (2) an unlogged input path I
  could not find. What would settle a recurrence: zmx-side input logging (or an
  audit line in `zmx-submit`), since PTY input is currently the one unlogged
  channel in the whole system.

## Proposed fixes (FLOATED — none applied)

1. **Hook (the wake):** keep the hook's stdin as the payload by not spending it
   on the heredoc — e.g. read stdin first and re-pipe it:

   ```bash
   PAYLOAD="$(cat)"
   printf '%s' "$PAYLOAD" | python3 -c '
   import sys, json, time, urllib.request
   base, event = sys.argv[1].rstrip("/"), sys.argv[2]
   ...
   ' "$PODIUM_URL" "$EVENT" >/dev/null 2>&1 || true
   ```

   (Any variant works as long as the script text travels via `-c`/argv, not
   stdin.) Two hardening suggestions with it: an opt-in debug env
   (`PODIUM_SIGNAL_LOG=/path` → append one line per fire) so a silent hook is
   observable next time, and one `console.error` line in Podium's
   `handleTransition` per ingested transition — this whole failure was
   invisible precisely because neither end logs.

2. **Mint recipe (the read model):** the Arbiter's spawn command gains an env
   scrub — `env -u CLAUDE_CODE_CHILD_SESSION` is the verified minimum; scrubbing
   the sibling parent-session vars (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`,
   `CLAUDE_CODE_BRIDGE_SESSION_ID`, `CLAUDE_CODE_SSE_PORT`,
   `CLAUDE_CODE_ENTRYPOINT`) is cheap hygiene — a minted worker carrying its
   *parent's* session id in `CLAUDE_CODE_SESSION_ID` is a misinformation hazard
   on its own. Optionally lowercase the minted uuid (`uuidgen | tr A-Z a-z`) to
   match ecosystem convention; uppercase was shown harmless, so this is
   cosmetic. This is a change to the Arbiter's loadout/recipe, not to Podium.
   Suspicion, ~50% it's my misunderstanding of intent: `CLAUDE_CODE_CHILD_SESSION=1`
   suppressing interactive transcripts may be deliberate harness behavior for
   genuinely-nested sessions — our mints are only *accidentally* claiming to be
   children.

3. **Podium hardening (optional, Lars's call):** `/transitions` for an unknown
   sessionId could synthesize a minimal "unregistered" session record (harness
   `claude-code`, cwd unknown, status from the transition) instead of an
   invisible override — then even a journal-less mint shows up in `/sessions`.
   With fix 2 in place this is belt-and-braces, not required.

4. **The consumer:** the narrator/turn-end-monitor is down and the
   cordial-supervisor launchd agent was removed by the launcher-gov worker's
   task (by design of that task). Until it — or the new launcher-owned
   governor — is running, no wake gets *delivered* even once the hook is fixed.
   Needs a decision on which process now owns turn-end-monitor duty.

## The timeout-fallback sketch (the Arbiter's ask)

**Where the timer lives: in the Arbiter's own session, as a background Bash
task** — `sleep T && echo "WAKE-FALLBACK <worker>"` started right after cueing a
worker. The harness re-invokes the session when a background task exits, so the
fallback needs zero new infrastructure, lives exactly as long as the Arbiter
does, and degrades to a no-op read when the real wake already arrived. Putting
the timer in Podium or the supervisor couples it to infra that (as this incident
shows) can itself be the dead component — the party that *wants* the answer
should own the deadline.

**T:** the specimen's real turn was 14m35s, so a single fixed short T false-fires
constantly. Suggested shape: **T₁ = 15 min**, and on firing do the cheap liveness
read (`zmx history <name> | tail`) — if the worker is visibly still mid-turn,
re-arm once for **T₂ = 15 min**; if it is idle (prompt box showing) and no wake
was received, run the full verification read (git log/status in the worker's repo
+ `zmx history` tail) and treat the wake path as broken (flag it, don't just
absorb it). Two firings ≈ 30 min bounds the silent-worker window while staying
out of the way of long honest turns. If beats ever flow again (fix 1), Podium's
existing death detector (`PODIUM_HANG_MS`, default 5 min silent-after-beat)
becomes the *crash* detector, and the Arbiter-side timer stays as the
*wake-path* detector — they cover different failures and are both worth having.

## Addendum (same day, ~08:45): the wake chain is FIXED and SHOWN working — plus one latent loop hazard

Written after a live `session-turn-end` card landed in this diagnostic session's
own TUI. What changed since the report above:

- **The hook fix landed** — `podium-turn-signal.sh` rewritten 08:03 with the
  floated shape (`PAYLOAD="$(cat)"`, script via `python3 -c`, payload re-piped;
  `PODIUM_SIGNAL_LOG` opt-in included). Podium restarted 08:04 (new pid 1851;
  my in-memory probe transitions are gone with the old process).
- **The wake chain is SHOWN working end-to-end:** a real koru session's turn
  ended at 08:45:23 → fixed Stop hook POSTed → Podium broadcast → the
  launcher-owned governor's `turn-end-wake.ts` (the worker's own refactor —
  agent sink + monitor now live in the supervisor, `~/src/6digit/src/bun/`)
  gated it, spooled it, and `zmx-submit`ted the brief into the marked session.
  First successful turn-end wake since 21:11 on Jul 10.
- **Deliveries are currently routed to the diagnostic session, not the
  Arbiter:** `~/.6digit-cordial/arbiter.json` was edited ~08:44 to
  `zmxSession: "wake-probe"` (with `claudeSessionId` and `since` preserved —
  a hand-shaped edit, presumably to live-test the chain). Re-point it back to
  the Arbiter's surface when the test is done, or its ambient feed keeps
  landing here.
- **Latent loop hazard in that marker shape:** the turn-end monitor's loop
  guard compares a stop's `session_id` to the marker's `claudeSessionId`. Right
  now those disagree with the delivery target (`zmxSession: wake-probe`, but
  `claudeSessionId` = the Arbiter's). Nothing loops **today only because
  wake-probe doesn't journal** — its stops die at the gate's
  "unknown session" check. The moment the mint fix (env scrub) makes marked-able
  sessions journal, a marker whose `claudeSessionId` doesn't match the target's
  real id becomes a slow self-wake loop (own turn-end → wake → turn → …,
  bounded only by the 120s per-session dedup). Rule to encode wherever
  re-marking happens: **when `zmxSession` changes, `claudeSessionId` must be
  set to the new target's actual Claude session id, atomically.**

## Corrections to beliefs encoded elsewhere (for the Arbiter's loadout)

- "Self-minted sessions may not journal" → they **never** journal while
  `CLAUDE_CODE_CHILD_SESSION=1` leaks into the mint; scrubbed mints journal
  normally. The workaround (read via git + zmx history) becomes unnecessary
  after fix 2.
- "The wake is separate pipes from journaling" → **true for the wake**
  (transitions broadcast regardless of registration) — the wake was killed by
  the hook rewrite, not by the missing journal. **False for the read model**
  (`/sessions` is journal-only today).
- "Two self-minted sessions, both firing hooks, both invisible" → the hook
  *runs* but has POSTed nothing for anyone since Jul 11 00:15; invisibility and
  hook-breakage are unrelated failures that happened to ship the same night.
