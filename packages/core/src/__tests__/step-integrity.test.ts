/*
FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):

The canonical invariant for a card's step ledger is
`steps = PROMPT.md headings + remediation rows + explicitly marked replay occurrences`.
Two corruption classes reached `done` on production cards while everything downstream stayed green:

- a step name collapsed to the annotation remnant of its own heading (`2)`, `2,3,4)`) — RUFU-281 read
  `### Step 2: Scope the audit surface (depends: 0,1,2,3,4,5,6,7)` as the name `2)`, and a second
  archived copy of that card still carries the row `2)` today;
- a trailing step was appended again with no provenance, so the same name appeared twice with nothing on
  the row saying why — RUFU-281 is `in-review` with rows 6 and 7 both named
  "Step 7: Green targeted verification + docs + commit + task_done".

The write-side guard is DELTA-scoped, and that is load-bearing, not an optimisation. A status transition
read-modify-writes the whole task, so a whole-list validator would refuse ordinary progress on the 59 live
cards measured at spec time to carry legacy drift — it would break more cards than it repairs. These tests
pin both halves: the bad row is refused, and the drifted card keeps working.
*/
import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, TaskStore, ArchivedTaskEntry } from "../types.js";
import { updateStepImpl } from "../task-store/merge-queue-ops.js";
import { updateTaskUnlockedImpl } from "../task-store/task-update.js";
import { appendRemediationStepsImpl } from "../task-store/remediation-step-ops.js";
import { REMEDIATION_VERIFICATION_STEP_NAME } from "../tasks/remediation-step-placement.js";
import { normalizeTaskFromDiskImpl } from "../task-store/task-row-mappers.js";
import { generatePromptFromArchiveEntryImpl } from "../task-store/task-mutation-ops.js";
import { restoreFromArchiveImpl } from "../task-store/archive-lifecycle-2.js";
import type { TaskStep } from "../types.js";
import {
  auditStepListIntegrity,
  auditStoredStepListIntegrity,
  describeStepIntegrityViolations,
  isStepDuplicateJustified,
  isRemediationVerificationGateStep,
  classifyStepName,
  parseStepHeadings,
  stepIntegrityDriftWarning,
} from "../tasks/step-parsers.js";

const step = (name: string, extra: Partial<TaskStep> = {}): TaskStep => ({ name, status: "pending", ...extra });

const replayProvenance = {
  occurrence: 2,
  sourceIndex: 6,
  appendedAt: "2026-11-19T19:34:00.000Z",
  authority: "review-replay" as const,
};

const remediationProvenance = {
  kind: "code-review" as const,
  source: "workflow-remediation" as const,
  findingIds: ["F-1"],
  revision: 1,
  gate: "code-review",
};

/** Names a violation list the way the refusal sentence does, for compact assertions. */
function kinds(verdict: ReturnType<typeof auditStepListIntegrity>, bucket: "introduced" | "tolerated") {
  return verdict[bucket].map((finding) => `${finding.index}:${finding.kind}`);
}

