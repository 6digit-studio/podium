// The orchestrator client — the consumer side of Podium's API. An external
// orchestrator (Cordial, a web UI, a phone bridge) imports this to list · read ·
// cue sessions and subscribe to the live event stream. Returns the same domain
// types the server speaks, so there's no second vocabulary.

import type { ContractEvent } from "../contract/types.ts";
import type { SessionRecord, SourceEvent } from "../source/types.ts";
import type { ConversationRef, ConversationTree, TranscriptMessage } from "../transcript/types.ts";

export interface PodiumClientOptions {
  /** e.g. "http://127.0.0.1:7878". */
  baseUrl: string;
  /** Bearer token Podium minted at startup. */
  token: string;
  /** Override fetch (tests / non-global environments). Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Override the WebSocket constructor. Defaults to global WebSocket. */
  webSocketImpl?: typeof WebSocket;
}

export interface TranscriptQuery {
  /** Return only the most-recent N messages. Omit for the full transcript. */
  tail?: number;
  /** Read a specific conversation in the tree (a sub-agent id). Omit for the root. */
  conversation?: string;
}

export interface TranscriptResult {
  conversation: ConversationRef;
  sessionId: string | null;
  cwd: string | null;
  isSubAgent: boolean;
  skippedLines: number;
  messages: TranscriptMessage[];
}

/** WS events: source events (session snapshots, tool calls) plus, if a chrome is
 *  attached, its presence/notification/liveness events. */
export type PodiumEvent = SourceEvent | ContractEvent;

export interface SubscribeHandlers {
  onEvent: (event: PodiumEvent) => void;
  onOpen?: () => void;
  onError?: (error: Error) => void;
  /** A silently-dead (half-open) socket was detected and is being force-reconnected.
   *  `silentMs` is how long the socket went without a single message. */
  onStale?: (silentMs: number) => void;
}

export interface SubscribeOptions {
  /** Auto-reconnect after an unexpected close. Default true. */
  reconnect?: boolean;
  /** Delay before a reconnect attempt (ms). Default 1000. */
  reconnectDelayMs?: number;
  /** Treat the socket as dead after this long without any message, and force a
   *  reconnect. The server pushes a full sessions snapshot every source tick
   *  (~5s), so a few missed ticks means the socket is half-open. Default 15000. */
  staleTimeoutMs?: number;
  /** How often the liveness watchdog checks for silence (ms). Default 5000. */
  staleCheckIntervalMs?: number;
}

/** A live subscription. Call `close()` to stop (and prevent reconnects). */
export interface EventSubscription {
  close(): void;
}

