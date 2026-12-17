/**
 * FNXC:StaleRootBootGuard 2026-12-17-14:35:
 * Unit coverage for the RUFU-590 stale-root classifier and the boot-leg assertion. The PG wiring
 * proof (factory refusal + zero fallback-partition rows) lives in
 * __tests__/postgres/stale-root-guard.pg.test.ts; this file pins the pure decision and the
 * fail-open read discipline without a database.
 *
 * FNXC:StaleRootBootGuardNodeScope 2026-12-17-15:15 (RUFU-590):
 * The classifier takes ONE object input since the spec's four-condition conjunction landed
 * (registered row with node_id, resolved local node id, registered-path existence). The fake
 * registry rows therefore carry `node_id` beside `path`, and the refusal cases register a path
 * that EXISTS on disk — a registry pointing at a vanished directory is a pass-through verdict
 * (`registered-path-gone`), not a refusal, because it names no competing board.
 */
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WorkspaceRootRelocatedError,
  classifyProjectRootRelocation,
  lookupRegisteredProjectPathById,
  assertProjectRootNotRelocated,
} from "../central/stale-root-guard.js";

const PROJECT_ID = "proj_0a1b2c3d4e5f6071";
const IDENTITY = { id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" };

/** A fake MigrationDb: `execute` answers with the rows the guard's SELECTs would see. */
function fakeDb(rows: Array<{ path: string; node_id?: string | null }> | null): { execute: () => Promise<unknown[]> } {
  return {
    async execute() {
      if (rows === null) throw new Error("registry unreachable");
      return rows;
    },
  };
}

describe("classifyProjectRootRelocation", () => {
  const base = {
    identity: IDENTITY,
    registered: { path: "/root", nodeId: null },
    localNodeId: "node-local",
    registeredPathExists: true,
    rootDir: "/root",
  };

  it("no-marker: a root without an identity marker never refuses", () => {
    expect(classifyProjectRootRelocation({ ...base, identity: null })).toBe("no-marker");
  });

  it("ok: the marker's project registered at exactly this root", () => {
    expect(classifyProjectRootRelocation(base)).toBe("ok");
  });

  it("ok: spelling variants of the SAME directory are not a false refusal", () => {
    expect(classifyProjectRootRelocation({ ...base, rootDir: "/root/" })).toBe("ok");
    expect(classifyProjectRootRelocation({ ...base, rootDir: "/other/../root" })).toBe("ok");
  });

  it("relocated: registered locally at a different, existing path", () => {
    expect(classifyProjectRootRelocation({ ...base, rootDir: "/new-root" })).toBe("relocated");
  });

  it("unregistered-marker: the marker's project is gone from the registry", () => {
    expect(classifyProjectRootRelocation({ ...base, registered: undefined })).toBe("unregistered-marker");
  });

  it("remote-node: a project assigned to another node passes (mesh path-mapping case)", () => {
    expect(
      classifyProjectRootRelocation({ ...base, registered: { path: "/root", nodeId: "node-remote" }, rootDir: "/elsewhere" }),
    ).toBe("remote-node");
  });

  it("an unresolved local identity fails open for any node assignment", () => {
    expect(
      classifyProjectRootRelocation({ ...base, registered: { path: "/root", nodeId: "node-x" }, localNodeId: undefined }),
    ).toBe("remote-node");
    expect(classifyProjectRootRelocation({ ...base, localNodeId: undefined })).toBe("ok");
  });

  it("registered-path-gone: a registry pointing at a vanished directory passes (no competing board)", () => {
    expect(
      classifyProjectRootRelocation({ ...base, registeredPathExists: false, rootDir: "/stale-copy" }),
    ).toBe("registered-path-gone");
  });
});

describe("assertProjectRootNotRelocated (unit, fake registry)", () => {
  it("throws WorkspaceRootRelocatedError naming the authoritative root", async () => {
    const root = mkdtempSync(join(tmpdir(), "sr-unit-"));
    const authoritative = mkdtempSync(join(tmpdir(), "sr-unit-auth-"));
    mkdirSync(join(root, ".fusion"), { recursive: true });
    writeFileSync(join(root, ".fusion", "project.json"), JSON.stringify(IDENTITY));
    try {
      await expect(
        // The authoritative path EXISTS (the refusal premise) and carries no node assignment.
        assertProjectRootNotRelocated(fakeDb([{ path: authoritative, node_id: null }]) as never, root),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(WorkspaceRootRelocatedError);
        const refusal = error as WorkspaceRootRelocatedError;
        expect(refusal.reason).toBe("relocated");
        expect(refusal.authoritativePath).toBe(authoritative);
        expect(refusal.message).toContain(authoritative);
        return true;
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(authoritative, { recursive: true, force: true });
    }
  });

  it("passes silently when the marker matches the registered path", async () => {
    const root = mkdtempSync(join(tmpdir(), "sr-unit-"));
    mkdirSync(join(root, ".fusion"), { recursive: true });
    writeFileSync(join(root, ".fusion", "project.json"), JSON.stringify(IDENTITY));
    try {
      await expect(
        assertProjectRootNotRelocated(fakeDb([{ path: root, node_id: null }]) as never, root),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes silently for a root without a marker (legacy unbound behavior)", async () => {
    const root = mkdtempSync(join(tmpdir(), "sr-unit-"));
    try {
      await expect(
        assertProjectRootNotRelocated(fakeDb([{ path: "/authoritative", node_id: null }]) as never, root),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes silently for an UNREGISTERED marker: no registered board exists to duplicate", async () => {
    const root = mkdtempSync(join(tmpdir(), "sr-unit-"));
    mkdirSync(join(root, ".fusion"), { recursive: true });
    writeFileSync(join(root, ".fusion", "project.json"), JSON.stringify(IDENTITY));
    try {
      await expect(
        assertProjectRootNotRelocated(fakeDb([]) as never, root),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("FAILS OPEN on a registry read error: a broken read never refuses every boot", async () => {
    const root = mkdtempSync(join(tmpdir(), "sr-unit-"));
    mkdirSync(join(root, ".fusion"), { recursive: true });
    writeFileSync(join(root, ".fusion", "project.json"), JSON.stringify(IDENTITY));
    try {
      await expect(
        assertProjectRootNotRelocated(fakeDb(null) as never, root),
      ).resolves.toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lookupRegisteredProjectPathById reports readFailed distinctly from an empty answer", async () => {
    const empty = await lookupRegisteredProjectPathById(fakeDb([]) as never, PROJECT_ID);
    expect(empty).toEqual({ path: undefined });
    const found = await lookupRegisteredProjectPathById(fakeDb([{ path: "/x", node_id: null }]) as never, PROJECT_ID);
    expect(found).toEqual({ path: "/x" });
    const failed = await lookupRegisteredProjectPathById(fakeDb(null) as never, PROJECT_ID);
    expect(failed).toEqual({ readFailed: true });
  });
});