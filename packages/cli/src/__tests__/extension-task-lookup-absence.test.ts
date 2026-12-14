/*
FNXC:TaskLookupAbsence 2026-12-14-03:09 (RUFU-1195):
Three CLI extension handlers used to answer ANY thrown `store.getTask` error - typed miss, permission
denial, statement timeout, connection loss alike - with `Task <id> not found` / `details.error:
"Task not found"`, so a database failure reached the calling agent as proof the card is absent (the
STAS-251 masked-absence class; fn_task_retry is the worst case because it exists to revive a failed
card). The miss return is now gated on `fusionCore.isTaskNotFoundError` and every other error
rethrows to `wrapExtensionToolExecute`, which renders it cause-first (RUFU-947 wrapper).

The invariant is asserted for ALL THREE handlers in BOTH directions, never one handler alone:
- Case A (the symptom): a DB-shaped throw must NOT produce any "not found" text and must name its
  cause through the shared wrapper.
- Case B (the byte-identical answer): a typed `TaskNotFoundError` still returns the exact current
  miss text and `details.error: "Task not found"`; the structural-clone variant proves the guard is
  structural (name/code match without relying on `instanceof`), so a duplicated `@fusion/core`
  module instance or a serialization boundary cannot turn a genuine miss into a rethrown failure.

Harness notes mirror extension-store-cause-chain.test.ts (the RUFU-947 seam this file complements):
the failure is injected through the store DEPENDENCY the handler resolves, via
`__setCachedStoreForTesting` with a distinct root per case, driven through the REGISTERED (and
therefore wrapper-wrapped) tool. No database, no network, no polling: the store double stands where
a Drizzle failure would stand. The mock ExtensionAPI is built locally rather than imported from
`./pg-extension-harness`, whose module body pulls core's PostgreSQL harness - only its TYPES are
imported here.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskNotFoundError, type TaskStore } from "@fusion/core";

import type { MockApi, RegisteredTool, ToolResult } from "./pg-extension-harness";
import kbExtension, { __setCachedStoreForTesting, closeCachedStores } from "../extension.js";

/* ── shared fixtures (local copies: this file must stay runnable on its own) ── */

/** The Postgres reason Drizzle discards into `cause` - the sentence the caller has to be given. */
const CAUSE = "permission denied for schema project";

/** Drizzle puts the whole statement, with its bound params, in `message`. */
const STATEMENT = 'select "id", "title", "status", "column" from "project"."tasks" '
  + 'where "project"."tasks"."id" = $1 params: FN-1195';

/** The exact incident shape: a wrapper message nobody wrote for a human, wrapping the reason somebody did. */
function drizzleQueryFailure(cause: string = CAUSE): Error {
  return new Error(`Failed query: ${STATEMENT}`, { cause: new Error(cause) });
}

/** The contract, asserted identically at every site: the cause is present and the SQL shell never leads it. */
function expectNamedCause(text: string, cause: string = CAUSE): void {
  expect(text).toContain(cause);
  const shellAt = text.indexOf("Failed query:");
  if (shellAt >= 0) {
    expect(shellAt).toBeGreaterThan(text.indexOf(cause));
  }
}

/**
 * A STRUCTURALLY equivalent miss: same `name` and `code`, no `instanceof` of the real class.
 * `isTaskNotFoundError` matches on name/code precisely so this shape - what a duplicated
 * `@fusion/core` module instance or a serialization boundary produces - still reads as a genuine
 * miss instead of being rethrown as a store failure.
 */
function structurallyClonedMiss(id: string): Error {
  const err = new Error(`Task ${id} not found`);
  (err as { name?: string }).name = "TaskNotFoundError";
  (err as { code?: string }).code = "TASK_NOT_FOUND";
  return err;
}

