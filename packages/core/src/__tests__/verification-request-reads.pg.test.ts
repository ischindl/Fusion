import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import * as schema from "../postgres/schema/index.js";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";

/*
FNXC:TaskVerificationRequest 2026-12-14-13:20:
listTaskVerificationRequestsByStatus is the detached-runner sweep's candidate read: rows in ONE status
whose current lifecycle state (COALESCE(started_at, requested_at)) is older than the cutoff, project-
scoped, oldest-first, bounded by limit. These tests pin every documented clause:
  - the status filter returns only the requested status;
  - a `requested` row is aged by requested_at;
  - a `running` row is aged by started_at (claim time), never by its older requested_at - a row
    requested long ago but claimed a minute ago is fresh and must not be reclaimed as a dead runner's;
  - rows written by another project are invisible;
  - ordering is ascending requested_at and the limit bound is respected.
Timestamps are ISO-8601 text, so all cutoffs are plain ISO strings.
*/

pgDescribe("verification request status reads (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_verification_reads",
    projectId: "proj-vr-1",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const AGED = "2026-12-01T00:00:00.000Z";
  const FRESH = "2026-12-14T00:00:00.000Z";
  const CUTOFF = "2026-12-07T00:00:00.000Z";

  /* One row per (project_id, task_id), so every request needs its own task. */
  async function seedRequested(requestId: string, requestedAt: string) {
    const store = h.store();
    const task = await h.createTaskWithSteps();
    const created = await store.createTaskVerificationRequest({
      taskId: task.id,
      requestId,
      profile: "verify:fast",
      command: "pnpm verify:fast",
      scope: "workspace",
      requestedBy: "operator",
      requestedAt,
    });
    expect(created.request?.requestId).toBe(requestId);
    return task.id;
  }

  /** Insert a row directly with an arbitrary lifecycle state (claimed/terminal timestamps the store APIs stamp with `now`). */
  async function seedLifecycleRow(opts: { projectId: string; taskId: string; requestId: string; status: string; requestedAt: string; startedAt: string | null }) {
    await h.adminDb().insert(schema.project.taskVerificationRequests).values({
      ...opts,
      profile: "verify:fast",
      command: "pnpm verify:fast",
      scope: "workspace",
      requestedBy: "operator",
      completedAt: null,
      result: null,
      rejectionReason: null,
    });
  }

  it("filters by status, ages requested rows by requested_at, orders, and bounds", async () => {
    const store = h.store();
    await seedRequested("req-aged-a", "2026-11-30T00:00:00.000Z");
    await seedRequested("req-aged-b", AGED);
    await seedRequested("req-fresh", FRESH);

    const rows = await store.listTaskVerificationRequestsByStatus("requested", CUTOFF, 50);
    const ids = rows.map((r) => r.requestId);
    expect(ids).toContain("req-aged-a");
    expect(ids).toContain("req-aged-b");
    expect(ids).not.toContain("req-fresh");
    // Oldest-first ordering.
    expect(ids.indexOf("req-aged-a")).toBeLessThan(ids.indexOf("req-aged-b"));

    // The limit bound is respected.
    const bounded = await store.listTaskVerificationRequestsByStatus("requested", CUTOFF, 1);
    expect(bounded).toHaveLength(1);
    expect(bounded[0]?.requestId).toBe("req-aged-a");
  });

  it("ages running rows by started_at, never by their older requested_at", async () => {
    const store = h.store();
    // Stale runner: claimed long ago -> reclaimable.
    await seedLifecycleRow({ projectId: "proj-vr-1", taskId: "task-stale-runner", requestId: "req-stale-runner", status: "running", requestedAt: AGED, startedAt: "2026-12-02T00:00:00.000Z" });
    // Fresh claim on an old request: requested_at is aged but started_at is recent -> NOT reclaimable.
    await seedLifecycleRow({ projectId: "proj-vr-1", taskId: "task-fresh-claim", requestId: "req-fresh-claim", status: "running", requestedAt: AGED, startedAt: FRESH });

    const rows = await store.listTaskVerificationRequestsByStatus("running", CUTOFF, 50);
    const ids = rows.map((r) => r.requestId);
    expect(ids).toContain("req-stale-runner");
    expect(ids).not.toContain("req-fresh-claim");

    // Terminal/other statuses never appear in a requested/running candidate read.
    const requestedRows = await store.listTaskVerificationRequestsByStatus("requested", CUTOFF, 50);
    expect(requestedRows.map((r) => r.requestId)).not.toContain("req-stale-runner");
  });

  it("hides rows written by another project", async () => {
    const store = h.store();
    await seedRequested("req-own", AGED);
    await seedLifecycleRow({ projectId: "proj-vr-other", taskId: "task-foreign", requestId: "req-foreign", status: "requested", requestedAt: AGED, startedAt: null });

    const rows = await store.listTaskVerificationRequestsByStatus("requested", CUTOFF, 50);
    const ids = rows.map((r) => r.requestId);
    expect(ids).toContain("req-own");
    expect(ids).not.toContain("req-foreign");
  });
});