describe("auditStepListIntegrity — the delta-scoped step-list write guard", () => {
  describe("remnant names a write introduces are refused", () => {
    it.each([
      ["the remnant of a numbered heading with a multi-coordinate depends clause", "2)"],
      ["the remnant of an 18-coordinate clause", "2,3,4)"],
      ["a bare coordinate list remnant", "1,2,3,4,5,6,7)"],
    ])("refuses %s (%s)", (_label, name) => {
      const verdict = auditStepListIntegrity(
        [step("Step 0: Preflight"), step(name)],
        [step("Step 0: Preflight")],
      );

      expect(kinds(verdict, "introduced")).toEqual(["1:annotation-remnant"]);
      expect(describeStepIntegrityViolations(verdict.introduced)).toContain("annotation-remnant");
    });
  });

  describe("duplicates are judged by their provenance, not by their name", () => {
    it("refuses an unmarked duplicate of the final step", () => {
      const prior = [step("Step 0: Preflight"), step("Step 1: Implement")];
      expect(kinds(auditStepListIntegrity(prior, prior), "introduced")).toEqual([]);

      const duplicated = auditStepListIntegrity([...prior, step("Step 1: Implement")], prior);
      expect(kinds(duplicated, "introduced")).toEqual(["2:unmarked-duplicate"]);
      expect(describeStepIntegrityViolations(duplicated.introduced)).toContain("unmarked-duplicate");
    });

    it("accepts a remediation row repeating a name", () => {
      const prior = [step("Step 0: Preflight")];
      const verdict = auditStepListIntegrity(
        [prior[0]!, step("Step 0: Preflight", { remediation: remediationProvenance })],
        prior,
      );

      expect(kinds(verdict, "introduced")).toEqual([]);
    });

    it("accepts a replay-marked occurrence of the final step", () => {
      const prior = [step("Step 0: Preflight", { status: "done" })];
      const verdict = auditStepListIntegrity(
        [prior[0]!, step("Step 0: Preflight", { status: "pending", replay: replayProvenance })],
        prior,
      );

      expect(kinds(verdict, "introduced")).toEqual([]);
    });

    it("accepts a repair that removes legacy unmarked rows", () => {
      const drifted = [step("2)"), step("2)"), step("2)")];
      const repaired = auditStepListIntegrity([step("Step 2: Scope the audit surface")], drifted);

      expect(kinds(repaired, "introduced")).toEqual([]);
    });
  });

  describe("drift a write leaves alone is tolerated, never refused", () => {
    const driftedCard = [
      step("2)", { status: "done" }),
      step("Step 1: Implement", { status: "done" }),
      step("Step 2: Verify", { status: "done" }),
      step("Step 2: Verify", { status: "pending" }),
    ];

    it("names the pre-existing rows instead of refusing them", () => {
      const verdict = auditStepListIntegrity(driftedCard, driftedCard);

      expect(kinds(verdict, "introduced")).toEqual([]);
      expect(kinds(verdict, "tolerated")).toEqual(["0:annotation-remnant", "3:unmarked-duplicate"]);
      expect(stepIntegrityDriftWarning(verdict.tolerated)).toContain("legacy drift");
      expect(stepIntegrityDriftWarning(verdict.tolerated)).toContain("step 0 \"2)\"");
    });

    it("reads a pure status transition as no delta at all", () => {
      const progressed = driftedCard.map((s, i) => (i === 3 ? { ...s, status: "done" as const } : s));
      const verdict = auditStepListIntegrity(progressed, driftedCard);

      expect(kinds(verdict, "introduced")).toEqual([]);
    });

    it("tolerates the whole stored list when a surface cannot introduce a name change", () => {
      const verdict = auditStoredStepListIntegrity(driftedCard);

      expect(verdict.introduced).toEqual([]);
      expect(verdict.tolerated).toHaveLength(2);
    });

    it("refuses the moment such a card is written with a NEW unmarked duplicate", () => {
      const verdict = auditStepListIntegrity(
        [...driftedCard, step("Step 1: Implement")],
        driftedCard,
      );

      expect(kinds(verdict, "introduced")).toEqual(["4:unmarked-duplicate"]);
    });
  });
});

/*
FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):

The two persist surfaces are tested at their own seams, which is where the two halves of the invariant are
actually decided: `updateStepImpl` read-modify-writes the whole task on every status transition, so it is
where a whole-list validator would have frozen a drifted card mid-progress; `updateTaskUnlockedImpl` is the
wholesale `steps` patch a plan write reaches, so it is where a corrupted list must be refused. The fake
store is the same maintenance-proof pattern `step-ledger-transitions.test.ts` uses — no git, no disk.
*/

const DRIFTED_STEPS: TaskStep[] = [
  step("Step 0: Preflight", { status: "done" }),
  step("2)", { status: "done" }),
  step("Step 7: Green targeted verification + docs + commit + task_done", { status: "done" }),
  step("Step 7: Green targeted verification + docs + commit + task_done", { status: "pending" }),
];

function makeTask(steps: TaskStep[], log: Array<{ timestamp: string; action: string }> = []): Task {
  return {
    id: "FN-625",
    title: "Step integrity",
    description: "Refuse what a write introduces, tolerate what it inherited.",
    priority: "normal",
    column: "in-progress",
    currentStep: 0,
    dependencies: [],
    steps: structuredClone(steps),
    log,
    createdAt: "2026-11-19T19:34:00.000Z",
    updatedAt: "2026-11-19T19:34:00.000Z",
  } as unknown as Task;
}

