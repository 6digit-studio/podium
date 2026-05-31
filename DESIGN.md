# Podium — Design Notes

> **Status: design exploration, pre-implementation.** Vision + verified
> implementation handles, so a fresh session can pick this up cold. **Not a PRD.**
> The chrome-side (supacode) counterpart spec is
> `docs/orchestration-substrate-spec.md` in the supacode repo (currently on the
> local branch `feat/orchestration-substrate`). Keep the two in sync.

## What Podium is

A local **orchestration server** adjacent to a terminal chrome that hosts native
coding-agent sessions. Podium gives an external orchestrator three powers over
every running session — **list**, **read**, **cue** — without changing how the
agent runs.

## The two-layer split (why Podium is its own repo)

- **Layer 1 — the chrome (supacode), the HOST.** Only it can enumerate its
  surfaces, hold the `surfaceID ↔ session_id ↔ transcript_path` binding, and type
  into a PTY. It exposes a *thin contract* over the local Unix socket it already
  has. **No HTTP/WS/auth ever lives in the chrome.**
- **Layer 2 — Podium (this repo), the BRAIN.** Network-facing API, auth, audit,
  transcript reading, orchestrator logic. The dangerous surface (an API that can
  inject prompts = RCE-by-proxy) is contained entirely here.

Rationale: keeps the chrome lean and its contract upstreamable; contains the
security blast radius in Podium; and makes the **chrome↔Podium seam** the place a
cross-chrome standard could live (another terminal chrome implementing the same
contract plugs into the same Podium).

## Dependency: the supacode contract (Layer 1)

Three thin additions on the supacode side that Podium consumes (all over
supacode's existing `AgentHookSocketServer` Unix socket):

1. **Identity binding (cornerstone).** On the agent's `session_start` hook,
   supacode captures Claude's `session_id` / `transcript_path` / `cwd` (already on
   the hook's stdin) and binds them to the `surface_id` (already injected as
   `$SUPACODE_SURFACE_ID`). Registry keyed by `surfaceID`.
2. **`sessions` query.** Returns per live surface: `{ surfaceID, repo, worktree,
   tab, agent, activity, sessionId, transcriptPath, lastNotification, hasUnseen }`.
3. **`sendInput` command.** Routes to supacode's existing `focusSurface(…, input)`
   → `focusAndInsertText(input + "\r")`. supacode applies bracketed-paste +
   readiness gating.

Until those land, Podium can still be built and tested against a mock/fixture of
the socket contract.

## Read model: session files, not scraping

Podium reads each session's **transcript JSONL** directly off disk
(`~/.claude/projects/<project-hash>/<session_id>.jsonl`) — structured, lossless,
tails live. It only needs supacode for the *binding* (which file is which session)
and for *cueing* (injection). Transcript content never round-trips through the
chrome.

## Podium's API (network-facing)

- `GET /sessions` → the registry + presence (proxied from the chrome).
- `GET /sessions/:id/transcript?tail=N` → parsed transcript (or clients read the
  file directly).
- `POST /sessions/:id/input` `{ text, submit }` → relays to the chrome's
  `sendInput`. **Privileged.**
- `WS /events` → live stream: presence (busy/awaiting/idle), notifications, and
  **liveness** (chat-style "sign of life" — the agent's working animation as a
  debounced `live↔quiet` heartbeat; see the contract doc). `busy && quiet > T` ⇒
  a stalled-session signal.

### Security — v1, not a later pass

- Bind **127.0.0.1** only (never `0.0.0.0` without explicit opt-in).
- **Auth token** on every request (Podium mints; orchestrator presents).
- **`POST input` is privileged**: per-session allowlist, audit log of every
  injected prompt, no recursive self-drive.

## Readiness & reliability

- **When to cue**: only when a session is at a prompt — gate on the chrome's
  presence signal (`activity ∈ {awaitingInput, idle}`). This is the
  attention/"your turn" work (see supacode's `attention-routing-spec.md`).
- **How to cue**: bracketed paste for multi-line so the agent treats it as one
  submission.
- **Identity correctness**: `surface_id` is the chrome's truth, `session_id` is
  Claude's; rebind on resume/fork, deregister on `session_end`.

## Orchestrator roles (choose later)

- **Unified composer** — one input box that targets any session; round-robins the
  ones awaiting you.
- **Watcher / reviewer** — reads all transcripts, flags sessions that look stuck
  or done.
- **Co-orchestrator** — plans across sessions and cues steering instructions.

## Prior art & positioning (deliberately none of them)

- **ACP (Zed)** — editor↔agent standard, but the agent runs as a JSON-RPC
  subprocess and the editor renders the UI → **replaces the harness.** We keep it
  native. Different seam.
- **cmux / Herdr** — socket `send`/`read-screen`/`list` for agent terminals.
  Closest prior art, but they **scrape** the screen (we read the transcript file)
  and they run *beside* the terminal (supacode *is* the chrome). Borrow vocabulary,
  not dependency.
- **Claude Code Remote Control (`--remote`)** — robust REST/WS control, but
  headless (no native TUI). Kept in pocket as a robust-injection escape hatch if
  the native-TUI constraint is ever relaxed.
- **MCP / A2A** — agent↔tools and agent↔peer; orthogonal.

Podium's point in the space — **native harnesses + structured file-based read +
light PTY cue + a thin host-contract + a separate network brain** — is unoccupied.

## Open questions

- Runtime/language (Node / Bun / Go / Python). HTTP+WS over localhost (not raw TCP).
- Push vs poll at the chrome↔Podium seam (leaning push for real-time "your turn").
- Where the input UI lives — in the chrome (targeting the selected session) or
  fully in a Podium client.
- Auth issuance + per-session allowlist UX.
- Multi-chrome contract: what's the minimal interface a chrome must implement to
  be a Podium host?

## Build sequencing (not a contract)

1. Define the chrome contract as a typed client interface + a fixture/mock.
2. Transcript reader (parse + tail the JSONL).
3. `GET /sessions` + `WS /events` over the mock, then against real supacode.
4. `POST input` + auth/binding/audit.
5. First orchestrator role (likely the unified composer).
