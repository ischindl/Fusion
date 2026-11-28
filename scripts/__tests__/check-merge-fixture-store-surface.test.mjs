import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:10 (RUFU-919):
Companion suite for `scripts/check-merge-fixture-store-surface.mjs`. Every case is driven through
`runSurfaceCheck({ root })` over a synthetic repository written into a temp directory, because the guard's
subject is a *tree*: a unit test of the resolver alone would pass while the file walk, the provenance
binding, and the reporting shape rotted. Each synthetic root carries its own minimal production files, so a
case can change what production reads and see what the fixture therefore owes - the derivation is tested in
both directions, the way `check-move-target-literals.test.mjs` proves its own.

The decisive cases are the three repairs the class already paid for (RUFU-914's merge door, RUFU-686's
epoch seam, RUFU-540's both-at-once), each re-introduced one at a time: a guard that is only tested on
already-green code cannot tell a guard from a no-op. Nothing here asserts that a comment exists; every
assertion is over reported findings, census rows, or exit status.
*/

import {
  ENTRY_POINTS,
  EXEMPTIONS,
  IMMUNE_PROVENANCE,
  LOAD_BEARING,
  NON_LOAD_BEARING,
  ROOT_OVERRIDE_ENV,
  SELECTION_EPOCH_SWEEP,
  SUSPECT_REASONS,
  DEFAULT_ROOT,
  dormantReads,
  exempt,
  formatViolation,
  formatViolations,
  liveReadsByConsumer,
  main,
  requiredReadsFor,
  runSurfaceCheck,
  verifyLoadBearingEntries,
  __internals,
} from "../check-merge-fixture-store-surface.mjs";

const { loadModule, enumerateHandoffs, callsSweep } = __internals;

/* ------------------------------------------------------------------ harness */

/**
 * The three production files the guard's required sets are derived from, reduced to the reads that matter.
 * `storeCallsInFunction` reads these as source text, so a case that wants to move a read only has to edit
 * one of these strings - which is what makes the seam contract testable in both directions.
 */
const PRODUCTION = {
  "packages/engine/src/merge/merger-ai.ts": [
    "export async function assertMergeGateStillOpen(ctx, task) {",
    "  const receipts = await ctx.store.getStaleReviewCallbackWaiverReceipts(task.id);",
    "  const projectId = ctx.store.getProjectId();",
    "  return { receipts, projectId };",
    "}",
    "export async function runAiMerge(store, projectRootDir, taskId, options, deps) {",
    "  const receipts = await store.getStaleReviewCallbackWaiverReceipts(taskId);",
    "  const projectId = store.getProjectId();",
    "  await store.updateTask(taskId, {});",
    "  return { receipts, projectId };",
    "}",
  ].join("\n"),
  "packages/engine/src/merger.ts": [
    "export async function aiMergeTask(store, projectRootDir, taskId) {",
    "  const receipts = await store.getStaleReviewCallbackWaiverReceipts(taskId);",
    "  const projectId = store.getProjectId();",
    "  return { receipts, projectId };",
    "}",
  ].join("\n"),
  "packages/engine/src/self-healing.ts": [
    "export class SelfHealingManager {",
    "  constructor(store, opts) { this.store = store; this.opts = opts; }",
    "  batchWorkflowIrCache() {",
    "    return new EpochedWorkflowIrCache(() => this.store.workflowDefinitionEpoch());",
    "  }",
    "  batchWorkflowSelectionCache() {",
    "    return new EpochedWorkflowSelectionCache(() => this.store.workflowSelectionEpoch());",
    "  }",
    "  async reconcilePlanningAdmissionStalls() {",
    "    const cache = this.batchWorkflowSelectionCache();",
    "    return cache.get(\"x\");",
    "  }",
    "  async recoverMergeableReviewTasks() {",
    "    const ir = this.batchWorkflowIrCache();",
    "    return ir.get(\"y\");",
    "  }",
    "}",
  ].join("\n"),
};

const DOOR = [
  "  getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),",
  "  getProjectId: vi.fn(() => \"test-project\"),",
].join("\n");
const EPOCH = "  workflowDefinitionEpoch: vi.fn(() => 0),";
const SELECTION_EPOCH = "  workflowSelectionEpoch: vi.fn(() => 0),";

let counter = 0;

/** Write a synthetic repository, run the guard over it, and hand the result to `run`; removed on completion. */
async function withRepo(files, run = (r) => r) {
  const root = await mkdtemp(join(tmpdir(), `sfs-${process.pid}-${counter++}-`));
  try {
    for (const [rel, source] of Object.entries({ ...PRODUCTION, ...files })) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, source, "utf8");
    }
    return await run(runSurfaceCheck({ root }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fixturePath = (name) => `packages/engine/src/__tests__/${name}`;
const writeFixture = (name, body) => ({ [fixturePath(name)]: body });
const missing = (result) => result.violations.map((v) => `${v.file}:${v.line} ${v.method}${v.suspect ? " (suspect)" : ""}`);

/* --------------------------------------------------- the failure message shape */

test("a drifted fixture fails with `file:line -> consumer requires <method>`", async () => {
  const result = await withRepo(writeFixture("door.test.ts", [
    "const store = {",
    EPOCH,
    "} as unknown as TaskStore;",
    "await runAiMerge(store, \"/repo\", \"FN-1\");",
  ].join("\n")));
  const lines = result.violations.map(formatViolation);
  assert.equal(result.violations.length, 2);
  assert.ok(
    lines.includes(`${fixturePath("door.test.ts")}:4 -> runAiMerge (merge) requires getStaleReviewCallbackWaiverReceipts`),
    `expected the named failure line, got: ${JSON.stringify(lines)}`,
  );
  assert.ok(lines.some((l) => /-> runAiMerge \(merge\) requires getProjectId$/.test(l)));
  // The line number is the HANDOFF's, not the literal's: the repairer starts at the call site.
  assert.equal(result.violations[0].line, 4);
});

test("an alias binding is followed to the same handoff line (alias indirection)", async () => {
  const result = await withRepo(writeFixture("alias.test.ts", [
    "function makeStore() {",
    "  const store = { getTask: vi.fn() };",
    "  const renamed = store;",
    "  return renamed;",
    "}",
    "await aiMergeTask(makeStore(), \"/repo\", \"FN-2\");",
  ].join("\n")));
  assert.deepEqual(missing(result), [
    `${fixturePath("alias.test.ts")}:6 getStaleReviewCallbackWaiverReceipts`,
    `${fixturePath("alias.test.ts")}:6 getProjectId`,
  ]);
  // The resolver follows the alias all the way down to the literal it lands on, so the provenance names the
  // shape that must be edited - the literal - even though the handoff reached it through two bindings.
  assert.equal(result.census[0].provenance, "literal");
});

test("a factory call site is resolved through its return, not treated as opaque", async () => {
  const result = await withRepo(writeFixture("factory.test.ts", [
    "function makeStore() {",
    "  return {",
    DOOR,
    "  };",
    "}",
    "const manager = new SelfHealingManager(makeStore(), { rootDir: \"/tmp/x\" });",
    "void manager;",
  ].join("\n")));
  assert.deepEqual(missing(result), [`${fixturePath("factory.test.ts")}:7 workflowDefinitionEpoch`]);
  assert.equal(result.census[0].provenance, "literal");
});

test("a spread merge answers with the union of the spread sources", async () => {
  const result = await withRepo(writeFixture("spread.test.ts", [
    "const base = {",
    "  getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),",
    "};",
    "const store = { ...base, getProjectId: vi.fn(() => \"p\") };",
    "await runAiMerge(store, \"/repo\", \"FN-3\");",
    "const thin = { ...base };",
    "await runAiMerge(thin, \"/repo\", \"FN-4\");",
  ].join("\n")));
  // The union answers the first handoff entirely; the second spread-only store still owes the door pair
  // member the base never had.
  assert.deepEqual(missing(result), [`${fixturePath("spread.test.ts")}:7 getProjectId`]);
});

test("one shared-factory repair covers every handoff it feeds (inherit, not duplicate)", async () => {
  const helperSource = (keys) => [
    "export function createMockStore() {",
    "  return {",
    ...keys,
    "  };",
    "}",
  ].join("\n");
  const consumers = {
    ...writeFixture("consumer-a.test.ts", "import { createMockStore } from \"./store-helpers\";\nawait runAiMerge(createMockStore(), \"/repo\", \"FN-A\");\nvoid new SelfHealingManager(createMockStore(), { rootDir: \"/tmp/a\" });"),
    ...writeFixture("consumer-b.test.ts", "import { createMockStore } from \"./store-helpers\";\nawait aiMergeTask(createMockStore(), \"/repo\", \"FN-B\");"),
  };
  // Repaired ONCE, in the helper: two files, two consumers, three handoffs, nothing owed.
  const repaired = await withRepo({ ...writeFixture("store-helpers.ts", helperSource([DOOR, EPOCH])), ...consumers });
  assert.deepEqual(repaired.violations, []);
  assert.equal(repaired.census.length, 3, "three handoffs in two files, one factory repair answering all of them");
  assert.deepEqual([...new Set(repaired.census.map((r) => r.expr))], ["createMockStore()"]);
  /*
   * The inheritance proof, run from the other side: withdraw the door pair from the helper alone and every
   * merge handoff it feeds goes red while the SelfHealingManager handoff stays green (consumer binding), and
   * each finding's patch site is the ONE helper file - so the repair is one edit, not three. The census
   * `provenance` names the shape that must be edited (the object literal), not the call that reached it, so
   * `literal` beside a helper path is the correct answer for a shared factory, and asserting a label here
   * instead of the patch site would pin vocabulary while the inheritance rotted.
   */
  const drifted = await withRepo({ ...writeFixture("store-helpers.ts", helperSource([EPOCH])), ...consumers });
  assert.deepEqual(missing(drifted), [
    `${fixturePath("consumer-a.test.ts")}:2 getStaleReviewCallbackWaiverReceipts`,
    `${fixturePath("consumer-a.test.ts")}:2 getProjectId`,
    `${fixturePath("consumer-b.test.ts")}:2 getStaleReviewCallbackWaiverReceipts`,
    `${fixturePath("consumer-b.test.ts")}:2 getProjectId`,
  ]);
  assert.ok(drifted.violations.every((v) => !v.suspect), "the factory was proved, so these are gaps, not suspects");
  assert.deepEqual([...new Set(drifted.violations.map((v) => v.patch?.file?.split("/").pop()))], ["store-helpers.ts"],
    "every finding points back at the shared helper, which is what makes one repair sufficient");
});

/* ------------------------------------- the three repairs, re-introduced one at a time */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:10 (RUFU-919):
These three cases are why the suite exists. RUFU-914 lost 4 d 18 h to a shared merge-fixture factory frozen
before the merge door grew two reads; RUFU-686 lost a scheduler sweep that died inside its own `catch` on a
store method production had grown; RUFU-540 found both holes at once in a real-git fixture. Re-introducing
each shape here is the only way to know the guard would have caught it - a validator tested exclusively
against the repaired tree proves nothing beyond `0 == 0`.
*/
test("RUFU-914 re-introduced: the shared merge factory without the door pair fires on every handoff it feeds", async () => {
  const result = await withRepo({
    ...writeFixture("merger-test-helpers.ts", [
      "export function createMockStore(overrides = {}) {",
      "  return {",
      "    getTask: vi.fn(),",
      "    ...overrides,",
      "  };",
      "}",
    ].join("\n")),
    ...writeFixture("merger-ai.test.ts", "import { createMockStore } from \"./merger-test-helpers\";\nawait runAiMerge(createMockStore({ getSettings }), \"/repo\", \"FN-914\");"),
  });
  assert.deepEqual(missing(result), [
    `${fixturePath("merger-ai.test.ts")}:2 getStaleReviewCallbackWaiverReceipts`,
    `${fixturePath("merger-ai.test.ts")}:2 getProjectId`,
  ]);
  assert.equal(result.violations.every((v) => !v.suspect), true, "the factory was proved; this is a real gap, not a suspect");
});

test("RUFU-686 re-introduced: a SelfHealingManager store without the epoch seam fires, and only for the sweep-side read", async () => {
  const result = await withRepo(writeFixture("sweep.test.ts", [
    "const store = { getReviewTasks: vi.fn(async () => []) };",
    "const manager = new SelfHealingManager(store, { rootDir: \"/tmp/686\" });",
    "await manager.recoverMergeableReviewTasks();",
  ].join("\n")));
  assert.deepEqual(missing(result), [`${fixturePath("sweep.test.ts")}:2 workflowDefinitionEpoch`]);
  // RUFU-686 refused the sibling seam as dead surface; the guard must agree unless the sweep is driven.
  assert.equal(result.census[0].missing.includes("workflowSelectionEpoch"), false);
});

test("RUFU-540 re-introduced: a real-git fixture missing all three reads fires with all three named", async () => {
  const result = await withRepo(writeFixture("foreign-start-point.real-git.test.ts", [
    "function createStore(task) {",
    "  return {",
    "    getTask: async () => task,",
    "    recordRunAuditEvent: async () => undefined,",
    "  };",
    "}",
    "const store = createStore({ id: \"FN-540\" });",
    "await runAiMerge(store, dir, \"FN-540\");",
    "const manager = new SelfHealingManager(store, { rootDir: dir });",
    "void manager;",
  ].join("\n")));
  assert.deepEqual(missing(result).sort(), [
    `${fixturePath("foreign-start-point.real-git.test.ts")}:8 getProjectId`,
    `${fixturePath("foreign-start-point.real-git.test.ts")}:8 getStaleReviewCallbackWaiverReceipts`,
    `${fixturePath("foreign-start-point.real-git.test.ts")}:9 workflowDefinitionEpoch`,
  ].sort());
});

/* ------------------------------------------------------- empty and real stores */

test("the empty literal `{} as never` is a handoff, not a skip", async () => {
  const result = await withRepo(writeFixture("empty.test.ts", [
    "const manager = new SelfHealingManager({} as never, { rootDir: \"/tmp/empty\" });",
    "void manager;",
  ].join("\n")));
  assert.deepEqual(missing(result), [`${fixturePath("empty.test.ts")}:1 workflowDefinitionEpoch`]);
  assert.equal(result.census[0].provenance, "literal");
});

test("a real TaskStore is immune, and the immunity is named rather than assumed", async () => {
  const result = await withRepo({
    ...writeFixture("real-store.test.ts", [
      "import { TaskStore } from \"@fusion/core\";",
      "const store = new TaskStore();",
      "const manager = new SelfHealingManager(store, { rootDir: \"/tmp/real\" });",
      "void manager;",
    ].join("\n")),
  });
  assert.deepEqual(result.violations, []);
  assert.equal(result.census[0].provenance, "real");
  assert.equal(result.census[0].reason, null, "a real store needs no suspect reason: it is immune by construction");
  assert.ok(IMMUNE_PROVENANCE.real.includes("real TaskStore"));
});

/* ------------------------------------------------------------- minimality */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:10 (RUFU-919):
Minimality is structural, so it is asserted structurally rather than through a mutation flag: a validator
whose permissive mode exits 0 over findings cannot gate anything, so no flag here widens the required set.
The required set is a subset of LOAD_BEARING by construction, and every other unguarded read inside the
same production functions is classified in NON_LOAD_BEARING - demanding a stub for those would be exactly
the dead surface RUFU-686 refused (241 no-op stubs across 126 files for reads no test reaches).
*/
test("minimality: a fixture missing only non-load-bearing reads is not touched", async () => {
  const result = await withRepo(writeFixture("thin.test.ts", [
    "const store = {",
    DOOR,
    EPOCH,
    "};",
    "await runAiMerge(store, \"/repo\", \"FN-M\");",
    "void new SelfHealingManager(store, { rootDir: \"/tmp/m\" });",
  ].join("\n")));
  assert.deepEqual(result.violations, []);
  for (const method of Object.keys(NON_LOAD_BEARING)) {
    assert.equal(requiredReadsFor("merge", true).includes(method), false, `merge must not require ${method}`);
    assert.equal(requiredReadsFor("self-healing", true).includes(method), false, `self-healing must not require ${method}`);
  }
});

test("minimality: no required read exists without a live production seam (both directions)", async () => {
  const required = new Set([...requiredReadsFor("merge", true), ...requiredReadsFor("self-healing", true)]);
  for (const method of required) {
    assert.ok(LOAD_BEARING[method], `${method} is required but pinned to no production call site`);
  }
  // Real tree: every pinned seam still performs its read, and no unclassified read appeared beside it.
  assert.deepEqual(verifyLoadBearingEntries(DEFAULT_ROOT), []);
  // Synthetic tree with the door read removed from production: the pinned entry is now dead and must fail.
  const root = await mkdtemp(join(tmpdir(), `sfs-seam-${process.pid}-`));
  try {
    for (const [rel, source] of Object.entries(PRODUCTION)) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, rel.endsWith("merger-ai.ts") ? source.replace("ctx.store.getStaleReviewCallbackWaiverReceipts(task.id)", "Promise.resolve([])") : source, "utf8");
    }
    const failures = verifyLoadBearingEntries(root);
    assert.ok(failures.some((f) => f.includes("getStaleReviewCallbackWaiverReceipts") && f.includes("no longer calls")), JSON.stringify(failures));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unclassified new production read inside a pinned function is named for classification", async () => {
  const root = await mkdtemp(join(tmpdir(), `sfs-newread-${process.pid}-`));
  try {
    for (const [rel, source] of Object.entries(PRODUCTION)) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, rel.endsWith("merger.ts") ? source.replace("return { receipts, projectId };", "await store.reconcileSomethingNew(taskId);\n  return { receipts, projectId };") : source, "utf8");
    }
    const failures = verifyLoadBearingEntries(root);
    assert.ok(failures.some((f) => f.includes("reconcileSomethingNew") && f.includes("classify it")), JSON.stringify(failures));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ----------------------------------------------------------- fail-closed paths */

test("an unresolvable receiver is a suspect that FAILS the run, never an ok", async () => {
  const result = await withRepo(writeFixture("opaque.test.ts", [
    "import { buildStore } from \"./somewhere-else\";",
    "await runAiMerge(buildStore(), \"/repo\", \"FN-S\");",
    "const viaParam = (store) => new SelfHealingManager(store, { rootDir: \"/tmp/s\" });",
    "void viaParam;",
  ].join("\n")));
  // One suspect row per handoff, carrying every member it cannot prove: a suspect is one unproven store, not
  // N findings, so the count is handoffs and the candidate list is the debt.
  assert.equal(result.violations.length, 2);
  assert.equal(result.violations.reduce((n, v) => n + v.candidates.length, 0), 3, "door pair + epoch seam");
  assert.equal(result.violations.every((v) => v.suspect), true);
  const lines = result.violations.map(formatViolation);
  assert.ok(lines.every((l) => l.includes("cannot prove it answers")), JSON.stringify(lines));
  for (const v of result.violations) assert.ok(SUSPECT_REASONS.includes(v.reason), `unknown suspect reason: ${v.reason}`);
});

test("a computed key is a suspect: the guard cannot enumerate what the literal spreads", async () => {
  const result = await withRepo(writeFixture("computed.test.ts", [
    "const key = \"getProjectId\";",
    "const store = {",
    DOOR.split("\n")[0],
    "  [key]: vi.fn(() => \"p\"),",
    "};",
    "await runAiMerge(store, \"/repo\", \"FN-C\");",
  ].join("\n")));
  assert.ok(result.violations.some((v) => v.suspect && v.reason === "computed-key"), missing(result).join(", "));
});

test("the suspect reason vocabulary may only shrink: every reason the guard can emit is declared", async () => {
  const result = await withRepo({
    ...writeFixture("vocab.test.ts", [
      "const holder = { store: {} };",
      "void new SelfHealingManager(holder.store, { rootDir: \"/tmp/v\" });",
      "const emit = (s) => runAiMerge(s, \"/repo\", \"FN-V\");",
      "void emit;",
      "const { task } = {};",
      "void new SelfHealingManager(Object.assign({}, task), { rootDir: \"/tmp/v2\" });",
    ].join("\n")),
  });
  const emitted = new Set(result.violations.map((v) => v.reason));
  for (const reason of emitted) assert.ok(SUSPECT_REASONS.includes(reason), `undeclared suspect reason: ${reason}`);
  assert.ok(emitted.size >= 2, `expected more than one suspect class, got ${[...emitted]}`);
});

/* ------------------------------------------- required-set binding (both directions) */

test("the selection epoch is required only where the file drives the sweep that reads it", async () => {
  const drives = await withRepo(writeFixture("drives.test.ts", [
    "const store = {",
    EPOCH,
    "};",
    "const manager = new SelfHealingManager(store, { rootDir: \"/tmp/d\" });",
    `await manager.${SELECTION_EPOCH_SWEEP}();`,
  ].join("\n")));
  assert.deepEqual(missing(drives), [`${fixturePath("drives.test.ts")}:4 workflowSelectionEpoch`]);

  const mentions = await withRepo(writeFixture("mentions.test.ts", [
    `// this harness deliberately does not drive ${SELECTION_EPOCH_SWEEP}; see RUFU-686 on why the seam is dead here`,
    "const store = {",
    EPOCH,
    "};",
    "void new SelfHealingManager(store, { rootDir: \"/tmp/n\" });",
  ].join("\n")));
  assert.deepEqual(mentions.violations, [], "prose beside a fixture must not widen what the fixture owes");
  assert.equal(mentions.census[0].provenance, "literal");
});

test("the required-set derivation binds each consumer to its own reads", () => {
  assert.deepEqual(requiredReadsFor("merge", false), ["getStaleReviewCallbackWaiverReceipts", "getProjectId"]);
  assert.deepEqual(requiredReadsFor("self-healing", false), ["workflowDefinitionEpoch"]);
  assert.deepEqual(requiredReadsFor("self-healing", true), ["workflowDefinitionEpoch", "workflowSelectionEpoch"]);
  assert.deepEqual(requiredReadsFor("unknown-consumer", true), ["workflowDefinitionEpoch"], "an unbound consumer must not inherit the merge door");
  assert.deepEqual(ENTRY_POINTS.map((e) => `${e.callee}:${e.kind}:${e.arg}`), ["runAiMerge:call:0", "aiMergeTask:call:0", "SelfHealingManager:new:0"]);
});

test("a string mentioning an entry point is not a call site", async () => {
  const result = await withRepo(writeFixture("quoted.test.ts", [
    "expect(source).toContain(\"new SelfHealingManager(store, {\");",
    "const other = 1;",
    "void other;",
  ].join("\n")));
  assert.deepEqual(result.census, []);
  assert.deepEqual(result.violations, []);
});

test("the AST probe, not the file's prose, decides what a fixture owes", () => {
  // The guard's own source is read only to prove that the mechanism it forbids in others is absent here.
  const src = readFileSync(join(DEFAULT_ROOT, "scripts/check-merge-fixture-store-surface.mjs"), "utf8");
  assert.match(src, /import ts from "typescript";/, "the tree is read through the compiler's parser");
  assert.match(src, /ts\.isCallExpression\(/, "membership is decided by AST call shapes, not by the file's words");
  assert.doesNotMatch(src, /\bchild_process\b|execSync|\bspawnSync\b/, "the guard never evaluates the tree it reads");
  assert.doesNotMatch(src, /from "node:test"|require\("vitest"\)/, "the guard never runs the tests it reads");
  const mod = loadModule(join(DEFAULT_ROOT, "packages/engine/src/__tests__/self-healing-planning-admission-stall.test.ts"));
  assert.equal(callsSweep(mod, SELECTION_EPOCH_SWEEP), true, "the fixture that drives the sweep must be recognised as doing so");
  assert.ok(enumerateHandoffs(mod).length >= 1);
});

/* --------------------------------------------------------------- exemption list */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:10 (RUFU-919):
Contract 5: a required read is waived only by a named entry that carries the flow proof, and the list may
only shrink. The shape is asserted here (one file, one read, a proof sentence naming the guard and the
evidence) so an entry cannot be added as a way to make a finding disappear without saying why. The real
tree is also asked to still NEED every entry: `formatViolations` reports an unused waiver as a finding, and
an exemption that no longer fires is a lie about a hole that has since closed.
*/
test("every exemption is shaped like a proof and is still consumed by the real tree", () => {
  assert.ok(EXEMPTIONS.length <= 1, `the exemption list may only shrink; it holds ${EXEMPTIONS.length}`);
  for (const entry of EXEMPTIONS) {
    assert.equal(typeof entry.file, "string");
    assert.ok(entry.file.startsWith("packages/"), "an exemption names exactly one file");
    assert.equal(typeof entry.method, "string");
    assert.ok(Object.hasOwn(LOAD_BEARING, entry.method), `${entry.method} is not a required read, so nothing needs waiving`);
    assert.ok(entry.proof.length > 80, "an exemption must carry a flow proof, not a shrug");
    assert.ok(exempt(entry.file, entry.method) === entry);
    assert.equal(exempt(entry.file, "getProjectId"), undefined, "one read per entry: an exemption may not blanket a file");
  }
  const real = runSurfaceCheck({ root: DEFAULT_ROOT });
  assert.deepEqual(formatViolations(real).filter((l) => l.includes("may only shrink")), [], "an exemption that no longer fires must be deleted");
  assert.deepEqual(formatViolations(real), [], "the repaired tree must be green: this is the guard's own regression guard");
});

/* ------------------------------------------------- guarded production reads */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:40 (RUFU-919):
Both spellings of "the consumer tolerates the member missing" must NOT create a fixture obligation:
optional chaining and a `typeof` presence test. Requiring a stub there is the dead surface RUFU-686
refused, and the state is reported through `dormantReads()` rather than being silent, so a pinned seam
that has gone quiet is visible in `--report` instead of looking enforced.
*/
async function withProduction(patch, fixtureBody) {
  const files = {};
  for (const [rel, src] of Object.entries(PRODUCTION)) files[rel] = patch(rel, src);
  return withRepo({ ...files, ...writeFixture("guarded.test.ts", fixtureBody) }, (r) => ({
    /*
     * `withRepo` removes its temp root on the way out, so any question about PRODUCTION has to be asked
     * while the tree still exists. Asked after the return, the guard's fail-closed arm answers "every read
     * live" - which is the right answer for an unreadable tree and a silently useless assertion about a
     * patched one.
     */
    ...r,
    live: liveReadsByConsumer(r.root),
    dormant: dormantReads(r.root),
  }));
}

/** Guard the receipt read at EVERY seam that pins it; one unguarded seam elsewhere keeps it required (see the next case). */
const OPTIONALIZED = (rel, src) => (/merger/.test(rel) ? src.replace(/((?:ctx\.)?store)\.getStaleReviewCallbackWaiverReceipts\(/g, "$1.getStaleReviewCallbackWaiverReceipts?.(") : src);
const TYPEOF_GUARDED = (rel, src) => (/merger/.test(rel)
  ? src.replace(/await ((?:ctx\.)?store)\.getStaleReviewCallbackWaiverReceipts\(([^)]*)\)/g,
    (_m, recv, args) => `(typeof ${recv}.getStaleReviewCallbackWaiverReceipts === "function" ? await ${recv}.getStaleReviewCallbackWaiverReceipts(${args}) : [])`)
  : src);

test("an optional-chained production read is not required of a fixture", async () => {
  const fixture = ["const store = {", EPOCH, "};", "await runAiMerge(store, \"/repo\", \"FN-G1\");"].join("\n");
  const result = await withProduction(OPTIONALIZED, fixture);
  assert.deepEqual(missing(result), [`${fixturePath("guarded.test.ts")}:4 getProjectId`], "only the still-unguarded door member is owed");
  assert.deepEqual(result.seamFailures, [], "the calls still exist, so no pinned seam is reported dead");
  const live = result.live;
  assert.equal(live.merge.has("getStaleReviewCallbackWaiverReceipts"), false);
  assert.ok(result.dormant.some((d) => d.method === "getStaleReviewCallbackWaiverReceipts"), "the dormancy is reported, not silent");
});

test("a typeof-guarded production read is not required of a fixture", async () => {
  const fixture = ["const store = {", EPOCH, "};", "await runAiMerge(store, \"/repo\", \"FN-G2\");"].join("\n");
  const result = await withProduction(TYPEOF_GUARDED, fixture);
  assert.deepEqual(missing(result), [`${fixturePath("guarded.test.ts")}:4 getProjectId`]);
  assert.deepEqual(result.seamFailures, [], "the call still happens, so the pinned seam is not dead - only guarded");
  assert.equal(result.live.merge.has("getStaleReviewCallbackWaiverReceipts"), false);
});

test("a guarded read at one seam does not disarm the others, and an unreadable seam never disarms anything", async () => {
  // assertMergeGateStillOpen goes guarded while runAiMerge and aiMergeTask stay unguarded: the member is
  // still load-bearing, because liveness is "any seam performs it unguarded", not "every seam does".
  const fixture = ["const store = {", DOOR, EPOCH, "};", "await runAiMerge(store, \"/repo\", \"FN-G3\");"].join("\n");
  const patched = await withRepo({
    "packages/engine/src/merge/merger-ai.ts": PRODUCTION["packages/engine/src/merge/merger-ai.ts"]
      .replace("const receipts = await ctx.store.getStaleReviewCallbackWaiverReceipts(task.id);", "const receipts = await ctx.store.getStaleReviewCallbackWaiverReceipts?.(task.id);"),
    ...writeFixture("guarded-partial.test.ts", fixture),
  }, (r) => ({ ...r, live: liveReadsByConsumer(r.root) }));
  assert.deepEqual(patched.violations, [], "the door pair is answered here and stays required");
  assert.equal(patched.live.merge.has("getStaleReviewCallbackWaiverReceipts"), true);
  // A root whose production files are missing keeps the FULL required set: an unreadable seam must never
  // read as "nothing is owed", which would fail open on exactly the tree that is already broken.
  const bare = await mkdtemp(join(tmpdir(), `sfs-bare-${process.pid}-`));
  try {
    const rel = fixturePath("bare.test.ts");
    await mkdir(dirname(join(bare, rel)), { recursive: true });
    await writeFile(join(bare, rel), "const store = { getTask: vi.fn() };\nawait runAiMerge(store, \"/repo\", \"FN-H\");", "utf8");
    const headless = runSurfaceCheck({ root: bare });
    assert.deepEqual(missing(headless).map((m) => m.split(" ")[1]).sort(), ["getProjectId", "getStaleReviewCallbackWaiverReceipts"]);
    assert.ok(headless.seamFailures.length > 0, "the missing production files are still reported, so the run cannot pass");
  } finally {
    await rm(bare, { recursive: true, force: true });
  }
});

test("a store built by Object.assign over a shared factory inherits the factory's reads", async () => {
  const result = await withRepo({
    ...writeFixture("store-helpers.ts", ["export function createMockStore() {", "  return {", DOOR, "  };", "}"].join("\n")),
    ...writeFixture("assign.test.ts", [
      "import { createMockStore } from \"./store-helpers\";",
      "const store = Object.assign(createMockStore(), { extra: vi.fn() });",
      "await runAiMerge(store, \"/repo\", \"FN-AS\");",
    ].join("\n")),
  });
  assert.deepEqual(result.violations, [], "the assign TARGET is answered by the factory it wraps, not reported as opaque");
  assert.equal(result.census[0].provenance, "literal");
});

/* ---------------------------------------------------------------- end-to-end */

/*
FNXC:MergeFixtureStoreSurface 2026-11-28-15:40 (RUFU-919):
The check path, not just the helpers: `main()` is what the blocking chain runs, so the end-to-end case
asserts its exit code and the exact text a repairer would read. Nothing here shells out - the contract
forbids the guard spawning subprocesses, and the exit code is main()'s return value by construction.
*/
test("end to end over the override root: the run exits non-zero naming the missing method", async () => {
  const root = await mkdtemp(join(tmpdir(), `sfs-e2e-${process.pid}-`));
  const previous = process.env[ROOT_OVERRIDE_ENV];
  const seen = [];
  const realError = console.error;
  try {
    const rel = fixturePath("e2e.test.ts");
    await mkdir(dirname(join(root, rel)), { recursive: true });
    // Production files are present, so liveness is derived from the real shape, not defaulted.
    for (const [p, src] of Object.entries(PRODUCTION)) {
      await mkdir(dirname(join(root, p)), { recursive: true });
      await writeFile(join(root, p), src, "utf8");
    }
    await writeFile(join(root, rel), ["const store = { getTask: vi.fn() };", "void new SelfHealingManager(store, { rootDir: \"/tmp/e2e\" });"].join("\n"), "utf8");
    process.env[ROOT_OVERRIDE_ENV] = root;
    console.error = (...args) => seen.push(args.join(" "));
    const code = main([]);
    console.error = realError;
    assert.equal(code, 1, "the chain's exit code is non-zero");
    const out = seen.join("\n");
    assert.ok(out.includes(`${rel}:2 -> SelfHealingManager (self-healing) requires workflowDefinitionEpoch`), out);
    assert.ok(out.includes("docs/testing.md"), "the failure line carries the repair order the spec promises");
  } finally {
    console.error = realError;
    if (previous === undefined) delete process.env[ROOT_OVERRIDE_ENV];
    else process.env[ROOT_OVERRIDE_ENV] = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("the guard reads the tree named by the override environment, not its own checkout", async () => {
  const root = await mkdtemp(join(tmpdir(), `sfs-env-${process.pid}-`));
  const previous = process.env[ROOT_OVERRIDE_ENV];
  try {
    const rel = fixturePath("env.test.ts");
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), "await runAiMerge({}, \"/repo\", \"FN-E\");", "utf8");
    process.env[ROOT_OVERRIDE_ENV] = root;
    const result = runSurfaceCheck();
    assert.deepEqual([...new Set(result.violations.map((v) => v.file))], [rel]);
    assert.equal(result.violations.length, 2, "the empty literal owes the whole merge door");
  } finally {
    if (previous === undefined) delete process.env[ROOT_OVERRIDE_ENV];
    else process.env[ROOT_OVERRIDE_ENV] = previous;
    await rm(root, { recursive: true, force: true });
  }
});