function persistingStore(initial: Task) {
  let task = structuredClone(initial);
  const store = {
    isWatching: false,
    taskCache: new Map(),
    taskDir: () => "/virtual/FN-625",
    readTaskJson: async () => structuredClone(task),
    writeTaskJson: async (_dir: string, next: Task) => { task = structuredClone(next); },
    atomicWriteTaskJson: async (_dir: string, next: Task) => { task = structuredClone(next); },
    parseStepsFromPrompt: async () => task.steps,
    withTaskLock: async (_id: string, operation: () => Promise<unknown>) => operation(),
    updateTaskAtomic: async (_id: string, updater: (current: Task) => Record<string, unknown> | null) => {
      const patch = updater(structuredClone(task));
      if (patch) task = { ...task, ...structuredClone(patch) } as Task;
      return structuredClone(task);
    },
    emit: () => true,
    getSettingsFast: async () => ({ proactiveTaskChatEnabled: false }),
    getSettings: async () => ({}),
    appendAgentLog: async () => undefined,
    logEntry: async () => undefined,
    assertNoDependencyCycle: async () => undefined,
    syncAgentTaskLinkOnReassignment: async () => undefined,
    getTaskWorkflowSelection: () => undefined,
    getWorkflowDefinition: async () => undefined,
  } as Record<string, unknown>;
  const proxied = new Proxy(store, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return async () => undefined;
    },
  }) as unknown as TaskStore;
  return { store: proxied, read: () => structuredClone(task) };
}

const actions = (task: Task): string[] => (task.log ?? []).map((entry) => entry.action);

/*
FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-1):
Both remediation appenders reach the step list through `store.updateTaskAtomic`, and every existing
remediation test injects a fake that just merges the patch — so a guard living in `updateTaskUnlockedImpl`
is invisible to all of them, and the fixture whose own list ends in `Testing & Verification` held the
precondition without ever being able to see a refusal. This harness delegates the atomic mutation to the
REAL guarded persist and keeps the row the guarded seam returned as the authoritative state, so a refusal
shows up as lost remediation work instead of passing green.
*/
function guardedAtomicStore(initial: Task) {
  const fixture = persistingStore(initial);
  let current = structuredClone(initial);
  const guarded: Record<string, unknown> = {
    updateTaskAtomic: async (id: string, updater: (current: Task) => Record<string, unknown> | null) => {
      const patch = updater(structuredClone(current));
      if (!patch) return structuredClone(current);
      const written = (await updateTaskUnlockedImpl(fixture.store, id, patch as never)) as Task;
      current = structuredClone(written);
      return structuredClone(written);
    },
  };
  const proxied = new Proxy(guarded, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return (fixture.store as Record<string, unknown>)[prop];
    },
  }) as unknown as TaskStore;
  return { store: proxied, read: () => structuredClone(current) };
}

