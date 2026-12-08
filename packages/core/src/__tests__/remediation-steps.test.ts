import { describe, expect, it } from "vitest";
import {
  formatRemediationStepName,
  hasOpenEquivalentRemediationStep,
  hasPendingReviewRemediationWork,
  hasScheduledReviewRemediationWork,
  remediationWaveCount,
  type Task,
  type TaskStep,
} from "../index.js";
import { MAX_REMEDIATION_HEADLINE_CHARS, remediationMarkerCount } from "../tasks/remediation-composition.js";
import { appendRemediationStepsImpl } from "../task-store/remediation-step-ops.js";

const remediation = (detail: string, status: TaskStep["status"] = "pending", wave = 1): TaskStep => ({
  name: formatRemediationStepName({ detail }),
  status,
  remediation: { wave, gate: "Code Review", gateStepId: "code-review", filePath: "src/example.ts", detail },
});

function fakeStore(steps: TaskStep[]) {
  const task = { id: "FN-175", steps } as Task;
  return {
    task,
    store: {
      async updateTaskAtomic(_id: string, update: (current: Task) => { steps?: TaskStep[] } | null) {
        const patch = await update(task);
        if (patch?.steps) task.steps = patch.steps;
        return task;
      },
    },
  };
}

describe("review remediation steps", () => {
  it("appends without rewriting the existing prefix", async () => {
    const prefix = [{ name: "Implementation", status: "done" as const, dependsOn: [] }];
    const { store, task } = fakeStore(prefix);
    const result = await appendRemediationStepsImpl(store as never, task.id, [remediation("missing undefined case")]);
    expect(task.steps.slice(0, prefix.length)).toEqual(prefix);
    expect(result).toMatchObject({ appendedCount: 1, wave: 1, insertionIndex: 1, verificationStepIndex: 2 });
    expect(result.appended).toHaveLength(1);
    expect(task.steps.at(-1)).toEqual({ name: "Testing & Verification", status: "pending" });
  });

  it("keeps completed verification history and reports only the appended fix", async () => {
    const originalVerification = { name: "Testing & Verification", status: "done" as const };
    const { store, task } = fakeStore([
      { name: "Implement", status: "done" },
      originalVerification,
    ]);
    const result = await appendRemediationStepsImpl(store as never, task.id, [remediation("missing undefined case")]);

    expect(task.steps.map((entry) => [entry.name, entry.status])).toEqual([
      ["Implement", "done"],
      ["Testing & Verification", "done"],
      ["Fix: missing undefined case", "pending"],
      ["Testing & Verification", "pending"],
    ]);
    expect(task.steps[1]).toBe(originalVerification);
    expect(result).toMatchObject({
      appendedCount: 1,
      insertionIndex: 2,
      verificationStepIndex: 3,
    });
    expect(result.appended.map((entry) => entry.name)).toEqual(["Fix: missing undefined case"]);
  });

  it("deduplicates only open equivalent remediation", async () => {
    const { store, task } = fakeStore([remediation("missing undefined case")]);
    expect((await appendRemediationStepsImpl(store as never, task.id, [remediation("missing undefined case")])).appendedCount).toBe(0);
    task.steps[0]!.status = "done";
    expect((await appendRemediationStepsImpl(store as never, task.id, [remediation("missing undefined case")])).appendedCount).toBe(1);
  });

  it("counts durable waves and formats collision-free names", () => {
    expect(remediationWaveCount([])).toBe(0);
    expect(remediationWaveCount([remediation("one", "done", 1), remediation("three", "pending", 3)])).toBe(3);
    for (const detail of ["inverted condition", "undefined case", "resolver error"]) {
      const name = formatRemediationStepName({ detail });
      expect(name).toMatch(/^Fix: /);
      expect(name).not.toMatch(/(^|[^a-z])(testing|verification|documentation|delivery)([^a-z]|$)/i);
      expect(name).not.toMatch(/test|verif|qa|review/i);
    }
  });

  it("prefers finding titles while retaining legacy name fallbacks", () => {
    expect(formatRemediationStepName({ title: "Short headline", detail: "Long reviewer explanation", name: "Legacy label" }))
      .toBe("Fix: Short headline");
    expect(formatRemediationStepName({ title: " \n\t ", detail: "Long reviewer explanation" }))
      .toBe("Fix: Long reviewer explanation");
    expect(formatRemediationStepName({ name: "Legacy label" })).toBe("Fix: Legacy label");
    expect(formatRemediationStepName({})).toBe("Fix: review finding");

    const multiLine = formatRemediationStepName({ title: "Short\n  headline\tfor operators" });
    expect(multiLine).toBe("Fix: Short headline for operators");
    expect(multiLine).not.toContain("\n");
  });

  /*
  FNXC:RemediationGrowth 2026-11-23-03:30 (RUFU-865 Step 2):
  The reported chain grew one `Fix:` per round because the formatter prefixed whatever text arrived, and an
  echo of the previous wave's name therefore doubled the marker. These cases pin the replacement contract:
  strip then prefix, bound the headline, and leave remediation.detail (the dedup and instruction surface)
  carrying the full text.
  */
  it("strips an echoed marker so the name carries exactly one", () => {
    const echoed = formatRemediationStepName({ title: "Fix: Fix: inverted condition" });
    expect(echoed).toBe("Fix: inverted condition");
    expect(remediationMarkerCount(echoed)).toBe(1);

    const composedEcho = formatRemediationStepName({ title: "Fix #7 of STAS-356: resolver error" });
    expect(composedEcho).toBe("Fix: resolver error");
    expect(remediationMarkerCount(composedEcho)).toBe(1);

    /* Step 5 consumer seam: the formatter's OWN output is a legal input, so a re-format cannot nest. */
    expect(formatRemediationStepName({ title: composedEcho })).toBe(composedEcho);
    /* A generated-fix CARD title reaches this seam verbatim (a remediation step is named from the card). */
    expect(formatRemediationStepName({ title: "Fix #8 of STAS-356: Folder-share agent MCP access" }))
      .toBe("Fix: Folder-share agent MCP access");
  });

  it("bounds a long headline while keeping remediation.detail whole", () => {
    const long = "resolver error in mounted workspace ".repeat(40).trim();
    const name = formatRemediationStepName({ detail: long });
    expect(name.length).toBeLessThanOrEqual(`Fix: `.length + MAX_REMEDIATION_HEADLINE_CHARS);
    expect(remediationMarkerCount(name)).toBe(1);

    /* Dedup and executor instructions read remediation.detail, so bounding the name must not touch it. */
    const step = { name, status: "pending" as const, remediation: { wave: 1, gate: "Code Review", gateStepId: "code-review", detail: long } };
    expect(step.remediation.detail).toBe(long);
    expect(hasOpenEquivalentRemediationStep([step], { remediation: { wave: 2, gate: "Code Review", gateStepId: "code-review", detail: long } })).toBe(true);
  });

  it("falls back to a marker-only name when the text was nothing but markers", () => {
    expect(formatRemediationStepName({ detail: "Fix: Fix: " })).toBe("Fix: review finding");
  });

  it("keeps one marker per name across two review waves on one card", () => {
    const waveOne = formatRemediationStepName({ title: "stale cache after mount", detail: "Long reviewer explanation of wave one." });
    /* Wave two receives wave one's published name back, which is how the echo used to arrive. */
    const echoOnly = formatRemediationStepName({ title: waveOne, detail: "Long reviewer explanation of wave two." });
    const echoPlusNewWork = formatRemediationStepName({ title: `${waveOne} and refresh the assertion` });

    /* The shipped contract: an echo is reduced, never nested, at any wave. */
    expect(waveOne).toBe("Fix: stale cache after mount");
    expect(echoOnly).toBe("Fix: stale cache after mount");
    expect(echoPlusNewWork).toBe("Fix: stale cache after mount and refresh the assertion");
    for (const name of [waveOne, echoOnly, echoPlusNewWork]) {
      expect(remediationMarkerCount(name)).toBe(1);
      expect(name).not.toContain("Fix: Fix:");
      expect(name.length).toBeLessThanOrEqual("Fix: ".length + MAX_REMEDIATION_HEADLINE_CHARS);
    }

    /*
    Counter-proof that this test is not vacuous: the old formatter prefixed whatever arrived, so feeding it
    the previous wave's published name produced a nested marker. Assert that shape is what was removed.
    */
    const legacyWaveTwo = `Fix: ${waveOne}`;
    expect(remediationMarkerCount(legacyWaveTwo)).toBe(2);
    expect(legacyWaveTwo).toContain("Fix: Fix:");
    expect(echoOnly).not.toBe(legacyWaveTwo);

    /* A wave with its own distinct finding gets its own name, not its predecessor's. */
    const distinctWaveTwo = formatRemediationStepName({ title: "unhandled gitlink in workspace acquisition" });
    expect(distinctWaveTwo).not.toBe(waveOne);
    expect(distinctWaveTwo.startsWith(waveOne)).toBe(false);
  });

  it("recognizes open equivalence structurally", () => {
    const existing = remediation("missing undefined case");
    expect(hasOpenEquivalentRemediationStep([existing], remediation("missing undefined case"))).toBe(true);
    existing.status = "done";
    expect(hasOpenEquivalentRemediationStep([existing], remediation("missing undefined case"))).toBe(false);
  });

  it("recognizes the workflow-selected pending remediation model without weakening named remediation", () => {
    const pendingFix = remediation("missing undefined case");
    const pendingPlain: TaskStep = { name: "Documentation & Delivery", status: "pending" };
    const doneFix = remediation("previous wave", "done");

    expect(hasPendingReviewRemediationWork({ steps: [pendingFix] }, { stepReopenPolicy: "none" })).toBe(true);
    expect(hasPendingReviewRemediationWork({ steps: [pendingFix] }, { stepReopenPolicy: "reopen-trailing" })).toBe(true);
    expect(hasPendingReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "reopen-trailing" })).toBe(true);
    expect(hasPendingReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "none" })).toBe(false);
    expect(hasPendingReviewRemediationWork({ steps: [] }, { stepReopenPolicy: "none" })).toBe(false);
    expect(hasPendingReviewRemediationWork({ steps: [] }, { stepReopenPolicy: "reopen-trailing" })).toBe(false);
    expect(hasPendingReviewRemediationWork({ steps: [doneFix] }, { stepReopenPolicy: "none" })).toBe(false);
    expect(hasPendingReviewRemediationWork({ steps: [doneFix] }, { stepReopenPolicy: "reopen-trailing" })).toBe(false);
  });

  /*
  FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
  The polarity pair this predicate exists for. `reopen-trailing` plus an ordinary pending occurrence
  is the RUFU-290 shape: the broad sibling says "remediation exists" and the sole producer is never
  called; this one refuses unless a round for the failing gate was provably published. The
  structural case must answer true WITHOUT the provenance flag, because a named `Fix:` step is its
  own evidence and the episode marker is only written by the trailing-replay lane.
  */
  it("counts an ordinary pending occurrence toward remediation only when a round was provably published", () => {
    const pendingFix = remediation("missing undefined case");
    const pendingPlain: TaskStep = { name: "Documentation & Delivery", status: "pending" };
    const doneFix = remediation("previous wave", "done");

    // Structural provenance answers outright, under either policy and either provenance flag.
    expect(hasScheduledReviewRemediationWork({ steps: [pendingFix] }, { stepReopenPolicy: "none", remediationRoundProven: false })).toBe(true);
    expect(hasScheduledReviewRemediationWork({ steps: [pendingFix] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: false })).toBe(true);

    // The RUFU-290 shape: an ordinary pending step and no published round.
    expect(hasScheduledReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: false })).toBe(false);
    // The legitimate trailing-replay round: the same step, now with durable episode provenance.
    expect(hasScheduledReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: true })).toBe(true);

    // A `none` policy never reaches the trailing clause, proven or not.
    expect(hasScheduledReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "none", remediationRoundProven: true })).toBe(false);
    expect(hasScheduledReviewRemediationWork({ steps: [] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: true })).toBe(false);
    expect(hasScheduledReviewRemediationWork({ steps: [doneFix] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: true })).toBe(false);
  });

  /*
  FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516):
  RUFU-447 freezes the three existing predicates; this guard fails the same fixtures through both and
  asserts they differ on exactly one input combination - the unproven ordinary pending step.
  */
  it("diverges from the frozen sibling only on an unproven ordinary pending occurrence", () => {
    const pendingPlain: TaskStep = { name: "Documentation & Delivery", status: "pending" };
    const fixtures: Array<{ steps: TaskStep[]; policy: "reopen-trailing" | "none" }> = [
      { steps: [remediation("a finding")], policy: "reopen-trailing" },
      { steps: [remediation("a finding")], policy: "none" },
      { steps: [pendingPlain], policy: "none" },
      { steps: [], policy: "reopen-trailing" },
      { steps: [remediation("a wave", "done")], policy: "reopen-trailing" },
    ];
    for (const fixture of fixtures) {
      expect(hasScheduledReviewRemediationWork({ steps: fixture.steps }, { stepReopenPolicy: fixture.policy, remediationRoundProven: true }))
        .toBe(hasPendingReviewRemediationWork({ steps: fixture.steps }, { stepReopenPolicy: fixture.policy }));
    }
    // The single intended divergence.
    expect(hasPendingReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "reopen-trailing" })).toBe(true);
    expect(hasScheduledReviewRemediationWork({ steps: [pendingPlain] }, { stepReopenPolicy: "reopen-trailing", remediationRoundProven: false })).toBe(false);
  });
});
