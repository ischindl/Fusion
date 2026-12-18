/**
 * RUFU-1268 — the durable per-project engine-start failure carrier.
 *
 * `central.project_engine_start_failure` is the store the board process reads when the engine
 * process that attempted a start wrote a failure there. These cases pin the four rules that make
 * the carrier trustworthy:
 *
 *  1. record then read round-trips every field (the row both processes read is the row written);
 *  2. a second failure for the same project upserts ONE row and grows `failure_count`, while
 *     `first_failed_at` keeps anchoring when the streak began;
 *  3. clear removes the record (a successful start or an intentional pause must never read as an
 *     outage later), and deleting the project cascades the record away;
 *  4. a record for an unregistered project id is refused WITHOUT throwing (FK violation is a
 *     swallowed false - the carrier must never become a lifecycle dependency of the failing start).
 *
 * Skipped when PostgreSQL is unreachable (FUSION_PG_TEST_SKIP=1), like the other pg suites.
 */
// @vitest-environment node

import { it, expect, afterEach } from "vitest";
import { createTaskStoreForTest, pgDescribe } from "../../__test-utils__/pg-test-harness.js";
import {
  recordEngineStartFailureRow,
  getEngineStartFailure,
  clearEngineStartFailureRow,
} from "../../async-stores/async-central-core.js";
import { truncateEngineStartFailureMessage, ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH } from "../../central/engine-start-failure.js";
import * as schema from "../../postgres/schema/index.js";
import { centralTableNames } from "../../postgres/schema/central.js";

type BaseHarness = Awaited<ReturnType<typeof createTaskStoreForTest>>;

let base: BaseHarness | null = null;

async function setup(): Promise<BaseHarness> {
  if (base) return base;
  base = await createTaskStoreForTest({ prefix: "fusion_start_failure_test" });
  // The carrier's FK targets central.projects; seed the fixture projects explicitly because the
  // harness store does not register central project rows.
  const now = new Date().toISOString();
  for (const id of ["proj_sf_a", "proj_sf_b"]) {
    await base.adminDb
      .insert(schema.central.projects)
      .values({ id, name: id, path: `/tmp/${id}`, createdAt: now, updatedAt: now })
      .onConflictDoNothing();
  }
  return base;
}

afterEach(async () => {
  if (!base) return;
  await base.adminSql`DELETE FROM central.project_engine_start_failure`.catch(() => {});
});

async function teardown(): Promise<void> {
  const current = base;
  base = null;
  await current?.teardown().catch(() => {});
}