describe("step lifecycle seam tolerates inherited drift", () => {
  it("accepts an ordinary progress write on a card carrying a remnant name and an unmarked duplicate", async () => {
    const fixture = persistingStore(makeTask(DRIFTED_STEPS));

    const task = await updateStepImpl(fixture.store, "FN-625", 3, "in-progress");

    expect(task.steps[3]!.status).toBe("in-progress");
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });

  it("names the drifted rows on the card once, without refusing the transition", async () => {
    const fixture = persistingStore(makeTask(DRIFTED_STEPS));

    await updateStepImpl(fixture.store, "FN-625", 3, "in-progress");
    const afterFirst = fixture.read();
    const warnings = actions(afterFirst).filter((action) => action.startsWith("[integrity-warning] stored steps"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('step 1 "2)"');
    expect(warnings[0]).toContain("unmarked-duplicate");

    // A polled card must not re-announce the same drift on every heartbeat write.
    await updateStepImpl(fixture.store, "FN-625", 3, "done");
    expect(
      actions(fixture.read()).filter((action) => action.startsWith("[integrity-warning] stored steps")),
    ).toHaveLength(1);
  });

  it("keeps an operator override working on a drifted card", async () => {
    const sealed = makeTask(DRIFTED_STEPS, [
      { timestamp: "2026-11-19T19:35:00.000Z", action: "Task marked done by agent" },
    ]);
    const fixture = persistingStore(sealed);

    const refused = await updateStepImpl(fixture.store, "FN-625", 3, "done");
    expect(refused.steps[3]!.status).toBe("pending");

    const overridden = await updateStepImpl(fixture.store, "FN-625", 3, "done", { operatorOverride: true });
    expect(overridden.steps[3]!.status).toBe("done");
    expect(actions(overridden).join("\n")).not.toContain("[integrity-error]");
  });

  it("leaves a healthy card's history free of any integrity noise", async () => {
    const healthy = [step("Step 0: Preflight", { status: "done" }), step("Step 1: Implement")];
    const fixture = persistingStore(makeTask(healthy));

    const task = await updateStepImpl(fixture.store, "FN-625", 1, "in-progress");

    expect(actions(task).join("\n")).not.toContain("[integrity-");
  });
});

describe("wholesale step-list writes are refused on what they introduce", () => {
  it("refuses a write that introduces a remnant name and leaves the stored list untouched", async () => {
    const fixture = persistingStore(makeTask(DRIFTED_STEPS.slice(0, 3)));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [step("2)"), step("Step 1: Implement")],
    } as never);

    expect(task.steps.map((s) => s.name)).toEqual(DRIFTED_STEPS.slice(0, 3).map((s) => s.name));
    expect(actions(task)).toContainEqual(expect.stringContaining("[integrity-error] refused step-list write"));
    expect(actions(task)).toContainEqual(expect.stringContaining("annotation-remnant"));
  });

  it("refuses a write that introduces an unmarked duplicate of the final step", async () => {
    const healthy = [step("Step 0: Preflight", { status: "done" }), step("Step 1: Implement", { status: "done" })];
    const fixture = persistingStore(makeTask(healthy));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [...structuredClone(healthy), step("Step 1: Implement")],
    } as never);

    expect(task.steps).toHaveLength(2);
    expect(actions(task)).toContainEqual(expect.stringContaining("unmarked-duplicate"));
  });

  it("accepts a remediation row that repeats a name", async () => {
    const fixture = persistingStore(makeTask([step("Step 0: Preflight", { status: "done" })]));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [step("Step 0: Preflight", { status: "done" }), step("Fix: drop the unused import", { remediation: remediationProvenance })],
    } as never);

    expect(task.steps).toHaveLength(2);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });

  it("accepts a replay-marked occurrence of the final step", async () => {
    const fixture = persistingStore(makeTask([step("Step 1: Implement", { status: "done" })]));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [step("Step 1: Implement", { status: "done" }), step("Step 1: Implement", { status: "pending", replay: replayProvenance })],
    } as never);

    expect(task.steps).toHaveLength(2);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });

  it("accepts re-serializing a drifted list byte-for-byte, so a repair pass can round-trip it", async () => {
    const fixture = persistingStore(makeTask(DRIFTED_STEPS));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: structuredClone(DRIFTED_STEPS),
    } as never);

    expect(task.steps).toEqual(DRIFTED_STEPS);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });

  it("applies the rest of the patch when only the step list is refused", async () => {
    const fixture = persistingStore(makeTask([step("Step 0: Preflight", { status: "done" })]));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      title: "Repaired by hand",
      steps: [step("Step 0: Preflight", { status: "done" }), step("2,3,4)")],
    } as never);

    expect(task.title).toBe("Repaired by hand");
    expect(task.steps).toHaveLength(1);
  });

  it("accepts the repair write that removes the drifted rows and renames the remainder", async () => {
    const fixture = persistingStore(makeTask(DRIFTED_STEPS));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [
        step("Step 0: Preflight", { status: "done" }),
        step("Step 1: Scope the audit surface", { status: "done" }),
        step("Step 2: Green targeted verification", { status: "pending" }),
      ],
    } as never);

    expect(task.steps.map((s) => s.name)).toEqual([
      "Step 0: Preflight",
      "Step 1: Scope the audit surface",
      "Step 2: Green targeted verification",
    ]);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });

  /*
  FNXC:StepNameIntegrity 2026-12-04-03:21 (RUFU-625, Symptom Verification assertion (a)):
  The reported reproduction is a `### Step N:` heading whose title carries an inner parenthesis pair before
  its `(depends:)` annotation, whose stored row came back as the annotation tail (`2)`, `2,3,4)`). Asserting
  only the parser would leave the half that actually put the remnant on the board unproven, so this walks the
  whole path a plan write takes: the document is parsed by the canonical parser, the derived rows are written
  through the REAL guarded persist (`updateTaskUnlockedImpl`), and the row read back off the store must carry
  the full title, its resolved dependency edge, and a name the shared predicate accepts. This is a PIN, not a
  witness: the parser fallback that authored the remnants died in `29d362f9d2` (2026-09-30), so the shipped
  parser already returns the full title here; the class that was still reachable at the base tree is the
  colon-less heading that swallowed its successor, and its before/after witness is
  `does not let a heading without its own colon swallow the following step headings` (base matcher answers
  heading numbers `[0,2]` over a multi-line match; the line-bounded one answers `[1,2]` with none).
  */
  it("persists the full title of a RUFU-281-shaped suffix heading, with no annotation remnant", async () => {
    const prompt = [
      "# Task: FN-625 - Round-trip an annotated plan",
      "",
      "## Steps",
      "",
      "### Step 0: Preflight",
      "body",
      "### Step 1: Scope the audit surface (depends: 0)",
      "body",
      "### Step 2: Cross-lane completeness check (read-only, no drive-by fixes) (depends: 0,1)",
      "body",
    ].join("\n");
    const derived = parseStepHeadings(prompt);
    const fixture = persistingStore(makeTask([]));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", { steps: derived } as never);

    expect(task.steps.map((s) => s.name)).toEqual([
      "Preflight",
      "Scope the audit surface",
      "Cross-lane completeness check (read-only, no drive-by fixes)",
    ]);
    expect(task.steps[2]?.dependsOn).toEqual([0, 1]);
    expect(task.steps.every((s) => classifyStepName(s.name) === undefined)).toBe(true);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });
});

