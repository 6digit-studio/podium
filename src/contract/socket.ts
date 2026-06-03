// The real ChromeContract over supacode's Unix domain socket.
//
// Wire framing (docs/supacode-contract.md): one message per connection — connect,
// write one JSON payload, half-close the write side (FIN), read one JSON response
// until the server closes. node:net's `socket.end(data)` is exactly that: it
// flushes the write then half-closes, leaving the readable side open for the reply.
//
// NOTE: Layer 1 does not yet define a *push* channel for live events, so
// `subscribe` here polls `listSessions` and emits presence deltas (a fine v1 per
// DESIGN.md). Real liveness/sign-of-life needs the chrome push channel and will
// replace the poller once it lands — until then liveness is mock-only.

import { createConnection } from "node:net";
import type { ChromeContract, ContractEvent, Session, SendInputArgs } from "./types.ts";
import {
  parseSessionsResponse,
  type CommandResponse,
  type QueryResponse,
} from "./wire.ts";

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_POLL_MS = 1000;

/** Send one request over the socket and resolve the parsed JSON response. */
export function requestOnce(
  socketPath: string,
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    let settled = false;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };

    const timer = setTimeout(
      () => fail(new Error(`chrome socket timeout after ${timeoutMs}ms`)),
      timeoutMs,
    );

    socket.on("connect", () => socket.end(JSON.stringify(payload)));
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", fail);
    socket.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") {
        reject(new Error("empty response from chrome socket"));
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error(`invalid JSON from chrome: ${text.slice(0, 200)}`));
      }
    });
  });
}

export interface UnixSocketOptions {
  socketPath?: string;
  timeoutMs?: number;
  pollMs?: number;
}

export class UnixSocketChromeContract implements ChromeContract {
  private readonly socketPath: string;
  private readonly timeoutMs: number;
  private readonly pollMs: number;
  private readonly listeners = new Set<(event: ContractEvent) => void>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastActivity = new Map<string, Session["activity"]>();

  constructor(options: UnixSocketOptions = {}) {
    const socketPath = options.socketPath ?? process.env.SUPACODE_SOCKET_PATH;
    if (socketPath == null || socketPath === "") {
      throw new Error(
        "no chrome socket path: set SUPACODE_SOCKET_PATH or pass socketPath",
      );
    }
    this.socketPath = socketPath;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  }

  async listSessions(): Promise<Session[]> {
    const response = (await requestOnce(
      this.socketPath,
      { query: "sessions" },
      this.timeoutMs,
    )) as QueryResponse;
    return parseSessionsResponse(response);
  }

  async sendInput(args: SendInputArgs): Promise<void> {
    // A `sendInput` query (not a deeplink command): supacode's command path
    // drops sibling params, but query params are forwarded — so surfaceID/text/
    // submit ride as query fields. supacode resolves the surface and injects at
    // the socket boundary, skipping the interactive confirmation dialog.
    const response = (await requestOnce(
      this.socketPath,
      {
        query: "sendInput",
        surfaceID: args.surfaceID,
        text: args.text,
        submit: args.submit ? "1" : "0",
      },
      this.timeoutMs,
    )) as CommandResponse;
    if (!response.ok) {
      throw new Error(`sendInput failed: ${response.error ?? "unknown error"}`);
    }
  }

  subscribe(listener: (event: ContractEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.pollTimer == null) this.startPolling();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stopPolling();
    };
  }

  private startPolling(): void {
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollMs);
  }

  private stopPolling(): void {
    if (this.pollTimer != null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.lastActivity.clear();
  }

  /** Diff presence against the last poll and emit deltas. Liveness is not pollable. */
  private async pollOnce(): Promise<void> {
    let sessions: Session[];
    try {
      sessions = await this.listSessions();
    } catch {
      return; // transient socket error; next tick retries
    }
    const at = new Date().toISOString();
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.surfaceID);
      if (this.lastActivity.get(session.surfaceID) !== session.activity) {
        this.lastActivity.set(session.surfaceID, session.activity);
        this.dispatch({
          kind: "presence",
          surfaceID: session.surfaceID,
          activity: session.activity,
          at,
        });
      }
    }
    for (const surfaceID of [...this.lastActivity.keys()]) {
      if (!seen.has(surfaceID)) this.lastActivity.delete(surfaceID);
    }
  }

  private dispatch(event: ContractEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  close(): void {
    this.stopPolling();
    this.listeners.clear();
  }
}
