// Public library surface. Consumers (e.g. Cordial) import from here.
// `src/index.ts` is the runnable server entrypoint; this is the library barrel.

// Orchestrator-facing client — the main thing external consumers want.
export * from "./client/index.ts";

// Domain types shared across the seam.
export type {
  HarnessId,
  SessionRecord,
  SessionRole,
  SessionSource,
  SessionStatus,
  SessionTransition,
  SourceEvent,
  ToolEvent,
} from "./source/types.ts";
export {
  ParticipationSource,
  type ParticipationOptions,
  type ParticipationRule,
} from "./source/participation.ts";
export { JournalSessionSource, type JournalSessionSourceOptions } from "./source/journal.ts";
export { CursorSessionSource, decodeCursorProjectCwd, type CursorSessionSourceOptions } from "./source/cursor.ts";
export { DevinSessionSource, type DevinSessionSourceOptions } from "./source/devin.ts";
export { DeepseekSessionSource, type DeepseekSessionSourceOptions } from "./source/deepseek.ts";
export { OpencodeSessionSource, type OpencodeSessionSourceOptions } from "./source/opencode.ts";
export { PiSessionSource, type PiSessionSourceOptions } from "./source/pi.ts";
export { CompositeSessionSource } from "./source/composite.ts";
export { AuthoritativeStatusSource } from "./source/authoritative-status.ts";
export {
  defaultSessionSources,
  defaultOpencodeDbPath,
  defaultDevinDbPath,
  defaultPiSessionsDir,
  defaultOmpSessionsDir,
  type DefaultSourcesOptions,
  type MountedSource,
} from "./source/defaults.ts";
export type {
  Activity,
  ChromeContract,
  ContractEvent,
  Session,
  SendInputArgs,
} from "./contract/types.ts";
export type {
  ConversationKind,
  ConversationRef,
  ConversationTree,
  ToolUse,
  TranscriptDocument,
  TranscriptMessage,
  TranscriptRole,
} from "./transcript/types.ts";

// Server + contract building blocks, for embedding Podium or testing against it.
export { PodiumServer, type PodiumServerOptions } from "./api/server.ts";
export { mintToken } from "./api/auth.ts";
export { MemoryAuditLog, type AuditEntry, type AuditSink } from "./api/audit.ts";
export { MockChromeContract } from "./contract/mock.ts";
export { UnixSocketChromeContract, type UnixSocketOptions } from "./contract/socket.ts";
export { discoverSupacodeSocket } from "./contract/discover.ts";
export { parseTranscript, TranscriptTail } from "./transcript/reader.ts";
export { discoverConversationTree } from "./transcript/conversations.ts";
