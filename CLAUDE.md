# Podium — working notes for the next session

Read [`README.md`](./README.md) (what + why), [`DESIGN.md`](./DESIGN.md) (the
full design), and [`docs/supacode-contract.md`](./docs/supacode-contract.md) (the
exact wire protocol Podium talks to). This file is the **start-here orientation.**

## Where we are

- **First slice built and pushed** (`6digit-studio/podium`, private). Bun + TS.
  `bun test` → all green; `bun run typecheck` clean. Layers:
  - `src/contract/` — `ChromeContract` + `MockChromeContract` + real
    `UnixSocketChromeContract` (node:net); string-row wire parsing.
  - `src/transcript/` — parse + tail Claude JSONL; **sub-agent conversation tree**
    (root + children, parentage from `<root>/subagents/agent-*.jsonl`).
  - `src/api/` — `Bun.serve` HTTP+WS (`PodiumServer`): `GET /sessions`,
    `/sessions/:id[/conversations]`, `/sessions/:id/transcript`, `POST …/input`,
    `WS /events`. 127.0.0.1 + bearer token + audited input.
  - `src/client/` — `PodiumClient`, the orchestrator-facing consumer (what Cordial
    imports). Public library surface is `src/mod.ts`.
  - `src/index.ts` — runnable server. `PODIUM_MOCK=1 bun start` serves a mock.
- **Layer 1 (supacode) still does not exist.** The `sessions` query and `sendInput`
  command are *proposed* (see the contract doc). Everything runs against the mock;
  swap `UnixSocketChromeContract` in once supacode lands them. Real **liveness** over
  WS also needs supacode's push channel — until then the socket client only polls
  presence deltas (liveness is mock-only).
- Next natural slices: the stalled-session signal (`busy && quiet > T`), a thin
  orchestrator behavior on top of `PodiumClient`, then integrate with Cordial.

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
