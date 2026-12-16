/*
FNXC:SpecShapeRepair 2026-12-16-18:03 (RUFU-752):
The loop-level symptom harness for the planning-lane duplicate-section refusal (RUFU-489). The
card parked `status: "failed"` with no recovery owner because a duplicated layout section made
the spec lock refuse forever. This file drives the REAL `specifyTask` finalization chain with a
parser-derived lock mock: the mock reads the durable PROMPT.md at call time and refuses only
while `canonicalizePlan` reports the document unavailable, exactly like the production store
boundary (which canonicalizes the marker-stripped document, never with the operator body).

What these cases prove, honestly:
1. The symptom shape (an operator region that quotes `##`-shaped headings plus a duplicated
   authored layout) CONVERGES through the real pass: the deterministic validator admits it (the
   region is provable against the card's own operator body), the finalization hygiene chain
   re-binds and demotes the region, and the lock mock never finds a duplicate-class document -
   so no `PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE` is ever written, the shared recovery budget is
   never charged, and the mirror/evidence capture receive the healed bytes.
2. The ONE ladder (`resolveOriginalDescriptionBody`) feeds the transfer for each rung
   individually: the stored `original-description` document, a plan-shaped description's parsed
   body, and the raw description.
3. A healthy duplicate-free card is untouched and silent: no repair audit row, no episode,
   description byte-identical.
4. A document the heal chain cannot converge still lands on the EXISTING owned refusal arm
   (the planning lane's retry cadence), never on an ownerless `failed` park - and Site B's
   engaged-attempt honesty holds on every fall-through: the declined attempt charges no episode,
   writes no repair row, and the arm that parks names the operator's remedy while never promising
   a retry it will not make (Step 5: the spent-episode park, the repeat-guard park, and the
   shared-budget park).
5. An empty-body document is owned UPSTREAM by the deterministic validator and never reaches
   finalization at all, so the re-bind's empty-body refusal (asserted at the helper level in
   `packages/core/src/__tests__/spec-shape-repair.test.ts`) is the only door that can see it.

Site B's GRANTED-repair arm is deliberately not driven here, for the same measured reason Site A's
is: the finalization hygiene splice converges every region-shaped duplicate before the lock is
even consulted, and a self-consistent duplicate-class document cannot pass the deterministic
validator that gates finalization. The granted arm runs the SAME helper, episode module and audit
vocabulary as Site A (unit-covered by the Step 2/Step 3 suites); this file owns the seam's cap
terminal, its decline honesty, and every arm that still parks.

The Site A `changed: true` repair path is deliberately NOT claimed here: post-Step-1 the hygiene
chain heals every region-shaped duplicate before Site A runs (Step 1's demotion makes the region
resolvable), and a self-consistent fixture that still carries a duplicate-class document into
Site A cannot pass the deterministic validator that gates finalization. Site A's engagement,
episode bound, and audit vocabulary are unit-covered by the Step 2/Step 3 suites; this file owns
the symptom contract end to end.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SPEC_SHAPE_REPAIR_METADATA_KEY,
  SPEC_LOCK_SECTION_ALIASES,
  UnavailablePlanLockError,
  canonicalizePlan,
  collapseDuplicateSpecSections,
  createCurrentPlanEvidence,
  demoteOriginalDescriptionHeadingLevels,
  type Settings,
  type SpecLockSection,
  type Task,
  type TaskStore,
} from "@fusion/core";
import {
  SPEC_SHAPE_REPAIR_CAP,
  advanceSpecShapeRepairEpisode,
} from "../healing/spec-shape-repair-episode.js";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { mockCreateFnAgent, mockPromptWithFallback } = vi.hoisted(() => ({
  mockCreateFnAgent: vi.fn(),
  mockPromptWithFallback: vi.fn(),
}));

vi.mock("../pi.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../pi.js")>(),
  createFnAgent: mockCreateFnAgent,
  promptWithFallback: mockPromptWithFallback,
}));

import { TriageProcessor } from "../triage.js";

function sourceHashFor(prompt: string): string {
  return createCurrentPlanEvidence({
    version: 1,
    sourceRevision: 1,
    capturedAt: "2026-09-07T00:00:00.000Z",
    prompt,
  }).sourceHash;
}

/** The RUFU-489 operator body: plain prose that itself carries a `## File Scope` heading. */
const OPERATOR_BODY = "Operator request line one.\n\n## File Scope\n\n- copied scope bullet";

