import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorSessionSource, decodeCursorProjectCwd } from "../../src/source/cursor.ts";

const T0 = 1_700_000_000_000;
const clock = (ms: number) => () => ms;

function line(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

async function withProjects(
  slug: string,
  cwd: string,
  files: Record<string, string>,
  fn: (root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "podium-cursor-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(root, slug, "agent-transcripts", relPath);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, content);
    }
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("decodeCursorProjectCwd", () => {
  test("greedy segment merge resolves hyphenated directory names", () => {
    const exists = (path: string) =>
      path === "/Users/larsde" ||
      path === "/Users/larsde/src" ||
      path === "/Users/larsde/src/6digit-cordial";
    expect(decodeCursorProjectCwd("Users-larsde-src-6digit-cordial", exists)).toBe(
      "/Users/larsde/src/6digit-cordial",
    );
  });
});

describe("CursorSessionSource ingestion", () => {
  test("aggregates a Cursor transcript with harness cursor + decoded cwd", async () => {
    await withProjects(
      "Users-larsde-src-myapp",
      "/Users/larsde/src/myapp",
      {
        "sess-1/sess-1.jsonl": [
          line({
            role: "user",
            message: { content: [{ type: "text", text: "<user_query>\nFix the bug\n</user_query>" }] },
          }),
          line({
            role: "assistant",
            message: {
              content: [
                { type: "text", text: "On it" },
                { type: "tool_use", name: "Read", input: { path: "src/a.ts" } },
              ],
            },
          }),
          line({
            role: "assistant",
            message: { content: [{ type: "text", text: "Fixed." }] },
          }),
        ].join("\n") + "\n",
      },
      async (root) => {
        const exists = (path: string) =>
          path === "/Users/larsde" ||
          path === "/Users/larsde/src" ||
          path === "/Users/larsde/src/myapp";
        const source = new CursorSessionSource({
          projectsDir: root,
          now: clock(T0 + 5000),
          exists,
        });
        await source.start();
        const [s] = source.snapshot();
        source.stop();

        expect(s).toBeDefined();
        expect(s!.harness).toBe("cursor");
        expect(s!.sessionId).toBe("sess-1");
        expect(s!.cwd).toBe("/Users/larsde/src/myapp");
        expect(s!.lastPrompt).toBe("Fix the bug");
        expect(s!.lastText).toBe("Fixed.");
        expect(s!.toolCallCount).toBe(1);
        expect(s!.pendingTool).toBeNull();
        expect(s!.transcriptPath).toContain("sess-1.jsonl");
      },
    );
  });

  test("flags sub-agent transcripts as sidechains", async () => {
    await withProjects(
      "Users-larsde-src-myapp",
      "/Users/larsde/src/myapp",
      {
        "root-1/subagents/agent-9.jsonl": line({
          role: "user",
          message: { content: [{ type: "text", text: "<user_query>\nSub task\n</user_query>" }] },
        }) + "\n",
      },
      async (root) => {
        const source = new CursorSessionSource({ projectsDir: root, now: clock(T0) });
        await source.start();
        const [s] = source.snapshot();
        source.stop();
        expect(s!.isSidechain).toBe(true);
      },
    );
  });
});
