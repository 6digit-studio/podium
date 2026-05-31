// Podium's network-facing API — the Layer-2 brain. Bun.serve HTTP + WebSocket.
//
// Security posture (v1, not a later pass):
//   - binds 127.0.0.1 only by default
//   - every request (incl. the WS upgrade) requires the bearer token
//   - POST input is privileged and fully audited
//
// Routes:
//   GET  /health                              → liveness (unauthenticated)
//   GET  /sessions                            → live sessions (one per surface)
//   GET  /sessions/:id                        → one session
//   GET  /sessions/:id/conversations          → conversation tree (root + sub-agents)
//   GET  /sessions/:id/transcript?tail=N&conversation=ID
//                                             → parsed transcript (root, or a sub-agent)
//   POST /sessions/:id/input  { text, submit } → cue the surface (privileged, audited)
//   WS   /events                              → presence / notification / liveness stream

import { readFile } from "node:fs/promises";
import type { Server, ServerWebSocket } from "bun";
import type { ChromeContract, ContractEvent, Session } from "../contract/types.ts";
import { parseTranscript } from "../transcript/reader.ts";
import { discoverConversationTree } from "../transcript/conversations.ts";
import type { ConversationRef } from "../transcript/types.ts";
import { extractToken, tokenMatches } from "./auth.ts";
import { MemoryAuditLog, type AuditSink } from "./audit.ts";

export interface PodiumServerOptions {
  contract: ChromeContract;
  /** The bearer token clients must present. */
  token: string;
  audit?: AuditSink;
  hostname?: string;
  /** 0 = pick a free port (handy for tests). */
  port?: number;
}

interface SocketData {
  authed: true;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}

export class PodiumServer {
  private readonly contract: ChromeContract;
  private readonly token: string;
  private readonly audit: AuditSink;
  private readonly clients = new Set<ServerWebSocket<SocketData>>();
  private readonly server: Server<SocketData>;
  private readonly unsubscribe: () => void;

  constructor(options: PodiumServerOptions) {
    this.contract = options.contract;
    this.token = options.token;
    this.audit = options.audit ?? new MemoryAuditLog();

    this.unsubscribe = this.contract.subscribe((event) => this.broadcast(event));

    this.server = Bun.serve<SocketData>({
      hostname: options.hostname ?? "127.0.0.1",
      port: options.port ?? 0,
      fetch: (request, server) => this.handleFetch(request, server),
      websocket: {
        open: (ws) => {
          this.clients.add(ws);
        },
        close: (ws) => {
          this.clients.delete(ws);
        },
        message: () => {
          // Inbound WS messages are ignored for now (events are server→client only).
        },
      },
    });
  }

  get url(): string {
    return this.server.url.toString();
  }

  get port(): number {
    // Always defined for a listening TCP server (we never bind a unix socket here).
    return this.server.port ?? 0;
  }

  stop(): void {
    this.unsubscribe();
    for (const ws of this.clients) ws.close();
    this.clients.clear();
    this.server.stop(true);
  }

