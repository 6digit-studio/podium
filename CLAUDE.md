# Podium — working notes for the next session

Read [`README.md`](./README.md) (what + why), [`DESIGN.md`](./DESIGN.md) (the
full design), and [`docs/supacode-contract.md`](./docs/supacode-contract.md) (the
exact wire protocol Podium talks to). This file is the **start-here orientation.**

## Where we are

- **Built and pushed** (`6digit-studio/podium`, private). Bun + TS. `bun test` →
  all green; `bun run typecheck` clean. **`bun start` serves your REAL
  ~/.claude/projects sessions** over HTTP/WS, read-only. Layers:
  - `src/source/` — **`JournalSessionSource`**: the read model. Reads
    ~/.claude/projects directly (48h backfill + tail), aggregates `SessionRecord`
    (status/working, last prompt/text, tool counts, pending tool, title,
    transcriptPath) + live `ToolEvent`s. Ported from Cordial's JournalWatcher.
    This is where the session list comes from — no chrome required.
  - `src/api/` — `PodiumServer` (`Bun.serve` HTTP+WS): `GET /sessions`,
    `/sessions/:id[/conversations]`, `/sessions/:id/transcript?tail&conversation`,
    `POST …/input`, `WS /events` (snapshot-on-connect + deltas). 127.0.0.1 +
    bearer token. **Reads from a `SessionSource`; cueing needs a chrome.**
  - `src/client/` — `PodiumClient`, the orchestrator-facing consumer (what Cordial
    imports). `src/mod.ts` is the public barrel.
  - `src/contract/` — `ChromeContract` (+ Mock + real `UnixSocketChromeContract`).
    Now used ONLY for cueing (`sendInput`) via the sessionId↔surfaceID binding.
  - `src/transcript/` — parse + tail Claude JSONL; **sub-agent conversation tree**.
- **Cueing is `501` until a chrome attaches.** Podium is read-only today (exactly
  Cordial's current behavior). `POST /sessions/:id/input` returns 501 with no
  chrome; attach one (`PODIUM_MOCK=1`, or supacode's Layer 1 later) and it cues via
  the binding. Layer 1 (the supacode `sessions` query / `sendInput` / surface
  binding / liveness push) still does not exist — see the contract doc.
- **Next slice: thin Cordial.** In `~/src/6digit-cordial`: delete its
  `JournalWatcher` (`src/bun/journal.ts`) + the RPC session-brokering, and have the
  webview connect directly to Podium over WS (snapshot + deltas) via `PodiumClient`.
  Cordial's Bun/Electrobun layer shrinks to: launch/locate Podium + hand the webview
  `{url, token}`. CORS: either Podium sends localhost CORS headers, or set
  `chromiumFlags: { "disable-web-security": true }` in electrobun.config.ts (WS is
  token-gated so the hot path needs neither).

## What Podium is (one line)

A local server that lets an external orchestrator **list · read · cue** every
running coding-agent session a terminal chrome hosts — agents stay native; Podium
owns the network API, auth, and orchestration; the chrome just exposes a thin
local socket contract.

## First slice (suggested)

1. **Contract client** — a typed TS interface over the supacode socket (connect to
   `$SUPACODE_SOCKET_PATH`, send one JSON request, read one JSON response; see the
   contract doc for exact framing). Ship a **mock** implementation first.
2. **Transcript reader** — open `transcriptPath` (Claude session JSONL), parse, and
   tail it live. Pure, unit-testable against fixtures.
3. **`GET /sessions` + `WS /events`** over the mock client, then the real socket.
4. **`POST /sessions/:id/input`** → relays to the contract client's `sendInput`,
   behind auth.

## Non-negotiables

- **Security from v1**: bind `127.0.0.1` only; auth token on every request;
  `POST input` is privileged (per-session allowlist + audit log of injected text);
  no recursive self-drive. A queryable+injectable server is RCE-by-proxy.
- **Read = transcript files**, never screen-scraping.
- **The wire is string-only** for query responses (`string → string` rows) — parse
  accordingly (`hasUnseen` is `"1"`, not `true`).

## Conventions

- Bun + TypeScript, ESM. Prefer Bun's built-ins (`Bun.serve` for HTTP/WS, native
  test runner) before reaching for deps.
- Keep the contract client / transcript parser / API layer separable so the first
  three can be unit-tested without a server.

## Related (in the supacode repo, same machine)

- `docs/orchestration-substrate-spec.md` (branch `feat/orchestration-substrate`) —
  the chrome-side counterpart; keep in sync.
- `docs/attention-routing-spec.md` — the readiness/"your turn" signal that tells
  Podium which sessions are safe/worth cueing.
