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
import type { ChromeContract } from "./contract/types.ts";
import { MockChromeContract } from "./contract/mock.ts";
import { UnixSocketChromeContract } from "./contract/socket.ts";
import { discoverSupacodeSocket } from "./contract/discover.ts";
import {
  CompositeSessionSource,
  DedupSessionSource,
  defaultDeepseekSessionsDir,
  defaultDevinDbPath,
  defaultOmpSessionsDir,
  defaultOpencodeDbPath,
  defaultPiSessionsDir,
  defaultSessionSources,
} from "./source/index.ts";
import { AuthoritativeStatusSource } from "./source/authoritative-status.ts";
import type { TranscriptReader } from "./transcript/index.ts";
import { DeepseekTranscriptReader, DevinTranscriptReader, FileTranscriptReader, OpencodeTranscriptReader, PiTranscriptReader } from "./transcript/index.ts";
import { mintToken, PodiumServer } from "./api/index.ts";

const mounted = defaultSessionSources();
const sourceLabels = mounted.map((m) => m.label);
// Wrap the disk projection so an authoritative Stop-hook transition can override the
// derived status (see AuthoritativeStatusSource). The server's /transitions ingest
// feeds `authStatus.record`.
const authStatus = new AuthoritativeStatusSource(
  new DedupSessionSource(new CompositeSessionSource(mounted.map((m) => m.source))),
);
const source = authStatus;

// Transcript readers: file-backed for the on-disk harnesses; DB-backed for
// OpenCode when its DB is present (mirrors which sources got mounted).
const transcriptReaders: Partial<Record<string, TranscriptReader>> = {
  "claude-code": new FileTranscriptReader(),
  cursor: new FileTranscriptReader(),
};
const opencodeDbPath = defaultOpencodeDbPath();
if (existsSync(opencodeDbPath)) {
  transcriptReaders.opencode = new OpencodeTranscriptReader({
    db: new Database(opencodeDbPath, { readonly: true }),
  });
}
const devinDbPath = defaultDevinDbPath();
if (existsSync(devinDbPath)) {
  transcriptReaders.devin = new DevinTranscriptReader({
    db: new Database(devinDbPath, { readonly: true }),
  });
}
// pi and omp share one on-disk format, so they share one reader class — each
// gated on its own root existing (mirrors defaultSessionSources' mounts).
if (existsSync(defaultPiSessionsDir())) {
  transcriptReaders.pi = new PiTranscriptReader();
}
if (existsSync(defaultOmpSessionsDir())) {
  transcriptReaders.omp = new PiTranscriptReader();
}
if (existsSync(defaultDeepseekSessionsDir())) {
  transcriptReaders.deepseek = new DeepseekTranscriptReader();
}
await source.start();

let chrome: ChromeContract | undefined;
const supacodeSocketPath = discoverSupacodeSocket();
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
} else if (supacodeSocketPath != null && supacodeSocketPath !== "") {
  // The REAL chrome: connect to supacode's Unix socket. Lights up live
  // presence (via the `sessions` query, polled today) and cueing. The socket
  // path is in every supacode terminal's $SUPACODE_SOCKET_PATH; it's also at
  // /tmp/supacode-<uid>/pid-<pid>.
  console.error(`[podium] attaching supacode chrome at ${supacodeSocketPath}`);
  chrome = new UnixSocketChromeContract({ socketPath: supacodeSocketPath });
}

// Auth: opt-in only. PODIUM_TOKEN set → require it; unset → serve UNAUTHENTICATED on
// localhost (the default for shared local infra — see server.ts security posture).
const token = process.env.PODIUM_TOKEN ?? "";
const server = new PodiumServer({
  source,
  chrome,
  token,
  transcriptReaders,
  onTransition: (transition) => authStatus.record(transition),
  port: Number.parseInt(process.env.PODIUM_PORT ?? "7878", 10),
});

console.error(`[podium] listening on ${server.url}`);
console.error(`[podium] serving ${source.snapshot().length} sessions (${sourceLabels.join(" + ")})`);
console.error(token === "" ? "[podium] auth: UNAUTHENTICATED (localhost-trusted)" : `[podium] token: ${token}`);

const shutdown = () => {
  console.error("[podium] shutting down");
  server.stop();
  source.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
