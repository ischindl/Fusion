/*
FNXC:ErrorCauseChain 2026-11-23-14:24 (RUFU-947):
RUFU-543 proved the shape was wrong for the two manager-evaluation tools and fixed exactly those two.
Every OTHER store-backed handler in `packages/cli/src/extension.ts` still reported `error.message`, so
a mission, feature, delegate, or plan call that hit a database fault reached its caller as Drizzle's
bare `Failed query: <entire statement> params: ...` shell — a screenful of column names with the one
sentence that says what to fix (`permission denied for schema project`, `canceling statement due to
statement timeout`) silently discarded into `cause`. RUFU-947 routes the remaining renders through the
same published helper.

WHAT THIS SUITE IS FOR, and the two directions it has to hold at once:
1. A store failure reaching an agent must NAME ITS CAUSE. Asserted per covered site: the returned
   `content[0].text` contains the innermost cause sentence, `details.error` names it too, and the
   `Failed query:` fragment — which the helper deliberately KEEPS as `(while running: ...)` context —
   appears strictly after it. `not.toContain("Failed query:")` would be an invalid assertion here: the
   helper keeps that fragment by contract, so such a test would assert something the contract forbids.
2. A failure that is actually a SLOW DATABASE BOOT must keep its current "retry this same call" answer,
   and a refusal must never be promoted into one. `BOOT_DEADLINE_CLASS` reads `timed out after Nms` out
   of the message string, and RUFU-377's real stall cause — `connection timed out after 20242ms
   (canceling statement due to lock timeout)` — is a sentence that lives in a Drizzle failure's CAUSE.
   So summarizing before classifying would move that sentence to the front of the string the classifier
   reads and answer a genuinely broken boot with "retry". Direction (1) is only correct because
   direction (2) still holds, which is why both are pinned here rather than one.

The failure is injected through a real store dependency (`vi.spyOn` on the memoized store instance the
handler itself resolves), never by handing the handler a pre-chewed string, so the assertions cover the
handler's real catch path rather than a stand-in.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { AgentStore, MissionBlockedClearConflictError, type AsyncMissionStore } from "@fusion/core";

/*
`fn_task_plan` reaches `runTaskPlan` through a dynamic `await import("./commands/task.js")` to dodge a
 circular dependency, so the only way to make planning fail the way a database fails is to stand in for
 that module. Everything else in it stays real, and nothing else in this file touches it.
*/
const runTaskPlanMock = vi.hoisted(() => vi.fn());
vi.mock("../commands/task.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runTaskPlan: runTaskPlanMock,
}));
import {
  createMockApi,
  createPgExtensionHarness,
  pgDescribe,
  registerExtension,
  requireTool,
  type MockApi,
  type ToolResult,
} from "./pg-extension-harness";
import {
  __applyAgentPolicyGateForTesting,
  __clearExtensionStoreBootStateForTesting,
  __getStoreForTesting,
  __setExtensionStoreBootFactoryForTesting,
  closeCachedStores,
  TaskStoreBootTransientError,
} from "../extension.js";

const h = createPgExtensionHarness("extension-store-cause-chain");

/** The Postgres reason Drizzle discards into `cause` — the sentence the caller has to be given. */
const CAUSE = "permission denied for schema project";

/** Drizzle puts the whole statement, with its bound params, in `message`. */
const STATEMENT = 'select "id", "name", "role", "reports_to" from "project"."agents" '
  + 'where "project"."agents"."project_id" = $1 '
  + 'order by "project"."agents"."created_at" desc params: proj_9326d74a133b421a';

/**
 * The exact shape from the incident: a wrapper message nobody wrote for a human, wrapping the reason
 * somebody did. One factory for the whole suite so every case drives the same production shape.
 */
function drizzleQueryFailure(cause: string = CAUSE): Error {
  return new Error(`Failed query: ${STATEMENT}`, { cause: new Error(cause) });
}

/**
 * The contract, asserted identically at every site: the cause is present and the SQL shell never leads
 * it. The statement is context, not the message.
 */
function expectNamedCause(text: string, cause: string = CAUSE): void {
  expect(text).toContain(cause);
  const shellAt = text.indexOf("Failed query:");
  if (shellAt >= 0) {
    expect(shellAt).toBeGreaterThan(text.indexOf(cause));
  }
}

