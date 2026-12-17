/*
FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615):
PER-CALLER READ-SHAPE GUARD.

RUFU-615 made `excludeLog: true` effective while deriving, which turned the log column from a hidden
constant into a per-call decision. That decision is now load-bearing in BOTH directions:

  * a sweep that reads neither `log` nor a derived badge should not pay for a 31 MB column, and
  * a consumer that pattern-matches log CONTENT must keep receiving it — silently dropping it is the
    same class of bug as a blanked badge, only quieter, because the card still renders.

Each row below therefore states the shape AND its justification, and the retentions are asserted as
hardly as the switches: a future "consistency" edit that adds `excludeLog` to a retaining caller fails
here rather than in production three weeks later. The justifications are the field audits already
written at each call site; this test is what stops them from going stale.
*/

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

/**
 * The options object of the FIRST `listTasks({...})` call at or after `marker`, balanced-brace sliced.
 * Anchoring on a marker rather than a line number keeps the guard alive across edits, and slicing to
 * the closing brace means it asserts ONE call's shape, not the file's general vibe.
 */
function listTasksOptionsAt(file: string, marker: string): string {
  const src = readFileSync(file, "utf8");
  const at = src.indexOf(marker);
  expect(at, `${file} no longer contains the audit text "${marker.slice(0, 60)}…" — the call site moved; ` 
    + `update this guard in the same change that moves it`).toBeGreaterThan(-1);
  const open = src.indexOf("listTasks({", at);
  expect(open, `no listTasks({ call after the marker in ${file}`).toBeGreaterThan(at);
  return sliceBalancedObject(src, open + "listTasks(".length);
}

/*
FNXC:TaskLogProjections 2026-12-01-23:12 (RUFU-1207 merge):
A read shape can move out of the call site into a factory without changing what the caller asks for.
RUFU-1207's single-board-read pass (AC4) collapsed the scheduler tick's dispatch sweep AND its post-sweep
re-read onto `schedulerBoardRead()`, so an inline `listTasks({` anchor at either site now lands on the
NEXT read in the file and measures the wrong call — which is how this guard went red over an unchanged
shape. Anchor the factory itself, and pin that both call sites still route through it so neither can
quietly grow its own inline read again.
*/
function returnedObjectAt(file: string, marker: string): string {
  const src = readFileSync(file, "utf8");
  const at = src.indexOf(marker);
  expect(at, `${file} no longer contains "${marker.slice(0, 60)}…" — the read-shape factory moved; ` 
    + `update this guard in the same change that moves it`).toBeGreaterThan(-1);
  const open = src.indexOf("return {", at);
  expect(open, `no returned object literal after the marker in ${file}`).toBeGreaterThan(at);
  return sliceBalancedObject(src, open + "return".length);
}

