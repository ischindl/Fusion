/**
 * FNXC:StaleRootBootGuard 2026-12-17-14:30:
 * PostgreSQL wiring proof for the RUFU-590 boot guard: the factory-level refusal fires BEFORE any
 * identity resolution, so booting over a relocated root neither binds a partition nor materializes
 * the path-derived `local-<sha256(root)>` fallback — the exact second-board shape the card measured
 * (137 live cards in a fallback partition while the dashboard read the frozen real one).
 *
 * The symptom assertion is executed, not skipped: after the refused boot, the tasks table is
 * queried for the fallback partition id and must hold zero rows; the registered project's own
 * partition is untouched.
 *
 * Skipped when PostgreSQL is unreachable (FUSION_PG_TEST_SKIP=1) so the merge gate stays green
 * without a running server.
 */
import { describe, expect, it, afterEach } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTaskStoreForBackend, WorkspaceRootRelocatedError } from "../../index.js";
import { pgDescribe, createTaskStoreForTest, type PgTestHarness } from "../../__test-utils__/pg-test-harness.js";

const PROJECT_ID = "proj_0a1b2c3d4e5f6071";

function fallbackIdFor(rootDir: string): string {
  return `local-${createHash("sha256").update(resolve(rootDir)).digest("hex").slice(0, 24)}`;
}

interface Fixture {
  harness: PgTestHarness;
  authoritativeRoot: string;
  staleRoot: string;
  dirs: string[];
}

async function makeFixture(): Promise<Fixture> {
  const harness = await createTaskStoreForTest({ prefix: "sr-guard", projectId: PROJECT_ID });
  const dirs: string[] = [];

  const authoritativeRoot = mkdtempSync(join(tmpdir(), "sr-auth-"));
  const staleRoot = mkdtempSync(join(tmpdir(), "sr-stale-"));
  dirs.push(authoritativeRoot, staleRoot);

  // The registry says the project lives at the authoritative root; the stale root is a leftover
  // copy/terminal location carrying the same identity marker.
  const now = new Date().toISOString();
  await harness.adminSql`
    INSERT INTO central.projects (id, name, path, status, created_at, updated_at)
    VALUES (${PROJECT_ID}, ${"sr-guard"}, ${authoritativeRoot}, ${"active"}, ${now}, ${now})
  `;

  mkdirSync(join(staleRoot, ".fusion"), { recursive: true });
  writeFileSync(
    join(staleRoot, ".fusion", "project.json"),
    JSON.stringify({ id: PROJECT_ID, createdAt: now }),
  );

  return { harness, authoritativeRoot, staleRoot, dirs };
}

