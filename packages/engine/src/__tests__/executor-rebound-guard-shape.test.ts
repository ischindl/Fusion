// @vitest-environment node

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-18:55 (PR #2635 review, greptile P2):

"Seven rebound sites remain untested" — fair, and stating it as a coverage note was not an answer.
Seven of the eight sit inside graph-failure / stuck-kill / dependency-gate paths that need a live
graph run to reach, so behavioural coverage for each would cost more scaffolding than the change
itself. What they share is a SHAPE, so the shape is what gets pinned.

This is a static check over `executor.ts`: every guard in front of a rebound move must compare
against a RESOLVED value, never a column literal. It fails on the exact defect the PR fixes — a
`column !== "todo"` check standing in front of a `moveTask(..., reboundColumn)` — at whichever of
the eight sites it is reintroduced, including sites added later that no behavioural test knows about.

It is a static check and is labelled as one: it proves the pattern is absent, not that each path
behaves. `executor-rebound-already-there.test.ts` carries the behavioural proof for the one
reachable site (`parkCompletedBlockedTask`).

It lives in its OWN file because the shared executor test helpers mock `node:fs`, so a suite that
imports them cannot read source off disk — a detail worth writing down, since the failure looks
like a broken path rather than a mocked module.
*/
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/*
FNXC:WorkflowLifecycleColumns 2026-08-23-18:35:
The rebound moves this guard covers no longer live in `executor.ts`. The package code-organization
waves (1cf86baa1c "executor pure peels", and the later per-concern peels) moved every one of them
into `src/executor/*.ts`, which left this static check scanning a file with zero matches — a guard
reporting success on an empty set. The scan now covers the whole executor family (`executor.ts` plus
every module under `executor/`), so the invariant follows the code instead of the filename.
*/
describe("no rebound move is guarded by a column literal", () => {
  const engineSrc = join(dirname(fileURLToPath(import.meta.url)), "..");
  const executorDir = join(engineSrc, "executor");
  const sourceFiles = [
    join(engineSrc, "executor.ts"),
    ...readdirSync(executorDir)
      .filter((entry) => entry.endsWith(".ts") && !entry.endsWith(".test.ts"))
      .map((entry) => join(executorDir, entry)),
  ];
  /** Comments blanked in place so prose about the old shape is not read as code. */
  const lines = sourceFiles.flatMap((file) =>
    readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
      .replace(/\/\/.*$/gm, "")
      .split("\n")
      .map((line) => ({ file, line })),
  );

  it("resolves the rebound destination before every guarded rebound move", () => {
    const offenders: string[] = [];

    lines.forEach(({ file, line: rawLine }, index) => {
      const line = rawLine;
      /*
      FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
      The seam this task introduced, `moveTaskToReboundLane(store, taskId, options)`, is now the
      trigger too. A rebound admitted by `column !== "todo"` in front of a SEAM call would be the same
      defect wearing the new shape — the guard outside the seam still decides by column literal, and
      the seam's own containment check only ever refuses, so it cannot restore a destination a caller
      was about to skip. Both spellings therefore get scanned.
      */
      const isReboundMove = /moveTask\([^)]*reboundColumn/.test(line) || /\bmoveTaskToReboundLane\(/.test(line) || /reboundColumn,/.test(line);
      if (!isReboundMove) return;
      // Walk back a few lines to the guard that admits this move, never crossing a file boundary.
      for (let i = Math.max(0, index - 6); i <= index; i += 1) {
        const candidate = lines[i];
        if (!candidate || candidate.file !== file) continue;
        if (/column\s*(?:===|!==)\s*["'](?:todo|triage|in-progress|in-review|done|archived)["']/.test(candidate.line)) {
          offenders.push(`${candidate.file}:${i + 1}: ${candidate.line.trim()}`);
        }
      }
    });

    expect(offenders).toEqual([]);
  });

  it("finds the defect when it is reintroduced (the check is not vacuous)", () => {
    // Same detection, run over a fixture carrying the original shape. Without this, a regex that
    // silently stopped matching would report a clean file forever.
    const reintroduced = [
      `    if (task.column !== "todo") {`,
      `      await this.store.moveTask(task.id, reboundColumn, { preserveProgress: true });`,
      `    }`,
    ];
    const offenders: string[] = [];

    reintroduced.forEach((line, index) => {
      if (!/moveTask\([^)]*reboundColumn/.test(line)) return;
      for (let i = Math.max(0, index - 6); i <= index; i += 1) {
        if (/column\s*(?:===|!==)\s*["'](?:todo|triage|in-progress|in-review|done|archived)["']/.test(reintroduced[i] ?? "")) {
          offenders.push(String(i + 1));
        }
      }
    });

    expect(offenders).toEqual(["1"]);

    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    And the SAME detection over the new shape: a column-literal guard standing in front of a seam call
    must be an offender too, otherwise converting a site to the seam silently opts it out of this
    check. Two triggers, one verdict.
    */
    const reintroducedAtSeam = [
      `    if (live.column !== "in-review") {`,
      `      await moveTaskToReboundLane(deps.store, task.id, { preserveProgress: true });`,
      `    }`,
    ];
    const seamOffenders: string[] = [];

    reintroducedAtSeam.forEach((line, index) => {
      if (!/\bmoveTaskToReboundLane\(/.test(line)) return;
      for (let i = Math.max(0, index - 6); i <= index; i += 1) {
        if (/column\s*(?:===|!==)\s*["'](?:todo|triage|in-progress|in-review|done|archived)["']/.test(reintroducedAtSeam[i] ?? "")) {
          seamOffenders.push(String(i + 1));
        }
      }
    });

    expect(seamOffenders).toEqual(["1"]);
  });

  it("still sees the rebound moves it is meant to cover", () => {
    /*
    FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
    Formerly "the eight rebound moves", counted by `/moveTask\([^)]*(?:rebound|Rebound)Column/` — a
    pattern that necessarily collapses to one match once every rebound routes through
    `moveTaskToReboundLane`, because the destination is resolved INSIDE the seam. Counting only the
    old spelling would have made centralization look like the invariant had evaporated.

    The covered set is therefore: calls to the seam (21 today) plus any raw move that still names a
    rebound destination itself (the seam's own single internal move). The floor is the count this
    change shipped with, so a rebound that silently stops going through the seam fails here.
    */
    const reboundMoves = lines.filter(
      ({ line }) =>
        /moveTask\([^)]*(?:rebound|Rebound)Column/.test(line) || /\bmoveTaskToReboundLane\(/.test(line),
    );
    const callSites = reboundMoves.filter(({ line }) => /await\s+moveTaskToReboundLane\(/.test(line) || /moveTask\([^)]*(?:rebound|Rebound)Column/.test(line));

    expect(callSites.length).toBeGreaterThanOrEqual(21);
  });
});