/**
 * The symptom artifact: an UNMARKED `## Original Description` region that copies the operator body
 * verbatim (so the region is provable and the deterministic validator masks it), followed by an
 * authored layout that duplicates `## File Scope` with different bullets and carries two
 * `## What This Delivers` copies (a non-lock alias the canonicalizer never scans).
 */
function symptomArtifact(body: string): string {
  return [
    "# Task: RUFU-TEST - Converge a duplicated spec layout",
    "",
    "## Mission",
    "",
    "Real mission body.",
    "",
    "## File Scope",
    "",
    "- real scope bullet",
    "",
    "## Original Description",
    "",
    body,
    "",
    "## Steps",
    "",
    "### Step 0: Do the thing",
    "",
    "## What This Delivers",
    "",
    "First deliverable.",
    "",
    "## What This Delivers",
    "",
    "Second deliverable.",
    "",
  ].join("\n");
}

interface FixtureOptions {
  description: string;
  /** The rung-1 body: the stored `original-description` task document. */
  storedOriginalDescription?: string;
  artifact: string;
  /**
   * `parser-derived` refuses only while the durable document is canonical-unavailable (the
   * production store boundary's own verdict). `always-throw` stands in for a lock refusal the heal
   * chain could not converge, so the existing owned refusal arm stays exercised.
   */
  lock: "parser-derived" | "always-throw";
  /**
   * Pre-existing durable task state seeded on the initial row - e.g. a spent repair episode, which
   * is durable state the fixture establishes directly because the three grants that earned it are
   * not loop-reachable (see the file header).
   */
  sourceMetadata?: Task["sourceMetadata"];
}

/**
 * The symptom shape AFTER the finalization hygiene splice: the region is marked, its copied heading
 * demoted, and `applyOriginalDescription` is idempotent on it (probe-verified), so the durable
 * document at lock time is byte-known. `canonicalizePlan` answers available and
 * `inspectPromptDocument` is ok on it.
 */
const HEALED_ARTIFACT = [
  "# Task: RUFU-TEST - Converge a duplicated spec layout",
  "",
  "## Mission",
  "",
  "Real mission body.",
  "",
  "## File Scope",
  "",
  "- real scope bullet",
  "",
  "## Original Description",
  "",
  "<!-- fusion-original-description:start -->",
  "Operator request line one.",
  "",
  "### File Scope",
  "",
  "- copied scope bullet",
  "<!-- fusion-original-description:end -->",
  "",
  "## Steps",
  "",
  "### Step 0: Do the thing",
  "",
  "## What This Delivers",
  "",
  "First deliverable.",
  "",
  "## What This Delivers",
  "",
  "Second deliverable.",
  "",
].join("\n");

/**
 * Establishes a SPENT repair episode (the cap reached) through the real advance API rather than a
 * hand-built object, so the fixture's episode shape is the module's own shape. The three grants the
 * episode stands for are durable state from earlier passes; this file seeds them directly because
 * the loop cannot produce them (file header).
 */
function spentRepairEpisode(specContent: string): NonNullable<ReturnType<typeof advanceSpecShapeRepairEpisode>>["episode"] {
  let carrier: { sourceMetadata?: Task["sourceMetadata"] } | undefined;
  let last: ReturnType<typeof advanceSpecShapeRepairEpisode>["episode"] | undefined;
  for (let i = 0; i < SPEC_SHAPE_REPAIR_CAP; i += 1) {
    const step = advanceSpecShapeRepairEpisode(carrier, { specContent });
    last = step.episode;
    carrier = {
      sourceMetadata: {
        ...(carrier?.sourceMetadata ?? {}),
        [SPEC_SHAPE_REPAIR_METADATA_KEY]: step.episode,
      },
    };
  }
  return last!;
}