export class PodiumClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketImpl: typeof WebSocket;

  constructor(options: PodiumClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.token = options.token;
    // Bind the default fetch to globalThis: browsers throw "Illegal invocation"
    // when `fetch` is called as a method of any object other than the window.
    // Bun/Node don't care, which is why this only ever bit the CEF webview.
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.webSocketImpl = options.webSocketImpl ?? globalThis.WebSocket;
  }

  async listSessions(): Promise<SessionRecord[]> {
    const body = await this.getJSON<{ sessions: SessionRecord[] }>("/sessions");
    return body.sessions;
  }

  async getSession(sessionId: string): Promise<SessionRecord> {
    const body = await this.getJSON<{ session: SessionRecord }>(`/sessions/${encodeURIComponent(sessionId)}`);
    return body.session;
  }

  async getConversations(surfaceID: string): Promise<ConversationTree> {
    return this.getJSON<ConversationTree>(`/sessions/${encodeURIComponent(surfaceID)}/conversations`);
  }

  async getTranscript(surfaceID: string, query: TranscriptQuery = {}): Promise<TranscriptResult> {
    const params = new URLSearchParams();
    if (query.tail != null) params.set("tail", String(query.tail));
    if (query.conversation != null) params.set("conversation", query.conversation);
    const suffix = params.toString() === "" ? "" : `?${params.toString()}`;
    return this.getJSON<TranscriptResult>(`/sessions/${encodeURIComponent(surfaceID)}/transcript${suffix}`);
  }

  /** Cue a session — type text into its surface, optionally submitting (default true). */
  async sendInput(surfaceID: string, text: string, options: { submit?: boolean } = {}): Promise<void> {
    await this.requestJSON(`/sessions/${encodeURIComponent(surfaceID)}/input`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, submit: options.submit ?? true }),
    });
  }

  /** Subscribe to the live event stream over WebSocket. */
  subscribe(handlers: SubscribeHandlers, options: SubscribeOptions = {}): EventSubscription {
    const reconnect = options.reconnect ?? true;
    const reconnectDelayMs = options.reconnectDelayMs ?? 1000;
    const staleTimeoutMs = options.staleTimeoutMs ?? 15_000;
    const staleCheckIntervalMs = options.staleCheckIntervalMs ?? 5_000;
    const wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/events?token=${encodeURIComponent(this.token)}`;

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let staleTimer: ReturnType<typeof setInterval> | null = null;
    // The heart of the liveness watchdog: the wall-clock time of the last sign of
    // life from the socket. A half-open socket (TCP-dead, no `close`/`error`
    // fired — laptop sleep, network blip, a paused server) simply stops updating
    // this, and the watchdog below force-reconnects when it goes stale. Without
    // it the surface freezes on its last snapshot until a manual page refresh.
    let lastActivityAt = Date.now();
    const markAlive = () => {
      lastActivityAt = Date.now();
    };

    const connect = () => {
      if (closed) return;
      const ws = new this.webSocketImpl(wsUrl);
      socket = ws;
      markAlive(); // the handshake itself counts, so the watchdog doesn't fire mid-connect
      ws.addEventListener("open", () => {
        markAlive();
        handlers.onOpen?.();
      });
      ws.addEventListener("message", (event) => {
        markAlive();
        try {
          handlers.onEvent(JSON.parse(String((event as MessageEvent).data)) as PodiumEvent);
        } catch (cause) {
          handlers.onError?.(new Error(`malformed event: ${(cause as Error).message}`));
        }
      });
      ws.addEventListener("error", () => handlers.onError?.(new Error("websocket error")));
      ws.addEventListener("close", () => {
        if (closed || !reconnect) return;
        reconnectTimer = setTimeout(connect, reconnectDelayMs);
      });
    };

    const checkStale = () => {
      if (closed || !reconnect || socket == null) return;
      // Only a socket that believes it is OPEN can be silently half-open. While
      // CONNECTING or already CLOSING/CLOSED, the normal close→reconnect path owns
      // the lifecycle and firing here would double-reconnect.
      if (socket.readyState !== 1 /* WebSocket.OPEN */) return;
      const silentMs = Date.now() - lastActivityAt;
      if (silentMs <= staleTimeoutMs) return;
      // Silent death. Force the socket closed — its `close` handler schedules the
      // reconnect. Reset the clock so we don't re-fire before the new socket opens.
      handlers.onStale?.(silentMs);
      markAlive();
      socket.close();
    };

    connect();
    staleTimer = setInterval(checkStale, staleCheckIntervalMs);

    return {
      close: () => {
        closed = true;
        if (reconnectTimer != null) clearTimeout(reconnectTimer);
        if (staleTimer != null) clearInterval(staleTimer);
        socket?.close();
      },
    };
  }

  private async getJSON<T>(path: string): Promise<T> {
    return this.requestJSON<T>(path, { method: "GET" });
  }

  private async requestJSON<T>(path: string, init: RequestInit): Promise<T> {
    // Carry the token as a `?token=` query param rather than an Authorization
    // header. An Authorization header makes the request "non-simple", forcing a
    // CORS preflight — and a preflight from the webview's views:// origin to the
    // loopback server is denied by Chromium's Local Network Access gate. Simple
    // requests sail through (verified empirically). The WS endpoint already
    // authenticates the same way (extractToken reads ?token= server-side).
    const url = new URL(`${this.baseUrl}${path}`);
    url.searchParams.set("token", this.token);
    const response = await this.fetchImpl(url.toString(), init);
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`podium ${init.method ?? "GET"} ${path} → ${response.status}: ${text}`);
    }
    return JSON.parse(text) as T;
  }
}
