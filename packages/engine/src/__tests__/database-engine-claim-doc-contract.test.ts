import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES } from "@fusion/engine";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const read = (relativePath: string) => readFileSync(join(REPO_ROOT, relativePath), "utf8");

describe("database engine claim documentation contract", () => {
  it("names the runtime enforcement authority in both code and architecture", () => {
    const claimSource = read("packages/engine/src/project/database-engine-claim.ts");
    const architecture = read("docs/architecture.md");

    expect(claimSource).toContain("export function evaluateDatabaseEngineClaimRenewal");
    expect(architecture).toContain("claimDatabaseEngineExecution");
    expect(architecture).toContain("evaluateDatabaseEngineClaimRenewal");
  });

  it("carries every closed outcome through the emitter and the run-audit prose", () => {
    const emittingSource = read("packages/cli/src/commands/engine-claim-guard.ts");
    const runAuditDoc = read("docs/run-audit.md");

    for (const outcome of DATABASE_ENGINE_CLAIM_LOSS_OUTCOMES) {
      expect(emittingSource, `${outcome} must be represented by the emitting disposition table`).toContain(outcome);
      expect(runAuditDoc, `${outcome} must be documented`).toContain(outcome);
    }
    expect(runAuditDoc).toContain("engine:database-claim-lost");
  });

  it("keeps the runtime row outside the curated delivery-pipeline catalogue", () => {
    const catalogue = read("packages/engine/src/run-audit/run-audit-catalogue.ts");
    expect(catalogue).not.toContain("engine:database-claim-lost");
  });
});
