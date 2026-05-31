import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoverConversationTree,
  rootIdFromPath,
  rootRef,
  subAgentsDir,
} from "../../src/transcript/conversations.ts";

describe("path helpers", () => {
  test("rootIdFromPath strips dir and .jsonl", () => {
    expect(rootIdFromPath("/p/-Users-x/2be2e09b.jsonl")).toBe("2be2e09b");
  });

  test("rootRef has no parent and is its own root", () => {
    const ref = rootRef("/p/proj/root-1.jsonl");
    expect(ref).toEqual({
      id: "root-1",
      kind: "root",
      rootSessionId: "root-1",
      parentId: null,
      transcriptPath: "/p/proj/root-1.jsonl",
    });
  });

  test("subAgentsDir nests under <root>/subagents", () => {
    expect(subAgentsDir("/p/proj/root-1.jsonl")).toBe("/p/proj/root-1/subagents");
  });
});

describe("discoverConversationTree", () => {
  test("a root with no subagents dir yields an empty child list", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-conv-"));
    const rootPath = join(dir, "root-1.jsonl");
    try {
      await writeFile(rootPath, "");
      const tree = await discoverConversationTree(rootPath);
      expect(tree.root.id).toBe("root-1");
      expect(tree.subAgents).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("sub-agent files become children pointing at the root as parent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "podium-conv-"));
    const rootPath = join(dir, "root-1.jsonl");
    const subDir = join(dir, "root-1", "subagents");
    try {
      await writeFile(rootPath, "");
      await mkdir(subDir, { recursive: true });
      await writeFile(join(subDir, "agent-aaa111.jsonl"), "");
      await writeFile(join(subDir, "agent-bbb222.jsonl"), "");
      await writeFile(join(subDir, "not-an-agent.txt"), "ignore me");

      const tree = await discoverConversationTree(rootPath);
      expect(tree.root.kind).toBe("root");

      const children = tree.subAgents.sort((a, b) => a.id.localeCompare(b.id));
      expect(children.map((c) => c.id)).toEqual(["aaa111", "bbb222"]);
      for (const child of children) {
        expect(child.kind).toBe("subagent");
        expect(child.parentId).toBe("root-1");
        expect(child.rootSessionId).toBe("root-1");
        expect(child.transcriptPath.endsWith(`.jsonl`)).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
