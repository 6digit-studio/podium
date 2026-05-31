// Podium entrypoint. Wires a ChromeContract to the network API and starts serving.
//
//   bun run src/index.ts                 → connect to the real chrome via
//                                          $SUPACODE_SOCKET_PATH (fails loudly if unset)
//   PODIUM_MOCK=1 bun run src/index.ts   → run against an in-memory mock (dev)
//
// The minted token is printed once at startup — an orchestrator presents it as
// `Authorization: Bearer <token>` (or `?token=` for the WS stream).

import type { ChromeContract, Session } from "./contract/types.ts";
import { MockChromeContract } from "./contract/mock.ts";
import { UnixSocketChromeContract } from "./contract/socket.ts";
import { mintToken, PodiumServer } from "./api/index.ts";

function mockSession(surfaceID: string, overrides: Partial<Session> = {}): Session {
  return {
    surfaceID,
    repo: "/Users/lars/src/demo",
    worktree: "/Users/lars/src/demo",
    tab: "tab-1",
    agent: "claude",
    activity: "idle",
    sessionId: null,
    transcriptPath: null,
    lastNotification: null,
    hasUnseen: false,
    ...overrides,
  };
}

function buildContract(): ChromeContract {
  if (process.env.PODIUM_MOCK === "1") {
    console.error("[podium] PODIUM_MOCK=1 — serving an in-memory mock chrome");
    return new MockChromeContract([
      mockSession("surface-a", { activity: "awaiting_input", hasUnseen: true, lastNotification: "Done; open the PR?" }),
      mockSession("surface-b", { activity: "busy" }),
    ]);
  }
  // Real chrome: throws if SUPACODE_SOCKET_PATH is unset (no silent fallback).
  return new UnixSocketChromeContract();
}

const token = mintToken();
const server = new PodiumServer({
  contract: buildContract(),
  token,
  port: Number.parseInt(process.env.PODIUM_PORT ?? "7878", 10),
});

console.error(`[podium] listening on ${server.url}`);
console.error(`[podium] token: ${token}`);

const shutdown = () => {
  console.error("[podium] shutting down");
  server.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
