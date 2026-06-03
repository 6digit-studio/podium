# The supacode contract (Layer 1)

> What Podium consumes from the chrome. Transcribed from supacode source
> (`AgentHookSocketServer.swift`, `supacodeApp.swift`) so a fresh session doesn't
> have to reverse-engineer it. Verify against source if behavior surprises you —
> file:line refs are as-of-writing.

## Transport

A **Unix domain socket**. Path is in the env var **`SUPACODE_SOCKET_PATH`**
(injected into every terminal session, alongside `SUPACODE_REPO_ID` /
`_WORKTREE_ID` / `_TAB_ID` / `_SURFACE_ID`).

**One message per connection.** Client connects → writes one payload → closes its
write side (EOF). The server reads until EOF (`read()==0`), processes, writes one
response on the same FD, closes. Server enforces a **5 s read timeout** and a max
payload size. (`nc -U -w1` is what the hook bridge uses; from code, write-then-
half-close is the model.)

## Request format (one JSON object)

Decoded by `SocketCommandRequest(data:)` via `JSONSerialization`. The
discriminator is which key is present; **all params are flat top-level string
fields** (no nesting), and any field whose value isn't a string is ignored.

### Query — `"query"` key holds the resource name
```json
{ "query": "tabs", "worktreeID": "%2Ftmp%2Frepo" }
```
- Every other top-level string field becomes a param (here `worktreeID`).
- **Query wins** if both `query` and `deeplink` are present.

### Command — `"deeplink"` key holds a `supacode://…` URL
```json
{ "deeplink": "supacode://…", "someParam": "value" }
```
- URL must have scheme `supacode`. Other string fields are params.

### Event (inbound; the hook bridge sends these — Podium normally won't)
A JSON object with a non-empty top-level `"event"` string decodes as an
`AgentHookEvent`:
```json
{ "event": "session_start", "v": 1, "agent": "claude",
  "surface_id": "<uuid>", "pid": 12345, "data": { … } }
```
Server **acks `{"ok":true}` and closes immediately** (handlers run async — never
block a hook).

## Response format

- **Query** → `{ "ok": true, "data": [ { "k": "v", … }, … ] }`.
  ⚠️ **`data` is an array of flat `string → string` maps only.** No nested objects,
  no real booleans/numbers — everything is stringified (e.g. a "focused" flag comes
  back as `"focused": "1"`). Podium's client must parse strings.
- **Command** → `{ "ok": true }` or `{ "ok": false, "error": "…" }`.

## Existing query resources (today, in `handleQuery`)

| resource | params | returns (string→string rows) |
|---|---|---|
| `repos` | — | `{id}` (percent-encoded) |
| `worktrees` | — | `{id, focused?}` |
| `tabs` | `worktreeID` | tab rows |
| `surfaces` | `worktreeID`, `tabID` | surface rows |
| `scripts` | `worktreeID` | script rows |

Worktree/repo IDs are **percent-encoded** on the wire.

## Proposed additions (Layer 1 — NOT built yet; this is Podium's mock target)

These don't exist in supacode yet. Podium builds + tests against a **mock** that
emits these shapes; when supacode lands them, swap the mock for the real socket.

### `sessions` query (new)
```jsonc
// request:  { "query": "sessions" }
// response: { "ok": true, "data": [
//   { "surfaceID": "<uuid>", "repo": "%2F…", "worktree": "%2F…",
//     "tab": "<uuid>", "agent": "claude", "activity": "awaiting_input|busy|idle",
//     "sessionId": "<claude-uuid>", "transcriptPath": "/…/<id>.jsonl",
//     "lastNotification": "Done; open the PR?", "hasUnseen": "1" } ] }
```
(Remember: all values are strings — `hasUnseen` is `"1"`/`"0"`.)

### `sendInput` query (built)
A **query**, not a deeplink command — supacode's command path drops sibling
params, but query params are forwarded, so `surfaceID` / `text` / `submit` ride as
query fields. supacode resolves the surface (by `surfaceID` alone), focuses it,
and injects `text` (+ `\r` when `submit != "0"`) at the socket boundary, **skipping
the interactive confirmation dialog** a remote orchestrator can't answer. Response
is the command envelope `{ ok, error? }`.
```jsonc
// request:  { "query": "sendInput", "surfaceID": "<uuid>",
//             "text": "yes, ship it", "submit": "1" }   // submit "0" → no Enter
// response: { "ok": true }   // or { "ok": false, "error": "Surface not found: …" }
```
The opt-in integration toggle (not a per-prompt modal) is the security boundary.

### Liveness / sign-of-life (new — event stream)

The transcript file and the presence states only change at discrete points, so
neither tells you "alive and churning" vs "stalled." supacode observes **per-
surface output activity** (that the surface is *changing* — change-detection, not
scraping; it never reads the bytes) and emits debounced edges on the event stream:

```jsonc
// pushed over the chrome event stream (and relayed by Podium on WS /events):
{ "kind": "liveness", "surfaceID": "<uuid>", "live": "1", "lastActivityAt": "<iso8601>" }
```

- `live = output within ~1.5s`; emit **transitions** (`live↔quiet`), not per byte.
- **Liveness ≠ progress.** Orthogonal to `activity` (busy/awaiting/idle). The
  combination is the value: `activity==busy && !live for > T` ⇒ a **stalled**
  session. Surface that as a chat-style "typing…/quiet" indicator.

### Binding (the cornerstone, supacode-side)
On the agent's `session_start` hook, supacode captures Claude's `session_id` /
`transcript_path` / `cwd` (already on the hook's stdin) and binds them to
`surface_id`. That binding is what makes the `sessions` query's `sessionId` /
`transcriptPath` columns possible. See supacode's
`docs/orchestration-substrate-spec.md`.

## supacode source pointers

- `supacode/Infrastructure/AgentHookSocketServer.swift` — socket, framing
  (`acceptAndParse`/`readPayload`/`parse`/`parseJSONMessage`), `SocketCommandRequest`,
  `sendQueryResponse`/`sendCommandResponse`.
- `supacode/App/supacodeApp.swift` — `handleQuery` (~304-365): the resource switch.
- `supacode/Features/Terminal/BusinessLogic/WorktreeTerminalManager.swift` —
  `.focusSurface(…, input)` (~207-216).
- `supacode/App/DeeplinkReferenceView.swift` / `CLIReferenceView.swift` — the
  deeplink + env-var vocabulary.
