// @vitest-environment node
/*
FNXC:MergeAdvanceNotice 2026-11-28-13:16 (RUFU-622):
The push pre-gate owns one promise — `canPush: true` means the offered push can actually succeed. Until
this card the gate read `aheadCount` and ignored `behindCount`, which the very same probe had already
computed, so a diverged branch (ahead AND behind) was offered a push git refused non-fast-forward. The
operator learned about it only after the click.

Two shapes are pinned here and neither is decoration:
- the exact `{canPush, disabledReason}` pair for every data state, because `PushDisabledReason` is a
  closed vocabulary the UI renders from; a wrong reason renders the wrong remediation sentence;
- the ladder precedence (probe failure > merge lock > behind > not-ahead), because the force-with-lease
  opt-in overrides `behind` and must never override a Fusion merge lock.

The diverged fixture is the automated reproduction of the reported symptom: `rev-list --left-right
--count` answering `"2 3"` yielded `canPush: true` before this change. It is asserted twice on purpose —
against the builder and, in the second block, through the real route handlers — so the proof is not
helper-only on a route that runs a mutating `git push`.
*/
import { describe, expect, it, vi } from "vitest";
import express from "express";
import type { TaskStore } from "@fusion/core";
import {
  buildPushOriginStatus,
  registerTaskWorkflowRoutes,
} from "../register-task-workflow-routes.js";
import { request } from "../../test-request.js";
import { ApiError, sendErrorResponse } from "../../api-error.js";

const LOCAL_SHA = "1111111111111111111111111111111111111111";
const REMOTE_SHA = "2222222222222222222222222222222222222222";

type GitFixture = {
  /** What `rev-list --left-right --count` answers: "<behind> <ahead>". */
  counts: string;
  mergeId?: string | null;
  hasOrigin?: boolean;
  hasUpstream?: boolean;
  isRepo?: boolean;
};

/** A git probe that records every argv it was handed, so "no push ran" is provable and not inferred. */
function fakeGit(fixture: GitFixture) {
  const argv: string[][] = [];
  const runGitCommand = async (args: string[], _cwd: string, _timeoutMs: number): Promise<string> => {
    argv.push([...args]);
    const spoken = args.join(" ");
    if (spoken === "remote get-url origin") {
      if (fixture.hasOrigin === false) throw new Error("error: no such remote 'origin'");
      return "https://origin.invalid/repo.git\n";
    }
    if (spoken.startsWith("rev-parse --verify --quiet")) {
      if (fixture.hasUpstream === false) throw new Error("fatal: unknown revision");
      return `${REMOTE_SHA}\n`;
    }
    if (spoken === `rev-parse refs/heads/trunk`) return `${LOCAL_SHA}\n`;
    if (spoken === `rev-parse refs/remotes/origin/trunk`) return `${REMOTE_SHA}\n`;
    if (spoken.startsWith("rev-list --left-right --count")) return `${fixture.counts}\n`;
    return "";
  };
  return { argv, runGitCommand };
}

function fakeStore() {
  return {
    getRootDir: () => process.cwd(),
    getSettingsFast: async () => ({ integrationBranch: "trunk" }),
  } as unknown as TaskStore;
}

function buildStatus(fixture: GitFixture, forceWithLease?: boolean) {
  const { runGitCommand } = fakeGit(fixture);
  return buildPushOriginStatus({
    scopedStore: fakeStore(),
    runGitCommand,
    isGitRepo: async () => fixture.isRepo !== false,
    resolveIntegrationBranch: async () => "trunk",
    resolveSelfHealingManager: () => ({ getActiveMergeTaskId: () => fixture.mergeId ?? null }),
    ...(forceWithLease === undefined ? {} : { forceWithLease }),
  });
}

