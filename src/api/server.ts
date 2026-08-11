// Podium's network-facing API — the Layer-2 brain. Bun.serve HTTP + WebSocket.
//
// Reads come from a SessionSource (the disk journal source today); cueing is
// delegated to an optional ChromeContract — the only thing that can type into a
// live PTY. With no chrome attached, Podium is read-only (exactly Cordial's
// behavior today); attach a chrome and cueing lights up via the sessionId↔
// surfaceID binding the chrome provides. No chrome change is needed for reads.
//
// Security posture: binds 127.0.0.1 only. Auth is a bearer token on every request
// (incl. the WS upgrade) — UNLESS no token is configured, in which case Podium serves
// unauthenticated. That is a deliberate localhost-trusted mode: the read model is
// shared infra for local orchestrators (Cordial, the narrator, the arbiter), there is
// no untrusted consumer on the loopback, and the token only ever secured the channel,
// not a trust boundary. POST input is privileged and fully audited regardless.
//
// Routes:
//   GET  /health                              → liveness (unauthenticated)
//   GET  /sessions[?repo=<cwd>][?role=<role>] → live sessions (from the source), lensable
//   GET  /sessions/:id                        → one session (by sessionId)
//   GET  /sessions/:id/conversations          → conversation tree (root + sub-agents)
//   GET  /sessions/:id/transcript?tail=N&conversation=ID
//   POST /sessions/:id/input  { text, submit } → cue the session (needs a chrome)
//   POST /transitions  { sessionId, event, ts } → hook ingest: event "stop" (turn ended),
//                                                  "beat" (tool finished; feeds death detection),
//                                                  or "tool-start" (tool started; suppresses
//                                                  death detection while it's in flight)
//   POST /prompts  { sessionId, prompt, ts, cwd?, zmxSession? } → hook ingest: a human
//                                                  prompt was submitted to the session
//                                                  (UserPromptSubmit). Relayed verbatim to
//                                                  /events as {kind:"prompt"} — provenance
//                                                  classification stays with the reader.
//   WS   /events                              → snapshot on connect, then deltas

import type { Server, ServerWebSocket } from "bun";
import type { ChromeContract, ContractEvent } from "../contract/types.ts";
import type { HarnessId, SessionPrompt, SessionRecord, SessionSource, SessionTransition, SourceEvent } from "../source/types.ts";
import { parseTranscript } from "../transcript/reader.ts";
import { TranscriptUnavailable, type ConversationRef, type ConversationTree, type TranscriptReader } from "../transcript/types.ts";
import { extractToken, tokenMatches } from "./auth.ts";
import { MemoryAuditLog, type AuditSink } from "./audit.ts";

// Boot identity: changes every time this server process starts. Subscribers (the
// Cordial narrator, the achievement judge, the arbiter's face) probe /health to
// tell a RESTARTED Podium from a quiet stretch — the 2026-07-05 deaf-link shape
// where a clean WS close fired no error and the same URL looked like "nothing
// happened".
const PODIUM_BOOT_ID = crypto.randomUUID();

export interface PodiumServerOptions {
  /** Where sessions are read from (the disk journal source today). */
  source: SessionSource;
  /** Optional chrome — required only for cueing (POST input). */
  chrome?: ChromeContract;
  /**
   * The bearer token clients must present. Omit (or pass "") to serve
   * UNAUTHENTICATED — a deliberate localhost-trusted mode for shared local infra.
   */
  token?: string;
  audit?: AuditSink;
  /**
   * Sink for authoritative session transitions POSTed to /transitions (a Claude
   * Code Stop hook). Wired to the AuthoritativeStatusSource decorator, which flips
   * the session's status and re-emits. Omit → /transitions returns 501.
   */
  onTransition?: (transition: SessionTransition) => void;
  hostname?: string;
  /** 0 = pick a free port (handy for tests). */
  port?: number;
  /**
   * Per-harness transcript readers. The server picks one based on
   * `session.harness` for `/conversations` and `/transcript` requests.
   * A missing reader for a session's harness → 409 (consistent with the
   * pre-seam behavior of "no transcript path → 409").
   */
  transcriptReaders?: Partial<Record<HarnessId, TranscriptReader>>;
}

interface SocketData {
  authed: true;
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

/** Localhost orchestrators (Cordial's views:// webview, etc.) need CORS on fetch. */
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
} as const;

function withCors(headers: Record<string, string> = {}): Record<string, string> {
  return { ...CORS_HEADERS, ...headers };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: withCors(JSON_HEADERS) });
}

