import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
Companion suite for `scripts/check-no-duplicate-test-object-keys.mjs`. Every positive and negative control is
driven from a fixture string through the in-memory `scanFileContent` seam, so the decision table is proven
without a scratch repository; exactly one test touches the real `git ls-files` path, and one writes a scratch
`*.test.ts` in a temp directory to prove `scanFiles` reads disk rather than trusting its input list.
No test here asserts that an FNXC comment exists - these assert parser-visible behavior only.
*/

import {
  ALLOWLIST_PATH,
  DUPLICATE_FINDING,
  PARSE_ERROR_FINDING,
  buildAllowlist,
  formatFailureMessage,
  isScanTarget,
  listTrackedTargets,
  loadAllowlistEntries,
  scanFileContent,
  scanFiles,
} from "../check-no-duplicate-test-object-keys.mjs";

const clean = { allowlistEntries: [] };
const TEST_PATH = "packages/engine/src/__tests__/fixture.test.ts";

/** The three key names the intake measured in `unrun-pre-merge-gate-wedge.test.ts`, in their historical spellings. */
const HISTORICAL = {
  workflowDefinitionEpoch: [
    "const store = {",
    "  workflowDefinitionEpoch: vi.fn(() => 0),",
    "  other: 1,",
    "  workflowDefinitionEpoch: vi.fn(() => 0),",
    "} as any;",
  ].join("\n"),
  getStaleReviewCallbackWaiverReceipts: [
    "const store = {",
    "  getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]),",
    "  getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),",
    "} as any;",
  ].join("\n"),
  getProjectId: [
    "const store = {",
    '  getProjectId: vi.fn().mockReturnValue("test-project"),',
    '  getProjectId: vi.fn(() => "fn-9243"),',
    "} as any;",
  ].join("\n"),
};

test("positive control: the same-value spelling (workflowDefinitionEpoch) is reported", async () => {
  const findings = await scanFileContent(HISTORICAL.workflowDefinitionEpoch, TEST_PATH, clean);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].type, DUPLICATE_FINDING);
  assert.equal(findings[0].key, "workflowDefinitionEpoch");
});

test("positive control: same result in a different double form is still reported", async () => {
  const findings = await scanFileContent(HISTORICAL.getStaleReviewCallbackWaiverReceipts, TEST_PATH, clean);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, "getStaleReviewCallbackWaiverReceipts");
});

test("positive control: the divergent-value spelling (getProjectId) is reported at the surviving declaration", async () => {
  const findings = await scanFileContent(HISTORICAL.getProjectId, TEST_PATH, clean);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, "getProjectId");
  // An object literal keeps the LAST declaration, so the warning must point at the line that wins -
  // line 3 here, not the dead line 2. A report naming the dead line would send a fixer to delete the
  // value the product actually calls.
  assert.equal(findings[0].lineNumber, 3);
});

test("positive control: a duplicate nested inside a fixture helper under __tests__ is reported", async () => {
  const source = ["export function createMockStore() {", "  return { store: { getProjectId: () => 'a', getProjectId: () => 'b' } };", "}"].join("\n");
  const findings = await scanFileContent(source, "packages/engine/src/__tests__/executor-test-helpers.ts", clean);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, "getProjectId");
});

test("positive control: quoted-vs-bare, shorthand, vi.mock factory and call-argument literals are all reported", async () => {
  const cases = [
    ['const o = { "a": 1, a: 2 };', "a"],
    ["const a = 1; const o = { a, a };", "a"],
    ["vi.mock('@fusion/engine', () => ({ createTaskCreateTool: vi.fn(), createTaskCreateTool: vi.fn(() => ({})) }));", "createTaskCreateTool"],
    ["recoverContamination({ id: 'FN-1', column: 'in-review', column: 'todo' } as any, opts);", "column"],
  ];
  for (const [source, key] of cases) {
    const findings = await scanFileContent(source, TEST_PATH, clean);
    assert.equal(findings.length, 1, `expected one finding for: ${source.slice(0, 40)}`);
    assert.equal(findings[0].key, key);
  }
});

test("positive control: a .test.tsx fixture is read with a JSX-aware loader", async () => {
  const source = [
    "export const Row = () => (",
    "  <div data-x={{ projectId: 'a', projectId: 'b' }} />",
    ");",
  ].join("\n");
  const findings = await scanFileContent(source, "packages/dashboard/app/__tests__/Row.test.tsx", clean);
  assert.equal(findings.length, 1, "a tsx file read with the ts loader would surface as a parse error, not a finding");
  assert.equal(findings[0].key, "projectId");
});

