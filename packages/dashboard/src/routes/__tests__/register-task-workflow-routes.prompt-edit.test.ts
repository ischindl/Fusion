// @vitest-environment node

/*
FNXC:PromptWriteIntegrity 2026-11-11-23:58 (RUFU-534):
The shrink guard binds agents, not humans: a person who deliberately shortens a plan keeps that power, and
`PATCH /tasks/:id` is the board's sanctioned operator prompt-edit transport. This is the live tripwire for
that authorization arm - it sends a materially shorter prompt and asserts both that the write succeeds and
that `updateTask` received `promptShrinkAuthorized`. Delete the arm in
`register-task-workflow-routes.ts` and this test goes red, which is the point: an authorization nobody
tests is an authorization that silently disappears at the next refactor.
*/
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { TaskStore } from "@fusion/core";
import { createApiRoutes } from "../../routes.js";
import { request as REQUEST } from "../../test-request.js";

const TASK_ID = "FN-001";

/*
FNXC:RowPersistProof 2026-12-18-06:13 (RUFU-1180):
This file pins the route half of the persist-proof invariant: the composite PATCH that produced the
2026-11-23 incident must send ONE store call carrying every requested field plus the shrink
authorization, the response must be the store's own return value (never a locally merged object), and
a store rejection must never answer 200. The structural drift guard below is the sibling-class pin:
a field the route accepts or the store's prompt branch mutates without a TASK_COLUMN_DESCRIPTORS
entry is silently dropped by the changed-columns write, which is the documented defect class of
`task-field-silently-dropped-without-sqlite-column-mapping.md`.
*/

function createHarness() {
  const task = {
    id: TASK_ID,
    description: "card with a long accepted spec",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-03T00:00:00.000Z",
    updatedAt: "2026-10-03T00:00:00.000Z",
  } as any;
  const updateTask = vi.fn(async (_id: string, updates: Record<string, unknown>) => ({ ...task, ...updates }));
  const store = {
    getRootDir: vi.fn(() => process.cwd()),
    getProjectScopedPluginMcpServers: vi.fn(async () => []),
    getTask: vi.fn(async () => task),
    updateTask,
  } as unknown as TaskStore;
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(store));
  return { app, updateTask };
}

