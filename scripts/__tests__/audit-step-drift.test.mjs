import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { tsImport } from "tsx/esm/api";
import { auditStepDrift, main } from "../audit-step-drift.mjs";

/*
FNXC:StepNameIntegrity 2026-11-20-16:29 (RUFU-625):
The audit's store is injected, so this lane needs no ephemeral PostgreSQL - the same store-injected
convention `reconcile-archived-task-history.test.mjs` uses. What it must still prove is the authority
rule: every read and every mutation goes through the TaskStore methods the audit names, the tool never
touches a task artifact on disk, and a repair is validated by the SAME predicate the persist seam uses.
The predicates are loaded from SOURCE (`packages/core/src/tasks/step-parsers.ts`) rather than dist, so a
test cannot pass against a stale build.
*/
let coreModule;
async function loadCore() {
  if (!coreModule) {
    const url = new globalThis.URL("../../packages/core/src/tasks/step-parsers.ts", import.meta.url).href;
    coreModule = await tsImport(url, import.meta.url);
  }
  return coreModule;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function row(id, overrides = {}) {
  return {
    id,
    column: "done",
    steps: [],
    userPaused: false,
    ...overrides,
  };
}

function step(name, status = "done", extra = {}) {
  return { name, status, ...extra };
}

/**
 * The compatibility artifact directory is real here on purpose: the audit's own default prompt reader reads
 * `<taskDir>/PROMPT.md`, so this lane exercises that path, and the "the tool wrote no task artifact"
 * assertion has something true to measure - the PROMPT.md inputs stay byte-identical and no `task.json`
 * mirror ever appears.
 */
function fakeStore({ rows: initialRows = [], prompts = {}, projectId = "project-exact" } = {}) {
  const rows = new Map(initialRows.map((value) => [value.id, clone(value)]));
  const dir = mkdtempSync(path.join(os.tmpdir(), "rufu-625-audit-"));
  const promptContents = new Map();
  for (const id of Object.keys(prompts)) {
    const cardDir = path.join(dir, id);
    mkdirSync(cardDir, { recursive: true });
    const content = `# ${id}: audit fixture plan\n`;
    writeFileSync(path.join(cardDir, "PROMPT.md"), content, "utf-8");
    promptContents.set(id, content);
  }
  const calls = { readTaskForMove: 0, updateTask: [], logEntry: [], listCalls: 0 };
  return {
    getAsyncLayer: () => ({ projectId }),
    taskDir: (id) => path.join(dir, id),
    // The audit enumerates ids here. An enumerated row carries no steps on purpose: a listed id is only a
    // candidate, and the audit must re-read the authoritative row itself before judging it.
    listTasks: async ({ limit = 100, offset = 0 } = {}) => {
      calls.listCalls += 1;
      const values = [...rows.values()].sort((a, b) => a.id.localeCompare(b.id));
      return values.slice(offset, offset + limit).map((value) => ({ id: value.id }));
    },
    readTaskForMove: async (id) => {
      calls.readTaskForMove += 1;
      const value = rows.get(id);
      if (!value) throw new Error(`Task ${id} not found`);
      return clone(value);
    },
    parseStepsFromPrompt: async (id) => {
      const parsed = prompts[id];
      if (parsed instanceof Error) throw parsed;
      return clone(parsed ?? []);
    },
    updateTask: async (id, updates) => {
      calls.updateTask.push({ id, updates: clone(updates) });
      const value = rows.get(id);
      const next = { ...value };
      if (Array.isArray(updates.steps)) next.steps = clone(updates.steps);
      // A repair may shorten the list, so the cursor it remaps must be observable in the row too.
      if (updates.currentStep !== undefined) next.currentStep = updates.currentStep;
      rows.set(id, next);
      return clone(rows.get(id));
    },
    logEntry: async (id, action) => {
      calls.logEntry.push({ id, action });
      return clone(rows.get(id));
    },
    diagnostics: () => ({ ...calls, dir, rows, promptContents }),
  };
}

test("each defect class lands in exactly its own bucket", async () => {
  const core = await loadCore();
  const remnant = row("RUFU-281", {
    steps: [
      step("One shared target-resolution seam"),
      step("Wire the HONOURS set"),
      step("2)"),
      step("Documentation & Delivery"),
    ],
  });
  const remediation = row("RUFU-900", {
    steps: [
      step("Preflight"),
      step("Documentation & Delivery"),
      step("Documentation & Delivery", "done", { remediation: { findingId: "F-1", source: "code-review" } }),
    ],
  });
  const markedReplay = row("RUFU-901", {
    steps: [
      step("Documentation & Delivery"),
      step("Documentation & Delivery", "pending", {
        replay: { occurrence: 2, sourceIndex: 0, appendedAt: "2026-11-19T00:00:00.000Z", authority: "review-replay" },
      }),
    ],
  });
  const unmarkedDuplicate = row("RUFU-902", {
    steps: [step("Documentation & Delivery"), step("Documentation & Delivery")],
  });
  const prompts = {
    "RUFU-281": [
      { name: "One shared target-resolution seam", status: "pending" },
      { name: "Wire the HONOURS set", status: "pending" },
      { name: "Wire the REFUSES set", status: "pending" },
      { name: "Documentation & Delivery", status: "pending" },
    ],
    "RUFU-900": [{ name: "Preflight" }, { name: "Documentation & Delivery" }],
    "RUFU-901": [{ name: "Documentation & Delivery" }],
    "RUFU-902": [{ name: "Documentation & Delivery" }],
  };
  const store = fakeStore({
    rows: [remnant, remediation, markedReplay, unmarkedDuplicate],
    prompts,
  });

  const report = await auditStepDrift({ store, core });

  const byId = Object.fromEntries(report.cards.map((card) => [card.taskId, card]));
  assert.equal(byId["RUFU-281"].status, "drift");
  assert.deepEqual(byId["RUFU-281"].remnants.map((f) => [f.index, f.name]), [[2, "2)"]]);
  assert.equal(byId["RUFU-281"].unmarkedDuplicates.length, 0);

  // A Fix: remediation row may repeat a heading name; it is structurally justified, never a duplicate.
  assert.equal(byId["RUFU-900"].status, "clean", "remediation row must not read as drift");
  assert.equal(byId["RUFU-900"].remediationCount, 1);

  // A marked replay occurrence is equally justified.
  assert.equal(byId["RUFU-901"].status, "clean", "marked replay occurrence must not read as drift");
  assert.equal(byId["RUFU-901"].replayCount, 1);

  assert.equal(byId["RUFU-902"].status, "drift");
  assert.deepEqual(byId["RUFU-902"].unmarkedDuplicates.map((f) => f.index), [1]);
  assert.equal(byId["RUFU-902"].surplus, 1);

  assert.equal(report.totals.drifted, 2);
  assert.equal(report.mode, "report");
  assert.equal(store.diagnostics().updateTask.length, 0, "report-only must mutate nothing");
  assert.equal(store.diagnostics().logEntry.length, 0);
});

test("a card sitting in a complete lane is still scanned", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [row("RUFU-912", { column: "done", steps: [step("Preflight"), step("2)")] })],
    prompts: { "RUFU-912": [{ name: "Preflight" }, { name: "Wire the REFUSES set" }] },
  });
  // Poison the board's hot read: with no lane scope it excludes every `complete`-role column, so it answers
  // empty for exactly the cards this audit exists to find. Measured against a real store, that reader
  // scanned 0 cards while two drifted cards sat in `done` - a false clean with a green exit code.
  store.listCurrentTasksPage = async () => ({ tasks: [], total: 0, hasMore: false, nextCursor: null });

  const report = await auditStepDrift({ store, core });

  assert.equal(report.totals.scanned, 1);
  assert.equal(report.cards[0].status, "drift");
});

