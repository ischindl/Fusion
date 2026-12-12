/*
FNXC:MemoryBackupShape 2026-12-12-04:24 (RUFU-1162):
The failure-stage vocabulary of `memory:long-term-consolidation-failed` is a CLOSED set, and RUFU-1162
widened it by exactly one value: `disk-space`. The intake measured that a disk-full backup failure was
indistinguishable from any other backup failure, so it surfaced as consolidation silently refusing to
run rather than as a named capacity refusal. This test is the closure guard: a future stage cannot be
added to the union without failing here, and the classifier that routes a host-disk cause into the new
stage is proven against every shape the engine can actually observe (typed capacity refusal, ENOSPC,
EDQUOT) plus the negative controls that must stay the generic "backup" stage.

The mapped branch is exercised through the REAL maintenance function with an injected failing backup
seam, not by message matching: the engine classifies through `isDiskSpaceFailure()`, whose typed arm
survives a bundle-boundary `instanceof` miss via the exported refusal token.
*/
import { describe, expect, it } from "vitest";
import { MemoryBackupCapacityRefusalError, MEMORY_BACKUP_REFUSAL_TOKEN } from "@fusion/core";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LONG_TERM_MEMORY_FAILURE_STAGES,
  isDiskSpaceFailure,
  runLongTermMemoryMaintenance,
  snapshotRelPathForTarget,
  type LongTermMemoryAuditEmit,
  type LongTermMemoryFailureStage,
} from "../memory/long-term-consolidation.js";