function error(status: number, message: string): Response {
  return json({ ok: false, error: message }, status);
}

/**
 * Lens a session list by the query params of a /sessions request. Both filters are
 * repeatable (OR within a filter, AND across filters):
 *   ?repo=/a/b            → sessions whose cwd is /a/b or nested under it
 *   ?repo=/a&repo=/c      → cwd under /a OR /c
 *   ?role=main            → sessions stamped with that participation role
 * No params → the raw list, untouched. This is the mechanism; the policy (which repo
 * or role a given surface wants) lives in the consumer.
 */
function filterSessions(sessions: SessionRecord[], url: URL): SessionRecord[] {
  const repos = url.searchParams.getAll("repo").filter((r) => r !== "");
  const roles = url.searchParams.getAll("role").filter((r) => r !== "");
  let out = sessions;
  if (repos.length > 0) {
    out = out.filter((s) => repos.some((r) => s.cwd === r || s.cwd.startsWith(r.endsWith("/") ? r : r + "/")));
  }
  if (roles.length > 0) {
    out = out.filter((s) => s.role != null && roles.includes(s.role));
  }
  return out;
}

export class PodiumServer {
  private readonly source: SessionSource;
  private readonly chrome: ChromeContract | null;
  private readonly token: string;
  private readonly audit: AuditSink;
  private readonly onTransition: ((transition: SessionTransition) => void) | null;
  private readonly transcriptReaders: Partial<Record<HarnessId, TranscriptReader>>;
  private readonly clients = new Set<ServerWebSocket<SocketData>>();
  private readonly server: Server<SocketData>;
  private readonly unsubscribes: Array<() => void> = [];

  constructor(options: PodiumServerOptions) {
    this.source = options.source;
    this.chrome = options.chrome ?? null;
    this.token = options.token ?? ""; // "" = unauthenticated (localhost-trusted mode)
    this.audit = options.audit ?? new MemoryAuditLog();
    this.onTransition = options.onTransition ?? null;
    this.transcriptReaders = options.transcriptReaders ?? {};

    // Relay source events (session snapshots + tool calls) to all WS clients.
    this.unsubscribes.push(this.source.subscribe((event) => this.broadcast(event)));
    // If a chrome is attached, relay its presence/notification/liveness too.
    if (this.chrome != null) {
      this.unsubscribes.push(this.chrome.subscribe((event) => this.broadcast(event)));
    }

    this.server = Bun.serve<SocketData>({
      hostname: options.hostname ?? "127.0.0.1",
      port: options.port ?? 0,
      fetch: (request, server) => this.handleFetch(request, server),
      websocket: {
        open: (ws) => {
          this.clients.add(ws);
          // WS-first: hand the new client the current snapshot immediately.
          ws.send(JSON.stringify({ kind: "sessions", sessions: this.source.snapshot() } satisfies SourceEvent));
        },
        close: (ws) => {
          this.clients.delete(ws);
        },
        message: () => {
          // Inbound WS messages are ignored (events are server→client only).
        },
      },
    });
  }

  get url(): string {
    return this.server.url.toString();
  }

  get port(): number {
    return this.server.port ?? 0;
  }

  stop(): void {
    for (const unsubscribe of this.unsubscribes) unsubscribe();
    for (const ws of this.clients) ws.close();
    this.clients.clear();
    this.server.stop(true);
  }

  private broadcast(event: SourceEvent | ContractEvent): void {
    const payload = JSON.stringify(event);
    for (const ws of this.clients) ws.send(payload);
  }

