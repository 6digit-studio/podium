// podium-tail — a local WebSocket probe for the live event stream.
//
// Connects to a running Podium over its network API (the same surface an
// external orchestrator uses) and prints every event as it arrives: the
// snapshot on connect, then presence / notification / liveness / tool-call
// deltas. Use it to watch the supacode → Podium pipeline end-to-end — or
// against `PODIUM_MOCK=1` to exercise the path before Layer 1 is live.
//
//   bun run src/cli/tail.ts                       # tail the stream
//   bun run src/cli/tail.ts cue <sessionId> hello # cue a session, then exit
//   bun run src/cli/tail.ts cue <sessionId> draft --no-submit   # paste, no Enter
//
// Config (flags override env):
//   --url   / PODIUM_URL    default http://127.0.0.1:7878
//   --token / PODIUM_TOKEN  required — Podium prints it at startup
//
// Podium prints `[podium] token: <token>` on boot; copy it here.

import { PodiumClient } from "../client/podium-client.ts";
import type { PodiumEvent } from "../client/podium-client.ts";

interface ParsedArgs {
  url: string;
  token: string;
  command: "tail" | "cue";
  cueSessionId?: string;
  cueText?: string;
  cueSubmit: boolean;
}

function takeFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  args.splice(index, value != null ? 2 : 1);
  return value;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = [...argv];
  const url = takeFlag(args, "--url") ?? process.env.PODIUM_URL ?? "http://127.0.0.1:7878";
  const token = takeFlag(args, "--token") ?? process.env.PODIUM_TOKEN ?? "";
  const noSubmit = args.includes("--no-submit");
  const positional = args.filter((a) => !a.startsWith("--"));

  if (token === "") {
    throw new Error("no token: pass --token <t> or set PODIUM_TOKEN (Podium prints it at startup)");
  }

  if (positional[0] === "cue") {
    const cueSessionId = positional[1];
    const cueText = positional.slice(2).join(" ");
    if (cueSessionId == null || cueText === "") {
      throw new Error('usage: cue <sessionId> <text…> [--no-submit]');
    }
    return { url, token, command: "cue", cueSessionId, cueText, cueSubmit: !noSubmit };
  }

  return { url, token, command: "tail", cueSubmit: true };
}

function stamp(): string {
  // Local wall-clock HH:MM:SS for human-readable interleaving.
  return new Date().toTimeString().slice(0, 8);
}

/** Compact one-line rendering of an event — kind first, then its salient fields. */
function render(event: PodiumEvent): string {
  const kind = (event as { kind?: string }).kind ?? "?";
  switch (kind) {
    case "sessions": {
      const sessions = (event as { sessions?: unknown[] }).sessions ?? [];
      return `sessions snapshot — ${sessions.length} session(s)`;
    }
    case "presence": {
      const e = event as { surfaceID: string; activity: string };
      return `presence  ${e.surfaceID}  → ${e.activity}`;
    }
    case "liveness": {
      const e = event as { surfaceID: string; live: boolean; lastActivityAt: string };
      return `liveness  ${e.surfaceID}  ${e.live ? "● live " : "○ quiet"}  (${e.lastActivityAt})`;
    }
    case "notification": {
      const e = event as { surfaceID: string; body: string };
      return `notify    ${e.surfaceID}  ${e.body.slice(0, 80)}`;
    }
    default:
      return `${kind}  ${JSON.stringify(event)}`;
  }
}

async function runCue(client: PodiumClient, args: ParsedArgs): Promise<void> {
  process.stderr.write(
    `[tail] cue → session ${args.cueSessionId} (submit=${args.cueSubmit}): ${JSON.stringify(args.cueText)}\n`,
  );
  await client.sendInput(args.cueSessionId!, args.cueText!, { submit: args.cueSubmit });
  process.stderr.write("[tail] ok\n");
}

async function runTail(client: PodiumClient, args: ParsedArgs): Promise<void> {
  // Snapshot first so the stream has context.
  try {
    const sessions = await client.listSessions();
    process.stderr.write(`[tail] ${args.url} — ${sessions.length} session(s) at connect:\n`);
    for (const session of sessions) {
      process.stderr.write(`         ${session.sessionId}  ${session.cwd ?? ""}\n`);
    }
  } catch (cause) {
    process.stderr.write(`[tail] listSessions failed: ${(cause as Error).message}\n`);
  }

  process.stderr.write("[tail] subscribing to /events (Ctrl-C to stop)…\n");
  const subscription = client.subscribe({
    onOpen: () => process.stderr.write("[tail] connected\n"),
    onError: (error) => process.stderr.write(`[tail] ${error.message}\n`),
    onEvent: (event) => process.stdout.write(`${stamp()}  ${render(event)}\n`),
  });

  const stop = () => {
    subscription.close();
    process.stderr.write("\n[tail] closed\n");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const args = parseArgs(process.argv.slice(2));
const client = new PodiumClient({ baseUrl: args.url, token: args.token });
if (args.command === "cue") {
  await runCue(client, args);
} else {
  await runTail(client, args);
}