describe("buildPushOriginStatus — behindCount gates the push offer", () => {
  it("holds the promise for a branch that is ahead and not behind", async () => {
    const status = await buildStatus({ counts: "0 3" });
    expect(status).toMatchObject({
      integrationBranch: "trunk",
      aheadCount: 3,
      behindCount: 0,
      canPush: true,
    });
    expect(status.disabledReason).toBeUndefined();
  });

  it("withholds the offer for a diverged branch — the reported symptom", async () => {
    const status = await buildStatus({ counts: "2 3" });
    expect(status.behindCount).toBe(2);
    expect(status.aheadCount).toBe(3);
    expect(status.canPush).toBe(false);
    expect(status.disabledReason).toBe("behind");
  });

  it("flips only on behindCount: identical ahead count, identical everything else", async () => {
    const mergeId = null;
    const aheadOnly = await buildStatus({ counts: "0 3", mergeId });
    const diverged = await buildStatus({ counts: "3 3", mergeId });
    expect(aheadOnly.canPush).toBe(true);
    expect(aheadOnly.disabledReason).toBeUndefined();
    expect(diverged.canPush).toBe(false);
    expect(diverged.disabledReason).toBe("behind");
    // Same probe, same ahead count — the behind term is the only difference between offered and withheld.
    expect(diverged.aheadCount).toBe(aheadOnly.aheadCount);
  });

  it("honours the explicit force-with-lease opt-in on a diverged branch (no dead affordance)", async () => {
    const status = await buildStatus({ counts: "2 3" }, true);
    expect(status.canPush).toBe(true);
    expect(status.disabledReason).toBeUndefined();
    expect(status.behindCount).toBe(2);
  });

  it("keeps every pre-existing payload byte-identical for the states that did not change", async () => {
    // behind 0 + ahead 0 and behind>0 + ahead 0 both stay `not-ahead`: nothing to publish.
    expect(await buildStatus({ counts: "0 0" })).toMatchObject({ canPush: false, disabledReason: "not-ahead" });
    expect(await buildStatus({ counts: "4 0" })).toMatchObject({ canPush: false, disabledReason: "not-ahead" });
  });

  it("lets a merge lock outrank behind, and never lets the opt-in talk it out of one", async () => {
    const mergeId = "FN-merge";
    expect(await buildStatus({ counts: "2 3", mergeId })).toMatchObject({
      mergeActive: true,
      canPush: false,
      disabledReason: "merge-locked",
    });
    expect(await buildStatus({ counts: "2 3", mergeId }, true)).toMatchObject({
      mergeActive: true,
      canPush: false,
      disabledReason: "merge-locked",
    });
  });

  it("returns the probe-failure reasons before any count exists", async () => {
    expect(await buildStatus({ counts: "2 3", hasOrigin: false })).toMatchObject({
      hasOriginRemote: false,
      canPush: false,
      disabledReason: "no-remote",
    });
    expect(await buildStatus({ counts: "2 3", hasUpstream: false })).toMatchObject({
      hasOriginRemote: true,
      hasUpstream: false,
      canPush: false,
      disabledReason: "no-upstream",
    });
    expect(await buildStatus({ counts: "2 3", isRepo: false })).toMatchObject({
      canPush: false,
      disabledReason: "not-a-git-repo",
    });
  });

  it("never blocks publishing on a reading it could not parse", async () => {
    // `parseRevListCounts` normalises an unparsable behind to 0 via Number.isFinite, so a garbage
    // behind column cannot silently hold a branch that is genuinely ahead.
    const status = await buildStatus({ counts: "garbage 3" });
    expect(status.behindCount).toBe(0);
    expect(status.canPush).toBe(true);
    expect(status.disabledReason).toBeUndefined();
  });
});

/*
FNXC:MergeAdvanceNotice 2026-11-28-13:16 (RUFU-622):
The route-level half. A builder test proves the rule; only a route test proves the rule is the one the
mutating surface applies — that the refusal answers BEFORE any argv reaches git, that it names itself as
`outcome: "behind"` rather than the generic `failed`, and that the withheld gate is not a blanket refusal
(ahead-only traffic still reaches real push argv). The registrar is called directly so the git probe,
the repo check, branch resolution and the merge-lock source are all injectable.
*/

function buildApp(store: TaskStore, fixture: GitFixture) {
  const { argv, runGitCommand } = fakeGit(fixture);
  const router = express.Router();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  registerTaskWorkflowRoutes({
    router,
    store,
    options: {},
    runtimeLogger: logger,
    planningLogger: logger,
    chatLogger: logger,
    getProjectIdFromRequest: () => undefined,
    getScopedStore: async () => store,
    getProjectContext: async () => ({ store, engine: undefined, projectId: "project-a" }),
    emitRemoteRouteDiagnostic: () => {},
    emitAuthSyncAuditLog: () => {},
    parseScopeParam: () => undefined,
    resolveAutomationStore: () => ({}) as never,
    resolveRoutineStore: () => ({}) as never,
    resolveRoutineRunner: () => ({}) as never,
    registerDispose: () => {},
    dispose: () => {},
    rethrowAsApiError: (error: unknown): never => {
      throw error instanceof ApiError ? error : new ApiError(500, String(error));
    },
  } as never, {
    runtimeLogger: logger,
    upload: { single: () => (_req: unknown, _res: unknown, next: () => void) => next() },
    taskDetailActivityLogLimit: 100,
    validateOptionalModelField: (value: unknown) => (typeof value === "string" ? value : undefined),
    normalizeModelSelectionPair: (provider?: string, modelId?: string) => ({ provider: provider ?? null, modelId: modelId ?? null }),
    runGitCommand,
    isGitRepo: async () => fixture.isRepo !== false,
    resolveIntegrationBranch: async () => "trunk",
    resolveSelfHealingManager: () => ({ getActiveMergeTaskId: () => fixture.mergeId ?? null }) as never,
    trimTaskDetailActivityLog: (item: unknown) => item,
    triggerCommentWakeForAssignedAgent: async () => {},
  } as never);

  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const apiError = error instanceof ApiError ? error : new ApiError(500, String(error));
    sendErrorResponse(res, apiError.statusCode, apiError.message, { details: apiError.details });
  });
  return { app, argv };
}

