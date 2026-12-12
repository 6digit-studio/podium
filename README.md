# Podium

The vantage over every running coding-agent session — see all · read all · cue any one.

Podium is a local orchestration server that sits adjacent to a terminal chrome
(herdr, tmux, your editor's agent panes). Agents stay native; Podium owns the
network API, auth, and orchestration — the chrome exposes a thin local socket
contract. It reads agent session journals directly (no screen-scraping) and
serves a live feed over HTTP + WebSocket that any dashboard, orchestrator, or
script can consume.

Design: [DESIGN.md](./DESIGN.md) · Chrome contract: [docs/supacode-contract.md](./docs/supacode-contract.md)

## What it does

- **Lists** every live agent session across harnesses — Claude Code, Codex,
  OpenCode, Cursor, Devin, pi, OMP, DeepSeek, and raw herdr terminals — with
  status, cwd, title, last activity, prompt/tool telemetry, and parent/child
  lineage.
- **Reads** transcripts and conversation trees per session.
- **Cues** a session — inject input back into the pane it lives in — behind
  bearer auth and per-session policy.
- **Streams** `WS /events`: a full snapshot on connect, then live deltas
  (sessions, tool calls) as agents work.

## Sources

`src/source/` holds one `SessionSource` per harness — journal-file readers,
agent databases, and the herdr event-tap projection — composed behind a
normalizing `SessionRecord` and a dedup layer that collapses double-reported
sessions (e.g. a herdr pane and its agent-db record) into one node.

## Quickstart

Requires [Bun](https://bun.sh).

```sh
bun install
bun start          # serves on 127.0.0.1, port via PODIUM_PORT (default 7878)
```

Auth is opt-in: set `PODIUM_TOKEN` and every request must present it as
`Authorization: Bearer <token>`; unset, the server binds 127.0.0.1 and serves
unauthenticated (localhost-trusted). Read-only by default —
`POST /sessions/:id/input` returns `501` until a chrome attaches
(`PODIUM_MOCK=1` attaches a mock chrome for cue testing).

## Layout

- `src/source/` — session sources + dedup (the read model)
- `src/api/` — `PodiumServer`: HTTP + WS endpoints
- `src/client/` — `PodiumClient`, the consumer-side orchestrator
- `src/contract/` — chrome socket contract (+ mock) for cueing
- `src/transcript/` — transcript parsing, tailing, sub-agent trees

## License

MIT — see [LICENSE](./LICENSE).
