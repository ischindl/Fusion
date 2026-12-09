/*
FNXC:FileScopeOperatorQuote 2026-12-09-20:20 (RUFU-846):
Real-store proof for the reported write rejections. An operator description that quotes a
`## File Scope` heading (the RUFU-342 shape) must survive BOTH updateTask windows (the
InvalidFileScopeError token harvest and the assertPromptDocumentPublishable one-generation gate)
when the task's own description proves the region, while a genuinely invalid entry outside the
region stays refused. This file reaches PostgreSQL through the shared harness, so its name says so
per the PG test naming contract; the spec's plain-name suggestion would have mis-scheduled it.
*/
import { describe, expect, it } from "vitest";
import { InvalidFileScopeError } from "../store.js";
import {
  pgDescribe,
  createTaskStoreForTest,
  type PgTestHarness,
} from "../__test-utils__/pg-test-harness.js";

const OPERATOR_BODY = [
  "Fix the contamination base ref resolution.",
  "The earlier plan mirrored below declared these entries and the write was refused:",
  "",
  "## File Scope",
  "",
  "- `origin/main`",
  "- `main`",
  "- `resolveContaminationBaseRef`",
].join("\n");

const RAW_SPEC = [
  "# Task: RUFU-846 fixture",
  "",
  "## Original Description",
  "",
  OPERATOR_BODY,
  "",
  "## What This Delivers",
  "",
  "Plans publish normally.",
  "",
  "## File Scope",
  "",
  "- `packages/core/src/tasks/file-scope-classification.ts`",
  "",
  "## Steps",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] Read this file",
  "",
].join("\n");

pgDescribe("RUFU-846 store boundary: an operator-quoted File Scope heading publishes", () => {
  let harness: PgTestHarness | null = null;

  async function makeHarness(): Promise<PgTestHarness> {
    harness = await createTaskStoreForTest({ prefix: "fusion_rufu_846" });
    return harness;
  }

  async function teardown(): Promise<void> {
    if (harness) {
      await harness.teardown();
      harness = null;
    }
  }

  it("updateTask persists a raw spec whose operator body quotes a File Scope heading", async () => {
    const h = await makeHarness();
    try {
      const store = h.store;
      const task = await store.createTask({ description: OPERATOR_BODY });

      await store.updateTask(task.id, { prompt: RAW_SPEC });

      const updated = await store.getTask(task.id);
      expect(updated?.prompt).toBe(RAW_SPEC);
    } finally {
      await teardown();
    }
  });

  it("createTaskWithReservedId accepts a prompt override whose operator body quotes a File Scope heading", async () => {
    const h = await makeHarness();
    try {
      const store = h.store;
      await store.createTaskWithReservedId(
        { description: OPERATOR_BODY, column: "todo" },
        { taskId: "KB-846Q", prompt: RAW_SPEC, applyDefaultWorkflowSteps: false },
      );
      const created = await store.getTask("KB-846Q");
      expect(created?.prompt).toBe(RAW_SPEC);
    } finally {
      await teardown();
    }
  });

  it("still refuses a genuinely invalid entry inside the real section (the guard survives)", async () => {
    const h = await makeHarness();
    try {
      const store = h.store;
      const task = await store.createTask({ description: OPERATOR_BODY });

      // The invalid bullet sits in the REAL File Scope section, outside any operator region:
      // proof protects the verbatim region, it never widens acceptance of the declared section.
      const spliced = RAW_SPEC.replace(
        "- `packages/core/src/tasks/file-scope-classification.ts`",
        "- `packages/core/src/tasks/file-scope-classification.ts`\n- `origin/main`",
      );
      await expect(store.updateTask(task.id, { prompt: spliced }))
        .rejects.toThrow(InvalidFileScopeError);
    } finally {
      await teardown();
    }
  });

  it("still refuses a duplicated section spliced below the real section, even with proof", async () => {
    const h = await makeHarness();
    try {
      const store = h.store;
      const task = await store.createTask({ description: OPERATOR_BODY });

      const spliced = `${RAW_SPEC}\n## File Scope\n\n- packages/engine/src/triage.ts\n`;
      await expect(store.updateTask(task.id, { prompt: spliced }))
        .rejects.toThrow(/twice/);
    } finally {
      await teardown();
    }
  });
});