const jsonHeaders = { "content-type": "application/json" };

describe("merge-advance push routes — behind is refused before git is asked", () => {
  it("reports the withheld push on the read surface with the behind count", async () => {
    const { app } = buildApp(fakeStore(), { counts: "2 3" });
    const response = await request(app, "GET", "/api/projects/p1/merge-advance/push-status");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ canPush: false, disabledReason: "behind", behindCount: 2, aheadCount: 3 });
  });

  it("refuses the mutating surface without ever building push argv", async () => {
    const { app, argv } = buildApp(fakeStore(), { counts: "2 3" });
    const response = await request(app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({ forceWithLease: false }), jsonHeaders);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: false, outcome: "behind" });
    expect(argv.filter((args) => args.includes("push"))).toEqual([]);
  });

  it("records the behind outcome on the push:origin audit row", async () => {
    const recordRunAuditEvent = vi.fn(async () => {});
    const store = Object.assign(fakeStore(), { recordRunAuditEvent }) as unknown as TaskStore;
    const { app } = buildApp(store, { counts: "2 3" });
    await request(app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({}), jsonHeaders);
    expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
    const row = recordRunAuditEvent.mock.calls[0]?.[0] as { mutationType: string; metadata: Record<string, unknown> };
    expect(row.mutationType).toBe("push:origin");
    expect(row.metadata.outcome).toBe("behind");
    expect(row.metadata.behindCount).toBe(2);
  });

  it("still publishes a branch that is ahead and not behind — the gate is not a blanket refusal", async () => {
    const { app, argv } = buildApp(fakeStore(), { counts: "0 3" });
    const status = await request(app, "GET", "/api/projects/p1/merge-advance/push-status");
    expect(status.body).toMatchObject({ canPush: true });

    const response = await request(app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({ forceWithLease: false }), jsonHeaders);
    expect(response.body).toMatchObject({ ok: true, outcome: "ok" });
    expect(argv).toContainEqual(["push", "origin", "refs/heads/trunk:refs/heads/trunk"]);
  });

  it("honours the documented force-with-lease opt-in on the mutating surface", async () => {
    const { app, argv } = buildApp(fakeStore(), { counts: "2 3" });
    const response = await request(app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({ forceWithLease: true }), jsonHeaders);
    expect(response.body).toMatchObject({ ok: true, outcome: "ok", forceWithLease: true });
    const pushed = argv.find((args) => args[0] === "push");
    expect(pushed).toBeDefined();
    expect(pushed).toContain(`--force-with-lease=refs/heads/trunk:${LOCAL_SHA}`);
  });

  it("keeps a merge lock ahead of behind on the mutating surface too", async () => {
    const { app, argv } = buildApp(fakeStore(), { counts: "2 3", mergeId: "FN-merge" });
    const response = await request(app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({ forceWithLease: true }), jsonHeaders);
    expect(response.body).toMatchObject({ ok: false, outcome: "merge-locked" });
    expect(argv.filter((args) => args.includes("push"))).toEqual([]);
  });

  it("refuses the stale-reading race: origin moved between the last look and the click", async () => {
    // GET answers from an ahead-only remote, then the remote advances. The POST re-probes and must
    // refuse with a renderable outcome instead of pushing — this is the payload the component must show.
    const aheadStore = fakeStore();
    const ahead = buildApp(aheadStore, { counts: "0 3" });
    const status = await request(ahead.app, "GET", "/api/projects/p1/merge-advance/push-status");
    expect(status.body).toMatchObject({ canPush: true, behindCount: 0 });

    const diverged = buildApp(fakeStore(), { counts: "2 3" });
    const response = await request(diverged.app, "POST", "/api/projects/p1/merge-advance/push-origin", JSON.stringify({ forceWithLease: false }), jsonHeaders);
    expect(response.body).toMatchObject({ ok: false, outcome: "behind" });
    expect(diverged.argv.filter((args) => args.includes("push"))).toEqual([]);
  });
});
