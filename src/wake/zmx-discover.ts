// zmx-discover.ts — resolve the supacode zmx socket directory so a launchd-spawned
// governor can drive zmx (`zmx list` for the arbiter alive-check) without a hardcoded
// ZMX_DIR. Ported from 6digit-cordial/src/bun/zmx-discover.ts (kept byte-parallel).
//
// zmx locates its sockets via ZMX_DIR → XDG_RUNTIME_DIR → TMPDIR. A process launched
// from inside a supacode/zmx terminal inherits ZMX_DIR; one launched by launchd does
// NOT, so it looks in the wrong place and sees no sessions. Rather than pin the value
// in a plist (fragile across reboots), we find the dir that actually holds the live
// supacode surface sockets — the newest one wins.
//
// (The zmx-submit wrapper self-discovers ZMX_DIR in bash on its own, so DELIVERY works
// regardless; this is for the governor's OWN `zmx list` alive-check, which runs in-process.)

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Resolve the zmx socket dir, or null if none is found. $ZMX_DIR wins; otherwise the
 * candidate `zmx-<uid>` dir (under XDG_RUNTIME_DIR / TMPDIR / /tmp / /tmp/*) whose
 * newest `supa-*` socket is most recent. Never throws — absence is a valid state.
 */
export function discoverZmxDir(): string | null {
  const fromEnv = process.env.ZMX_DIR;
  if (fromEnv != null && fromEnv !== "") return fromEnv;

  const uid = process.getuid?.();
  if (uid == null) return null; // non-POSIX; no /tmp layout to scan
  const name = `zmx-${uid}`;

  const candidates = new Set<string>();
  for (const base of [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, "/tmp"]) {
    if (base) candidates.add(join(base, name));
  }
  // supacode's layout is /tmp/<harness-tmp>/zmx-<uid> (e.g. /tmp/claude-<uid>/zmx-<uid>).
  try {
    for (const entry of readdirSync("/tmp")) candidates.add(join("/tmp", entry, name));
  } catch {
    /* /tmp unreadable — the fixed candidates still stand */
  }

  let best: { dir: string; mtime: number } | null = null;
  for (const dir of candidates) {
    let newest = 0;
    try {
      for (const entry of readdirSync(dir)) {
        if (!entry.startsWith("supa-")) continue; // a live supacode surface socket
        try {
          const m = statSync(join(dir, entry)).mtimeMs;
          if (m > newest) newest = m;
        } catch {
          /* raced away — skip */
        }
      }
    } catch {
      continue; // dir absent
    }
    if (newest > 0 && (best == null || newest > best.mtime)) best = { dir, mtime: newest };
  }
  return best?.dir ?? null;
}
