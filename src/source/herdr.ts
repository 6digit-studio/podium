import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  HarnessId,
  SessionRecord,
  SessionSource,
  SessionStatus,
  SourceEvent,
} from "./types.ts";

export function defaultHerdrEventsPath(): string {
  return join(homedir(), ".local", "state", "herdr-core", "events.jsonl");
}
const POLL_MS = 1_000;
const TICK_MS = 5_000;
const STALE_WINDOW = 30 * 60_000;

const KNOWN_HARNESSES = new Set<HarnessId>([
  "claude-code", "codex", "opencode", "cursor", "antigravity",
  "pi", "omp", "devin", "deepseek",
]);

interface HerdrTerminal {
  address: string;
  name: string | null;
  cwd: string | null;
  state: string | null;
  status: { app?: string; msg?: string; state?: string } | null;
  status_ms: number | null;
  turn: number | null;
  labels: Record<string, string> | null;
  foreground: { name?: string; pid?: number } | null;
  parent: string | null;
  created_ms: number | null;
  finished_ms: number | null;
  lastHeardMs?: number;
}

export interface HerdrSessionSourceOptions {
  eventsPath?: string;
  now?: () => number;
}

function toHarness(app: string | null | undefined): HarnessId {
  if (app && (KNOWN_HARNESSES as Set<string>).has(app)) return app as HarnessId;
  return "herdr"; // herdr-managed terminal with no recognized agent harness (plain shell etc.)
}

function mapStatus(t: HerdrTerminal, now: number): SessionStatus {
  const s = t.status?.state;
  if (s === "working") return "working";
  if (t.finished_ms != null || t.state === "dead" || t.state === "exited") return "stale";
  const last = t.status_ms ?? t.created_ms ?? 0;
  if (now - last > STALE_WINDOW) return "stale";
  return "idle";
}

function toRecord(t: HerdrTerminal, now: number): SessionRecord {
  const seen = t.labels?.["herdr.seen"];
  const turn = t.turn ?? (seen ? Number(seen) : 0);
  const status = mapStatus(t, now);
  const app = t.status?.app ?? t.foreground?.name ?? null;
  return {
    harness: toHarness(app),
    sessionId: t.address,
    aliases: [t.address],
    createdAt: t.created_ms ?? undefined,
    agentId: app,
    parentSessionId: t.parent,
    cwd: t.cwd ?? "",
    gitBranch: null,
    title: t.name ?? t.labels?.["where"] ?? null,
    status,
    working: status === "working",
    lastActivity: Math.max(t.status_ms ?? 0, t.lastHeardMs ?? 0, t.created_ms ?? 0),
    lastPromptAt: 0,
    lastText: null,
    lastPrompt: null,
    pendingTool: null,
    latestTool: null,
    toolCallCount: 0,
    isSidechain: false,
    turnCount: turn,
    transcriptPath: null,
  };
}

/**
 * HerdrSessionSource — reads the herdr event tap (JSONL) and projects live
 * terminals into SessionRecords. Two event shapes on the wire:
 *   - snapshot: {channel, seq, terminals: [...]} — full terminal objects
 *   - JSON-RPC: {jsonrpc:"2.0", method:"event", params:{terminal, type, data, seq}}
 *     where type ∈ status | turn | labels.
 * hc send traffic is NOT in this stream today — comms need a new emitted
 * event type at the herdr tap point.
 */
export class HerdrSessionSource implements SessionSource {
  private readonly eventsPath: string;
  private readonly now: () => number;
  private terminals = new Map<string, HerdrTerminal>();
  private offset = 0;
  private poll: ReturnType<typeof setInterval> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private listeners = new Set<(event: SourceEvent) => void>();
  private started = false;
  private lastEmit = 0;