  private broadcast(event: ContractEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.clients) ws.send(payload);
  }

  private async handleFetch(
    request: Request,
    server: Server<SocketData>,
  ): Promise<Response | undefined> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Liveness probe is the one unauthenticated route (leaks nothing).
    if (path === "/health" && request.method === "GET") {
      return json({ ok: true });
    }

    if (!tokenMatches(this.token, extractToken(request))) {
      return error(401, "unauthorized");
    }

    // WebSocket event stream.
    if (path === "/events") {
      const upgraded = server.upgrade(request, { data: { authed: true } });
      return upgraded ? undefined : error(500, "websocket upgrade failed");
    }

    const segments = path.split("/").filter((s) => s !== "");

    if (segments[0] === "sessions") {
      return this.handleSessions(request, url, segments.slice(1));
    }

    return error(404, "not found");
  }

  private async handleSessions(
    request: Request,
    url: URL,
    rest: string[],
  ): Promise<Response> {
    // GET /sessions
    if (rest.length === 0) {
      if (request.method !== "GET") return error(405, "method not allowed");
      const sessions = await this.contract.listSessions();
      return json({ ok: true, sessions });
    }

    const id = rest[0]!;
    const sub = rest[1];

    const session = await this.findSession(id);
    if (session == null) return error(404, `unknown session: ${id}`);

    // GET /sessions/:id
    if (sub == null) {
      if (request.method !== "GET") return error(405, "method not allowed");
      return json({ ok: true, session });
    }

    // GET /sessions/:id/conversations
    if (sub === "conversations" && request.method === "GET") {
      if (session.transcriptPath == null) {
        return error(409, "session not bound to a transcript yet");
      }
      const tree = await discoverConversationTree(session.transcriptPath);
      return json({ ok: true, ...tree });
    }

    // GET /sessions/:id/transcript
    if (sub === "transcript" && request.method === "GET") {
      return this.handleTranscript(session, url);
    }

    // POST /sessions/:id/input
    if (sub === "input" && request.method === "POST") {
      return this.handleInput(session, request);
    }

    return error(404, "not found");
  }

  private async handleTranscript(session: Session, url: URL): Promise<Response> {
    if (session.transcriptPath == null) {
      return error(409, "session not bound to a transcript yet");
    }

    // Resolve which conversation in the tree to read (root by default).
    let transcriptPath = session.transcriptPath;
    const conversationId = url.searchParams.get("conversation");
    let conversation: ConversationRef;
    const tree = await discoverConversationTree(session.transcriptPath);
    if (conversationId != null && conversationId !== tree.root.id) {
      const child = tree.subAgents.find((c) => c.id === conversationId);
      if (child == null) return error(404, `unknown conversation: ${conversationId}`);
      conversation = child;
      transcriptPath = child.transcriptPath;
    } else {
      conversation = tree.root;
    }

    let text: string;
    try {
      text = await readFile(transcriptPath, "utf8");
    } catch (cause) {
      return error(404, `transcript not readable: ${(cause as Error).message}`);
    }

    const document = parseTranscript(text);
    // Default: return ALL messages. `tail=N` is opt-in truncation (most-recent N).
    const tailParam = url.searchParams.get("tail");
    let messages = document.messages;
    if (tailParam != null) {
      const tail = Number.parseInt(tailParam, 10);
      if (!Number.isFinite(tail) || tail < 0) return error(400, "tail must be a non-negative integer");
      messages = messages.slice(-tail);
    }

    return json({
      ok: true,
      conversation,
      sessionId: document.sessionId,
      cwd: document.cwd,
      isSubAgent: document.isSubAgent,
      skippedLines: document.skippedLines,
      messages,
    });
  }

  private async handleInput(session: Session, request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error(400, "body must be JSON");
    }
    if (body == null || typeof body !== "object") return error(400, "body must be an object");
    const { text, submit } = body as { text?: unknown; submit?: unknown };
    if (typeof text !== "string") return error(400, "text (string) is required");
    if (submit != null && typeof submit !== "boolean") return error(400, "submit must be a boolean");
    const doSubmit = submit ?? true;

    const at = new Date().toISOString();
    try {
      await this.contract.sendInput({ surfaceID: session.surfaceID, text, submit: doSubmit });
    } catch (cause) {
      const message = (cause as Error).message;
      this.audit.record({ at, surfaceID: session.surfaceID, text, submit: doSubmit, ok: false, error: message });
      return error(502, `sendInput failed: ${message}`);
    }
    this.audit.record({ at, surfaceID: session.surfaceID, text, submit: doSubmit, ok: true });
    return json({ ok: true });
  }

  private async findSession(id: string): Promise<Session | null> {
    const sessions = await this.contract.listSessions();
    return sessions.find((s) => s.surfaceID === id) ?? null;
  }
}
