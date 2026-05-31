// Auth for the network-facing API. A queryable + injectable server is RCE-by-proxy,
// so every request must present a bearer token Podium minted at startup. Pair this
// with binding to 127.0.0.1 only (see server.ts).

import { randomBytes, timingSafeEqual } from "node:crypto";

/** Mint a fresh 256-bit token (hex). */
export function mintToken(): string {
  return randomBytes(32).toString("hex");
}

/** Pull the presented token from `Authorization: Bearer …` or a `?token=` param (for WS). */
export function extractToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header != null && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length);
  }
  const url = new URL(request.url);
  return url.searchParams.get("token");
}

/** Constant-time token comparison. */
export function tokenMatches(expected: string, presented: string | null): boolean {
  if (presented == null) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