  constructor(options: HerdrSessionSourceOptions = {}) {
    this.eventsPath = options.eventsPath ?? defaultHerdrEventsPath();
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: SourceEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  snapshot(): SessionRecord[] {
    const now = this.now();
    return [...this.terminals.values()]
      .map((t) => toRecord(t, now))
      .sort((a, b) => b.lastActivity - a.lastActivity);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.backfill();
    this.emitSessions();
    if (existsSync(this.eventsPath)) {
      this.watcher = watch(this.eventsPath, () => this.drain());
    }
    this.poll = setInterval(() => this.drain(), POLL_MS);
    this.tick = setInterval(() => this.emitSessions(), TICK_MS);
  }

  stop(): void {
    this.started = false;
    this.watcher?.close();
    this.watcher = null;
    if (this.poll) clearInterval(this.poll);
    if (this.tick) clearInterval(this.tick);
    this.poll = this.tick = null;
  }

  private emit(event: SourceEvent): void {
    for (const l of this.listeners) l(event);
  }

  private emitSessions(): void {
    this.lastEmit = this.now();
    this.emit({ kind: "sessions", sessions: this.snapshot() });
  }

  private async backfill(): Promise<void> {
    if (!existsSync(this.eventsPath)) return;
    const rl = createInterface({
      input: createReadStream(this.eventsPath, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) this.handleLine(line);
    this.offset = statSync(this.eventsPath).size;
  }

  private drain(): void {
    if (!existsSync(this.eventsPath)) return;
    const size = statSync(this.eventsPath).size;
    if (size < this.offset) this.offset = 0; // rotated/truncated
    if (size === this.offset) return;
    const chunk = readFileSync(this.eventsPath).subarray(this.offset, size).toString("utf8");
    const lines = chunk.split("\n");
    let consumed = this.offset;
    // Only consume complete lines; a partial trailing line waits for the next drain.
    const complete = chunk.endsWith("\n") ? lines : lines.slice(0, -1);
    for (const line of complete) consumed += Buffer.byteLength(line, "utf8") + 1;
    this.offset = consumed;
    let changed = false;
    for (const line of complete) if (line.trim()) changed = this.handleLine(line) || changed;
    // Debounce: status deltas arrive continuously; emit at most every ~2s on change,
    // the 5s tick covers staleness transitions.
    if (changed && this.now() - this.lastEmit > 2_000) this.emitSessions();
  }

  /** Returns true if the line mutated terminal state. */
  private handleLine(line: string): boolean {
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      return false;
    }
    // Snapshot shape: {channel, seq, terminals: [...]}
    if (Array.isArray(ev.terminals)) {
      let changed = false;
      for (const t of ev.terminals as HerdrTerminal[]) {
        if (t?.address) {
          this.terminals.set(t.address, { ...this.terminals.get(t.address), ...t, lastHeardMs: this.now() });
          changed = true;
        }
      }
      return changed;
    }
    // JSON-RPC delta shape
    const p = ev?.params;
    if (!p || typeof p.terminal !== "string") return false;
    const addr = p.terminal as string;
    const cur = this.terminals.get(addr) ?? ({ address: addr } as HerdrTerminal);
    const d = (p.data ?? {}) as Record<string, any>;
    switch (p.type) {
      case "status":
        if (d.status) cur.status = { ...(cur.status ?? {}), ...d.status };
        if (typeof d.status_ms === "number") cur.status_ms = d.status_ms;
        break;
      case "turn":
        if (typeof d.turn === "number") cur.turn = d.turn;
        break;
      case "labels":
        if (d.labels && typeof d.labels === "object") {
          cur.labels = { ...(cur.labels ?? {}), ...(d.labels as Record<string, string>) };
        }
        break;
      case "created":
        // Full terminal object at birth — the ONLY event carrying cwd,
        // created_ms, name, parent, argv. Deltas never repeat them, and
        // snapshots are rare (~2 per file lifetime), so without this every
        // terminal Podium learns about post-backfill stays permanently
        // thin: empty cwd, no createdAt, label-derived title.
        Object.assign(cur, d);
        break;
      case "foreground":
        cur.foreground = {
          name: typeof d.name === "string" ? d.name : undefined,
          pid: typeof d.pid === "number" ? d.pid : undefined,
        };
        // The foreground process's cwd is the pane's project when the
        // terminal itself never reported one (delta-only births).
        if (!cur.cwd && typeof d.cwd === "string") cur.cwd = d.cwd;
        break;
      case "title":
        if (typeof d.title === "string") cur.name = d.title;
        break;
      case "finished":
        cur.finished_ms =
          typeof d.finished_ms === "number" ? d.finished_ms : this.now();
        cur.state = typeof d.reason === "string" ? d.reason : "exited";
        break;
      case "removed":
        this.terminals.delete(addr);
        return true;
      default:
        return false;
    }
    this.terminals.set(addr, { ...cur, lastHeardMs: this.now() });
    return true;
  }
}