pgDescribe("central.project_engine_start_failure (RUFU-1268)", () => {
  afterEach(async () => {
    await teardown();
  });

  it("is registered in the central schema and listed for harness truncation", async () => {
    const harness = await setup();
    expect(centralTableNames).toContain("project_engine_start_failure");

    const schemas = (await harness.adminSql`
      SELECT schemaname FROM pg_tables WHERE tablename = 'project_engine_start_failure'
    `) as unknown as Array<{ schemaname: string }>;
    expect(schemas.map((row) => row.schemaname)).toEqual(["central"]);
  });

  it("round-trips a recorded failure through every field", async () => {
    const harness = await setup();
    const landed = await recordEngineStartFailureRow(harness.layer.db, "proj_sf_a", {
      stage: "runtime-start",
      message: "Engine start did not settle within its deadline",
      timedOut: true,
      failureCount: 1,
      host: "test-host",
      pid: 4242,
    });
    expect(landed).toBe(true);

    const record = await getEngineStartFailure(harness.layer.db, "proj_sf_a");
    expect(record).not.toBeNull();
    expect(record!.projectId).toBe("proj_sf_a");
    expect(record!.stage).toBe("runtime-start");
    expect(record!.message).toBe("Engine start did not settle within its deadline");
    expect(record!.timedOut).toBe(true);
    expect(record!.failureCount).toBe(1);
    expect(record!.host).toBe("test-host");
    expect(record!.pid).toBe(4242);
    expect(Date.parse(record!.at)).not.toBeNaN();
    expect(Date.parse(record!.firstFailedAt)).not.toBeNaN();
    expect(Date.parse(record!.updatedAt)).not.toBeNaN();
  });

  it("upserts one row per project and grows the failure count while firstFailedAt anchors the streak", async () => {
    const harness = await setup();
    await recordEngineStartFailureRow(harness.layer.db, "proj_sf_a", {
      stage: "registry-read",
      message: "first",
      timedOut: false,
      failureCount: 1,
    });
    const first = await getEngineStartFailure(harness.layer.db, "proj_sf_a");
    expect(first!.failureCount).toBe(1);

    await recordEngineStartFailureRow(harness.layer.db, "proj_sf_a", {
      stage: "runtime-start",
      message: "second",
      timedOut: false,
      failureCount: 2,
    });
    const second = await getEngineStartFailure(harness.layer.db, "proj_sf_a");
    expect(second!.failureCount).toBe(2);
    expect(second!.stage).toBe("runtime-start");
    expect(second!.message).toBe("second");
    // One row per project: firstFailedAt never moves while the streak continues.
    expect(second!.firstFailedAt).toBe(first!.firstFailedAt);

    const rows = (await harness.adminSql`
      SELECT count(*)::int AS n FROM central.project_engine_start_failure WHERE project_id = 'proj_sf_a'
    `) as unknown as Array<{ n: number }>;
    expect(rows[0]!.n).toBe(1);
  });

  it("clear removes the record and deleting the project cascades it away", async () => {
    const harness = await setup();
    await recordEngineStartFailureRow(harness.layer.db, "proj_sf_b", {
      stage: "started-hook",
      message: "hook failed",
      timedOut: false,
      failureCount: 1,
    });
    expect(await getEngineStartFailure(harness.layer.db, "proj_sf_b")).not.toBeNull();

    expect(await clearEngineStartFailureRow(harness.layer.db, "proj_sf_b")).toBe(true);
    expect(await getEngineStartFailure(harness.layer.db, "proj_sf_b")).toBeNull();
    // A second clear is a no-op, not an error.
    expect(await clearEngineStartFailureRow(harness.layer.db, "proj_sf_b")).toBe(false);

    // Re-record, then prove project deletion removes the record for free (FK ON DELETE CASCADE).
    await recordEngineStartFailureRow(harness.layer.db, "proj_sf_b", {
      stage: "started-hook",
      message: "hook failed again",
      timedOut: false,
      failureCount: 1,
    });
    await harness.adminSql`DELETE FROM central.projects WHERE id = 'proj_sf_b'`;
    expect(await getEngineStartFailure(harness.layer.db, "proj_sf_b")).toBeNull();

    // Re-seed for the FK-refusal case below (the delete removed the fixture row).
    await harness.adminDb
      .insert(schema.central.projects)
      .values({ id: "proj_sf_b", name: "proj_sf_b", path: "/tmp/proj_sf_b", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      .onConflictDoNothing();
  });

  it("refuses a record for an unregistered project id without throwing", async () => {
    const harness = await setup();
    const landed = await recordEngineStartFailureRow(harness.layer.db, "proj_missing_fk", {
      stage: "registry-read",
      message: "no registry row",
      timedOut: false,
      failureCount: 1,
    });
    expect(landed).toBe(false);
    // Absence of evidence is never a claim: reading the refused id answers null, not a record.
    expect(await getEngineStartFailure(harness.layer.db, "proj_missing_fk")).toBeNull();
  });

  it("bounds the stored message at the code-owned limit", async () => {
    const harness = await setup();
    const long = "x".repeat(ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH * 2);
    expect(truncateEngineStartFailureMessage(long)).toHaveLength(ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH);
    await recordEngineStartFailureRow(harness.layer.db, "proj_sf_a", {
      stage: "working-directory",
      message: long,
      timedOut: false,
      failureCount: 1,
    });
    const record = await getEngineStartFailure(harness.layer.db, "proj_sf_a");
    expect(record!.message).toHaveLength(ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH);
  });
});