/*
FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-1/F-3):
`planRemediationPlacement` appends one `Testing & Verification` occurrence per review-remediation wave, and
the plan template's own verification heading carries that same name, so a remediated card legitimately
holds two or more rows of one name. The guard as first shipped judged the appended row an unmarked
duplicate, and because a refusal DROPS `steps` while the rest of the patch lands, a Code Review `REVISE`
silently lost its `Fix:` rows and left the cursor past the end of the list. These tests pin the three
things that make the class safe: the wave is accepted, the exemption is narrow, and the append survives the
real guarded seam.
*/
describe("a review-remediation wave's verification gate is a justified duplicate", () => {
  // Production names a remediation row from its finding body and the dedup seam compares `detail`, so each
  // wave carries its own detail or the second wave is legitimately folded into the first.
  const gateFix = (findingId: string, wave: number): TaskStep => ({
    name: `Fix: ${findingId} needs a scoped fix`,
    status: "pending",
    remediation: { wave, gate: "code-review", gateStepId: "code-review", findingId, detail: `${findingId} needs a scoped fix` },
  });

  /** The built-in plan's shape: the trailing verification step carries the gate's own name. */
  const DEFAULT_PLAN: TaskStep[] = [
    step("Step 0: Preflight", { status: "done" }),
    step("Step 1: Implement", { status: "done" }),
    step(REMEDIATION_VERIFICATION_STEP_NAME, { status: "done" }),
  ];

  it("accepts the second and third gate occurrence a remediation wave appends", () => {
    const waveOne: TaskStep[] = [
      ...structuredClone(DEFAULT_PLAN),
      gateFix("F-1", 1),
      step(REMEDIATION_VERIFICATION_STEP_NAME, { status: "done" }),
    ];

    const verdict = auditStepListIntegrity(
      [...structuredClone(waveOne), gateFix("F-2", 2), step(REMEDIATION_VERIFICATION_STEP_NAME)],
      waveOne,
    );

    expect(kinds(verdict, "introduced")).toEqual([]);
    expect(kinds(verdict, "tolerated")).toEqual([]);
  });

  it("reports no drift on a stored multi-wave list, so a healthy remediated card stays quiet", () => {
    const stored: TaskStep[] = [
      ...structuredClone(DEFAULT_PLAN),
      gateFix("F-1", 1),
      step(REMEDIATION_VERIFICATION_STEP_NAME, { status: "done" }),
      gateFix("F-2", 2),
      step(REMEDIATION_VERIFICATION_STEP_NAME, { status: "pending" }),
    ];

    expect(auditStoredStepListIntegrity(stored).tolerated).toEqual([]);
  });

  it("keeps the exemption narrow: an ordinary name repeated beside the exempt gate is still refused", () => {
    const stored: TaskStep[] = [
      ...structuredClone(DEFAULT_PLAN),
      gateFix("F-1", 1),
      step(REMEDIATION_VERIFICATION_STEP_NAME, { status: "done" }),
    ];

    const verdict = auditStepListIntegrity(
      [
        ...structuredClone(stored),
        step("Step 1: Implement", { status: "pending" }),
        step(REMEDIATION_VERIFICATION_STEP_NAME),
      ],
      stored,
    );

    // The appended gate row at index 6 is justified; the unmarked copy of an ordinary step name at 5 is not.
    expect(kinds(verdict, "introduced")).toEqual(["5:unmarked-duplicate"]);
  });

  it("states the rule once: the shared predicate, not a per-surface copy, is what justifies the row", () => {
    expect(isRemediationVerificationGateStep(step(REMEDIATION_VERIFICATION_STEP_NAME))).toBe(true);
    expect(isStepDuplicateJustified(step(REMEDIATION_VERIFICATION_STEP_NAME))).toBe(true);
    // Prose that merely CONTAINS the gate words is implementation work and stays a duplicate candidate.
    expect(isStepDuplicateJustified(step("Testing & Verification notes"))).toBe(false);
    expect(isStepDuplicateJustified(step("Documentation & Delivery"))).toBe(false);
    expect(
      isStepDuplicateJustified(
        step("Fix: F-9", { remediation: { wave: 1, gate: "code-review", gateStepId: "code-review" } }),
      ),
    ).toBe(true);
  });

  it("persists every Fix: row and the fresh gate occurrence through the real guarded seam", async () => {
    const fixture = guardedAtomicStore(makeTask(DEFAULT_PLAN));

    const first = await appendRemediationStepsImpl(fixture.store as never, "FN-625", [gateFix("F-1", 1)], { wave: 1 });
    const afterFirst = fixture.read();

    expect(first.appendedCount).toBe(1);
    expect(afterFirst.steps.map((entry) => entry.name)).toEqual([
      "Step 0: Preflight",
      "Step 1: Implement",
      REMEDIATION_VERIFICATION_STEP_NAME,
      "Fix: F-1 needs a scoped fix",
      REMEDIATION_VERIFICATION_STEP_NAME,
    ]);
    expect(afterFirst.currentStep).toBe(3);
    expect(afterFirst.currentStep).toBeLessThan(afterFirst.steps.length);
    expect(actions(afterFirst).join("\n")).not.toContain("[integrity-error]");

    const second = await appendRemediationStepsImpl(fixture.store as never, "FN-625", [gateFix("F-2", 2)], { wave: 2 });
    const afterSecond = fixture.read();

    expect(second.appendedCount).toBe(1);
    expect(afterSecond.steps.filter((entry) => isRemediationVerificationGateStep(entry))).toHaveLength(3);
    expect(afterSecond.steps.map((entry) => entry.name)).toEqual([
      "Step 0: Preflight",
      "Step 1: Implement",
      REMEDIATION_VERIFICATION_STEP_NAME,
      "Fix: F-1 needs a scoped fix",
      REMEDIATION_VERIFICATION_STEP_NAME,
      "Fix: F-2 needs a scoped fix",
      REMEDIATION_VERIFICATION_STEP_NAME,
    ]);
    expect(actions(afterSecond).join("\n")).not.toContain("[integrity-error]");
  });
});

