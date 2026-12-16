/**
 * FNXC:CodeOrganization 2026-08-03-20:15:
 * buildInjectedRuntimeEnv peeled from TaskExecutor (U4).
 *
 * Build task-scoped runtime env carrying plugin-injected keys plus PATH contribution.
 * Never mutates process.env globally — scoped env is threaded through taskEnv.
 *
 * FNXC:NonInteractiveGit 2026-09-11-22:40 (RUFU-210):
 * The non-interactive git floor is applied LAST — after the plugin-injected spread and the PATH
 * rebuild — so a `collectExecutorRuntimeEnv` contribution (e.g. GIT_EDITOR=vim) cannot clear it.
 * Incident evidence: a task-session `git rebase --continue` blocked on `git commit -e` → `vi`
 * for 1 day 13 hours, surviving its session as an orphan inside an already-deleted worktree.
 * `injectedKeyCount`/`pathEntryCount` intentionally keep counting the PLUGIN's contributions,
 * not the fixed floor keys, so task-log injection telemetry is unchanged.
 */
import { delimiter } from "node:path";
import { applyNonInteractiveGitEnv } from "@fusion/core";
import { createFusionBrowserLease } from "../agent-browser-lifecycle.js";

export type BuildInjectedRuntimeEnvDeps = {
  rootDir: string;
  collectExecutorRuntimeEnv?: (input: {
    taskId: string;
    worktreePath: string;
    rootDir: string;
    branch: string | undefined;
  }) => Promise<{ env?: NodeJS.ProcessEnv; pathPrepend?: string[] } | undefined | null> | undefined;
};

export async function buildInjectedRuntimeEnv(
  deps: BuildInjectedRuntimeEnvDeps,
  taskId: string,
  worktreePath: string,
  branch: string | undefined,
): Promise<{ env: NodeJS.ProcessEnv; injectedKeyCount: number; pathEntryCount: number }> {
  const runtimeEnvContribution = await deps.collectExecutorRuntimeEnv?.({
    taskId,
    worktreePath,
    rootDir: deps.rootDir,
    branch,
  });
  const pathPrepend = runtimeEnvContribution?.pathPrepend ?? [];
  const injectedEnv = runtimeEnvContribution?.env ?? {};
  const baseEnv = {
    ...process.env,
    ...injectedEnv,
    PATH: [...pathPrepend, process.env.PATH ?? ""].filter(Boolean).join(delimiter),
  };
  /*
  FNXC:AgentBrowserOwnership 2026-09-20-00:56:
  Every actual executor environment receives one opaque browser lease. The native
  daemon has no parent watchdog; this lease and its enforced positive idle timeout
  make a SIGKILL survivor attributable to Fusion recovery without affecting probes.
  */
  const browser = createFusionBrowserLease(taskId, baseEnv);
  return {
    /* FNXC:MergeRebuild0921 2026-09-21: the browser lease (FNXC:AgentBrowserOwnership) builds on the
       same baseEnv; our non-interactive git layer applies on top of the leased env. */
    /*
    FNXC:CommentAuthor 2026-12-16-01:47 (RUFU-920):
    Every task-scoped agent shell carries `FUSION_AGENT_SESSION=1`, set LAST (outside the browser lease and
    after the git floor) so no contributor can clear it. This is the env threaded to `taskEnv` and into the
    pi `bash` tool, so the CLI it spawns classifies itself as an agent session instead of the operator's
    terminal (reader: packages/cli/src/comment-author.ts). Pi's own PI_SESSION_ID/PI_SESSION_FILE markers
    are unchanged; this marker is deliberately NOT added to the daemon's process env - the daemon's own
    board writes must stay operator-class, which is the invariant move-caller.ts records. The shared truth
    is the literal plus one test on each side pinning the name (the engine cannot import the CLI).
    */
    env: { ...applyNonInteractiveGitEnv(browser.env), FUSION_AGENT_SESSION: "1" },
    injectedKeyCount: Object.keys(injectedEnv).length,
    pathEntryCount: pathPrepend.length,
  };
}
