// Finding the live supacode chrome socket, so embedders don't reinvent it.
//
// Two discovery paths, env first:
//   1. $SUPACODE_SOCKET_PATH — set in every supacode terminal's environment.
//      Present when the embedder (Podium, Cordial) is itself launched from
//      inside a supacode terminal.
//   2. /tmp/supacode-<uid>/pid-<pid> — the on-disk socket supacode publishes.
//      Used when the embedder runs outside a supacode terminal (e.g. Cordial
//      launched from Finder). One socket per running supacode app; we pick the
//      newest live one and the caller logs the choice.
//
// Mirrors supacode-cli's SocketDiscovery.swift (same dir layout, same liveness
// probe) so the two stay in lockstep.

import { readdirSync } from "node:fs";

/** True if `pid` is a live process this user can see. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH → gone; EPERM → exists but not ours to signal (still alive).
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Resolve a live supacode socket path, or null if none is found.
 * `$SUPACODE_SOCKET_PATH` wins; otherwise the newest live socket in
 * `/tmp/supacode-<uid>/`. Never throws — absence of supacode is a valid state
 * (the embedder simply stays read-only).
 */
export function discoverSupacodeSocket(): string | null {
  const fromEnv = process.env.SUPACODE_SOCKET_PATH;
  if (fromEnv != null && fromEnv !== "") return fromEnv;

  const uid = process.getuid?.();
  if (uid == null) return null; // non-POSIX; no /tmp/supacode layout to scan

  const dir = `/tmp/supacode-${uid}`;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null; // dir absent ⇒ supacode not running for this user
  }

  const live = entries
    .filter((entry) => entry.startsWith("pid-"))
    .map((entry) => ({ path: `${dir}/${entry}`, pid: Number.parseInt(entry.slice(4), 10) }))
    .filter((s) => Number.isInteger(s.pid) && isAlive(s.pid))
    .sort((a, b) => b.pid - a.pid); // newest app first, deterministic

  return live[0]?.path ?? null;
}