describe("operator prompt edit through PATCH /tasks/:id", () => {
  it("authorizes a deliberately shorter operator spec on the route that carries human intent", async () => {
    const { app, updateTask } = createHarness();
    const shorter = "# Deliberately slimmed plan\n\n## Mission\n\nCut back to the essentials.\n";

    const response = await REQUEST(
      app,
      "PATCH",
      `/api/tasks/${TASK_ID}`,
      JSON.stringify({ prompt: shorter }),
      { "content-type": "application/json" },
    );

    expect(response.status).toBe(200);
    expect(updateTask).toHaveBeenCalled();
    const sent = updateTask.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent.prompt).toBe(shorter);
    // The authorization must travel with the prompt, or the store seam refuses the operator's own edit.
    expect(sent.promptShrinkAuthorized).toBe(true);
  });

  it("sends the reported composite write as ONE store call carrying all three fields plus the authorization", async () => {
    /*
     * The store's return value is a sentinel the route could never construct locally: if the answer
     * body carries the sentinel key, the response is the store's return value, not a locally merged
     * object. One store call, carrying title + description + prompt + promptShrinkAuthorized.
     */
    const task = {
      id: TASK_ID,
      title: "stale title",
      description: "stale description",
      column: "todo",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-10-03T00:00:00.000Z",
      updatedAt: "2026-10-03T00:00:00.000Z",
      __storeReturnSentinel: true,
    } as any;
    const updateTask = vi.fn(async (_id: string, _updates: Record<string, unknown>) => task);
    const store = {
      getRootDir: vi.fn(() => process.cwd()),
      getProjectScopedPluginMcpServers: vi.fn(async () => []),
      getTask: vi.fn(async () => task),
      updateTask,
    } as unknown as TaskStore;
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store));

    const body = {
      title: "Composite new title",
      description: "Composite new description body.",
      prompt: "# Composite spec\n\n### Step 0: Preflight\n\n- [ ] baseline\n",
    };
    const response = await REQUEST(app, "PATCH", `/api/tasks/${TASK_ID}`, JSON.stringify(body), {
      "content-type": "application/json",
    });

    expect(response.status).toBe(200);
    // Exactly one store call, carrying every requested field plus the authorization.
    expect(updateTask).toHaveBeenCalledTimes(1);
    const sent = updateTask.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent.title).toBe(body.title);
    expect(sent.description).toBe(body.description);
    expect(sent.prompt).toBe(body.prompt);
    expect(sent.promptShrinkAuthorized).toBe(true);
    // The response body IS the store's return value (the sentinel key proves it).
    expect(response.body).toEqual(task);
  });

  it("answers non-2xx when the store rejects, never a 200 over a failed write", async () => {
    /*
     * The incident's shape must be impossible: a store that rejects (e.g. the persist-proof raising
     * on an unproven row write) must never answer 200. The catch tail classifies every non-validation
     * store throw as 500; anything below 400 would be the defect class.
     */
    const task = {
      id: TASK_ID,
      column: "todo",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: "2026-10-03T00:00:00.000Z",
      updatedAt: "2026-10-03T00:00:00.000Z",
    } as any;
    const updateTask = vi.fn(async () => {
      throw new Error("Task row write for FN-001 is unproven: the UPDATE changed 3 column(s) but PostgreSQL persisted no row");
    });
    const store = {
      getRootDir: vi.fn(() => process.cwd()),
      getProjectScopedPluginMcpServers: vi.fn(async () => []),
      getTask: vi.fn(async () => task),
      updateTask,
    } as unknown as TaskStore;
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store));

    const response = await REQUEST(
      app,
      "PATCH",
      `/api/tasks/${TASK_ID}`,
      JSON.stringify({ title: "x", description: "y", prompt: "# z\n" }),
      { "content-type": "application/json" },
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

/*
FNXC:RowPersistProof 2026-12-18-06:13 (RUFU-1180):
Structural drift guard for the silently-dropped-field sibling class. No descriptor-inventory or
persistence-drift test existed anywhere in the tree (measured 2026-12-18 by grepping for
TASK_COLUMN_DESCRIPTORS / getChangedTaskColumns in test files), so this is the first one. It scans
code STRUCTURE — the route's `updates.<field> =` assignments inside the PATCH handler and the
`defineTaskColumn("<field>"` descriptor list — never prose. A field the route accepts or the store's
prompt branch mutates without a descriptor entry is invisible to the changed-columns write and is
silently dropped: the documented defect class.

The guard fails loudly when its anchors are refactored away (an empty scan is a failure, never a
pass), and every accepted field without a direct descriptor must be listed in
ACCEPTED_WITHOUT_DIRECT_DESCRIPTOR with the mechanism that persists it anyway — a new exclusion is a
deliberate, reasoned act, and a new unlisted field fails the test.
*/
const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const ROUTE_SOURCE = readFileSync(join(TEST_DIR, "..", "register-task-workflow-routes.ts"), "utf-8");
const CORE_TASK_STORE = join(TEST_DIR, "..", "..", "..", "..", "core", "src", "task-store");
const PERSISTENCE_SOURCE = readFileSync(join(CORE_TASK_STORE, "persistence.ts"), "utf-8");
const TASK_UPDATE_SOURCE = readFileSync(join(CORE_TASK_STORE, "task-update.ts"), "utf-8");

function descriptorNames(): Set<string> {
  return new Set([...PERSISTENCE_SOURCE.matchAll(/defineTaskColumn\("(\w+)"/g)].map((m) => m[1]));
}

/*
Fields the route accepts that intentionally carry no column of their own, each with the mechanism
that persists its intent anyway. Adding to this map is a deliberate, reasoned act; the guard
re-verifies each claimed mechanism below.
*/
const ACCEPTED_WITHOUT_DIRECT_DESCRIPTOR: Record<string, string> = {
  prompt: "the PROMPT.md file holds the spec; the store contract forbids a prompt column (RUFU-1180)",
  promptShrinkAuthorized: "authorization control consumed by the shrink guard at the store seam; never a persisted field",
  sourceIssue: "flattened into the sourceIssueProvider/Repository/ExternalIssueId/Number/Url/ClosedAt descriptors",
  sourceMetadataPatch: "merge directive applied onto sourceMetadata, which has a descriptor",
  branchWriteOrigin: "control input consumed by the store; its effect persists via the branch/branchContext/sourceMetadata descriptors",
};

describe("structural drift guard: PATCH-accepted and prompt-branch-mutated fields have descriptors", () => {
  it("every field the PATCH handler puts into updates has a descriptor or a named, mechanism-backed exclusion", () => {
    const declMarker = "const updates: Parameters<typeof scopedStore.updateTask>[1]";
    const declIdx = ROUTE_SOURCE.indexOf(declMarker);
    // The anchors must exist: a refactor that moves them fails the guard instead of silently vacating it.
    expect(declIdx, "PATCH handler updates-declaration anchor missing").toBeGreaterThan(-1);
    const callIdx = ROUTE_SOURCE.indexOf("scopedStore.updateTask(", declIdx);
    expect(callIdx, "PATCH handler store-call anchor missing").toBeGreaterThan(declIdx);

    const region = ROUTE_SOURCE.slice(declIdx, callIdx);
    const accepted = new Set([...region.matchAll(/updates\.(\w+)\s*=/g)].map((m) => m[1]));
    expect(accepted.size, "updates-scan found no fields — the guard is vacuous").toBeGreaterThan(0);
    // The scan must find the fields the composite write travels on.
    for (const field of ["title", "description", "prompt", "promptShrinkAuthorized"]) {
      expect(accepted.has(field), `updates-scan missed ${field}`).toBe(true);
    }

    const descriptors = descriptorNames();
    expect(descriptors.size).toBeGreaterThan(0);
    const uncovered = [...accepted].filter((field) => !descriptors.has(field));
    for (const field of uncovered) {
      expect(
        Object.keys(ACCEPTED_WITHOUT_DIRECT_DESCRIPTOR),
        `PATCH field '${field}' has no descriptor and no named exclusion`,
      ).toContain(field);
    }

    // Each named exclusion's claimed mechanism must hold in the descriptor table.
    expect(descriptors.has("sourceIssueProvider"), "sourceIssue flattening mechanism broken").toBe(true);
    expect(descriptors.has("sourceMetadata"), "sourceMetadataPatch mechanism broken").toBe(true);
    expect(descriptors.has("branch"), "branchWriteOrigin mechanism broken").toBe(true);
  });

  it("every field the store's prompt branch mutates on the task has a descriptor", () => {
    // Anchor the prompt branch: the shrink-guard call starts it, the post-commit PROMPT.md write ends it.
    const startIdx = TASK_UPDATE_SOURCE.indexOf("assertNoAuthoritativePromptShrink({");
    expect(startIdx, "prompt-branch start anchor missing").toBeGreaterThan(-1);
    const endIdx = TASK_UPDATE_SOURCE.indexOf("writePromptFileAtomic(promptPath, canonicalPrompt", startIdx);
    expect(endIdx, "prompt-branch end anchor missing").toBeGreaterThan(startIdx);

    const region = TASK_UPDATE_SOURCE.slice(startIdx, endIdx);
    const mutated = new Set<string>();
    for (const m of region.matchAll(/task\.(\w+)\s*=(?!=)/g)) mutated.add(m[1]);
    for (const m of region.matchAll(/task\.(\w+)\.push\(/g)) mutated.add(m[1]);
    expect(mutated.size, "prompt-branch mutation scan found nothing — the guard is vacuous").toBeGreaterThan(0);
    // The fields the composite write's plan fields travel on must be in the scanned set.
    for (const field of ["approvedPlanFingerprint", "steps", "log"]) {
      expect(mutated.has(field), `prompt-branch scan missed ${field}`).toBe(true);
    }

    const descriptors = descriptorNames();
    const uncovered = [...mutated].filter((field) => !descriptors.has(field));
    expect(uncovered, `prompt-branch fields without descriptors: ${uncovered.join(", ")}`).toEqual([]);
  });
});