test("an empty stored steps array reports unparsed, never drift and never a false clean", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [row("RUFU-903", { steps: [] })],
    prompts: { "RUFU-903": [{ name: "Preflight" }, { name: "Implementation" }] },
  });

  const report = await auditStepDrift({ store, core });

  const card = report.cards[0];
  assert.equal(card.status, "unparsed");
  assert.equal(report.totals.unparsed, 1);
  assert.equal(report.totals.drifted, 0);
  assert.equal(card.parsedCount, null, "an unparsed card must not answer a length comparison it never attempted");
});

test("a card whose PROMPT.md the parser refuses is reported, not guessed past", async () => {
  const core = await loadCore();
  const rejection = new Error("malformed (depends:) annotation");
  rejection.name = "StepDependencyValidationError";
  const store = fakeStore({
    rows: [row("RUFU-904", { steps: [step("Preflight"), step("Implementation")] })],
    prompts: { "RUFU-904": rejection },
  });

  const report = await auditStepDrift({ store, core });

  assert.equal(report.cards[0].status, "parser-rejected");
  assert.equal(report.cards[0].detail, "StepDependencyValidationError");
  assert.equal(report.totals.parserRejected, 1);
});

test("a card with no readable PROMPT.md is reported unavailable", async () => {
  const core = await loadCore();
  const store = fakeStore({ rows: [row("RUFU-905", { steps: [step("Preflight")] })], prompts: {} });

  const report = await auditStepDrift({
    store,
    core,
    readPromptText: async () => null,
  });

  assert.equal(report.cards[0].status, "prompt-unavailable");
  assert.equal(report.totals.promptUnavailable, 1);
});

