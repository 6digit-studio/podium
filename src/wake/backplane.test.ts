import { afterEach, describe, expect, test } from "bun:test";
import { isBackplaneAgentSession } from "./backplane";

describe("isBackplaneAgentSession — the fabric vs work on the fabric", () => {
  const saved = process.env.CORDIAL_VICTORIA_SESSION_ID;
  afterEach(() => {
    if (saved === undefined) delete process.env.CORDIAL_VICTORIA_SESSION_ID;
    else process.env.CORDIAL_VICTORIA_SESSION_ID = saved;
  });

  test("Victoria's minted session id is the backplane", () => {
    // The real id cordial stamped on her 2026-08-03 boot (victoria-session journal header).
    expect(isBackplaneAgentSession("cordial-victoria-2026-08-03T05-38-03-699Z")).toBe(true);
  });

  test("a harness uuid is a WORKER, whatever repo it opened", () => {
    // 019fc624 is the commissioned fix-session the old cwd guard swallowed while it was
    // landing 9304f1d in Victoria's own repo; the four claude ids are Lars-driven work
    // there that the same guard dropped.
    for (const id of [
      "019fc624-e63e-7000-b126-b17271732309",
      "51c8dabc-f859-4d7a-ad64-cde16d294745",
      "34b5995a-4078-4b9b-9a52-066baf174e40",
      "b5d0dcca-ca60-4b2a-ab5c-7137eb9f4d6d",
      "37efb67a-c15d-4d77-9e8d-8b7d3bfbe4a5",
    ]) {
      expect(isBackplaneAgentSession(id)).toBe(false);
    }
  });

  test("no session id → not the backplane (never suppress on absence of evidence)", () => {
    expect(isBackplaneAgentSession(undefined)).toBe(false);
    expect(isBackplaneAgentSession("")).toBe(false);
  });

  test("a prefix-shaped LOOKALIKE is not her mint (the separator is load-bearing)", () => {
    // Suppression is the dangerous direction: a repo dir, a branch, or a worker titled
    // after her must not go silent.
    expect(isBackplaneAgentSession("cordial-victorian-era")).toBe(false);
    expect(isBackplaneAgentSession("6digit-victoria")).toBe(false);
    expect(isBackplaneAgentSession("victoria")).toBe(false);
  });

  test("CORDIAL_VICTORIA_SESSION_ID override is honoured — a renamed mint stays silent", () => {
    // cordial lets an operator name her session; if we only knew the prefix, that rename
    // would unmask her ~45s ambient narration into the Arbiter's feed.
    process.env.CORDIAL_VICTORIA_SESSION_ID = "muse-prime";
    expect(isBackplaneAgentSession("muse-prime")).toBe(true);
    expect(isBackplaneAgentSession("019fc624-e63e-7000-b126-b17271732309")).toBe(false);
  });

  test("an EMPTY override never matches an id-less session", () => {
    process.env.CORDIAL_VICTORIA_SESSION_ID = "";
    expect(isBackplaneAgentSession("")).toBe(false);
    expect(isBackplaneAgentSession("019fc624-e63e-7000-b126-b17271732309")).toBe(false);
  });
});