pgDescribe("stale-root boot guard (PostgreSQL wiring)", () => {
  let fixture: Fixture | null = null;

  afterEach(async () => {
    if (fixture) {
      for (const dir of fixture.dirs) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          /* best-effort */
        }
      }
      await fixture.harness.teardown();
      fixture = null;
    }
  });

  it("refuses a boot over a relocated root and materializes NO fallback partition", async () => {
    fixture = await makeFixture();

    await expect(
      createTaskStoreForBackend({
        rootDir: fixture.staleRoot,
        env: { DATABASE_URL: fixture.harness.testUrl },
        poolMax: 2,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceRootRelocatedError);
      const refusal = error as WorkspaceRootRelocatedError;
      expect(refusal.rootDir).toBe(fixture.staleRoot);
      expect(refusal.markerProjectId).toBe(PROJECT_ID);
      expect(refusal.authoritativePath).toBe(fixture.authoritativeRoot);
      expect(refusal.reason).toBe("relocated");
      // The message names the authoritative root for the operator.
      expect(refusal.message).toContain(fixture.authoritativeRoot);
      return true;
    });

    // The symptom assertion: the fallback partition the stale boot would have minted holds no rows.
    const fallbackId = fallbackIdFor(fixture.staleRoot);
    const rows = await fixture.harness.adminSql`
      SELECT count(*)::int AS count FROM project.tasks WHERE project_id = ${fallbackId}
    `;
    expect(Number(rows[0]?.count)).toBe(0);

    // And the registered project's own partition is untouched by the refused boot.
    const registered = await fixture.harness.adminSql`
      SELECT path FROM central.projects WHERE id = ${PROJECT_ID}
    `;
    expect(registered[0]?.path).toBe(fixture.authoritativeRoot);

    await fixture.harness.teardown();
    for (const dir of fixture.dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
    fixture = null;
  });

  it("control: a root WITHOUT the marker keeps today's unbound behavior (no refusal)", async () => {
    fixture = await makeFixture();

    // A plain directory with no identity marker at all: the guard never fires, so the factory
    // proceeds with the legacy resolution. The boot is torn down immediately — the assertion is
    // only that no WorkspaceRootRelocatedError was raised.
    const plainRoot = mkdtempSync(join(tmpdir(), "sr-plain-"));
    fixture.dirs.push(plainRoot);

    const result = await createTaskStoreForBackend({
      rootDir: plainRoot,
      env: { DATABASE_URL: fixture.harness.testUrl },
      poolMax: 2,
    });
    expect(result).not.toBeNull();
    await result!.shutdown();
  });

  it("control: a root whose marker MATCHES its registered path boots past the guard", async () => {
    fixture = await makeFixture();

    // Give the authoritative root the same marker the stale root carries: the guard passes and
    // the boot proceeds normally.
    mkdirSync(join(fixture.authoritativeRoot, ".fusion"), { recursive: true });
    writeFileSync(
      join(fixture.authoritativeRoot, ".fusion", "project.json"),
      JSON.stringify({ id: PROJECT_ID, createdAt: new Date().toISOString() }),
    );

    const result = await createTaskStoreForBackend({
      rootDir: fixture.authoritativeRoot,
      env: { DATABASE_URL: fixture.harness.testUrl },
      poolMax: 2,
    });
    expect(result).not.toBeNull();
    await result!.shutdown();
  });

  it("control: a marker whose project is assigned to a REMOTE node still boots (mesh path-mapping case)", async () => {
    fixture = await makeFixture();

    /*
    FNXC:StaleRootBootGuardNodeScope 2026-12-17-14:55 (RUFU-590):
    The registry row carries a node_id that is not this process's local identity: the board's
    authoritative path lives on another node, so the local boot over the marker is not a
    duplication and the guard must pass. This is the spec's "marker whose registered path is on
    another node still boots" case, asserted at the factory seam.
    */
    await fixture.harness.adminSql`
      UPDATE central.projects SET node_id = ${"node-remote-sr"} WHERE id = ${PROJECT_ID}
    `;

    const result = await createTaskStoreForBackend({
      rootDir: fixture.staleRoot,
      env: { DATABASE_URL: fixture.harness.testUrl },
      poolMax: 2,
    });
    expect(result).not.toBeNull();
    await result!.shutdown();
  });

  it("control: a registry pointing at a VANISHED registered path still boots (no competing board)", async () => {
    fixture = await makeFixture();

    // The registered path no longer exists on disk: the registry names no competing board, so
    // refusing here would lock the operator out of the only surviving candidate.
    const gonePath = join(tmpdir(), `sr-gone-${Date.now()}`);
    await fixture.harness.adminSql`
      UPDATE central.projects SET path = ${gonePath} WHERE id = ${PROJECT_ID}
    `;

    const result = await createTaskStoreForBackend({
      rootDir: fixture.staleRoot,
      env: { DATABASE_URL: fixture.harness.testUrl },
      poolMax: 2,
    });
    expect(result).not.toBeNull();
    await result!.shutdown();
  });

  it("control: an explicit projectId override keeps today's behavior (guard skipped)", async () => {
    fixture = await makeFixture();

    // The same relocated shape as the first case, but the caller names the partition on purpose:
    // the explicit override binds the named id and the guard does not fire.
    const result = await createTaskStoreForBackend({
      rootDir: fixture.staleRoot,
      projectId: PROJECT_ID,
      env: { DATABASE_URL: fixture.harness.testUrl },
      poolMax: 2,
    });
    expect(result).not.toBeNull();
    await result!.shutdown();
  });
});
