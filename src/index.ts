// Podium entrypoint. Reads sessions from the disk journal source and serves the
// network API. By default it serves your REAL ~/.claude/projects sessions
// (read-only — cueing needs a chrome). `PODIUM_MOCK=1` attaches a mock chrome so
// the cue (POST input) path can be exercised before supacode's Layer 1 exists.
//
//   bun run src/index.ts                 → real sessions, read-only
//   PODIUM_MOCK=1 bun run src/index.ts   → real sessions + a mock chrome for cue
//
// The minted token is printed once at startup — orchestrators present it as
// `Authorization: Bearer <token>` (or `?token=` for the WS stream).

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ChromeContract } from "./contract/types.ts";
import { MockChromeContract } from "./contract/mock.ts";
import { CompositeSessionSource, CursorSessionSource, JournalSessionSource, OpencodeSessionSource, type SessionSource } from "./source/index.ts";
import { FileTranscriptReader, OpencodeTranscriptReader } from "./transcript/index.ts";
import { mintToken, PodiumServer } from "./api/index.ts";

const opencodeDbPath = join(homedir(), ".local", "share", "opencode", "opencode.db");
const sourceLabels: string[] = ["Claude Code", "Cursor"];
const sources: SessionSource[] = [new JournalSessionSource(), new CursorSessionSource()];
const transcriptReaders: Record<string, FileTranscriptReader | OpencodeTranscriptReader> = {
  "claude-code": new FileTranscriptReader(),
  cursor: new FileTranscriptReader(),
};
if (existsSync(opencodeDbPath)) {
  sources.push(new OpencodeSessionSource({ dbPath: opencodeDbPath }));
  transcriptReaders.opencode = new OpencodeTranscriptReader({ db: new Database(opencodeDbPath, { readonly: true }) });
  sourceLabels.push("OpenCode");
}

const source = new CompositeSessionSource(sources);
await source.start();

let chrome: ChromeContract | undefined;
if (process.env.PODIUM_MOCK === "1") {
  console.error("[podium] PODIUM_MOCK=1 — attaching a mock chrome for cue testing");
  // A mock surface bound to the first real session, so POST input resolves.
  const first = source.snapshot()[0];
  chrome = new MockChromeContract(
    first != null
      ? [
          {
            surfaceID: "mock-surface",
            repo: first.cwd,
            worktree: first.cwd,
            tab: "tab-1",
            agent: "claude",
            activity: "idle",
            sessionId: first.sessionId,
            transcriptPath: first.transcriptPath,
            lastNotification: null,
            hasUnseen: false,
          },
        ]
      : [],
  );
}

const token = mintToken();
const server = new PodiumServer({
  source,
  chrome,
  token,
  transcriptReaders,
  port: Number.parseInt(process.env.PODIUM_PORT ?? "7878", 10),
});

console.error(`[podium] listening on ${server.url}`);
console.error(`[podium] serving ${source.snapshot().length} sessions (${sourceLabels.join(" + ")})`);
console.error(`[podium] token: ${token}`);

const shutdown = () => {
  console.error("[podium] shutting down");
  server.stop();
  source.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