test("apply repairs through the store update API only, and writes no task artifact", async () => {
  const core = await loadCore();
  const remediationRow = step("Documentation & Delivery", "done", {
    remediation: { findingId: "F-2", source: "code-review" },
  });
  const store = fakeStore({
    rows: [
      row("RUFU-906", {
        column: "in-review",
        steps: [step("Preflight", "done"), remediationRow, step("Documentation & Delivery", "done"), step("Documentation & Delivery", "done")],
      }),
      row("RUFU-907", { steps: [step("Preflight", "done"), step("2)", "done")] }),
    ],
    prompts: {
      "RUFU-906": [{ name: "Preflight" }, { name: "Documentation & Delivery" }],
      "RUFU-907": [{ name: "Preflight" }, { name: "Wire the REFUSES set" }],
    },
  });

  const report = await auditStepDrift({ store, core, apply: true });

  const writes = store.diagnostics().updateTask;
  assert.deepEqual(writes.map((w) => w.id).sort(), ["RUFU-906", "RUFU-907"]);
  assert.equal(store.diagnostics().logEntry.length, 2, "each repaired card gets one audit entry");

  const repaired6 = writes.find((w) => w.id === "RUFU-906").updates.steps;
  assert.equal(repaired6.length, 3, "the surplus terminal duplicate is the only row removed");
  assert.deepEqual(repaired6.map((s) => s.status), ["done", "done", "done"], "statuses are preserved by index");
  assert.deepEqual(repaired6[1], JSON.parse(JSON.stringify(remediationRow)), "the Fix: row comes back byte-identical");

  const repaired7 = writes.find((w) => w.id === "RUFU-907").updates.steps;
  assert.deepEqual(repaired7.map((s) => [s.name, s.status]), [["Preflight", "done"], ["Wire the REFUSES set", "done"]]);

  for (const card of report.cards) {
    assert.equal(card.repair.outcome, "repaired");
    assert.ok(card.repair.actions.length > 0);
  }
  // The tool delegates durability to the store: no compatibility mirror is authored, and the PROMPT.md
  // inputs it read are untouched.
  const dir = store.diagnostics().dir;
  for (const id of ["RUFU-906", "RUFU-907"]) {
    assert.equal(existsSync(path.join(dir, id, "task.json")), false, "the audit must not write the task.json mirror");
    assert.equal(
      readFileSync(path.join(dir, id, "PROMPT.md"), "utf-8"),
      store.diagnostics().promptContents.get(id),
      "the audit reads PROMPT.md and never rewrites it",
    );
  }
});

test("apply retains a user-paused card with a reason and mutates nothing", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [row("RUFU-281", { userPaused: true, steps: [step("Documentation & Delivery"), step("Documentation & Delivery")] })],
    prompts: { "RUFU-281": [{ name: "Documentation & Delivery" }] },
  });

  const report = await auditStepDrift({ store, core, apply: true });

  assert.equal(report.cards[0].repair.outcome, "retained");
  assert.deepEqual(report.cards[0].repair.withheld, ["user-paused"]);
  assert.equal(store.diagnostics().updateTask.length, 0);
  assert.equal(store.diagnostics().logEntry.length, 0);
  assert.equal(report.cards[0].status, "drift", "retaining the repair must not erase the finding");
});

