// @vitest-environment node
/*
FNXC:RowPersistProof 2026-12-18-06:13 (RUFU-1180):
Symptom verification for the 2026-11-23 incident: one PATCH /api/tasks/:id carrying {title, description,
prompt} answered HTTP 200 with the new title echoed while the database row kept every old value and only
PROMPT.md changed on disk — the board then showed the previous plan's steps under a new title.

Original symptom: a multi-field write that includes a spec rewrite reported success while the row half of
the transaction was lost.
Exact reproduction: every case below writes through the real TaskStore against PostgreSQL and asserts the
ROW read back through a SECOND TaskStore instance over its own connection set, so the in-memory object a
buggy write returned can never satisfy the assertion. The reported incident must make the composite case
fail; it was verified against the pre-guard tree — the composite shape itself persisted correctly at HEAD
(Step 1 experiment), while the unfenced zero-row UPDATE resolved as success with the row unchanged, which
is the measured hole (Step 1 verdict (a2)) the persist-proof closes. The zero-row case is the red-before/
green-after proof; the composite and control cases are the row round-trip pins.
Assertion it is gone: a write whose row proof fails REJECTS (it can never resolve, so no caller can report
success over an unchanged row), and a resolved composite write provably round-trips every requested field
plus the re-derived step list through a fresh connection.
*/
import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { TaskStore } from "../../store.js";
import { resolveTaskColumnEntryAt } from "../../tasks/task-queue-order.js";
import { createConnectionSetFromUrl } from "../../postgres/connection.js";
import { createAsyncDataLayer } from "../../postgres/data-layer.js";
import * as schema from "../../postgres/schema/index.js";
import {
  TaskAtomicPersistGuardRefusedError,
  TaskRowPersistProofError,
} from "../../task-store/project-store-ops.js";
import {
  pgDescribe,
  createTaskStoreForTest,
  type PgTestHarness,
} from "../../__test-utils__/pg-test-harness.js";

/* A first-generation spec: three steps the board must show after the write. */
const SPEC_V1 = [
  "# Task: RUFU-EXP - First generation",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] baseline one",
  "",
  "### Step 1: Build",
  "",
  "- [ ] build v1",
  "",
  "### Step 2: Ship",
  "",
  "- [ ] ship v1",
  "",
].join("\n");

/* A second-generation spec: five differently named steps. */
const SPEC_V2 = [
  "# Task: RUFU-EXP - Second generation",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] baseline two",
  "",
  "### Step 1: Rebuild",
  "",
  "- [ ] rebuild",
  "",
  "### Step 2: Retest",
  "",
  "- [ ] retest",
  "",
  "### Step 3: Document",
  "",
  "- [ ] document",
  "",
  "### Step 4: Deliver",
  "",
  "- [ ] deliver",
  "",
].join("\n");

/* Same step ids as SPEC_V1 with a different body — the row's steps must not go stale. */
const SPEC_SAME_STEPS = [
  "# Task: RUFU-EXP - Same steps, new body",
  "",
  "### Step 0: Preflight",
  "",
  "- [ ] baseline rewritten",
  "",
  "### Step 1: Build",
  "",
  "- [ ] build rewritten",
  "",
  "### Step 2: Ship",
  "",
  "- [ ] ship rewritten",
  "",
].join("\n");

function stepNames(steps: readonly { name: string }[] | undefined): string[] {
  return (steps ?? []).map((step) => step.name);
}

/**
 * A second TaskStore over its OWN connection set (plus its own init), per the storeFor precedent. The
 * read goes to PostgreSQL through connections the writing store never used, so a mutated in-memory
 * snapshot cannot vouch for the assertion.
 */
async function freshReader(h: PgTestHarness): Promise<TaskStore> {
  const connections = await createConnectionSetFromUrl({
    mode: "external",
    runtimeUrl: h.testUrl,
    migrationUrl: h.testUrl,
    migrationUrlOverridden: false,
  });
  const reader = new TaskStore(h.rootDir, undefined, { asyncLayer: createAsyncDataLayer(connections) });
  await reader.init();
  return reader;
}