test("negative controls: legal shapes that only look doubled produce nothing", async () => {
  const cases = [
    "const p = { a: 1 }; const q = { a: 2 };",
    "const arr = [1, 1];",
    "const o = { get x() { return 1; }, set x(v) { void v; } };",
    "interface I { a: string; a: number; }",
    "type T = { a: string; a: number };",
    "const k1 = 'a'; const k2 = 'b'; const o = { [k1]: 1, [k2]: 2 };",
    "const s = {}; Object.assign(s, { a: 1 }); Object.assign(s, { a: 2 });",
    "const o = { nested: { a: 1 }, other: { a: 2 } };",
  ];
  for (const source of cases) {
    const findings = await scanFileContent(source, TEST_PATH, clean);
    assert.deepEqual(findings, [], `expected clean for: ${source.slice(0, 44)}`);
  }
});

test("negative control: a getter and setter pair with the same name is not a duplicate", async () => {
  const findings = await scanFileContent("const o = { get x() { return 1; }, set x(v) { void v; } };", TEST_PATH, clean);
  assert.deepEqual(findings, []);
});

test("scope boundary: duplicate class members are out of this guard's scope by decision", async () => {
  // esbuild reports a `duplicate-class-member` warning for this shape under a DIFFERENT message id. The
  // intake's class is a duplicated key inside one object literal, so this guard filters its own id and
  // leaves class bodies to their own future owner. Locked here so the omission reads as a decision.
  const findings = await scanFileContent("class C { m() {} m() {} }", TEST_PATH, clean);
  assert.deepEqual(findings, []);
});

test("scan-set boundary: non-test sources and configs are never read", async () => {
  const src = "const o = { a: 1, a: 2 };";
  assert.equal(isScanTarget("packages/engine/src/store.ts"), false);
  assert.equal(isScanTarget("packages/engine/vitest.config.ts"), false);
  assert.equal(isScanTarget("packages/engine/src/__tests__/executor-test-helpers.ts"), true);
  assert.equal(isScanTarget("packages/dashboard/app/components/Widget.test.tsx"), true);
  assert.equal(isScanTarget("packages/engine/src/__tests__/data.json"), false);

  for (const path of ["packages/engine/src/store.ts", "packages/engine/vitest.config.ts"]) {
    assert.deepEqual(await scanFileContent(src, path, clean), [], path);
  }
});

test("blind spots locked as measured gaps: spread shadowing, numeric keys, same-const computed keys", async () => {
  // These three emit NO parser warning at all, so the guard provably cannot see them. If esbuild ever starts
  // warning on one, this test goes red and the guard gets wider - a gap that fails loudly is not a silent gap.
  const spread = "const CONST = { projectId: 'live' }; const o = { projectId: 'dead', ...CONST };";
  const numeric = "const o = { 1: 'a', 1: 'b' };";
  const computed = "const k = 'a'; const o = { [k]: 1, [k]: 2 };";
  assert.deepEqual(await scanFileContent(spread, TEST_PATH, clean), [], "spread shadowing is a documented gap");
  assert.deepEqual(await scanFileContent(numeric, TEST_PATH, clean), [], "numeric-key duplication is a documented gap");
  assert.deepEqual(await scanFileContent(computed, TEST_PATH, clean), [], "computed-key duplication is a documented gap");
});

test("a file this check cannot parse is a finding, never a silent pass", async () => {
  const findings = await scanFileContent("const o = { a: 1,;;; }; function ( {", TEST_PATH, clean);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].type, PARSE_ERROR_FINDING);
  assert.equal(findings[0].key, null);
});

test("key-level waiver silences exactly one key and leaves a sibling duplicate red", async () => {
  const source = ["const o = {", "  a: 1, a: 2,", "  b: 1, b: 2,", "};"].join("\n");
  const waived = await scanFileContent(source, TEST_PATH, {
    allowlistEntries: [{ file: TEST_PATH, key: "a", reason: "RUFU-0000 deferred repair", allowlistedAt: "2026-11-24" }],
  });
  assert.equal(waived.length, 1);
  assert.equal(waived[0].key, "b");

  const both = await scanFileContent(source, TEST_PATH, {
    allowlistEntries: [
      { file: TEST_PATH, key: "a", reason: "RUFU-0000 deferred repair", allowlistedAt: "2026-11-24" },
      { file: TEST_PATH, key: "b", reason: "RUFU-0001 deferred repair", allowlistedAt: "2026-11-24" },
    ],
  });
  assert.deepEqual(both, []);
});

test("whole-file waiver is reserved for the parse-error branch and silences it", async () => {
  const unparseable = "const o = { a: 1,;;; }; function ( {";
  const entry = { file: TEST_PATH, reason: "RUFU-0002 file is unreadable by this parser", allowlistedAt: "2026-11-24" };
  const waived = await scanFileContent(unparseable, TEST_PATH, { allowlistEntries: [entry] });
  assert.deepEqual(waived, []);

  // A whole-file waiver must NOT silence a duplicate in a file the parser CAN read: the waiver exists for
  // unreadability, and letting it swallow real findings is how a waiver list rots into a lint-off switch.
  const readable = await scanFileContent("const o = { a: 1, a: 2 };", TEST_PATH, { allowlistEntries: [entry] });
  assert.equal(readable.length, 1);
});