test("apply refuses to drop a duplicate that still carries live work, and refuses an inexact name map", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [
      row("RUFU-908", {
        steps: [step("Documentation & Delivery", "done"), step("Documentation & Delivery", "in-progress")],
      }),
      row("RUFU-909", { steps: [step("Preflight", "done"), step("2)", "done"), step("Extra row not in the plan", "done")] }),
    ],
    prompts: {
      "RUFU-908": [{ name: "Documentation & Delivery" }],
      "RUFU-909": [{ name: "Preflight" }, { name: "Wire the REFUSES set" }],
    },
  });

  const report = await auditStepDrift({ store, core, apply: true });

  const byId = Object.fromEntries(report.cards.map((card) => [card.taskId, card]));
  assert.ok(
    byId["RUFU-908"].repair.withheld.some((line) => line.startsWith("duplicate-retains-live-status")),
    "a non-terminal duplicate is not removable without stranding the card mid-plan",
  );
  assert.ok(
    byId["RUFU-909"].repair.withheld.some((line) => line.startsWith("stub-name-repair-unavailable")),
    "a stub name is only repaired when the canonical positional map is exact",
  );
  assert.equal(store.diagnostics().updateTask.length, 0);
});

/*
FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625, review F-1/F-3):
`planRemediationPlacement` appends one `Testing & Verification` occurrence per review-remediation wave, so a
remediated card legitimately holds that name several times over. Counting those rows as drift made every
remediated card look corrupt, and repairing them deleted a FINISHED verification pass from the authoritative
row - the harm this tool exists to prevent. The wave occurrences are therefore justified duplicates: they
are excluded from the duplicate and surplus counts, named on the card line so a clean verdict on an
over-length list stays explainable, and are never a repair target.
*/
const REMEDIATION_WAVE_ROWS = [
  step("Preflight", "done"),
  step("Implement the projection", "done"),
  step("Testing & Verification", "done"),
  step("Fix: F-1 needs a scoped fix", "done", { remediation: { findingId: "F-1", source: "code-review" } }),
  step("Testing & Verification", "done"),
  step("Fix: F-2 needs a scoped fix", "done", { remediation: { findingId: "F-2", source: "code-review" } }),
  step("Testing & Verification", "pending"),
];

test("a remediation wave's verification occurrences are justified, not drift", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [row("RUFU-626", { column: "in-review", steps: clone(REMEDIATION_WAVE_ROWS) })],
    prompts: {
      "RUFU-626": [{ name: "Preflight" }, { name: "Implement the projection" }, { name: "Testing & Verification" }],
    },
  });

  const report = await auditStepDrift({ store, core });

  const card = report.cards[0];
  assert.equal(card.status, "clean", "a remediated card must not read as drift because its gate repeated");
  assert.equal(card.surplus, 0, "a wave occurrence is not a row the plan never declared");
  assert.equal(card.unmarkedDuplicates.length, 0);
  assert.equal(card.verificationWaveRows, 2, "the two appended occurrences beyond the plan's own heading");
  assert.equal(report.totals.drifted, 0);
  assert.equal(report.totals.verificationWaveRows, 2);
  assert.equal(store.diagnostics().updateTask.length, 0);
});

test("apply drops only the unjustified duplicate, keeps every verification occurrence, and remaps the cursor", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [
      row("RUFU-627", {
        column: "in-review",
        currentStep: 6,
        steps: [
          step("Preflight", "done"),
          step("Testing & Verification", "done"),
          step("Fix: F-1 needs a scoped fix", "done", { remediation: { findingId: "F-1", source: "code-review" } }),
          step("Testing & Verification", "done"),
          step("Documentation & Delivery", "done"),
          step("Documentation & Delivery", "done"),
          step("Green targeted verification", "done"),
        ],
      }),
    ],
    prompts: {
      "RUFU-627": [
        { name: "Preflight" },
        { name: "Testing & Verification" },
        { name: "Documentation & Delivery" },
        { name: "Green targeted verification" },
      ],
    },
  });

  const report = await auditStepDrift({ store, core, apply: true });

  const writes = store.diagnostics().updateTask;
  assert.equal(writes.length, 1);
  const write = writes[0];
  assert.equal(write.updates.steps.length, 6, "exactly the unjustified duplicate is removed");
  assert.equal(
    write.updates.steps.filter((entry) => entry.name === "Testing & Verification").length,
    2,
    "a completed verification pass is immutable history, never surplus",
  );
  // The cursor named index 6; the row it points at survived one place earlier after the drop.
  assert.equal(write.updates.currentStep, 5, "the cursor is remapped onto the row it named");
  assert.equal(report.cards[0].repair.outcome, "repaired");
  assert.match(report.cards[0].repair.detail, /currentStep 5/);
  assert.equal(store.diagnostics().rows.get("RUFU-627").currentStep, 5);
});

