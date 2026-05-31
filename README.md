# Podium

> The vantage over every running coding-agent session — **see all · read all · cue any one.**

Podium is a local orchestration server that sits *adjacent* to a terminal "chrome"
(today: [supacode](https://github.com/supabitapp/supacode)) which hosts native AI
coding-agent sessions (Claude Code, Codex, …). It lets a higher-level orchestrator
— *a Claude that lives outside the terminal* — enumerate every running session,
read its transcript, and **cue** it with a prompt, without changing how the agent
runs.

The metaphor: one conductor at the podium, directing many session-players. You
don't replace the players — you see the whole ensemble and cue whoever needs it.

## The shape

```
        external orchestrator (a Claude, a web UI, a phone bridge)
                         │  HTTP + WebSocket (localhost, authed)
                 ┌───────▼────────┐
                 │     Podium      │   reads transcripts off disk ──▶ ~/.claude/projects/**/*.jsonl
                 │  (this repo)    │
                 └───────▲────────┘
                         │  Unix socket  (list sessions · cue input)
                 ┌───────┴────────┐
                 │    supacode     │   the session HOST: holds the
                 │  (the chrome)   │   surfaceID↔session↔transcript binding,
                 └─────────────────┘   injects text into the PTY
                         │
              native Claude Code / Codex, running exactly as shipped
```

- **Agents run native and unmodified** in their terminal harness — *not* ACP
  (which replaces the harness), *not* screen-scraping (we read the transcript
  JSONL).
- **The chrome exposes a thin contract** over its existing local socket: list
  sessions, cue input. No network surface in the chrome.
- **Podium is the brain**: connects to the chrome as a client, reads transcripts
  from disk, and serves the authed HTTP/WebSocket API to orchestrators. All the
  network exposure, auth, and orchestration logic live here.

## Status

**Pre-implementation.** Design in [`DESIGN.md`](./DESIGN.md). Runtime not yet
chosen. Rollout posture: run locally for days before anything ships.

## Why the name

One orchestrator directing many session-players — the conductor's vantage. The
verbs follow the metaphor: **list**, **read**, and **cue** (send a prompt to) any
session.