/** Balanced-brace slice of the object literal whose opening `{` sits at `index`. */
function sliceBalancedObject(src: string, index: number): string {
  let depth = 0;
  let i = index;
  const start = i + 1;
  for (; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return src.slice(start, i);
}

describe("board-shaped engine reads carry the read shape their consumer audit justifies", () => {
  /*
  Switched to `excludeLog: true` by measurement. Each entry's marker is a fragment of the FNXC field
  audit at that site, so if someone rewrites the audit without carrying the shape forward, the guard
  fails and says so instead of quietly losing the byte saving.
  */
  const switched: Array<{ file: string; marker: string; label: string }> = [
    { file: SRC("healing/gridlock-detector.ts"), label: "gridlock 5 s sweep", marker: "The 5 s sweep reads persisted fields only" },
    { file: SRC("triage.ts"), label: "planning-admission refresh", marker: "A whole-board read whose only job is to find plannable cards" },
    { file: SRC("triage.ts"), label: "stale-planning sweep", marker: "This sweep filters on `status`, keys by `id`" },
    { file: SRC("triage.ts"), label: "triage poll/discovery", marker: "The engine's hottest board read" },
  ];

  for (const { file, marker, label } of switched) {
    it(`${label} reads with no log column and no per-row derivation`, () => {
      const options = listTasksOptionsAt(file, marker);
      expect(options, `${label} must stop selecting the log column`).toContain("excludeLog: true");
      expect(options, `${label} reads no derived badge, so derivation stays off`).toContain("derive: false");
    });
  }

  /*
  FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6):
  The one RETENTION this file carried — the project-engine lane-role read "keeping the log because a
  consumer pattern-matches its content" — is RETIRED, and its guard row goes with it. The retention was
  already false of the code it read ever since RUFU-584 inverted the default (the lane-role read has
  been log-free since, `const excludeLog = opts.includeLog !== true;`, pinned by the dedicated
  `lane-role-read-log-projection.test.ts`), and RUFU-635 moved the one log-CONTENT consumer (the
  verification-buffer predicate) onto the projected marker signal. The replacement invariant is
  asserted below as hard as the retention ever was: no list-loaded read in project-engine.ts greps log
  content, and the single retained log reader is a named single-row helper.
  */

  /*
  FNXC:TaskLogProjections 2026-12-01-23:12 (RUFU-1207 merge):
  The two scheduler rows this replaces were pinned inline until RUFU-1207 collapsed both board reads onto
  one factory. Counting the shared call is what proves BOTH the dispatch sweep and the post-sweep re-read
  still carry the audited shape — the re-read's text is a suffix of the sweep's, so a per-site `indexOf`
  would silently check the same line twice.
  */
  it("the scheduler's two board reads share one factory, and it keeps both switches off", () => {
    const src = readFileSync(SRC("scheduler.ts"), "utf8");
    /*
    FNXC:TerminalLaneLightRead 2026-12-04-06:50 (RUFU-1311):
    The tick's two reads now route through one seam that splits them by lane (`readSchedulerBoardRows`),
    because the terminal lanes are read in a lighter declaration than the live ones. The invariant this
    guard exists for is unchanged and re-anchored rather than relaxed: both tick reads share ONE shape
    factory, and neither may grow its own inline board read again. So the count moved up one level — two
    seam calls, and exactly zero bare `listTasks(schedulerBoardRead())` left anywhere — while the shape
    assertions below still run against the factory the seam builds both reads from.
    */
    const seamCalls = src.match(/await readSchedulerBoardRows\(this\.store\)/g) ?? [];
    expect(
      seamCalls.length,
      "the dispatch sweep and the post-sweep re-read must both read through readSchedulerBoardRows()",
    ).toBe(2);
    // Exactly one bare factory call may exist, and it must be the seam's own unresolvable-vocabulary arm.
    const inlineReads = src.match(/listTasks\(schedulerBoardRead\(\)\)/g) ?? [];
    expect(
      inlineReads.length,
      "only the lane-split seam may ask the factory with no lane scope; a tick read may not",
    ).toBe(1);
    const seamStart = src.indexOf("export async function readSchedulerBoardRows");
    const seamBody = seamStart === -1 ? "" : src.slice(seamStart, src.indexOf("\n}\n", seamStart));
    expect(seamBody, "the lane-split seam must exist").not.toBe("");
    expect(
      seamBody.includes("store.listTasks(schedulerBoardRead())"),
      "the seam's unresolvable-vocabulary arm must reproduce today's single read, not a guessed lane",
    ).toBe(true);
    const options = returnedObjectAt(SRC("scheduler.ts"), "function schedulerBoardRead()");
    expect(options, "the scheduler board read must stop selecting the log column").toContain("excludeLog: true");
    expect(options, "the scheduler board read reads no derived badge, so derivation stays off").toContain("derive: false");
  });

  /*
  Pre-existing shape from RUFU-202, pinned here so the fleet of board-shaped reads has one table rather
  than one convention per file.
  */
  const alreadyCarried: Array<{ file: string; marker: string; label: string }> = [
    { file: SRC("execution/hold-release.ts"), label: "hold-release sweep", marker: "`excludeLog` is the second, bigger half" },
  ];

  for (const { file, marker, label } of alreadyCarried) {
    it(`${label} keeps both opt-outs it was measured into`, () => {
      const options = listTasksOptionsAt(file, marker);
      expect(options).toContain("derive: false");
      expect(options).toContain("excludeLog: true");
      // And it stays non-slim: `slim` would re-parse PROMPT.md per card and could shift release decisions.
      expect(options).not.toContain("slim: true");
      /*
      FNXC:HoldReleaseReadFields 2026-11-26-17:27 (RUFU-1207):
      The same site must now DECLARE its wide read-set. The pass's expensive leg is hydration, not SQL
      (`explain (analyze)` says 4.965 ms while the pass spends 13 s and truncates at `scanned=0`), so a
      future edit that drops the declaration silently puts ~7.5 MB of jsonb parse back on the leg that
      is already over budget. A guard on the call shape is what keeps that from being invisible.
      */
      expect(options, `${label} must declare which wide columns a release decision reads`).toContain("fields: SWEEP_READ_FIELDS");
    });
  }

  /*
  FNXC:HoldReleaseReadFields 2026-11-26-17:27 (RUFU-1207):
  The declaration is only honest if the members are exactly what the pass reads. Assert both halves:
  the named set, and the absence of any read of a column the declaration drops. Adding a consumer of
  `.summary` / `.comments` / `.attachments` to this file without widening the declaration would hand it
  `undefined` and change a release decision silently — this test is the door.
  */
  it("the hold-release declaration names exactly the wide fields the pass reads", () => {
    const src = readFileSync(SRC("execution/hold-release.ts"), "utf8");
    const declared = src.match(/const SWEEP_READ_FIELDS = \[([\s\S]*?)\]/);
    expect(declared, "the hold-release pass must keep its declared read-set").not.toBeNull();
    const members = [...declared![1].matchAll(/"([a-zA-Z]+)"/g)].map((match) => match[1]).sort();
    expect(members).toEqual(["description", "source", "steps", "workflowStepResults"]);
    for (const dropped of ["summary", "comments", "steeringComments", "attachments"]) {
      expect(src, `the pass must not read .${dropped} while its declaration drops it`).not.toContain(`task.${dropped}`);
    }
  });

  /*
  FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6) — FLIPPED IN BOTH DIRECTIONS:
  This REPLACES the RUFU-615 "guarding the guard" assertion, which demanded that
  `hasAutoHealableVerificationBufferFailure` grep `task.log` within 400 characters — the prompt the
  old comment told future editors to answer when the inspection was replaced by a projection. RUFU-635
  replaced it, so the retention is retired and the invariant inverts:

  1. the predicate answers from the projected verification signal and its body references no log;
  2. the only log-content reader left in the file is the RETAINED single-row helper
     `verificationFailureKindOfLog` (the merge-queue drain hydrates per task and feeds it the hydrated
     log; verdicts byte-identical). It is a single-row fetch, never a board read, and the ratchet
     ledger (`list-tasks-full-hydration-ratchet.test.ts`) is what keeps board reads log-free.
  */
  it("no list-loaded read in project-engine greps log content; the drain's single-row helper is the only log reader", () => {
    const src = readFileSync(SRC("project-engine.ts"), "utf8");
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");

    // Direction 1: the predicate body references no log at all — it answers from the projected kind.
    const predicateStart = code.indexOf("private hasAutoHealableVerificationBufferFailure");
    expect(predicateStart, "the predicate must exist").toBeGreaterThan(-1);
    const predicateBody = code.slice(predicateStart, code.indexOf("\n  }\n", predicateStart));
    expect(predicateBody, "the predicate must answer from the projected signal, not the log column").not.toMatch(/\.log\b/);
    expect(predicateBody, "the predicate takes the projected verification kind as a parameter").toContain("verificationFailure");

    // Direction 2: the retained helper exists and reads the projection's own marker constants
    // (imported, never re-spelled) — the drain's single-row log reader, named and bounded.
    const helperStart = code.indexOf("private verificationFailureKindOfLog");
    expect(helperStart, "the retained single-row helper must exist").toBeGreaterThan(-1);
    const helperBody = code.slice(helperStart, code.indexOf("\n  }\n", helperStart));
    expect(helperBody, "the helper must read the projection's own marker constants").toContain("VERIFICATION_TEST_EXIT0_MARKER");

    /*
    The net against a NEW log reader creeping into a list-loaded decision path: `.log` PROPERTY
    references (never method calls — the logger's `.log(` is not a column read) stay the small audited
    set — the emptiness discriminator, the helper's three call sites feeding hydrated rows, and the
    helper's own body. The count is bounded, not exact: unrelated edits may move a call site, but a
    new consumer must not smuggle a board-read log grep past this door.
    */
    const logRefs = [...code.matchAll(/\b[A-Za-z_$][\w$]*\.log\b(?!\s*\()/g)].map((m) => m[0]);
    expect(logRefs.length, "the file's log property references must stay the small audited set").toBeLessThanOrEqual(8);
  });
});