/*
FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-2):
`currentStep` is a position in the step list, so a cursor whose list the guard refused is a promise the row
cannot keep: `reopenLastStepForRevision` and both remediation appenders write the cursor beside the list
they asked for, and the card then sat one row past its own plan until `updateStep` answered
`Step N out of range`. The cursor is refused only in the same patch whose list was refused — a cursor moved
without touching the list is none of this guard's business.
*/
describe("a cursor whose step list was refused does not land on its own", () => {
  it("refuses the cursor beside a refused list and says so on the card", async () => {
    const fixture = persistingStore(
      makeTask([step("Step 0: Preflight", { status: "done" }), step("Step 1: Implement", { status: "done" })]),
    );

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", {
      steps: [step("Step 0: Preflight", { status: "done" }), step("Step 1: Implement", { status: "done" }), step("2)")],
      currentStep: 2,
    } as never);

    expect(task.steps).toHaveLength(2);
    expect(task.currentStep).toBe(0);
    expect(actions(task)).toContainEqual(expect.stringContaining("refused currentStep 2"));
  });

  it("still moves a cursor on a card whose step list this patch does not touch", async () => {
    const fixture = persistingStore(makeTask([step("Step 0: Preflight", { status: "done" })]));

    const task = await updateTaskUnlockedImpl(fixture.store, "FN-625", { currentStep: 4 } as never);

    expect(task.currentStep).toBe(4);
    expect(actions(task).join("\n")).not.toContain("[integrity-error]");
  });
});

/*
FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
Refusing is a WRITE-side authority. `normalizeTaskFromDiskImpl` is read-tolerant by contract, and that
contract is what keeps a drifted card loadable at all — a read-side filter would drop RUFU-281's `2)` row
from every board read, silently renumber every later step, and turn a reportable defect into a card that
cannot be opened. This is the half of the invariant a write-side-only test suite cannot see.
*/
describe("the read side stays tolerant of stored drift", () => {
  it("normalizes a drifted stored row without dropping, renaming, or renumbering any step", () => {
    const fromDisk = makeTask(DRIFTED_STEPS);

    const normalized = normalizeTaskFromDiskImpl({} as TaskStore, fromDisk);

    expect(normalized.steps).toHaveLength(DRIFTED_STEPS.length);
    expect(normalized.steps.map((s) => s.name)).toEqual(DRIFTED_STEPS.map((s) => s.name));
    expect(normalized.steps[1]!.name).toBe("2)");
  });

  it("normalizes a non-array steps field to an empty list rather than refusing the row", () => {
    const broken = { ...makeTask([]), steps: undefined } as unknown as Task;

    expect(normalizeTaskFromDiskImpl({} as TaskStore, broken).steps).toEqual([]);
  });
});

