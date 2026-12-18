/**
 * FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
 * Unit coverage for the ONE classifier the planning lane's "did not update" verdict is computed from.
 * Each closed state is asserted directly: changed, unchanged, whitespace-only (NOT a change),
 * absent-at-baseline-then-written, and read-failure (unreadable, never changed).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classifyPlanArtifactChange } from "../healing/plan-artifact-change-evidence.js";

describe("classifyPlanArtifactChange (RUFU-533)", () => {
  let root: string;
  let promptPath: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-plan-artifact-evidence-"));
    promptPath = join(root, ".fusion", "tasks", "RUFU-533U", "PROMPT.md");
    await mkdir(join(root, ".fusion", "tasks", "RUFU-533U"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const BASELINE = "# Plan\n\n## What This Delivers\n\nShip the bound.\n";

  it("answers changed when the artifact carries different bytes than the baseline", async () => {
    await writeFile(promptPath, "# Plan\n\n## What This Delivers\n\nShip the wire.\n", "utf-8");
    const evidence = await classifyPlanArtifactChange({ promptPath, baseline: BASELINE, startedAtIso: "2026-12-18T00:00:00.000Z" });
    expect(evidence.verdict).toBe("changed");
    expect(evidence.content).toContain("Ship the wire.");
    expect(evidence.startedAtIso).toBe("2026-12-18T00:00:00.000Z");
  });

  it("answers unchanged for byte-identical content", async () => {
    await writeFile(promptPath, BASELINE, "utf-8");
    const evidence = await classifyPlanArtifactChange({ promptPath, baseline: BASELINE });
    expect(evidence.verdict).toBe("unchanged");
    expect(evidence.content).toBe(BASELINE);
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533, operator data states):
  Whitespace/CRLF-only differences must NOT count as a change — computeSpecFingerprint normalizes
  trailing newline runs and CRLF, so the planner leaving the document alone semantically keeps the
  honest "unchanged" verdict.
  */
  it("answers unchanged for trailing-newline and CRLF-only differences", async () => {
    await writeFile(promptPath, BASELINE.replace(/\n$/, "\n\n\n"), "utf-8");
    expect((await classifyPlanArtifactChange({ promptPath, baseline: BASELINE })).verdict).toBe("unchanged");

    await writeFile(promptPath, BASELINE.replace(/\n/g, "\r\n"), "utf-8");
    expect((await classifyPlanArtifactChange({ promptPath, baseline: BASELINE })).verdict).toBe("unchanged");
  });

  it("answers changed when the baseline was absent and content is present at disposition", async () => {
    await writeFile(promptPath, BASELINE, "utf-8");
    const evidence = await classifyPlanArtifactChange({ promptPath, baseline: undefined });
    expect(evidence.verdict).toBe("changed");
    expect(evidence.content).toBe(BASELINE);
  });

  /*
  FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
  The inverse-defect pin: a failed read answers `unreadable` and NEVER `changed`. The old
  `planningAttempt.baseline !== written` pair read an absent baseline against a failed read's `""`
  as a change; this classifier must not reproduce that inversion.
  */
  it("answers unreadable when the artifact cannot be read, never changed", async () => {
    const evidence = await classifyPlanArtifactChange({
      promptPath: join(root, "missing", "PROMPT.md"),
      baseline: BASELINE,
    });
    expect(evidence.verdict).toBe("unreadable");
    expect(evidence.content).toBeNull();
  });

  it("answers unreadable against an absent baseline too — absence proves nothing", async () => {
    const evidence = await classifyPlanArtifactChange({
      promptPath: join(root, "missing", "PROMPT.md"),
      baseline: undefined,
    });
    expect(evidence.verdict).toBe("unreadable");
    expect(evidence.content).toBeNull();
  });
});