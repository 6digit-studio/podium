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
}

export interface SubscribeOptions {
  /** Auto-reconnect after an unexpected close. Default true. */
  reconnect?: boolean;
  /** Delay before a reconnect attempt (ms). Default 1000. */
  reconnectDelayMs?: number;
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
    const wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/events?token=${encodeURIComponent(this.token)}`;

    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (closed) return;
      const ws = new this.webSocketImpl(wsUrl);
      socket = ws;
      ws.addEventListener("open", () => handlers.onOpen?.());
      ws.addEventListener("message", (event) => {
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

    connect();

    return {
      close: () => {
        closed = true;
        if (reconnectTimer != null) clearTimeout(reconnectTimer);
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
