# Podium — working notes for the next session

Read [`README.md`](./README.md) (what + why), [`DESIGN.md`](./DESIGN.md) (the
full design), and [`docs/supacode-contract.md`](./docs/supacode-contract.md) (the
exact wire protocol Podium talks to). This file is the **start-here orientation.**

## Where we are

- Pre-implementation. Repo is scaffolded; **no code yet.** Stack decided: **Bun +
  TypeScript.**
- **Layer 1 (supacode) does not exist yet.** The `sessions` query and `sendInput`
  command are *proposed* (see the contract doc). So **build against a mock** of the
  socket contract; swap to the real socket once supacode lands it.
- This work is independent of supacode changes and fully unit-testable — it does
  not block on the chrome-side work or the "run locally for days" rollout posture.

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
