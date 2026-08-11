// The standard harness fan-in, in ONE place. Every embedder (the runnable
// server entrypoint, Cordial's embedded Podium) used to assemble this list by
// hand — which is how OpenCode got silently dropped from Cordial while the
// standalone server mounted it. Anything that wants "the sessions Podium knows
// about" calls this; new harnesses are added here and every embedder inherits
// them.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CursorSessionSource } from "./cursor.ts";
import { JournalSessionSource } from "./journal.ts";
import { OpencodeSessionSource } from "./opencode.ts";
import { PiSessionSource } from "./pi.ts";
import type { HarnessId, SessionSource } from "./types.ts";

export interface DefaultSourcesOptions {
  /** Backfill window applied to every source (normalized per-source). Default 48. */
  backfillHours?: number;
  /** Override the OpenCode SQLite path. Default ~/.local/share/opencode/opencode.db. */
  opencodeDbPath?: string;
  /** Override pi's sessions dir. Default ~/.pi/agent/sessions. */
  piSessionsDir?: string;
  /** Override omp's sessions dir. Default ~/.omp/agent/sessions. */
  ompSessionsDir?: string;
}

/** A mounted source plus the harness it serves — lets callers label banners and
 *  build matching transcript readers without re-deriving the set. */
export interface MountedSource {
  harness: HarnessId;
  label: string;
  source: SessionSource;
}

export function defaultOpencodeDbPath(): string {
  return join(homedir(), ".local", "share", "opencode", "opencode.db");
}

export function defaultPiSessionsDir(): string {
  return join(homedir(), ".pi", "agent", "sessions");
}

// omp is pi's descendant: same JSONL session format, its own root. Hence the
// same PiSessionSource below, only re-rooted and re-tagged.
export function defaultOmpSessionsDir(): string {
  return join(homedir(), ".omp", "agent", "sessions");
}

/**
 * Assemble the default session sources. Claude Code and Cursor are always
 * mounted; OpenCode is mounted only when its DB exists on disk, and pi and omp
 * only when their own sessions dirs exist (a missing one is a no-op, not an
 * error). Returned freshest-config-first; order is not load-bearing.
 */
export function defaultSessionSources(options: DefaultSourcesOptions = {}): MountedSource[] {
  const backfillHours = options.backfillHours ?? 48;
  const mounted: MountedSource[] = [
    {
      harness: "claude-code",
      label: "Claude Code",
      source: new JournalSessionSource({ backfillHours }),
    },
    {
      harness: "cursor",
      label: "Cursor",
      source: new CursorSessionSource({ backfillHours }),
    },
  ];

  const opencodeDbPath = options.opencodeDbPath ?? defaultOpencodeDbPath();
  if (existsSync(opencodeDbPath)) {
    mounted.push({
      harness: "opencode",
      label: "OpenCode",
      source: new OpencodeSessionSource({
        dbPath: opencodeDbPath,
        backfillMinutes: backfillHours * 60,
      }),
    });
  }

  const piSessionsDir = options.piSessionsDir ?? defaultPiSessionsDir();
  if (existsSync(piSessionsDir)) {
    mounted.push({
      harness: "pi",
      label: "pi",
      source: new PiSessionSource({ sessionsDir: piSessionsDir, backfillHours }),
    });
  }

  const ompSessionsDir = options.ompSessionsDir ?? defaultOmpSessionsDir();
  if (existsSync(ompSessionsDir)) {
    mounted.push({
      harness: "omp",
      label: "OMP",
      source: new PiSessionSource({ sessionsDir: ompSessionsDir, harness: "omp", backfillHours }),
    });
  }

  return mounted;
}
