/*
FNXC:CommentAuthor 2026-12-16-01:47 (RUFU-920):
The engine-side half of the agent-session marker contract. Every task-scoped env built here carries
FUSION_AGENT_SESSION=1 so the CLI a task session spawns classifies its own shell as an agent session
(reader: packages/cli/src/comment-author.ts). The engine cannot import the CLI, so the shared truth is the
literal plus one test on each side pinning the name.
*/
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildInjectedRuntimeEnv } from "../build-injected-runtime-env.js";

describe("buildInjectedRuntimeEnv stamps the agent-session marker", () => {
  it("carries FUSION_AGENT_SESSION=1 with a plugin collector and never mutates process.env", async () => {
    const before = process.env.FUSION_AGENT_SESSION;
    const result = await buildInjectedRuntimeEnv(
      {
        rootDir: "/repo",
        collectExecutorRuntimeEnv: async () => ({
          env: { FUSION_CE_SKILLS_DIR: "/skills" },
          pathPrepend: ["/plugin/bin"],
        }),
      },
      "T1",
      "/wt",
      "branch",
    );
    expect(result.env.FUSION_AGENT_SESSION).toBe("1");
    expect(process.env.FUSION_AGENT_SESSION).toBe(before);
  });

  it("carries the marker without a plugin collector too", async () => {
    const before = process.env.FUSION_AGENT_SESSION;
    const result = await buildInjectedRuntimeEnv({ rootDir: "/repo" }, "T1", "/wt", undefined);
    expect(result.env.FUSION_AGENT_SESSION).toBe("1");
    expect(process.env.FUSION_AGENT_SESSION).toBe(before);
  });

  it("stamps the marker after every other contributor, so nothing can clear it", async () => {
    // A collector that tries to clear the marker itself cannot win: the literal is applied last.
    const result = await buildInjectedRuntimeEnv(
      {
        rootDir: "/repo",
        collectExecutorRuntimeEnv: async () => ({ env: { FUSION_AGENT_SESSION: "" } }),
      },
      "T1",
      "/wt",
      undefined,
    );
    expect(result.env.FUSION_AGENT_SESSION).toBe("1");
  });
});

/*
FNXC:CommentAuthor 2026-12-16-01:47 (RUFU-920):
Code-construct guard for the TWO env constructions in run-graph-custom-node.ts (prompt-mode raw-CLI env and
CLI-kind nodeEnv): each branch's env object must carry the marker literal, or a graph-node agent shell stays
an unclassified terminal for the CLI author resolver. This asserts the code construct, never a comment.
*/
describe("run-graph-custom-node graph-node envs carry the agent-session marker", () => {
  const source = readFileSync(join(import.meta.dirname, "../run-graph-custom-node.ts"), "utf8");

  it("the prompt-mode raw-CLI env construction includes FUSION_AGENT_SESSION", () => {
    expect(source).toContain('applyNonInteractiveGitEnv({ ...process.env, FUSION_NODE_PROMPT: prompt, FUSION_AGENT_SESSION: "1" })');
  });

  it("the CLI-kind nodeEnv construction includes FUSION_AGENT_SESSION", () => {
    // Both branches use the identical construction shape; count pins that BOTH carry it.
    const hits = source.split('FUSION_NODE_PROMPT: prompt, FUSION_AGENT_SESSION: "1"').length - 1;
    expect(hits).toBe(2);
  });
});