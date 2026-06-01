import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionRecord } from "../source/types.ts";
import {
  discoverConversationTree as discoverFileTree,
  rootIdFromPath,
  subAgentsDir,
} from "./conversations.ts";
import type {
  ConversationRef,
  ConversationTree,
  TranscriptReader,
} from "./types.ts";
import { TranscriptUnavailable } from "./types.ts";

const SUBAGENT_PREFIX = "agent-";
const JSONL_SUFFIX = ".jsonl";

export class FileTranscriptReader implements TranscriptReader {
  async discoverTree(session: SessionRecord): Promise<ConversationTree> {
    if (session.transcriptPath == null) {
      return { root: syntheticRoot(session), subAgents: [] };
    }
    return discoverFileTree(session.transcriptPath);
  }

  async readConversation(
    session: SessionRecord,
    conversationId: string,
  ): Promise<{ text: string; transcriptPath: string | null }> {
    if (session.transcriptPath == null) {
      throw new TranscriptUnavailable(session.sessionId, "no transcript path");
    }
    const rootId = rootIdFromPath(session.transcriptPath);
    if (conversationId === rootId) {
      return readOne(session.transcriptPath);
    }
    const subPath = join(
      subAgentsDir(session.transcriptPath),
      `${SUBAGENT_PREFIX}${conversationId}${JSONL_SUFFIX}`,
    );
    return readOne(subPath);
  }
}

function syntheticRoot(session: SessionRecord): ConversationRef {
  return {
    id: session.sessionId,
    kind: "root",
    rootSessionId: session.sessionId,
    parentId: null,
    transcriptPath: null,
  };
}

async function readOne(path: string): Promise<{ text: string; transcriptPath: string }> {
  try {
    const text = await readFile(path, "utf8");
    return { text, transcriptPath: path };
  } catch (cause) {
    throw new TranscriptUnavailable("?", `transcript not readable: ${(cause as Error).message}`);
  }
}