const tempDirs: string[] = [];
async function cleanup(): Promise<void> {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

async function makeTempProject(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-stage-enum-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  return root;
}

function collectAudit(): { rows: Array<{ event: string; target: string; metadata: Record<string, unknown> }>; emit: LongTermMemoryAuditEmit } {
  const rows: Array<{ event: string; target: string; metadata: Record<string, unknown> }> = [];
  return {
    rows,
    emit: async (event, payload) => {
      rows.push({ event, target: payload.target, metadata: payload.metadata });
    },
  };
}

describe("LONG_TERM_MEMORY_FAILURE_STAGES is a closed, enumerable set", () => {
  it("declares exactly the documented stages including disk-space", () => {
    // The literal list below IS the contract: widening it silently is the regression this guards.
    expect([...LONG_TERM_MEMORY_FAILURE_STAGES]).toEqual([
      "read",
      "too-large",
      "backup",
      "disk-space",
      "backup-scope",
      "concurrent-write",
      "write",
      "verify",
    ]);
    expect(LONG_TERM_MEMORY_FAILURE_STAGES).toContain("disk-space");
  });

  it("keeps every runtime value assignable to the compile-time union (type-level closure)", () => {
    // If the const array grows without the union (or vice versa) this line stops compiling; the
    // runtime equality above catches a value added to only one side.
    const stages: LongTermMemoryFailureStage[] = [...LONG_TERM_MEMORY_FAILURE_STAGES];
    expect(stages.length).toBe(LONG_TERM_MEMORY_FAILURE_STAGES.length);
  });
});

describe("isDiskSpaceFailure classifies host-disk causes only", () => {
  it("accepts the typed capacity refusal (instanceof arm)", () => {
    expect(isDiskSpaceFailure(new MemoryBackupCapacityRefusalError("insufficient-free-space", "test"))).toBe(true);
    expect(isDiskSpaceFailure(new MemoryBackupCapacityRefusalError("retention-over-bytes", "test"))).toBe(true);
  });

  it("accepts a refusal whose class identity was lost across a bundle boundary (token arm)", () => {
    // The engine consumes @fusion/core through its built bundle, so a second copy of the class can
    // exist; the name-plus-token arm must still classify.
    const error = new Error(`Memory backup refused (${MEMORY_BACKUP_REFUSAL_TOKEN}) [insufficient-free-space]: x`);
    error.name = "MemoryBackupCapacityRefusalError";
    expect(isDiskSpaceFailure(error)).toBe(true);
  });

  it("accepts ENOSPC and EDQUOT errno shapes", () => {
    const enospc = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    const edquot = Object.assign(new Error("quota exceeded"), { code: "EDQUOT" });
    expect(isDiskSpaceFailure(enospc)).toBe(true);
    expect(isDiskSpaceFailure(edquot)).toBe(true);
  });

  it("refuses to classify a generic failure as a disk problem", () => {
    // A refusal whose cause is not the disk must NOT be labelled disk-space: that would send the
    // operator to the wrong remedy.
    expect(isDiskSpaceFailure(new Error("targeted memory backup source is not a file"))).toBe(false);
    expect(isDiskSpaceFailure(Object.assign(new Error("disk-ish"), { code: "EIO" }))).toBe(false);
    expect(isDiskSpaceFailure(undefined)).toBe(false);
    // A message that merely MENTIONS the token without the class name is not a refusal.
    expect(isDiskSpaceFailure(new Error(`saw ${MEMORY_BACKUP_REFUSAL_TOKEN} in a log`))).toBe(false);
  });
});

describe("snapshotRelPathForTarget addresses the snapshot layout", () => {
  it("maps project and agent targets to the same relative paths collectSources writes", () => {
    expect(snapshotRelPathForTarget({ scope: "project", path: "/x/.fusion/memory/MEMORY.md" })).toBe("project/MEMORY.md");
    expect(snapshotRelPathForTarget({ scope: "agent", agentId: "agent-7", path: "/x/y" })).toBe(join("agents", "agent-7", "MEMORY.md"));
  });
});

describe("the maintenance pass routes a host-disk backup failure to the disk-space stage", () => {
  async function seedBreachedProject(): Promise<{ root: string; path: string }> {
    const root = await makeTempProject();
    const lines = ["# Project Memory", ""];
    for (let i = 0; i < 6; i++) {
      lines.push(`## Entry ${i}`, `Body ${i} — a durable lesson about ${"padding ".repeat(6)}.`, "");
    }
    const content = lines.join("\n") + "\n";
    const path = join(root, ".fusion", "memory", "MEMORY.md");
    await writeFile(path, content);
    return { root, path };
  }

  it("records stage disk-space when the injected backup seam refuses on capacity", async () => {
    const { root, path } = await seedBreachedProject();
    const before = await readFile(path, "utf8");
    const audit = collectAudit();

    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      createBackup: async () => {
        throw new MemoryBackupCapacityRefusalError("insufficient-free-space", "synthetic refusal for test");
      },
    });

    expect(result.rewritten).toBe(0);
    expect(result.failures).toBe(1);
    const failed = audit.rows.find((row) => row.metadata.stage !== undefined);
    expect(failed?.metadata).toMatchObject({ stage: "disk-space" });
    // The refusal happened BEFORE any rewrite: the bytes are untouched.
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("records stage disk-space when the copy fails on ENOSPC or EDQUOT", async () => {
    for (const code of ["ENOSPC", "EDQUOT"] as const) {
      const { root, path } = await seedBreachedProject();
      const audit = collectAudit();
      const result = await runLongTermMemoryMaintenance({
        rootDir: root,
        budgetBytes: 200,
        audit: audit.emit,
        createBackup: async () => {
          throw Object.assign(new Error(`device report: ${code}`), { code });
        },
      });
      expect(result.rewritten).toBe(0);
      const failed = audit.rows.find((row) => row.metadata.stage !== undefined);
      expect(failed?.metadata).toMatchObject({ stage: "disk-space" });
      await rm(path, { force: true });
      await cleanup();
    }
  });

  it("keeps the generic backup stage for a failure that is not the host disk", async () => {
    const { root } = await seedBreachedProject();
    const audit = collectAudit();
    const result = await runLongTermMemoryMaintenance({
      rootDir: root,
      budgetBytes: 200,
      audit: audit.emit,
      createBackup: async () => {
        throw new Error("No memory sources found for scope 'all'");
      },
    });
    expect(result.rewritten).toBe(0);
    const failed = audit.rows.find((row) => row.metadata.stage !== undefined);
    expect(failed?.metadata).toMatchObject({ stage: "backup" });
  });
});