// @vitest-environment node
/*
FNXC:BuildIdentity 2026-12-10-20:15:
The build-identity seam is a fleet of fail-closed readers: every "cannot prove" path must resolve to
null, because the footer chip renders null as "unknown" and a thrown error (or a fabricated string)
would be a claim about a process this test never observed. These cases pin the publish/read round trip,
the parse contract, and the per-process cache semantics.
*/
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENGINE_BUILD_INFO_FILENAME,
  parseBuildVersion,
  readBuildVersionFile,
  readEngineBuildInfoFile,
  removeEngineBuildInfoFile,
  resetProcessBuildVersionCache,
  resolveProcessBuildVersion,
  writeEngineBuildInfoFile,
} from "../build-info.js";

describe("build-info", () => {
  let dir: string;
  const originalClientDir = process.env.FUSION_CLIENT_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fusion-build-info-test-"));
    resetProcessBuildVersionCache();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (originalClientDir === undefined) delete process.env.FUSION_CLIENT_DIR;
    else process.env.FUSION_CLIENT_DIR = originalClientDir;
    resetProcessBuildVersionCache();
  });

  it("parseBuildVersion accepts only a non-empty trimmed string", () => {
    expect(parseBuildVersion("abc123-def")).toBe("abc123-def");
    expect(parseBuildVersion("  abc123  ")).toBe("abc123");
    expect(parseBuildVersion("")).toBeNull();
    expect(parseBuildVersion("   ")).toBeNull();
    expect(parseBuildVersion(null)).toBeNull();
    expect(parseBuildVersion(42)).toBeNull();
    expect(parseBuildVersion(undefined)).toBeNull();
  });

  it("readBuildVersionFile reads a version.json stamp and fails closed on everything else", () => {
    const clientDir = join(dir, "client");
    mkdirSync(clientDir, { recursive: true });

    expect(readBuildVersionFile(clientDir)).toBeNull(); // missing file

    writeFileSync(join(clientDir, "version.json"), JSON.stringify({ version: "5a44e77c2f-d6cf27eb" }));
    expect(readBuildVersionFile(clientDir)).toBe("5a44e77c2f-d6cf27eb");

    writeFileSync(join(clientDir, "version.json"), "{not json");
    expect(readBuildVersionFile(clientDir)).toBeNull(); // unparseable

    writeFileSync(join(clientDir, "version.json"), JSON.stringify({ version: "" }));
    expect(readBuildVersionFile(clientDir)).toBeNull(); // empty stamp

    writeFileSync(join(clientDir, "version.json"), JSON.stringify({ other: 1 }));
    expect(readBuildVersionFile(clientDir)).toBeNull(); // wrong shape
  });

  it("resolveProcessBuildVersion prefers FUSION_CLIENT_DIR and caches the answer per process", () => {
    const clientDir = join(dir, "client");
    mkdirSync(clientDir, { recursive: true });
    writeFileSync(join(clientDir, "version.json"), JSON.stringify({ version: "fixture123-abcdef01" }));
    process.env.FUSION_CLIENT_DIR = clientDir;

    const first = resolveProcessBuildVersion();
    expect(first).toBe("fixture123-abcdef01");

    // A redeploy rebuilds the file under a running process; the cached identity must NOT follow it.
    writeFileSync(join(clientDir, "version.json"), JSON.stringify({ version: "rebuilt999-badcafe0" }));
    expect(resolveProcessBuildVersion()).toBe("fixture123-abcdef01");
  });

  it("write/read engine build info round trips and release removes the claim", () => {
    const projectDir = join(dir, "project");
    mkdirSync(projectDir, { recursive: true });

    expect(readEngineBuildInfoFile(projectDir)).toBeNull(); // never published

    const written = writeEngineBuildInfoFile(projectDir, "proj_a");
    expect(written).not.toBeNull();
    expect(written!.projectId).toBe("proj_a");
    expect(written!.pid).toBe(process.pid);
    expect(typeof written!.startedAt).toBe("string");
    expect(existsSync(join(projectDir, ".fusion", ENGINE_BUILD_INFO_FILENAME))).toBe(true);

    const read = readEngineBuildInfoFile(projectDir);
    expect(read).not.toBeNull();
    expect(read!.projectId).toBe("proj_a");
    expect(read!.pid).toBe(process.pid);
    expect(read!.buildVersion).toBe(written!.buildVersion);

    removeEngineBuildInfoFile(projectDir);
    expect(existsSync(join(projectDir, ".fusion", ENGINE_BUILD_INFO_FILENAME))).toBe(false);
    expect(readEngineBuildInfoFile(projectDir)).toBeNull();

    // Removing twice is a no-op, not a throw: release paths must stay idempotent.
    expect(() => removeEngineBuildInfoFile(projectDir)).not.toThrow();
  });

  it("readEngineBuildInfoFile fails closed on a malformed or foreign claim", () => {
    const fusionDir = join(dir, ".fusion");
    mkdirSync(fusionDir, { recursive: true });
    const file = join(fusionDir, ENGINE_BUILD_INFO_FILENAME);

    writeFileSync(file, "not json at all");
    expect(readEngineBuildInfoFile(dir)).toBeNull();

    writeFileSync(file, JSON.stringify({ projectId: "p", startedAt: "x" })); // no numeric pid
    expect(readEngineBuildInfoFile(dir)).toBeNull();

    writeFileSync(file, JSON.stringify({ projectId: "p", pid: 5, startedAt: "2026-12-10T20:00:00.000Z", buildVersion: "" }));
    const parsed = readEngineBuildInfoFile(dir);
    expect(parsed).not.toBeNull();
    expect(parsed!.pid).toBe(5);
    expect(parsed!.buildVersion).toBeNull(); // empty stamp stays unknown, never ""
  });
});