function createFixture(root: string, options: FixtureOptions) {
  let task: Task = {
    id: "RUFU-TEST",
    description: options.description,
    column: "triage",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
    ...(options.sourceMetadata !== undefined ? { sourceMetadata: options.sourceMetadata } : {}),
  };
  const patches: Partial<Task>[] = [];
  const logEntries: string[] = [];
  const auditRows: Array<Record<string, unknown>> = [];
  const capturedPrompts: string[] = [];
  const mirroredDocs: Array<{ key: string; content: string }> = [];
  let lockCalls = 0;

  /*
  FNXC:SpecShapeRepair 2026-12-16-18:52 (RUFU-752):
  The real store merges a patch's `sourceMetadataPatch` at KEY level into `sourceMetadata`; a
  fixture that spread it as a plain task field would neither record the episode nor preserve a
  concurrent key, so the episode assertions would test nothing. Mirror the key-level merge here.
  */
  const update = async (_id: string, patch: Partial<Task>) => {
    patches.push(patch);
    const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> };
    task = {
      ...task,
      ...rest,
      ...(sourceMetadataPatch !== undefined
        ? { sourceMetadata: { ...(task.sourceMetadata ?? {}), ...sourceMetadataPatch } }
        : {}),
    };
    return task;
  };
  const promptPath = join(root, ".fusion", "tasks", task.id, "PROMPT.md");
  const store = {
    getTask: vi.fn(async () => ({ ...task, attachments: [], comments: [] })),
    isBackendMode: vi.fn(() => true),
    getSettings: vi.fn(async () => ({ maxConcurrent: 2, maxWorktrees: 4, pollIntervalMs: 10_000, groupOverlappingFiles: false, autoMerge: true } as Settings)),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    updateTask: vi.fn(update), updateTaskUnlocked: vi.fn(update),
    updateTaskAtomic: vi.fn(async (_id: string, patcher: (live: Task) => Partial<Task> | null) => {
      const patch = patcher(task);
      if (patch) await update(_id, patch);
      return task;
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    withTaskLock: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    readTaskForMove: vi.fn(async () => task),
    getTaskDocument: vi.fn(async (_id: string, key: string) => {
      if (key === "original-description" && options.storedOriginalDescription !== undefined) {
        return { content: options.storedOriginalDescription };
      }
      return null;
    }),
    upsertTaskDocument: vi.fn(async (_id: string, doc: { key: string; content: string }) => {
      mirroredDocs.push({ key: doc.key, content: doc.content });
      return doc;
    }),
    lockCurrentPlanWhilePlanningLocked: vi.fn(async () => {
      lockCalls += 1;
      const file = await readFile(promptPath, "utf8");
      if (options.lock === "always-throw") {
        throw new UnavailablePlanLockError("section-duplicate", ["file-scope"], sourceHashFor(file));
      }
      // Parser-derived: the production boundary canonicalizes the marker-stripped document and
      // refuses only while the parse is unavailable.
      const plan = canonicalizePlan(file);
      if (plan.status === "unavailable") {
        const sections = Object.entries(plan.sections)
          .filter(([, section]) => section.status === "unavailable")
          .map(([key]) => key) as SpecLockSection[];
        throw new UnavailablePlanLockError(plan.reason ?? "unknown", sections, sourceHashFor(file));
      }
      return {
        version: 1,
        acceptedAt: "2026-12-16T00:00:00.000Z",
        approvalFingerprint: "test-fingerprint",
        currentPlanVersion: 1,
        currentPlanHash: plan.contentHash ?? "",
        plan,
      };
    }),
    reconcileSpecDriftWhilePlanningLocked: vi.fn(async () => undefined),
    captureCurrentPlanEvidenceWhilePlanningLocked: vi.fn(async (_id: string, prompt: string) => {
      capturedPrompts.push(prompt);
    }),
    recordRunAuditEvent: vi.fn(async (input: Record<string, unknown>) => {
      auditRows.push(input);
    }),
    logEntry: vi.fn(async (_id: string, message: string) => {
      logEntries.push(message);
    }),
    appendAgentLog: vi.fn(async () => undefined), getAgentLogs: vi.fn(async () => []),
    listTasks: vi.fn(async () => []), findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    recordActivity: vi.fn(async () => undefined),
    parseDependenciesFromPrompt: vi.fn(async () => []), parseStepsFromPrompt: vi.fn(async () => []), parseFileScopeFromPrompt: vi.fn(async () => []),
    on: vi.fn(), emit: vi.fn(),
  } as unknown as TaskStore;
  return {
    store,
    task: () => task,
    patches,
    logEntries,
    auditRows,
    capturedPrompts,
    mirroredDocs,
    promptPath,
    lockCalls: () => lockCalls,
  };
}

const repairRows = (fixture: ReturnType<typeof createFixture>) =>
  fixture.auditRows.filter((row) => row.mutationType === "task:planning-spec-shape-repaired");

const h2Count = (text: string, heading: string) =>
  (text.match(new RegExp(`^## ${heading}$`, "gm")) ?? []).length;

/*
FNXC:SpecShapeRepair 2026-12-16-19:15 (RUFU-752):
The barrel-probe fixture: a healthy duplicate-free lock document whose bytes must survive the
helper untouched, plus an authored second File Scope for the repair probe.
*/
const HEALTHY_LOCK_FIXTURE = [
  "# Task: RUFU-TEST",
  "",
  "## Mission",
  "",
  "Ship the repair.",
  "",
  "## File Scope",
  "",
  "- one clean scope bullet",
  "",
  "## Steps",
  "",
  "### Step 1: First",
  "",
  "Do the thing.",
  "",
].join("\n");

describe("triage spec-shape repair loop (RUFU-752)", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "fusion-spec-shape-loop-"));
    mockCreateFnAgent.mockResolvedValue({ session: { prompt: vi.fn(), dispose: vi.fn(), sessionManager: { getLeafId: vi.fn(() => null), navigateTree: vi.fn() } } });
  });

  afterEach(async () => {
    mockCreateFnAgent.mockReset();
    mockPromptWithFallback.mockReset();
    await rm(root, { recursive: true, force: true });
  });

  it("converges the RUFU-489 symptom shape without ever writing the ownerless refusal", async () => {
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: symptomArtifact(OPERATOR_BODY),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact(OPERATOR_BODY), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    // The lock was consulted and never found a duplicate-class document: the symptom is gone.
    expect(fixture.lockCalls()).toBe(1);
    expect(fixture.logEntries.some((entry) => entry.includes("PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE"))).toBe(false);
    // The shared recovery budget was never charged for a layout defect.
    expect(fixture.task().recoveryRetryCount ?? null).toBeNull();
    expect(fixture.task().status).not.toBe("failed");
    // The operator description is byte-identical after the pass.
    expect(fixture.task().description).toBe("Plan the deployment safely.");

    // The mirror and the evidence capture receive the healed bytes: one H2 File Scope document-wide,
    // the region marked and demoted so the copied heading is no longer document structure.
    const captured = fixture.capturedPrompts[fixture.capturedPrompts.length - 1] ?? "";
    expect(captured).toContain("<!-- fusion-original-description:start -->");
    expect(captured).toContain("### File Scope");
    expect(h2Count(captured, "File Scope")).toBe(1);
    // The planner-session persist mirrors the raw artifact first; the FINALIZE mirror is the
    // authoritative "finalized plan, not the pre-hygiene draft", so assert on the last one.
    const mirrored = fixture.mirroredDocs.filter((doc) => doc.key === "plan").at(-1);
    expect(mirrored?.content).toBe(captured);
    const file = await readFile(fixture.promptPath, "utf8");
    expect(h2Count(file, "File Scope")).toBe(1);

    // A silent no-op on a healed document writes no repair episode and no repair audit row.
    expect(fixture.task().sourceMetadata?.["specShapeRepairEpisode"]).toBeUndefined();
    expect(repairRows(fixture)).toHaveLength(0);
  });

  it("feeds the transfer from the stored original-description document (ladder rung 1)", async () => {
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: symptomArtifact(OPERATOR_BODY),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact(OPERATOR_BODY), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    expect(fixture.lockCalls()).toBe(1);
    const captured = fixture.capturedPrompts[fixture.capturedPrompts.length - 1] ?? "";
    // The stored document is the transfer body: its prose and its demoted heading survive into the
    // re-bound region, and the description is never touched.
    expect(captured).toContain("Operator request line one.");
    expect(captured).toContain("### File Scope");
    expect(fixture.task().description).toBe("Plan the deployment safely.");
  });

  it("falls back to the plan-shaped description's parsed body (ladder rung 2)", async () => {
    const planShapedDescription = [
      "# RUFU-TEST",
      "",
      "Parsed operator body.",
      "",
      "## File Scope",
      "",
      "- parsed bullet",
      "",
      "## Size",
      "M",
      "",
      "## Suggested dependencies",
      "_None_",
      "",
      "## Key deliverables",
      "- _None_",
      "",
    ].join("\n");
    const fixture = createFixture(root, {
      description: planShapedDescription,
      artifact: symptomArtifact("Parsed operator body.\n\n## File Scope\n\n- parsed bullet"),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact("Parsed operator body.\n\n## File Scope\n\n- parsed bullet"), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    expect(fixture.lockCalls()).toBe(1);
    const captured = fixture.capturedPrompts[fixture.capturedPrompts.length - 1] ?? "";
    // The parsed plan.md body (not the whole plan-shaped description) is the transfer body.
    expect(captured).toContain("Parsed operator body.");
    expect(captured).toContain("### File Scope");
    expect(h2Count(captured, "File Scope")).toBe(1);
    expect(fixture.task().description).toBe(planShapedDescription);
  });

  it("falls back to the raw description (ladder rung 3) and stays byte-identical", async () => {
    const fixture = createFixture(root, {
      description: OPERATOR_BODY,
      artifact: symptomArtifact(OPERATOR_BODY),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact(OPERATOR_BODY), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    expect(fixture.lockCalls()).toBe(1);
    const captured = fixture.capturedPrompts[fixture.capturedPrompts.length - 1] ?? "";
    expect(captured).toContain("Operator request line one.");
    expect(captured).toContain("### File Scope");
    expect(h2Count(captured, "File Scope")).toBe(1);
    // Rung 3 transfers the raw description verbatim; the row never writes it back.
    expect(fixture.task().description).toBe(OPERATOR_BODY);
  });

  it("leaves a healthy duplicate-free card untouched and silent", async () => {
    const healthyArtifact = [
      "# Task: RUFU-TEST - A healthy plan",
      "",
      "## Mission",
      "",
      "Real mission body.",
      "",
      "## File Scope",
      "",
      "- one clean scope bullet",
      "",
      "## Steps",
      "",
      "### Step 0: Do the thing",
      "",
    ].join("\n");
    const fixture = createFixture(root, {
      description: "Plan a safe deployment",
      artifact: healthyArtifact,
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, healthyArtifact, "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    expect(fixture.lockCalls()).toBe(1);
    expect(fixture.task().recoveryRetryCount ?? null).toBeNull();
    expect(fixture.task().description).toBe("Plan a safe deployment");
    // No duplicate was ever introduced: the single H2 File Scope survives the pass, and the
    // control's section bytes are preserved verbatim (the no-duplicate control is byte-stable
    // for everything the repair lane could touch; the store-owned Created stamp is the only
    // expected rewrite and is not this lane's doing).
    const file = await readFile(fixture.promptPath, "utf8");
    expect(h2Count(file, "File Scope")).toBe(1);
    expect(file).toContain("## File Scope\n\n- one clean scope bullet");
    // A healthy document is silent: no repair audit row, no episode.
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().sourceMetadata?.["specShapeRepairEpisode"]).toBeUndefined();
  });

  it("routes a lock refusal the heal chain could not converge onto the existing owned arm", async () => {
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: symptomArtifact(OPERATOR_BODY),
      lock: "always-throw",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact(OPERATOR_BODY), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    // The refusal is owned by the planning lane's retry cadence, not parked failed without a reader.
    expect(fixture.lockCalls()).toBe(1);
    expect(fixture.task().status).toBe("needs-replan");
    expect(fixture.task().recoveryRetryCount).toBe(1);
    expect(fixture.task().planningFailure?.specLockUnavailable).toMatchObject({
      reason: "section-duplicate",
      sections: ["file-scope"],
      attempt: 1,
    });
    /*
    FNXC:SpecShapeRepair 2026-12-16-18:52 (RUFU-752):
    Site B engaged and DECLINED on the healed draft: the durable document at lock time carries no
    mergeable duplicate, so an error string alone is never proof of repairability. The decline
    charges no episode, writes no repair row, and leaves the document byte-untouched.
    */
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().sourceMetadata?.[SPEC_SHAPE_REPAIR_METADATA_KEY]).toBeUndefined();
    // The description is never rewritten by a refusal.
    expect(fixture.task().description).toBe("Plan the deployment safely.");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-18:52 (RUFU-752):
  Symptom Verification (D): the spent repair episode is its own honest terminal BEFORE the
  shared-budget terminal. The error names the operator's concrete remedy, History repeats it, the
  shared budget is untouched by the park, and no retry is promised on a pass that parks. The
  episode is durable state (seeded through the real advance API) because the three grants that
  earned it are not loop-reachable - see the file header.
  */
  it("parks the spent repair episode with the operator-named remedy, never the shared-budget park", async () => {
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: HEALED_ARTIFACT,
      lock: "always-throw",
      sourceMetadata: { [SPEC_SHAPE_REPAIR_METADATA_KEY]: spentRepairEpisode(HEALED_ARTIFACT) },
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, HEALED_ARTIFACT, "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    expect(fixture.task().status).toBe("failed");
    const error = fixture.task().error ?? "";
    expect(error).toContain(`duplicate spec sections were repaired on ${SPEC_SHAPE_REPAIR_CAP} consecutive planning passes`);
    expect(error).toContain("remove it at its source");
    expect(error).toContain("then Retry");
    // The cap terminal replaces the lock refusal: the shared-budget sentence never appears.
    expect(error).not.toContain("PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE");
    // History names the remedy; a pass that parks promises no retry.
    const logs = fixture.logEntries.join("\n");
    expect(logs).toContain("remove it at its source");
    expect(logs).not.toContain("retrying once");
    // The park charges the borrowed counters nothing and clears the retry hold.
    expect(fixture.task().recoveryRetryCount ?? null).toBeNull();
    expect(fixture.task().planningFailure ?? null).toBeNull();
    // The episode survives the park; only an operator Retry clears it.
    expect(fixture.task().sourceMetadata?.[SPEC_SHAPE_REPAIR_METADATA_KEY]).toMatchObject({
      repairCount: SPEC_SHAPE_REPAIR_CAP,
      escalation: "park",
    });
    // No repair was attempted or written on this pass.
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().description).toBe("Plan the deployment safely.");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-18:52 (RUFU-752):
  Symptom Verification (F): a shape the repair cannot touch (an EMPTY required section is not a
  duplicated heading) keeps today's disposition end to end: the first refusal lands on the owned
  retry cadence, the identical second verdict parks through the repeat guard, and the parked
  History line names the operator's remedy. The exculpation sentence honestly stays here: nothing
  was repaired and the heading shape is genuinely not the cause.
  */
  it("keeps today's disposition for an empty required section and names the operator remedy on the park", async () => {
    const emptyMissionArtifact = [
      "# Task: RUFU-TEST - An empty mission",
      "",
      "## Mission",
      "",
      "## File Scope",
      "",
      "- real scope bullet",
      "",
      "## Steps",
      "",
      "### Step 0: Do the thing",
      "",
    ].join("\n");
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: emptyMissionArtifact,
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, emptyMissionArtifact, "utf8");
    });

    // Pass 1: the lock refuses `mission-empty`; the repair finds no duplicate to merge (no-op, not
    // engaged) and the refusal lands on the planning lane's retry cadence.
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());
    expect(fixture.task().status).toBe("needs-replan");
    expect(fixture.task().recoveryRetryCount).toBe(1);
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().sourceMetadata?.[SPEC_SHAPE_REPAIR_METADATA_KEY]).toBeUndefined();

    // Pass 2: identical verdict on identical bytes parks through the repeat guard. Let the retry
    // hold's backoff elapse first (the production cadence does; drivePlannerSessions precedent).
    await fixture.store.updateTask(fixture.task().id, {
      nextRecoveryAt: new Date(Date.now() - 1_000).toISOString(),
    });
    await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());
    expect(fixture.task().status).toBe("failed");
    expect(fixture.task().error).toContain("PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: mission-empty (mission)");
    const logs = fixture.logEntries.join("\n");
    expect(logs).toContain("identical prompt parse verdict repeated");
    expect(logs).toContain("Operator remedy");
    // Trace honesty: the parked pass promised no retry.
    expect(logs.split("retrying once").length - 1).toBe(1);
    expect(fixture.task().description).toBe("Plan the deployment safely.");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-18:52 (RUFU-752):
  The shared-budget arm: three passes retry WITHOUT a granted repair (each charged - the budget is
  still charged on arms that retry without one), and the fourth parks on the spent budget with the
  operator remedy in History. Each pass carries a different spec so the repeat guard is not what
  ends the card, and the parked pass logs no "retrying once" line: the dishonest trace this card
  removes logged that sentence BEFORE the shouldRetry check.
  */
  it("parks the spent shared budget with the operator remedy and never promises a retry it will not make", async () => {
    const makeArtifact = (pass: number) => [
      `# Task: RUFU-TEST - An empty mission, pass ${pass}`,
      "",
      "## Mission",
      "",
      "## File Scope",
      "",
      "- real scope bullet",
      "",
      "## Steps",
      "",
      "### Step 0: Do the thing",
      "",
    ].join("\n");
    const fixture = createFixture(root, {
      description: "Plan the deployment safely.",
      storedOriginalDescription: OPERATOR_BODY,
      artifact: makeArtifact(1),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      const pass = mockPromptWithFallback.mock.calls.length;
      await writeFile(fixture.promptPath, makeArtifact(pass), "utf8");
    });

    for (let pass = 0; pass < 4; pass += 1) {
      if (pass > 0) {
        // The retry hold's backoff must elapse for the next pass to be the production sequence.
        await fixture.store.updateTask(fixture.task().id, {
          nextRecoveryAt: new Date(Date.now() - 1_000).toISOString(),
        });
      }
      await new TriageProcessor(fixture.store, root).specifyTask(fixture.task());
    }

    expect(fixture.task().status).toBe("failed");
    expect(fixture.task().error).toContain("PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE");
    const logs = fixture.logEntries.join("\n");
    expect(logs).toContain("recovery budget spent without a converging spec");
    expect(logs).toContain("Operator remedy");
    // Three retries happened and were announced; the parked pass announced nothing.
    expect(logs.split("retrying once").length - 1).toBe(3);
    expect(fixture.task().recoveryRetryCount ?? null).toBeNull();
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().sourceMetadata?.[SPEC_SHAPE_REPAIR_METADATA_KEY]).toBeUndefined();
    expect(fixture.task().description).toBe("Plan the deployment safely.");
  });

  it("never re-binds an empty body: the document is owned upstream before finalization", async () => {
    const fixture = createFixture(root, {
      description: "",
      artifact: symptomArtifact(OPERATOR_BODY),
      lock: "parser-derived",
    });
    await mkdir(join(root, ".fusion", "tasks", fixture.task().id), { recursive: true });
    mockPromptWithFallback.mockImplementation(async () => {
      await writeFile(fixture.promptPath, symptomArtifact(OPERATOR_BODY), "utf8");
    });

    await expect(new TriageProcessor(fixture.store, root).specifyTask(fixture.task())).resolves.toBeUndefined();

    // An empty body proves nothing: the duplicate-shaped document fails the deterministic validator
    // (which gates finalization) and is owned by the planning lane's cadence. The lock is never
    // consulted and no repair runs - the re-bind's empty-body refusal is asserted at the helper
    // level, because no loop-reachable document can carry an empty body past that gate.
    expect(fixture.lockCalls()).toBe(0);
    expect(repairRows(fixture)).toHaveLength(0);
    expect(fixture.task().status).not.toBe("failed");
    expect(fixture.task().description).toBe("");
  });

  /*
  FNXC:SpecShapeRepair 2026-12-16-19:15 (RUFU-752):
  The engine-side barrel-parity assertion (Step 6). The engine-core merge gate resolves
  `@fusion/core` through the REDUCED gate barrel (`packages/core/src/index.gate.ts`), so a
  RUFU-752 symbol exported only from the main barrel binds `undefined` inside the gate build and
  the merge gate fails at bundle time instead of in the dev build. This file imports the three
  new public symbols through `@fusion/core` - the same surface the merge gate sees - and pins
  that they resolve to working code, not `undefined`. The both-barrels IDENTITY shape lives in
  `packages/core/src/__tests__/planner/spec-shape-repair.test.ts` (style precedent:
  `agent-log-read-guard.test.ts`).
  */
  it("resolves the RUFU-752 public surface through the gate barrel the engine-core merge gate uses", async () => {
    // Not undefined: every gate-bundle consumer (engine-core included) gets real code.
    expect(typeof collapseDuplicateSpecSections).toBe("function");
    expect(typeof demoteOriginalDescriptionHeadingLevels).toBe("function");
    expect(Array.isArray(SPEC_LOCK_SECTION_ALIASES)).toBe(true);
    expect(SPEC_LOCK_SECTION_ALIASES.some((definition) => definition.key === "file-scope")).toBe(true);

    // Functional probe through the same surface: the helper repairs the authored duplicate and
    // leaves the healthy document byte-identical, exactly as the core suite pins.
    const duplicated = [HEALTHY_LOCK_FIXTURE, "", "## File Scope", "", "- a second copy", ""].join("\n");
    const repaired = collapseDuplicateSpecSections(duplicated, "Operator body.");
    expect(repaired.changed).toBe(true);
    if (repaired.changed) {
      expect(repaired.mergedSectionNames).toEqual(["file-scope"]);
      expect(canonicalizePlan(repaired.text).status).toBe("available");
    }
    const healthy = collapseDuplicateSpecSections(HEALTHY_LOCK_FIXTURE, "Operator body.");
    expect(healthy.changed).toBe(false);
    expect(healthy.text).toBe(HEALTHY_LOCK_FIXTURE);

    // The demotion transfers the copied heading one level down and never touches plain prose.
    expect(demoteOriginalDescriptionHeadingLevels("Operator context.\n\n## File Scope\n\n- bullet"))
      .toBe("Operator context.\n\n### File Scope\n\n- bullet");
  });
});