test("apply refuses a repair whose only fix would strand the card's own cursor", async () => {
  const core = await loadCore();
  const store = fakeStore({
    rows: [
      row("RUFU-628", {
        column: "in-review",
        currentStep: 5,
        steps: [
          step("Preflight", "done"),
          step("Testing & Verification", "done"),
          step("Fix: F-1 needs a scoped fix", "done", { remediation: { findingId: "F-1", source: "code-review" } }),
          step("Testing & Verification", "done"),
          step("Documentation & Delivery", "done"),
          step("Documentation & Delivery", "done"),
          step("Green targeted verification", "done"),
        ],
      }),
    ],
    prompts: {
      "RUFU-628": [
        { name: "Preflight" },
        { name: "Testing & Verification" },
        { name: "Documentation & Delivery" },
        { name: "Green targeted verification" },
      ],
    },
  });

  const report = await auditStepDrift({ store, core, apply: true });

  assert.ok(
    report.cards[0].repair.withheld.some((line) => line.startsWith("current-step-pointer-dangling")),
    "the finding stays reported rather than repaired by a cursor the row cannot honour",
  );
  assert.equal(store.diagnostics().updateTask.length, 0, "a refused repair writes nothing");
});

/*
FNXC:StepNameIntegrity 2026-11-20-21:52 (RUFU-625):
The three shapes above are representative; this case pins the MEASURED fleet extremes so the audit cannot
pass on invented fixtures alone. RUFU-281's row was read from the live board at card-execution time: 11
stored rows against 8 `PROMPT.md` headings, two steps named `2)`, and four `Documentation & Delivery` rows
of which three are unprovenanced copies. RUFU-180 is the extreme duplicate (11 identical trailing rows), and
RUFU-216 the extreme remnant (`2,3,4)`, the whole annotation tail of a suffix heading whose inner parenthesis
pair sits before the annotation). The audit is the surface that COUNTS this drift, because the write guard is
delta-scoped and refuses none of it.
*/
test("classifies the measured fleet extremes by name, not by an invented shape", async () => {
  const core = await loadCore();
  const rufu281 = [
    step("Preflight"),
    step("Written root cause + disposition record (OD acceptance 1)"),
    step("One shared target-resolution seam"),
    step("2)"),
    step("2)"),
    step("Pin the COMPLIANT set and update the tests that encode the old contract"),
    step("Testing & Verification"),
    step("Documentation & Delivery"),
    step("Documentation & Delivery", "skipped"),
    step("Documentation & Delivery", "skipped"),
    step("Documentation & Delivery", "skipped"),
  ];
  const rufu180 = [
    step("Preflight"),
    step("Implement the sweep"),
    ...Array.from({ length: 11 }, (_unused, i) => step("Documentation & Delivery", i === 0 ? "done" : "skipped")),
  ];
  const store = fakeStore({
    rows: [
      row("RUFU-281", { steps: rufu281 }),
      row("RUFU-180", { steps: rufu180 }),
      row("RUFU-216", { steps: [step("Preflight"), step("2,3,4)")] }),
    ],
    prompts: {
      "RUFU-281": [
        { name: "Preflight" },
        { name: "Written root cause + disposition record (OD acceptance 1)" },
        { name: "One shared target-resolution seam" },
        { name: "Wire the HONOURS set" },
        { name: "Wire the REFUSES set" },
        { name: "Pin the COMPLIANT set and update the tests that encode the old contract" },
        { name: "Testing & Verification" },
        { name: "Documentation & Delivery" },
      ],
      "RUFU-180": [{ name: "Preflight" }, { name: "Implement the sweep" }, { name: "Documentation & Delivery" }],
      "RUFU-216": [{ name: "Preflight" }, { name: "Cross-lane completeness check" }],
    },
  });

  const report = await auditStepDrift({ store, core });
  const byId = Object.fromEntries(report.cards.map((card) => [card.taskId, card]));

  // RUFU-281: both defects at once, and the surplus is the three skipped copies, not the canonical row.
  assert.equal(byId["RUFU-281"].status, "drift");
  assert.deepEqual(byId["RUFU-281"].remnants.map((f) => [f.index, f.name]), [[3, "2)"], [4, "2)"]]);
  assert.deepEqual(byId["RUFU-281"].unmarkedDuplicates.map((f) => f.index), [8, 9, 10]);
  assert.equal(byId["RUFU-281"].surplus, 3, "11 stored rows minus 8 headings is 3 surplus rows");
  assert.equal(byId["RUFU-281"].storedCount, 11);
  assert.equal(byId["RUFU-281"].parsedCount, 8);

  // RUFU-180: the 10 copies beyond the canonical row are all counted, which is what makes "11x" a number.
  assert.equal(byId["RUFU-180"].status, "drift");
  assert.equal(byId["RUFU-180"].unmarkedDuplicates.length, 10);
  assert.equal(byId["RUFU-180"].surplus, 10);

  // RUFU-216: the whole annotation tail is one remnant row, and it is not a duplicate of anything.
  assert.equal(byId["RUFU-216"].status, "drift");
  assert.deepEqual(byId["RUFU-216"].remnants.map((f) => f.name), ["2,3,4)"]);
  assert.equal(byId["RUFU-216"].unmarkedDuplicates.length, 0);

  assert.equal(report.totals.drifted, 3);
  assert.equal(report.totals.remnantRows, 3);
  assert.equal(report.totals.unmarkedDuplicateRows, 13);
  assert.equal(store.diagnostics().updateTask.length, 0, "naming the extremes must not repair them unprompted");
});