  private async handleFetch(
    request: Request,
    server: Server<SocketData>,
  ): Promise<Response | undefined> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: withCors() });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health" && request.method === "GET") {
      return json({ ok: true, bootId: PODIUM_BOOT_ID });
    }

    // Unauthenticated mode: no token configured → skip the check entirely (localhost-
    // trusted). Otherwise every non-/health request (incl. the WS upgrade) must match.
    if (this.token !== "" && !tokenMatches(this.token, extractToken(request))) {
      return error(401, "unauthorized");
    }

    if (path === "/events") {
      const upgraded = server.upgrade(request, { data: { authed: true } });
      return upgraded ? undefined : error(500, "websocket upgrade failed");
    }

    // Authoritative transition ingest — a Claude Code Stop hook POSTs a bare
    // {sessionId, event:"stop", ts} here. The hook stays dumb; the decorator flips
    // status + re-emits, and consumers (the Arbiter-wake monitor) hear the event.
    if (path === "/transitions" && request.method === "POST") {
      return this.handleTransition(request);
    }

    // Human-prompt ingest — a UserPromptSubmit hook POSTs the submitted prompt verbatim.
    // The hook stays dumb (no provenance judgment); Podium relays it to /events as
    // {kind:"prompt"} and consumers (the lars-direct wake organ) classify + gate.
    if (path === "/prompts" && request.method === "POST") {
      return this.handlePrompt(request);
    }

    const segments = path.split("/").filter((s) => s !== "");
    if (segments[0] === "sessions") {
      return this.handleSessions(request, url, segments.slice(1));
    }
    return error(404, "not found");
  }

  private async handleSessions(request: Request, url: URL, rest: string[]): Promise<Response> {
    if (rest.length === 0) {
      if (request.method !== "GET") return error(405, "method not allowed");
      // The reusable LENS MECHANISM: consumers express a view as a query. Podium serves
      // the raw model by default (no params); a consumer that wants to lens — hide a
      // backplane repo, show only one repo — passes ?repo= / ?role= rather than baking
      // bespoke filtering server-side. Policy stays in the consumer; the how lives here.
      return json({ ok: true, sessions: filterSessions(this.source.snapshot(), url) });
    }

    const id = rest[0]!;
    const sub = rest[1];

    const session = this.findSession(id);
    if (session == null) return error(404, `unknown session: ${id}`);

    if (sub == null) {
      if (request.method !== "GET") return error(405, "method not allowed");
      return json({ ok: true, session });
    }

    if (sub === "conversations" && request.method === "GET") {
      const reader = this.pickReader(session);
      if (reader == null) return error(409, `no transcript reader for harness: ${session.harness}`);
      try {
        const tree = await reader.discoverTree(session);
        return json({ ok: true, ...tree });
      } catch (cause) {
        if (cause instanceof TranscriptUnavailable) return error(409, cause.message);
        throw cause;
      }
    }

    if (sub === "transcript" && request.method === "GET") {
      return this.handleTranscript(session, url);
    }

    if (sub === "input" && request.method === "POST") {
      return this.handleInput(session, request);
    }

    return error(404, "not found");
  }

  private async handleTranscript(session: SessionRecord, url: URL): Promise<Response> {
    const reader = this.pickReader(session);
    if (reader == null) return error(409, `no transcript reader for harness: ${session.harness}`);

    const conversationId = url.searchParams.get("conversation") ?? session.sessionId;
    let tree: ConversationTree;
    try {
      tree = await reader.discoverTree(session);
    } catch (cause) {
      if (cause instanceof TranscriptUnavailable) return error(409, cause.message);
      throw cause;
    }

    let conversation: ConversationRef = tree.root;
    if (conversationId !== tree.root.id) {
      const child = tree.subAgents.find((c) => c.id === conversationId);
      if (child == null) return error(404, `unknown conversation: ${conversationId}`);
      conversation = child;
    }

    let result: { text: string; transcriptPath: string | null };
    try {
      result = await reader.readConversation(session, conversation.id);
    } catch (cause) {
      if (cause instanceof TranscriptUnavailable) return error(409, cause.message);
      throw cause;
    }

    const document = parseTranscript(result.text);
    const tailParam = url.searchParams.get("tail");
    let messages = document.messages;
    if (tailParam != null) {
      const tail = Number.parseInt(tailParam, 10);
      if (!Number.isFinite(tail) || tail < 0) return error(400, "tail must be a non-negative integer");
      messages = messages.slice(-tail);
    }

    return json({
      ok: true,
      conversation: { ...conversation, transcriptPath: result.transcriptPath },
      sessionId: document.sessionId,
      cwd: document.cwd,
      isSubAgent: document.isSubAgent,
      skippedLines: document.skippedLines,
      messages,
    });
  }

  private pickReader(session: SessionRecord): TranscriptReader | null {
    return this.transcriptReaders[session.harness] ?? null;
  }

  private async handleInput(session: SessionRecord, request: Request): Promise<Response> {
    if (this.chrome == null) {
      return error(501, "cueing requires an attached chrome (Layer 1 not built yet); Podium is read-only");
    }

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

    // The chrome holds the binding: find the live surface for this session id.
    const surfaces = await this.chrome.listSessions();
    const surface = surfaces.find((s) => s.sessionId === session.sessionId);
    if (surface == null) {
      return error(409, `session ${session.sessionId} is not bound to a live chrome surface`);
    }

    const at = new Date().toISOString();
    try {
      await this.chrome.sendInput({ surfaceID: surface.surfaceID, text, submit: doSubmit });
    } catch (cause) {
      const message = (cause as Error).message;
      this.audit.record({ at, surfaceID: surface.surfaceID, text, submit: doSubmit, ok: false, error: message });
      return error(502, `sendInput failed: ${message}`);
    }
    this.audit.record({ at, surfaceID: surface.surfaceID, text, submit: doSubmit, ok: true });
    return json({ ok: true });
  }

  private async handleTransition(request: Request): Promise<Response> {
    if (this.onTransition == null) {
      return error(501, "transition ingest not wired (no AuthoritativeStatusSource)");
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error(400, "body must be JSON");
    }
    if (body == null || typeof body !== "object") return error(400, "body must be an object");
    const { sessionId, event, ts, zmxSession } = body as {
      sessionId?: unknown;
      event?: unknown;
      ts?: unknown;
      zmxSession?: unknown;
    };
    if (typeof sessionId !== "string" || sessionId === "") return error(400, "sessionId (non-empty string) is required");
    if (event !== "stop" && event !== "beat" && event !== "tool-start") {
      return error(400, 'event must be "stop", "beat", or "tool-start"');
    }
    // ts is advisory — a missing/garbage clock from a dumb hook must not reject the
    // signal, so fall back to server-now. (The hook sends epoch ms.)
    const at = typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : Date.now();
    // zmxSession is the harness-agnostic lane the hook fired from — carry it through so the
    // source can attach it to this session's record. Optional (a non-zmx session omits it);
    // ignore a non-string/empty value rather than reject the whole signal (stay fail-safe).
    const lane = typeof zmxSession === "string" && zmxSession !== "" ? zmxSession : undefined;
    // This ingest was a silent no-op for every session from 00:15 to 06:xx on 2026-07-11
    // (a hook stdin bug — see podium-turn-signal.sh) and NOTHING here logged it, so the
    // outage was invisible from this end too. One line per transition, unconditionally —
    // ingest volume is one line per turn-end/heartbeat, cheap enough to always log.
    console.error(`[podium] transition ingested: sessionId=${sessionId} event=${event}${lane ? ` zmx=${lane}` : ""}`);
    this.onTransition({ sessionId, event, ts: at, ...(lane ? { zmxSession: lane } : {}) });
    return json({ ok: true });
  }

  private async handlePrompt(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error(400, "body must be JSON");
    }
    if (body == null || typeof body !== "object") return error(400, "body must be an object");
    const { sessionId, prompt, ts, cwd, zmxSession, source } = body as {
      sessionId?: unknown;
      prompt?: unknown;
      ts?: unknown;
      cwd?: unknown;
      zmxSession?: unknown;
      source?: unknown;
    };
    if (typeof sessionId !== "string" || sessionId === "") return error(400, "sessionId (non-empty string) is required");
    if (typeof prompt !== "string" || prompt === "") return error(400, "prompt (non-empty string) is required");
    // ts is advisory — same posture as /transitions: a garbage clock never rejects the signal.
    const at = typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : Date.now();
    const dir = typeof cwd === "string" && cwd !== "" ? cwd : undefined;
    const lane = typeof zmxSession === "string" && zmxSession !== "" ? zmxSession : undefined;
    // Attribution evidence (PromptSource). NOT advisory, unlike ts: a value that is
    // not provably "human" or "programmatic" is dropped — the reader must never read
    // a junk value as Lars's voice. Absent is fine (hook could not attest); the
    // reader decides how to treat an unattested prompt (it must not claim Lars).
    const src = source === "human" || source === "programmatic" ? source : undefined;
    const event: SessionPrompt = {
      sessionId,
      prompt,
      ts: at,
      ...(src ? { source: src } : {}),
      ...(dir ? { cwd: dir } : {}),
      ...(lane ? { zmxSession: lane } : {}),
    };
    // One line per ingest, unconditionally — the same visibility lesson as /transitions
    // (a silent ingest outage is invisible from both ends). Log identity + source, never content.
    console.error(`[podium] prompt ingested: sessionId=${sessionId}${src ? ` source=${src}` : " source=unattested"}${lane ? ` zmx=${lane}` : ""} (${prompt.length} chars)`);
    this.broadcast({ kind: "prompt", prompt: event });
    return json({ ok: true });
  }

  private findSession(id: string): SessionRecord | null {
    return this.source.snapshot().find((s) => s.sessionId === id) ?? null;
  }
}