function toolResultText(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

/* ── the database-free registration seam (modeled on the RUFU-947 harness) ── */

/** A distinct project root per case: the extension caches one store per root. */
const ROOTS = {
  updateDbFailure: "/rufu-1195-lookup-absence-update-db-failure",
  updateTypedMiss: "/rufu-1195-lookup-absence-update-typed-miss",
  updateStructuralMiss: "/rufu-1195-lookup-absence-update-structural-miss",
  retryDbFailure: "/rufu-1195-lookup-absence-retry-db-failure",
  retryTypedMiss: "/rufu-1195-lookup-absence-retry-typed-miss",
  retryStructuralMiss: "/rufu-1195-lookup-absence-retry-structural-miss",
  linkDbFailure: "/rufu-1195-lookup-absence-link-db-failure",
  linkTypedMiss: "/rufu-1195-lookup-absence-link-typed-miss",
  linkStructuralMiss: "/rufu-1195-lookup-absence-link-structural-miss",
  linkFeatureMissing: "/rufu-1195-lookup-absence-link-feature-missing",
} as const;

function createMockApi(): MockApi {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {
      // no-op for tests
    },
    on() {
      // no-op for tests
    },
  };
}

/** Register the extension, then hand back one registered (and therefore wrapper-wrapped) tool. */
function registeredTool(name: string): RegisteredTool {
  const api = createMockApi();
  kbExtension(api as unknown as Parameters<typeof kbExtension>[0]);
  const tool = api.tools.get(name);
  if (!tool) throw new Error(`extension did not register tool "${name}"`);
  return tool;
}

/**
 * Install a store double for one project root and call the registered tool against that root.
 * `getStore` returns the injected entry verbatim, so the handler runs its own body and reaches
 * exactly the `getTask` behavior this case installs - the dependency is failing, not the database.
 */
async function callWithStoreDouble(
  rootDir: string,
  storeDouble: Record<string, unknown>,
  toolName: string,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  __setCachedStoreForTesting(rootDir, storeDouble as unknown as TaskStore);
  const tool = registeredTool(toolName);
  return tool.execute("call-" + toolName, params, undefined, undefined, { cwd: rootDir }) as unknown as Promise<ToolResult>;
}

/** A store double whose `getTask` rejects with `failure`; `linkTask` keeps the Feature check first. */
function storeWithThrowingGetTask(failure: unknown): Record<string, unknown> {
  return {
    getTask: vi.fn(async () => {
      throw failure;
    }),
    getMissionStore: () => ({
      getFeature: async () => ({ id: "F-1195", title: "Fixture feature", status: "defined" }),
    }),
  };
}

/**
 * The shared assertions for Case A at every handler: the masked absence is GONE. No "not found"
 * anywhere in the rendered text or details, the cause is named, and the render came from the shared
 * wrapper (`<tool> failed: ...`), not a hand-built miss shape.
 */
function expectMaskedAbsenceIsGone(result: ToolResult, toolName: string): void {
  const text = toolResultText(result);
  expect(result.isError).toBe(true);
  expect(text.toLowerCase()).not.toContain("not found");
  expect(details(result).error).not.toBe("Task not found");
  expectNamedCause(text);
  expect(text.startsWith(`${toolName} failed: `)).toBe(true);
  expect(String(details(result).error)).toContain(CAUSE);
}

/**
 * The shared assertions for Case B at every handler: the genuine miss keeps its EXACT current
 * answer, byte for byte - text, isError, and the `details.error` literal.
 */
function expectByteIdenticalMiss(result: ToolResult, id: string): void {
  expect(result.isError).toBe(true);
  expect(toolResultText(result)).toBe(`Task ${id} not found`);
  expect(details(result).error).toBe("Task not found");
}

/* ── fn_task_update ─────────────────────────────────────────────── */