test("an ambiguous project identity is refused before any read", async () => {
  const core = await loadCore();
  const store = fakeStore({ rows: [row("RUFU-910", { steps: [step("2)")] })], projectId: "" });

  await assert.rejects(auditStepDrift({ store, core }), /Exact project identity is required/);
  const calls = store.diagnostics();
  assert.equal(calls.listCalls, 0);
  assert.equal(calls.readTaskForMove, 0);
});

test("a store without a raw authoritative read is refused instead of auditing a projection", async () => {
  const core = await loadCore();
  const store = fakeStore({ rows: [row("RUFU-911", { steps: [step("2)")] })] });
  delete store.readTaskForMove;

  await assert.rejects(auditStepDrift({ store, core }), /no raw authoritative task read/);
  assert.equal(store.diagnostics().listCalls, 0);
});

/*
FNXC:StepNameIntegrity 2026-11-20-18:05 (RUFU-625):
An injected fake proves the audit's LOGIC; it cannot prove the audit's PRODUCTION PATH. Every store
method this tool names was chosen against the real `TaskStore`, and a rename or signature change there
would leave all injected tests green while the operator's run threw. So the same surface the fake
implements is asserted on the real class, imported from source: a green fake and a red real surface
cannot both survive this test.
*/
test("every TaskStore surface the audit names exists on the real store class", async () => {
  const storeModule = await tsImport(
    new globalThis.URL("../../packages/core/src/store.ts", import.meta.url).href,
    import.meta.url,
  );
  const methods = [
    "getAsyncLayer",
    "taskDir",
    "listTasks",
    "readTaskForMove",
    "parseStepsFromPrompt",
    "updateTask",
    "logEntry",
  ];
  for (const method of methods) {
    assert.equal(
      typeof storeModule.TaskStore.prototype[method],
      "function",
      `the audit calls store.${method}(); the real TaskStore no longer exposes it`,
    );
  }
});