/*
FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
The archive round-trip writer is the INVERSE of `parseStepHeadings`, and it was the mechanism that made the
reported drift self-perpetuating: it re-emitted stored names verbatim into `### Step i:` headings and never
serialized `(depends:)`, so restoring a card rebuilt a document carrying the damaged names, stripped of every
dependency edge, which then re-parsed into the same damaged list. These are the Required-3 assertions: what
the writer writes, the parser must read back identically in length, order, names, and edges.
*/

const CANONICAL_ROWS: TaskStep[] = [
  step("Preflight", { status: "done", dependsOn: [] }),
  step("Scope the audit surface", { status: "done", dependsOn: [0] }),
  step("One shared target-resolution seam", { status: "done", dependsOn: [1] }),
  step("Wire the HONOURS set (evidence writes land on the named card)", { status: "done", dependsOn: [2] }),
  step("Wire the REFUSES set (control-plane writes fail closed, zero write)", { status: "done", dependsOn: [2] }),
  step("Cross-lane completeness check (read-only, no drive-by fixes)", { status: "done", dependsOn: [1, 2, 3, 4] }),
  step("Pin the COMPLIANT set", { status: "done", dependsOn: [3, 4] }),
  step("Documentation & Delivery", { status: "pending", dependsOn: [6] }),
];

function archiveEntry(steps: TaskStep[], overrides: Partial<ArchivedTaskEntry> = {}): ArchivedTaskEntry {
  return {
    id: "FN-625",
    lineageId: "lineage-fn-625",
    title: "Round trip",
    description: "A card whose archived prompt must re-parse to the rows it was archived with.",
    column: "archived",
    dependencies: [],
    steps: structuredClone(steps),
    currentStep: 0,
    log: [],
    createdAt: "2026-11-19T19:34:00.000Z",
    updatedAt: "2026-11-19T19:34:00.000Z",
    ...overrides,
  } as ArchivedTaskEntry;
}

/** Generate an archived prompt and read it back through the canonical parser. */
function roundTrip(steps: TaskStep[]): { prompt: string; reparsed: TaskStep[] } {
  const prompt = generatePromptFromArchiveEntryImpl({} as TaskStore, archiveEntry(steps));
  return { prompt, reparsed: parseStepHeadings(prompt) };
}