describe("fn_task_update: DB failure is not answered as a missing card (RUFU-1195)", () => {
  afterEach(async () => {
    await closeCachedStores();
    vi.restoreAllMocks();
  });

  it("case A: names the cause instead of claiming the card is absent", async () => {
    const result = await callWithStoreDouble(
      ROOTS.updateDbFailure,
      storeWithThrowingGetTask(drizzleQueryFailure()),
      "fn_task_update",
      { id: "FN-1195", title: "unused" },
    );
    expectMaskedAbsenceIsGone(result, "fn_task_update");
  });

  it("case B: a typed TaskNotFoundError still returns the byte-identical miss answer", async () => {
    const result = await callWithStoreDouble(
      ROOTS.updateTypedMiss,
      storeWithThrowingGetTask(new TaskNotFoundError("FN-1195")),
      "fn_task_update",
      { id: "FN-1195", title: "unused" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });

  it("case B-structural: a name/code-only miss clone is still a miss, not a rethrown failure", async () => {
    const result = await callWithStoreDouble(
      ROOTS.updateStructuralMiss,
      storeWithThrowingGetTask(structurallyClonedMiss("FN-1195")),
      "fn_task_update",
      { id: "FN-1195", title: "unused" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });
});

/* ── fn_task_retry (the worst case: the tool exists to revive a failed card) ── */

describe("fn_task_retry: DB failure is not answered as a missing card (RUFU-1195)", () => {
  afterEach(async () => {
    await closeCachedStores();
    vi.restoreAllMocks();
  });

  it("case A: names the cause instead of telling the agent the failed card is gone", async () => {
    const result = await callWithStoreDouble(
      ROOTS.retryDbFailure,
      storeWithThrowingGetTask(drizzleQueryFailure()),
      "fn_task_retry",
      { id: "FN-1195" },
    );
    expectMaskedAbsenceIsGone(result, "fn_task_retry");
  });

  it("case B: a typed TaskNotFoundError still returns the byte-identical miss answer", async () => {
    const result = await callWithStoreDouble(
      ROOTS.retryTypedMiss,
      storeWithThrowingGetTask(new TaskNotFoundError("FN-1195")),
      "fn_task_retry",
      { id: "FN-1195" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });

  it("case B-structural: a name/code-only miss clone is still a miss, not a rethrown failure", async () => {
    const result = await callWithStoreDouble(
      ROOTS.retryStructuralMiss,
      storeWithThrowingGetTask(structurallyClonedMiss("FN-1195")),
      "fn_task_retry",
      { id: "FN-1195" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });
});

/* ── fn_feature_link_task ───────────────────────────────────────── */

describe("fn_feature_link_task: DB failure is not answered as a missing card (RUFU-1195)", () => {
  afterEach(async () => {
    await closeCachedStores();
    vi.restoreAllMocks();
  });

  it("case A: names the cause instead of claiming the task is absent", async () => {
    const result = await callWithStoreDouble(
      ROOTS.linkDbFailure,
      storeWithThrowingGetTask(drizzleQueryFailure()),
      "fn_feature_link_task",
      { featureId: "F-1195", taskId: "FN-1195" },
    );
    expectMaskedAbsenceIsGone(result, "fn_feature_link_task");
  });

  it("case B: a typed TaskNotFoundError still returns the byte-identical miss answer", async () => {
    const result = await callWithStoreDouble(
      ROOTS.linkTypedMiss,
      storeWithThrowingGetTask(new TaskNotFoundError("FN-1195")),
      "fn_feature_link_task",
      { featureId: "F-1195", taskId: "FN-1195" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });

  it("case B-structural: a name/code-only miss clone is still a miss, not a rethrown failure", async () => {
    const result = await callWithStoreDouble(
      ROOTS.linkStructuralMiss,
      storeWithThrowingGetTask(structurallyClonedMiss("FN-1195")),
      "fn_feature_link_task",
      { featureId: "F-1195", taskId: "FN-1195" },
    );
    expectByteIdenticalMiss(result, "FN-1195");
  });

  it("keeps the Feature check first and untouched: a missing feature never reaches the task lookup", async () => {
    const getTask = vi.fn(async () => {
      throw drizzleQueryFailure();
    });
    const result = await callWithStoreDouble(
      ROOTS.linkFeatureMissing,
      {
        getTask,
        getMissionStore: () => ({
          getFeature: async () => null,
        }),
      },
      "fn_feature_link_task",
      { featureId: "F-404", taskId: "FN-1195" },
    );

    expect(result.isError).toBe(true);
    expect(toolResultText(result)).toBe("Feature F-404 not found");
    expect(details(result).error).toBe("Feature not found");
    expect(getTask).not.toHaveBeenCalled();
  });
});