test("buildAllowlist refuses entries that cannot carry their own justification", () => {
  assert.throws(() => buildAllowlist([{ file: "a.test.ts" }]), /must include a non-empty reason/);
  assert.throws(() => buildAllowlist([{ reason: "because" }]), /must include a non-empty file/);
  assert.throws(() => buildAllowlist([{ file: "a.test.ts", reason: "r", key: "  " }]), /non-empty key or omit it/);

  const allowlist = buildAllowlist([
    { file: "a.test.ts", reason: "r1" },
    { file: "b.test.ts", reason: "r2", key: "k" },
  ]);
  assert.deepEqual([...allowlist.files], ["a.test.ts"]);
  assert.deepEqual([...allowlist.keys.get("b.test.ts")], ["k"]);
  assert.equal(allowlist.waivers.length, 2);
});

test("loadAllowlistEntries treats an absent waiver file as honest absence and a broken one as fatal", () => {
  assert.deepEqual(loadAllowlistEntries("scripts/lib/definitely-not-a-real-allowlist.json"), []);
  assert.throws(() => loadAllowlistEntries("package.json"), /must contain an entries array|is not valid JSON/);
});

test("the shipped allowlist is well-formed and every waiver can explain itself", async () => {
  const entries = loadAllowlistEntries(ALLOWLIST_PATH);
  assert.ok(Array.isArray(entries), `${ALLOWLIST_PATH} must carry an entries array`);
  for (const entry of entries) {
    assert.ok(typeof entry.file === "string" && entry.file.length > 0, "every waiver names a file");
    assert.ok(typeof entry.reason === "string" && entry.reason.trim().length > 0, `waiver for ${entry.file} needs a reason`);
    if (entry.key === undefined) {
      assert.match(entry.reason, /parse|unreadab/i, `whole-file waiver for ${entry.file} must justify unreadability`);
    }
  }
});

test("failure message names file, line, key, the measured origin, the waiver file, and the blind spot", async () => {
  const findings = await scanFileContent(HISTORICAL.getProjectId, TEST_PATH, clean);
  const waived = [{ filePath: TEST_PATH, key: "z", type: DUPLICATE_FINDING, reason: "RUFU-0003 named repair" }];
  const message = formatFailureMessage(findings, waived);
  assert.match(message, /packages\/engine\/src\/__tests__\/fixture\.test\.ts:3/);
  assert.match(message, /\[getProjectId\]/);
  assert.match(message, /unrun-pre-merge-gate-wedge\.test\.ts/);
  assert.match(message, /last one wins|LAST declaration/i);
  assert.ok(
    message.includes(ALLOWLIST_PATH),
    `the failure message must name the waiver file ${ALLOWLIST_PATH}`,
  );
  assert.match(message, /spread/);
  assert.match(message, /RUFU-0003 named repair/);
});

test("scanFiles reads the files it is handed from disk, including a scratch test file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fusion-dup-keys-"));
  try {
    await mkdir(join(dir, "src", "__tests__"), { recursive: true });
    const scratch = join(dir, "src", "__tests__", "scratch.test.ts");
    await writeFile(scratch, "const store = { getProjectId: () => 'a', getProjectId: () => 'b' };\n", "utf8");
    const { findings, scanned, waivedFindings } = await scanFiles([scratch]);
    assert.equal(scanned, 1);
    assert.deepEqual(waivedFindings, []);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].filePath, scratch);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("real tracked tree: the git ls-files scan set is populated and carries zero findings", async () => {
  // The one test that runs the real path. It costs a few seconds and duplicates what the gate chain member
  // measures, but it is the only place that proves the shipped repository is clean THROUGH the same code the
  // waiver tests describe, so a guard that quietly scanned nothing can never look green here.
  const files = listTrackedTargets();
  assert.ok(files.length > 1000, `expected a broad scan set, got ${files.length}`);
  assert.ok(
    files.includes("packages/engine/src/__tests__/unrun-pre-merge-gate-wedge.test.ts"),
    "the file this class was filed from must be inside the scan set",
  );
  for (const file of files) {
    assert.equal(isScanTarget(file), true, `${file} escaped the scan-target filter`);
  }

  const { findings, scanned } = await scanFiles(files);
  assert.equal(scanned, files.length);
  assert.deepEqual(
    findings.map((finding) => `${finding.filePath}:${finding.lineNumber} ${finding.key ?? finding.text}`),
    [],
  );
});