function toolResultText(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

type BootFactoryArg = Parameters<typeof __setExtensionStoreBootFactoryForTesting>[0];

function bootFactory(factory: () => Promise<unknown>): BootFactoryArg {
  return factory as unknown as BootFactoryArg;
}

/**
 * The memoized mission-store instance the handlers themselves resolve. `getMissionStoreImpl` caches on
 * `store.missionStore`, so spying on this instance is spying on the object the handler calls — the spy
 * is not a substitute for the dependency, it IS the dependency for one call.
 */
function missionStore(): AsyncMissionStore {
  return h.store().getMissionStore() as AsyncMissionStore;
}

/** Register the extension against a fresh mock API and hand back its recorded tools. */
function registeredTools(): MockApi {
  const api = createMockApi();
  registerExtension(api);
  return api;
}

async function callTool(
  api: MockApi,
  name: string,
  params: Record<string, unknown>,
  callId: string,
): Promise<ToolResult> {
  return requireTool(api, name).execute(
    callId,
    params,
    undefined,
    undefined,
    { cwd: h.rootDir() },
  ) as unknown as Promise<ToolResult>;
}

pgDescribe("extension tool failures name their underlying database cause (RUFU-947)", () => {
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(async () => {
    /* A rejected boot leaves a cooldown entry behind; leaving it set would make the next case answer
       from a stale entry instead of the seam it claims to exercise. */
    __clearExtensionStoreBootStateForTesting();
    vi.restoreAllMocks();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  describe("the shared tool wrapper (row 1) — reached by every fn_* tool", () => {
    it("names the cause for a store failure an unguarded handler let escape", async () => {
      const api = registeredTools();
      /* `fn_mission_list` has no catch of its own, so this is the wrapper's own rendering. */
      const spy = vi.spyOn(missionStore(), "listMissions").mockRejectedValueOnce(drizzleQueryFailure());

      let result: ToolResult;
      try {
        result = await callTool(api, "fn_mission_list", {}, "cause-chain-wrapper-list");
      } finally {
        spy.mockRestore();
      }

      const text = toolResultText(result);
      expect(result.isError).toBe(true);
      /* The store attribution keeps the tool prefix first (RUFU-377's KTD-2 shape). */
      expect(text.startsWith("fn_mission_list failed: ")).toBe(true);
      expectNamedCause(text);
      expect(text).toContain("(while running: Failed query:");
      expect(details(result).error).toContain(CAUSE);
      /* The helper truncates the statement instead of emitting it whole. */
      expect(text.length).toBeLessThan(400);
    });

    /*
    The wrapper's own byte-identical stall answer ("a genuine stall keeps its retry sentence") needs no
    store at all, so it lives in `extension-store-cause-chain.test.ts`, the database-free half of this
    split - there it runs on a host with no provisioned PostgreSQL test server, where this whole file
    skips. What stays here is the same rule one level deeper, through the store-boot factory below.
    */
    it("does NOT hand a Drizzle-shaped boot failure the retry answer for its cause's sake", async () => {
      /*
      The classification-order proof. The stall cause below is RUFU-377's real one and matches
      BOOT_DEADLINE_CLASS — but it sits in `cause`, while the wrapper's classifier reads `message`,
      which is Drizzle's `Failed query:` wrapper. So this boot is broken, not slow, and must be refused
      as such. Were the summarizer to run BEFORE classification, the cause would lead the classified
      string, the regex would match, and a broken boot would be promoted to "Retry this same call" — the
      STAS-281 mislabel, in the direction that sends an agent to retry a refusal.
      */
      const stallShapedCause = "connection timed out after 20242ms (canceling statement due to lock timeout)";
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();
      __setExtensionStoreBootFactoryForTesting(
        bootFactory(async () => {
          throw drizzleQueryFailure(stallShapedCause);
        }),
      );
      const api = registeredTools();

      const result = await callTool(api, "fn_mission_list", {}, "cause-chain-boot-not-transient");
      const text = toolResultText(result);

      expect(result.isError).toBe(true);
      expect(text).not.toContain("Retry this same call");
      expect(details(result).transient).toBeUndefined();
      /* It is still a named cause, not a shell: refusing the retry answer must not lose the reason. */
      expectNamedCause(text, stallShapedCause);
    });
  });

  describe("the mission / goal / feature handlers (rows 5-15)", () => {
    /*
    Each case seeds a real mission hierarchy, then rejects exactly the ONE store call the handler
    makes, so the handler's own pre-reads and typed guards run for real and only the database step
    fails. Every case asserts the same contract, which is why it is one table rather than eleven
    copies of the same four assertions.
    */
    interface Seed {
      missionId: string;
      milestoneId: string;
      sliceId: string;
      featureId: string;
      taskId: string;
    }

    async function seedHierarchy(): Promise<Seed> {
      const store = h.store();
      const ms = missionStore();
      const mission = await ms.createMission({ title: "cause-chain mission" });
      const milestone = await ms.addMilestone(mission.id, { title: "cause-chain milestone" });
      const slice = await ms.addSlice(milestone.id, { title: "cause-chain slice" });
      const feature = await ms.addFeature(slice.id, { title: "cause-chain feature" });
      const task = await store.createTask({ description: "cause-chain task" });
      await ms.linkFeatureToTask(feature.id, task.id);
      return {
        missionId: mission.id,
        milestoneId: milestone.id,
        sliceId: slice.id,
        featureId: feature.id,
        taskId: task.id,
      };
    }

    const handlerCases: ReadonlyArray<{
      tool: string;
      /** the single store call that fails; the handler must report its cause, not Drizzle's shell */
      failing: string;
      params: (seed: Seed) => Record<string, unknown>;
      /** extra store work a case needs before it can reach its own failing call */
      preflight?: (seed: Seed) => Promise<void>;
    }> = [
      { tool: "fn_mission_set_status", failing: "updateMission", params: (s) => ({ id: s.missionId, status: "active" }) },
      { tool: "fn_mission_clear_blocked", failing: "clearMissionBlockedStatus", params: (s) => ({ id: s.missionId, reason: "stale badge" }) },
      { tool: "fn_feature_delete", failing: "deleteFeature", params: (s) => ({ featureId: s.featureId, force: true }) },
      { tool: "fn_slice_delete", failing: "deleteSlice", params: (s) => ({ sliceId: s.sliceId, force: true }) },
      { tool: "fn_milestone_delete", failing: "deleteMilestone", params: (s) => ({ milestoneId: s.milestoneId, force: true }) },
      { tool: "fn_feature_link_task", failing: "linkFeatureToTask", params: (s) => ({ featureId: s.featureId, taskId: s.taskId }) },
      { tool: "fn_feature_repoint_task", failing: "repointFeatureToTask", params: (s) => ({ featureId: s.featureId, taskId: s.taskId }) },
      { tool: "fn_feature_unlink_task", failing: "unlinkFeatureFromTask", params: (s) => ({ featureId: s.featureId }) },
      { tool: "fn_feature_set_status", failing: "updateFeatureStatus", params: (s) => ({ id: s.featureId, status: "in-progress" }) },
      /* The reconcile pass reads its mission first; that read is the failing call. */
      { tool: "fn_mission_reconcile", failing: "getMission", params: (s) => ({ id: s.missionId, dryRun: true }) },
      {
        tool: "fn_feature_repair_validation",
        failing: "repairFeatureValidationState",
        params: (s) => ({ id: s.featureId, action: "clear" }),
        /*
        Linking a task leaves the feature loop in `implementing`, which offers no repair at all, so the
        seed has to earn eligibility: `clear` is offered for a blocked status.
        */
        preflight: async (s) => {
          await missionStore().updateFeatureStatus(s.featureId, "blocked");
        },
      },
    ];

    for (const testCase of handlerCases) {
      it(`${testCase.tool} reports the store failure by its cause`, async () => {
        const seed = await seedHierarchy();
        if (testCase.preflight) await testCase.preflight(seed);
        const spy = vi
          .spyOn(missionStore(), testCase.failing as never)
          .mockRejectedValueOnce(drizzleQueryFailure());

        let result: ToolResult;
        try {
          result = await callTool(
            registeredTools(),
            testCase.tool,
            testCase.params(seed),
            `cause-chain-${testCase.tool}`,
          );
        } finally {
          spy.mockRestore();
        }

        const text = toolResultText(result);
        expect(result.isError).toBe(true);
        expectNamedCause(text);
        expect(details(result).error).toContain(CAUSE);
      });
    }

    /*
    The other half of the step: a refusal a handler authored on purpose must survive the conversion
    byte-for-byte. `summarizeErrorForOperator` returns a single-frame error unchanged, and these pins
    are what notice it if that ever stops being true — a typed refusal promoted into a cause-chain
    narrative tells an agent to retry a call that will never succeed.
    */
    it("keeps fn_mission_set_status's invalid-status refusal byte-identical", async () => {
      const result = await callTool(
        registeredTools(),
        "fn_mission_set_status",
        { id: "M-999", status: "not-a-status" },
        "cause-chain-invalid-status",
      );
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toMatch(/^Invalid status\. Must be one of: /);
      expect(details(result).error).toBe("Invalid status");
    });

    it("keeps fn_feature_set_status's FEATURE_TASK_REQUIRED refusal byte-identical", async () => {
      const ms = missionStore();
      const mission = await ms.createMission({ title: "unlinked refusal" });
      const milestone = await ms.addMilestone(mission.id, { title: "ms" });
      const slice = await ms.addSlice(milestone.id, { title: "sl" });
      const feature = await ms.addFeature(slice.id, { title: "unlinked feature" });

      const result = await callTool(
        registeredTools(),
        "fn_feature_set_status",
        { id: feature.id, status: "in-progress" },
        "cause-chain-feature-task-required",
      );
      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toContain("without a linked task");
      expect(details(result).error).toBe("FEATURE_TASK_REQUIRED");
    });

    it("keeps fn_mission_clear_blocked's typed conflict refusal byte-identical", async () => {
      const seed = await seedHierarchy();
      const spy = vi
        .spyOn(missionStore(), "clearMissionBlockedStatus" as never)
        .mockRejectedValueOnce(new MissionBlockedClearConflictError("active"));

      let result: ToolResult;
      try {
        result = await callTool(
          registeredTools(),
          "fn_mission_clear_blocked",
          { id: seed.missionId, reason: "stale badge" },
          "cause-chain-clear-conflict",
        );
      } finally {
        spy.mockRestore();
      }

      expect(result.isError).toBe(true);
      expect(toolResultText(result)).toBe(`Mission ${seed.missionId} is not blocked (status: active)`);
      expect(details(result)).toEqual({ code: "MISSION_NOT_BLOCKED", status: "active" });
    });
  });

  /*
  FNXC:ErrorCauseChain 2026-12-02-21:50 (RUFU-947, review finding R21-N1):
  `fn_experiment_finalize`'s non-typed fallback was excluded from the conversion as "not a database path".
  That exclusion was false: the handler's try block opens `getStore(ctx.cwd)` (a TaskStore boot) and
  `store.getExperimentSessionStore()`, and the finalize service reads through ExperimentSessionStore, which
  reaches Drizzle via `asyncLayer.db`. A driver failure that is not one of the eight typed ExperimentFinalize*
  classes therefore lands on the fallback, so this case drives exactly that path — the store's `getSession`
  (previewPlan's first DB read) rejects with a Drizzle-shaped failure — and asserts the fallback names the
  cause under `code: INTERNAL_ERROR`. The typed-branch pins below prove the eight typed refusals still render
  byte-for-byte unchanged, which is why that branch was left raw.
  */
  describe("fn_experiment_finalize's non-typed fallback (RUFU-947 review R21-N1)", () => {
    it("names the database cause for a store failure that is not a typed finalize error", async () => {
      const sessionStore = h.store().getExperimentSessionStore();
      const spy = vi.spyOn(sessionStore, "getSession").mockRejectedValueOnce(drizzleQueryFailure());

      let result: ToolResult;
      try {
        result = await callTool(
          registeredTools(),
          "fn_experiment_finalize",
          { sessionId: "exp-missing", dryRun: true },
          "cause-chain-experiment-finalize",
        );
      } finally {
        spy.mockRestore();
      }

      const text = toolResultText(result);
      expect(result.isError).toBe(true);
      expect(details(result).code).toBe("INTERNAL_ERROR");
      expectNamedCause(text);
      expect(text).toContain("(while running: Failed query:");
    });
  });

  describe("the three remaining renders and the one that must stay raw (rows 3, 4, 16, and 2)", () => {
    it("names the cause inside the agent-policy gate's fail-closed denial (row 3)", async () => {
      /*
      The denial sentence itself is the shipped contract and keeps its wording; what changes is the
      parenthesised reason, which is where the operator is told what to repair. `store.getSettings()` is
      the gate's first policy read and sits outside the gate's inner boot try, so rejecting it drives
      the real outer catch rather than a stand-in.
      */
      const spy = vi.spyOn(h.store(), "getSettings").mockRejectedValueOnce(drizzleQueryFailure());

      let denial: Awaited<ReturnType<typeof __applyAgentPolicyGateForTesting>>;
      try {
        denial = await __applyAgentPolicyGateForTesting(
          "fn_task_update",
          { id: "FN-001" },
          { cwd: h.rootDir(), agentId: "agent-cause-chain" } as never,
        );
      } finally {
        spy.mockRestore();
      }

      const text = denial?.content?.[0]?.text ?? "";
      expect(text).toContain("the agent permission policy could not be resolved");
      expect(text).toContain("Failing closed");
      expectNamedCause(text);
      expect((denial?.details as Record<string, unknown>).error).toContain(CAUSE);
      expect(denial?.details).toMatchObject({ deniedFor: "agent-permission-policy-unavailable" });
    });

    it("still answers a stalled boot through that same gate as retryable, not as a denial", async () => {
      /*
      Invariant B, re-pinned at the site this card edited: the gate's outer catch is the SAME catch a
      store-boot stall can reach, so a conversion here had to leave the stall answer intact. The stall
      is armed for real — a boot that never settles, abandoned on a tiny budget — so the cooldown entry
      the gate's caller sees is the deadline entry, not a simulated error class.
      */
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();
      __setExtensionStoreBootFactoryForTesting(bootFactory(() => new Promise<never>(() => {})));
      await __getStoreForTesting(h.rootDir(), 20).catch(() => undefined);

      const denial = await __applyAgentPolicyGateForTesting(
        "fn_task_update",
        { id: "FN-001" },
        { cwd: h.rootDir(), agentId: "agent-cause-chain" } as never,
      );

      const text = denial?.content?.[0]?.text ?? "";
      expect(text).toContain("Retry this same call");
      expect(text).not.toMatch(/denied:/i);
      expect(denial?.details).toMatchObject({ transient: "taskstore-boot-timeout" });
      expect((denial?.details as Record<string, unknown>).deniedFor).toBeUndefined();
    });

    it("names the cause in fn_task_plan's failure instead of only the SQL (row 4)", async () => {
      runTaskPlanMock.mockRejectedValueOnce(drizzleQueryFailure());

      const result = await callTool(
        registeredTools(),
        "fn_task_plan",
        { description: "cause-chain planning probe" },
        "cause-chain-plan",
      );

      const text = toolResultText(result);
      expect(result.isError).toBe(true);
      /* The prefix names the lane that failed and survives; the cause is what the sentence lacked. */
      expect(text).toContain("Planning mode failed:");
      expectNamedCause(text);
      expect(details(result).error).toContain(CAUSE);
    });

    it("does NOT answer a planning failure whose cause ran out of time with the boot retry line", async () => {
      /*
      Row 4 is the only converted site whose rendered text becomes ANOTHER caller's classification
      input, so this is the case that decides the site's shape. The stall fingerprint below is
      RUFU-377's real cause and matches `BOOT_DEADLINE_CLASS`; were it handed to the wrapper inside a
      rethrown message, the answer would claim a boot is still running in the background for a planning
      run whose store was already open — a retry instruction built on a false premise. So the site
      classifies on the raw error first, and the cause still gets named. Both halves are asserted.
      */
      const stallShapedCause = "connection timed out after 20242ms (canceling statement due to lock timeout)";
      runTaskPlanMock.mockRejectedValueOnce(drizzleQueryFailure(stallShapedCause));

      const result = await callTool(
        registeredTools(),
        "fn_task_plan",
        { description: "cause-chain planning stall probe" },
        "cause-chain-plan-stall",
      );

      const text = toolResultText(result);
      expect(result.isError).toBe(true);
      expect(text).not.toContain("Retry this same call");
      expect(details(result).transient).toBeUndefined();
      expectNamedCause(text, stallShapedCause);
    });

    it("still answers a genuine store-boot stall inside planning with the retry instruction", async () => {
      /*
      The other side of the same branch: when planning really is waiting on a store boot, that is the
      stall class and the retry answer must reach the caller unchanged — this is STAS-299's guarantee,
      and the site's classify-first order is what preserves it while the case above needs it withheld.
      */
      runTaskPlanMock.mockRejectedValueOnce(
        new TaskStoreBootTransientError("fn extension TaskStore boot timed out after 30000ms", 30000),
      );

      const result = await callTool(
        registeredTools(),
        "fn_task_plan",
        { description: "cause-chain planning boot-stall probe" },
        "cause-chain-plan-boot-stall",
      );

      const text = toolResultText(result);
      expect(text).toContain("Retry this same call");
      expect(text).not.toContain("Planning mode failed");
      expect(details(result).transient).toBe("taskstore-boot-timeout");
    });

    it("names the cause of a rejected move in fn_delegate_task's stranded-card answer (row 16)", async () => {
      /*
      The move only runs when the workflow's hold lane differs from the lane the card was created on,
      which the built-in board never does — entry and hold are both `todo` there. The fixture is the
      shape that makes it run: intake `ideas`, hold `queued`.
      */
      const store = h.store();
      const layer = store.getAsyncLayer();
      if (!layer) throw new Error("harness store has no async layer");
      const agentStore = new AgentStore({ rootDir: join(h.rootDir(), ".fusion"), asyncLayer: layer });
      await agentStore.init();
      const agent = await agentStore.createAgent({ name: "cause-chain delegatee", role: "executor" });
      const definition = await store.createWorkflowDefinition({
        name: "Cause-chain split lanes",
        ir: {
          version: "v2",
          name: "Cause-chain split lanes",
          columns: [
            { id: "ideas", name: "Ideas", traits: [{ trait: "intake" }] },
            { id: "queued", name: "Queued", traits: [{ trait: "hold" }] },
          ],
          nodes: [
            { id: "start", kind: "start", column: "ideas" },
            { id: "end", kind: "end", column: "queued" },
          ],
          edges: [{ from: "start", to: "end", condition: "success" }],
        },
      });
      const spy = vi.spyOn(store, "moveTask").mockRejectedValueOnce(drizzleQueryFailure());

      let result: ToolResult;
      try {
        result = await callTool(
          registeredTools(),
          "fn_delegate_task",
          { agent_id: agent.id, description: "cause-chain delegation", workflow_id: definition.id },
          "cause-chain-delegate",
        );
      } finally {
        spy.mockRestore();
      }

      const text = toolResultText(result);
      expect(result.isError).toBe(true);
      /* The stranded-card sentence keeps its shape — it still says the card exists and is not dispatched. */
      expect(text).toContain("could NOT be moved out of");
      expect(text).toContain("will NOT be picked up");
      expectNamedCause(text);
      expect(details(result).error).toContain(CAUSE);
    });

    it("leaves the cooldown's stored error raw, so a later caller classifies the string it was written for (row 2)", async () => {
      /*
      The one render this card must NOT touch, and the asymmetry is the whole point of the case:
      the FIRST caller gets the cause (row 1 rendered it), while the entry `startStoreBoot`'s catch
      persists stays the raw Drizzle shell — because `getStore` interpolates that field verbatim into
      the next caller's thrown sentence and `isTransientStoreBootFailure` then decides "stall or broken?"
      by matching `timed out after Nms` against exactly that string. `not.toContain(CAUSE)` is the sharp
      half: summarise at row 2 and the cooldown entry grows the cause sentence, so this assertion fails.
      */
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();
      __setExtensionStoreBootFactoryForTesting(bootFactory(async () => {
        throw drizzleQueryFailure();
      }));
      const api = registeredTools();

      const first = await callTool(api, "fn_mission_list", {}, "cause-chain-boot-first");
      expectNamedCause(toolResultText(first));

      const second = await callTool(api, "fn_mission_list", {}, "cause-chain-boot-second");
      const secondText = toolResultText(second);
      expect(second.isError).toBe(true);
      expect(secondText).toContain("boot recently failed (cooldown");
      /* Still the raw shell, un-inverted, and the cause never reached the persisted field. */
      expect(secondText).toContain("Failed query: select");
      expect(secondText).not.toContain(CAUSE);
      expect(details(second).transient).toBeUndefined();
    });

    it("still answers the deadline cooldown with the retry instruction (row 2, other half)", async () => {
      /*
      The persisted entry this half comes from carries `fromDeadline`, so `getStore` raises a typed
      stall and the answer stays "retry" — with the raw abandoned-boot detail, which the shipped
      transience suite pins verbatim. What matters for this card is that nothing summarisation could
      have done at row 2 is required to keep this answer, and nothing done elsewhere broke it.
      */
      await closeCachedStores();
      __clearExtensionStoreBootStateForTesting();
      __setExtensionStoreBootFactoryForTesting(bootFactory(() => new Promise<never>(() => {})));
      await __getStoreForTesting(h.rootDir(), 20).catch(() => undefined);
      const api = registeredTools();

      const result = await callTool(api, "fn_mission_list", {}, "cause-chain-deadline-cooldown");
      const text = toolResultText(result);

      expect(text).toContain("Retry this same call");
      expect(details(result).transient).toBe("taskstore-boot-timeout");
      expect(text).toContain("boot recently failed (cooldown");
    });
  });
});
