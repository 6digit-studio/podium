// Discovering a conversation's parentage from the on-disk layout.
//
// Claude Code stores a root session at `<project>/<rootSessionId>.jsonl` and each
// sub-agent it spawns at `<project>/<rootSessionId>/subagents/agent-<agentId>.jsonl`.
// So the parent↔child relationship is encoded in the filesystem: this module turns
// a root transcript path into the tree of (root + sub-agent) conversations.

import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ConversationRef, ConversationTree } from "./types.ts";

const SUBAGENT_PREFIX = "agent-";
const JSONL_SUFFIX = ".jsonl";

/** The root session id is the transcript file's basename without `.jsonl`. */
export function rootIdFromPath(rootTranscriptPath: string): string {
  const name = basename(rootTranscriptPath);
  return name.endsWith(JSONL_SUFFIX) ? name.slice(0, -JSONL_SUFFIX.length) : name;
}

export function rootRef(rootTranscriptPath: string): ConversationRef {
  const id = rootIdFromPath(rootTranscriptPath);
  return {
    id,
    kind: "root",
    rootSessionId: id,
    parentId: null,
    transcriptPath: rootTranscriptPath,
  };
}

/** Directory holding a root's sub-agent transcripts (may not exist). */
export function subAgentsDir(rootTranscriptPath: string): string {
  const id = rootIdFromPath(rootTranscriptPath);
  return join(dirname(rootTranscriptPath), id, "subagents");
}

/** Enumerate a root transcript plus every sub-agent conversation under it. */
export async function discoverConversationTree(
  rootTranscriptPath: string,
): Promise<ConversationTree> {
  const root = rootRef(rootTranscriptPath);
  const dir = subAgentsDir(rootTranscriptPath);

  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    files = []; // no sub-agents (dir absent) — a root with no children
  }

  const subAgents: ConversationRef[] = files
    .filter((file) => file.startsWith(SUBAGENT_PREFIX) && file.endsWith(JSONL_SUFFIX))
    .map((file) => {
      const id = file.slice(SUBAGENT_PREFIX.length, -JSONL_SUFFIX.length);
      return {
        id,
        kind: "subagent" as const,
        rootSessionId: root.id,
        parentId: root.id,
        transcriptPath: join(dir, file),
      };
    });

  return { root, subAgents };
}