// FNXC:StepNameIntegrity 2026-12-04-07:10 (RUFU-625, code review P0):
// The injected fake above proves the audit's LOGIC but cannot prove the surface it loads in production.
// In production `core` is `openBackend().core`, i.e. `await import(packages/core/dist/index.js)`
// (scripts/lib/backend-db.mjs), NOT `packages/core/src/tasks/step-parsers.ts`. An ESM barrel re-export must
// name every symbol literally, so a helper exported by the parser module and re-exported only from
// `store.ts` arrives as `undefined` on the object the script actually holds - and lint, typecheck and build
// cannot see a dynamic property read in a `.mjs` file.
//
// Measured consequence of exactly that gap: the first card with a non-empty stored `steps` array threw
// `TypeError: core.isRemediationVerificationGateStep is not a function`, escaping `auditStepDrift` into
// `main().catch`, so the report-only audit printed no report and `--apply` repaired nothing. The only cards
// that survived were the empty-`steps` ones that skip the filter callback - exactly the ones needing no audit.
//
// So the symbol list is SCANNED OUT OF THE SCRIPT'S OWN SOURCE, never hand-maintained: a new `core.foo()`
// call site is covered the moment it is written, the same way the TaskStore assertion above covers store
// renames. The barrel is imported from SOURCE, so a green test cannot be bought with a stale `dist/`.
async function loadRootBarrel() {
  return tsImport(
    new globalThis.URL("../../packages/core/src/index.ts", import.meta.url).href,
    import.meta.url,
  );
}

// Every distinct `core.<symbol>` the audit source names, prose mentions included.
function coreSymbolsNamedByScript() {
  const source = readFileSync(new globalThis.URL("../audit-step-drift.mjs", import.meta.url), "utf-8");
  const pattern = new RegExp("\\bcore\\.([A-Za-z_$][A-Za-z0-9_$]*)", "g");
  return [...new Set([...source.matchAll(pattern)].map((match) => match[1]))].sort();
}

test("every core symbol the audit names resolves on the root barrel the production loader imports", async () => {
  const barrel = await loadRootBarrel();
  const symbols = coreSymbolsNamedByScript();
  // A scan that found nothing would assert nothing and read as green; the scan itself is a subject here.
  assert.ok(symbols.includes("isRemediationVerificationGateStep"), "the scan lost its named witness symbol");
  for (const symbol of symbols) {
    assert.equal(
      typeof barrel[symbol],
      "function",
      `audit-step-drift.mjs calls core.${symbol}(), but packages/core/src/index.ts does not export it - ` +
        "openBackend().core would hold undefined and the operator's run would throw",
    );
  }
});

// The barrel-parity guard this repo owns (gate-barrel-run-audit-parity.test.ts) matches only `./run-audit/`
// specifiers, so a one-sided `./tasks/` export stays green everywhere except the lane that loads the built
// root barrel. This is the end-to-end witness for the operator's actual invocation: `main()` driven by a
// fake `openBackendFn` handing back the REAL root barrel, so the symptom - a TypeError on the first card
// whose stored list is non-empty - is reproduced on the production call path and its absence proven there.
test("main() audits a populated board against the root barrel its production loader serves", async (t) => {
  const barrel = await loadRootBarrel();
  const store = fakeStore({
    rows: [
      // A drifted card: two unjustified rows for one declared heading, both already terminal.
      row("RUFU-900", {
        steps: [step("Preflight"), step("Documentation & Delivery"), step("Documentation & Delivery")],
        currentStep: 1,
      }),
      // The one card class that survived the bug, precisely because it needs no audit.
      row("RUFU-901", { steps: [] }),
    ],
    prompts: { "RUFU-900": [step("Preflight"), step("Documentation & Delivery")] },
  });
  let shutdownCalls = 0;
  const openBackendFn = async () => ({
    store,
    core: barrel,
    shutdown: async () => {
      shutdownCalls += 1;
    },
  });
  const writes = [];
  const stdout = t.mock.method(process.stdout, "write", (chunk) => {
    writes.push(String(chunk));
    return true;
  });

  const report = await main(["--project-root", store.diagnostics().dir], openBackendFn);

  assert.equal(shutdownCalls, 1, "the backend must be shut down on the happy path too");
  assert.equal(report.totals.scanned, 2);
  assert.equal(report.cards.find((card) => card.taskId === "RUFU-900").status, "drift");
  assert.equal(report.cards.find((card) => card.taskId === "RUFU-901").status, "unparsed");
  // The report text is the deliverable; a thrown TypeError printed nothing at all.
  assert.ok(writes.join("").includes("RUFU-900 [drift]"), `no report line reached stdout: ${writes.join("")}`);
  assert.equal(store.diagnostics().updateTask.length, 0, "report-only must write nothing");
  assert.equal(stdout.mock.callCount() > 0, true);
});