describe("the archive round-trip writer re-parses to the list it wrote", () => {
  it("keeps a long heading with inner parentheses and its multi-coordinate dependency clause", () => {
    const { prompt, reparsed } = roundTrip(CANONICAL_ROWS);

    expect(prompt).toContain(
      "### Step 5: Cross-lane completeness check (read-only, no drive-by fixes) (depends: 1,2,3,4)",
    );
    expect(reparsed.map((s) => s.name)).toEqual(CANONICAL_ROWS.map((s) => s.name));
    expect(reparsed.map((s) => s.dependsOn)).toEqual(CANONICAL_ROWS.map((s) => s.dependsOn));
  });

  it("preserves length and order across a marked replay occurrence of the final step", () => {
    const withReplays = [
      ...CANONICAL_ROWS,
      step("Documentation & Delivery", { status: "pending", dependsOn: [6], replay: replayProvenance }),
    ];

    const { reparsed } = roundTrip(withReplays);

    expect(reparsed).toHaveLength(withReplays.length);
    expect(reparsed.map((s) => s.name)).toEqual(withReplays.map((s) => s.name));
    expect(reparsed.at(-1)!.dependsOn).toEqual([6]);
  });

  it("repairs an annotation-remnant name instead of re-authoring it as a heading", () => {
    const drifted = [step("Preflight", { dependsOn: [] }), step("2)", { status: "done", dependsOn: [] })];

    const { prompt, reparsed } = roundTrip(drifted);

    expect(prompt).not.toMatch(/^### Step 1: 2\)$/m);
    expect(reparsed[1]!.name).toBe("Recovered step 1 (stored name could not round-trip)");
    expect(reparsed[1]!.dependsOn).toEqual([]);
  });

  it("refuses to emit a stored name that carries a literal (depends: as an ambiguous heading", () => {
    const poisoned = [
      step("Preflight", { dependsOn: [] }),
      step("Wire the seam (depends: 0) (depends: 0)", { status: "done", dependsOn: [0] }),
    ];

    const { prompt, reparsed } = roundTrip(poisoned);

    expect(prompt).not.toContain("(depends: 0) (depends: 0)");
    expect(reparsed[1]!.name).toBe("Recovered step 1 (stored name could not round-trip)");
    expect(reparsed[1]!.dependsOn).toEqual([0]);
  });

  it("drops an unrepresentable forward edge rather than emitting an unparseable annotation", () => {
    const corrupt = [step("Preflight", { dependsOn: [] }), step("Implement", { dependsOn: [7] })];

    const { reparsed } = roundTrip(corrupt);

    expect(reparsed[1]!.dependsOn).toEqual([]);
  });

  it("states an explicit independent root and an unannotated row as two different things", () => {
    const { reparsed } = roundTrip([
      step("Preflight", { dependsOn: [] }),
      step("Implement"),
      step("Verify", { dependsOn: [] }),
    ]);

    expect(reparsed.map((s) => s.dependsOn)).toEqual([[], undefined, []]);
  });

  it("keeps the RUFU-281 shape canonical: one heading per stored row, in the stored order", () => {
    /*
    The card that started this: 8 authored headings, two rows named `2)`, and extra trailing copies of
    `Documentation & Delivery`. Archived as stored, the regenerated document stays row-for-row: the writer
    never drops a row (that would invent a shorter plan than the authoritative row carries) and never
    re-authors an unrepresentable name (that is what made the drift self-perpetuating), so exactly the two
    `2)` rows come back position-derived and every other name is byte-identical.
    */
    const asStored = [
      CANONICAL_ROWS[0]!,
      step("2)", { status: "done", dependsOn: [0] }),
      CANONICAL_ROWS[2]!,
      step("2)", { status: "done", dependsOn: [2] }),
      ...CANONICAL_ROWS.slice(4),
      ...[0, 1, 2].map((occurrence) => step("Documentation & Delivery", {
        status: "done",
        dependsOn: [6],
        replay: { ...replayProvenance, occurrence: occurrence + 2 },
      })),
    ];

    const { prompt, reparsed } = roundTrip(asStored);

    expect(reparsed).toHaveLength(asStored.length);
    expect(reparsed.map((s) => s.name)).toEqual(asStored.map((s, index) =>
      s.name === "2)" ? `Recovered step ${index} (stored name could not round-trip)` : s.name));
    expect(reparsed.map((s) => s.dependsOn)).toEqual(asStored.map((s) => s.dependsOn));
    // One heading per stored row, so a re-plan of a restored card cannot grow or shrink the ledger.
    expect(prompt.match(/^### Step \d+: /gm)).toHaveLength(asStored.length);
  });
});

/*
FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625):
`restoreFromArchiveImpl` prefers the entry's own durable prompt and generates one only for a legacy entry
that never carried a copy. These run through the real restore seam in a temp directory because that is where
the generated document becomes the card's PROMPT.md, which is the surface that used to re-materialize the
stored drift.
*/
describe("restore writes a canonical PROMPT.md only when the entry has none", () => {
  async function restore(entry: ArchivedTaskEntry): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "fusion-rufu-625-restore-"));
    const store = {
      taskDir: () => dir,
      atomicWriteTaskJson: async () => undefined,
      generatePromptFromArchiveEntry: (e: ArchivedTaskEntry) =>
        generatePromptFromArchiveEntryImpl(store as unknown as TaskStore, e),
    };

    await restoreFromArchiveImpl(store as unknown as TaskStore, entry);

    return readFile(join(dir, "PROMPT.md"), "utf8");
  }

  it("re-parses a prompt-less entry's generated document to the archived rows", async () => {
    const written = await restore(archiveEntry(CANONICAL_ROWS));

    const reparsed = parseStepHeadings(written);
    expect(reparsed.map((s) => s.name)).toEqual(CANONICAL_ROWS.map((s) => s.name));
    expect(reparsed.map((s) => s.dependsOn)).toEqual(CANONICAL_ROWS.map((s) => s.dependsOn));
  });

  it("never overwrites an entry that carries its own prompt", async () => {
    const authored = "# FN-625\n\n## Steps\n\n### Step 0: Preflight\n\n- [ ] Review and verify\n";

    const written = await restore(archiveEntry(CANONICAL_ROWS, { prompt: authored }));

    expect(written).toBe(authored);
  });
});