function promptPathFor(h: PgTestHarness, taskId: string): string {
  return join(h.rootDir, ".fusion", "tasks", taskId, "PROMPT.md");
}

pgDescribe("task row persist proof (RUFU-1180): a resolved task write is a proven row change", () => {
  it("composite {title, description, prompt} round-trips every field through a fresh connection", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof" });
    try {
      const store = h.store;
      const task = await store.createTask({ title: "Original title", description: "Original description text." });
      await store.updateTask(task.id, { prompt: SPEC_V1 });
      /* A stale approval must be retired by the prompt branch, so "cleared" is an observable. */
      await store.updateTask(task.id, { approvedPlanFingerprint: "stale-fingerprint-1180" });

      // The reported composite shape, exactly as the sanctioned operator route sends it.
      const updated = await store.updateTask(task.id, {
        title: "Composite new title",
        description: "Composite new description body.",
        prompt: SPEC_V2,
        promptShrinkAuthorized: true,
      });
      expect(updated.title).toBe("Composite new title");

      // The assertion is on the ROW, read through a second store over a fresh connection.
      const row = await (await freshReader(h)).getTask(task.id);
      expect(row?.title).toBe("Composite new title");
      expect(row?.description).toBe("Composite new description body.");
      expect(stepNames(row?.steps)).toEqual(["Preflight", "Rebuild", "Retest", "Document", "Deliver"]);
      expect(row?.approvedPlanFingerprint ?? null).toBeNull();
      const fileBytes = await readFile(promptPathFor(h, task.id), "utf-8");
      expect(fileBytes).toBe(SPEC_V2);
    } finally {
      await h.teardown();
    }
  });

  it("ignores a stale queueBoost snapshot without bypassing an unrelated persist fence", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof_boost" });
    try {
      const store = h.store;
      const task = await store.createTask({ title: "Boost snapshot", description: "desc" });
      const first = await store.boostTask(task.id, {
        requestId: "req-persist-first",
        workflowId: "builtin:coding",
        expectedColumn: task.column,
        expectedColumnEntryAt: resolveTaskColumnEntryAt(task),
      });
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      const stale = await store.getTask(task.id);
      const second = await store.boostTask(task.id, {
        requestId: "req-persist-second",
        workflowId: "builtin:coding",
        expectedColumn: task.column,
        expectedColumnEntryAt: resolveTaskColumnEntryAt(task),
      });
      expect(second.ok).toBe(true);
      if (!second.ok) return;

      await store.atomicWriteTaskJsonWithAudit(
        join(h.rootDir, ".fusion", "tasks", task.id),
        { ...stale, title: "Stale snapshot title" },
      );
      const row = await (await freshReader(h)).getTask(task.id);
      expect(row?.title).toBe("Stale snapshot title");
      expect(row?.queueBoost?.sequence).toBe(second.boost.sequence);

      const current = await store.getTask(task.id);
      await expect(store.atomicWriteTaskJsonWithAudit(
        join(h.rootDir, ".fusion", "tasks", task.id),
        { ...current, title: "Must lose the stale fence" },
        undefined,
        undefined,
        undefined,
        undefined,
        {
          expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
          expectedCheckedOutBy: current.checkedOutBy ?? null,
          expectedCheckoutNodeId: current.checkoutNodeId ?? null,
          expectedCheckoutLeaseEpoch: current.checkoutLeaseEpoch ?? 0,
        },
      )).rejects.toBeInstanceOf(TaskAtomicPersistGuardRefusedError);
    } finally {
      await h.teardown();
    }
  });

  it("control shapes persist their row fields: {prompt, description}, {prompt, dependencies}, {prompt}, {title}", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof" });
    try {
      const store = h.store;

      // {prompt, description}
      const a = await store.createTask({ title: "Control A", description: "old desc" });
      await store.updateTask(a.id, { prompt: SPEC_V1 });
      await store.updateTask(a.id, { description: "new desc for A", prompt: SPEC_V2, promptShrinkAuthorized: true });
      const rowA = await (await freshReader(h)).getTask(a.id);
      expect(rowA?.description).toBe("new desc for A");
      expect(stepNames(rowA?.steps)).toEqual(["Preflight", "Rebuild", "Retest", "Document", "Deliver"]);

      // {prompt, dependencies}
      const b = await store.createTask({ title: "Control B", description: "old desc" });
      await store.updateTask(b.id, { prompt: SPEC_V1 });
      await store.updateTask(b.id, { prompt: SPEC_V2, dependencies: [], promptShrinkAuthorized: true });
      const rowB = await (await freshReader(h)).getTask(b.id);
      expect(rowB?.steps).toHaveLength(5);
      expect(rowB?.dependencies ?? []).toEqual([]);

      // {prompt} alone
      const c = await store.createTask({ title: "Control C", description: "old desc" });
      await store.updateTask(c.id, { prompt: SPEC_V1 });
      await store.updateTask(c.id, { prompt: SPEC_V2, promptShrinkAuthorized: true });
      const rowC = await (await freshReader(h)).getTask(c.id);
      expect(stepNames(rowC?.steps)).toEqual(["Preflight", "Rebuild", "Retest", "Document", "Deliver"]);
      expect(await readFile(promptPathFor(h, c.id), "utf-8")).toBe(SPEC_V2);

      // {title} alone
      const d = await store.createTask({ title: "Control D", description: "old desc" });
      await store.updateTask(d.id, { title: "Renamed D" });
      const rowD = await (await freshReader(h)).getTask(d.id);
      expect(rowD?.title).toBe("Renamed D");
    } finally {
      await h.teardown();
    }
  });

  it("a prompt re-parsing to the same step ids leaves the row's steps matching the document, not stale", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof" });
    try {
      const store = h.store;
      const task = await store.createTask({ title: "Same-step task", description: "desc" });
      await store.updateTask(task.id, { prompt: SPEC_V1 });
      const before = await store.getTask(task.id);
      expect(stepNames(before?.steps)).toEqual(["Preflight", "Build", "Ship"]);

      // Same step ids, different bodies. The row must keep showing exactly the document's steps.
      await store.updateTask(task.id, { prompt: SPEC_SAME_STEPS, promptShrinkAuthorized: true });
      const row = await (await freshReader(h)).getTask(task.id);
      expect(stepNames(row?.steps)).toEqual(["Preflight", "Build", "Ship"]);
      expect(await readFile(promptPathFor(h, task.id), "utf-8")).toBe(SPEC_SAME_STEPS);
    } finally {
      await h.teardown();
    }
  });

  it("a file write that fails after the row commit rejects; PROMPT.md keeps the previous document", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof" });
    let taskDir = "";
    try {
      const store = h.store;
      const task = await store.createTask({ title: "Divergence task", description: "desc" });
      await store.updateTask(task.id, { prompt: SPEC_V1 });
      taskDir = join(h.rootDir, ".fusion", "tasks", task.id);

      /*
       * Make every post-row-commit file write in the task directory fail: the directory becomes
       * read-only, so the task.json mirror write (the first file write after the row transaction)
       * raises. This is the real-FS failure seam — no mock world.
       */
      chmodSync(taskDir, 0o500);

      let caught: unknown = null;
      try {
        await store.updateTask(task.id, {
          title: "Divergence new title",
          description: "Divergence new description.",
          prompt: SPEC_V2,
          promptShrinkAuthorized: true,
        });
      } catch (error) {
        caught = error;
      }
      // Invariant half 2: the failure PROPAGATES. The caller is told the truth.
      expect(caught).toBeTruthy();

      // PROMPT.md did not take the new content: it still carries the previous generation.
      expect(await readFile(promptPathFor(h, task.id), "utf-8")).toBe(SPEC_V1);

      /*
       * Honest residue, recorded: the row transaction COMMITTED before the mirror write failed, so the
       * row already carries the new values. That is the state the invariant tolerates — the caller was
       * refused, so no surface reports a success the stores disagree on. Asserted, not assumed.
       */
      const row = await (await freshReader(h)).getTask(task.id);
      expect(row?.title).toBe("Divergence new title");
    } finally {
      if (taskDir) {
        // Restore write permission so the harness teardown can remove the directory.
        try {
          chmodSync(taskDir, 0o700);
        } catch {
          // The directory may already be gone; teardown handles it.
        }
      }
      await h.teardown();
    }
  });

  it("an UPDATE that matches no row rejects with the distinct persist-proof class, never resolves", async () => {
    const h = await createTaskStoreForTest({ prefix: "fusion_row_persist_proof" });
    try {
      const store = h.store;
      const task = await store.createTask({ title: "Zero-row victim", description: "desc" });

      /*
       * The Step 1 (a2) shape, orchestrated deterministically with a lock-holding deleter instead of
       * a race: the seam's own shouldPersist callback runs AFTER the in-transaction row read and
       * BEFORE the UPDATE. A second store over its own connection deletes the row inside an OPEN
       * transaction (holding the row lock), the writer's UPDATE then matches zero rows no matter
       * whether it arrives before or after the deleter commits, and the test releases the deleter
       * only after the writer's read has provably completed (the hook signals it). Pre-guard this
       * call RESOLVED with the mutated in-memory task (measured in the Step 1 experiment); it must
       * now reject.
       */
      const connections = await createConnectionSetFromUrl({
        mode: "external",
        runtimeUrl: h.testUrl,
        migrationUrl: h.testUrl,
        migrationUrlOverridden: false,
      });
      const deleterLayer = createAsyncDataLayer(connections);

      let releaseHold!: () => void;
      const holdReleased = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      let readDone!: () => void;
      const readCompleted = new Promise<void>((resolve) => {
        readDone = resolve;
      });
      let deleteIssued!: () => void;
      const deleteHeld = new Promise<void>((resolve) => {
        deleteIssued = resolve;
      });

      // Delete the row and HOLD the lock open until the test releases it (the deleter's transaction
      // waits on a JS promise, never on a PostgreSQL resource, so no lock cycle can form).
      const holdTransaction = deleterLayer.transactionImmediate(async (tx) => {
        await tx.delete(schema.project.tasks).where(eq(schema.project.tasks.id, task.id));
        deleteIssued();
        await holdReleased;
      });
      // Wait until the DELETE has actually run: the row lock is held BEFORE the writer starts, so
      // no ordering assumption is left to scheduling.
      await deleteHeld;

      // The writer's read sees the committed state (the deleter's delete is uncommitted, and the
      // writer's transaction is READ COMMITTED), so it takes the changed-columns branch.
      const writePromise = store.updateTaskUnlocked(
        task.id,
        { title: "Should not survive" },
        undefined,
        () => {
          // Fires after the in-transaction read and before the durable mutation.
          readDone();
          return true;
        },
        undefined,
      );

      await readCompleted;
      // The row read is done; let the deleter commit. The writer's UPDATE then matches zero rows:
      // either it is already blocked on the deleter's row lock (the commit releases it) or it has
      // not been issued yet (the row is gone). Both orders end in zero rows.
      releaseHold();

      const error = await writePromise.then(
        () => null,
        (caught: unknown) => caught,
      );
      await holdTransaction;

      expect(error).toBeTruthy();
      expect(error).toBeInstanceOf(TaskRowPersistProofError);
      // The new class must NOT be the swallowed guard class: task-mutation-ops.ts returns the stale
      // snapshot for TaskAtomicPersistGuardRefusedError, which would erase exactly this refusal.
      expect(error).not.toBeInstanceOf(TaskAtomicPersistGuardRefusedError);
      expect(String((error as Error).message)).toContain(task.id);
    } finally {
      await h.teardown();
    }
  });
});
