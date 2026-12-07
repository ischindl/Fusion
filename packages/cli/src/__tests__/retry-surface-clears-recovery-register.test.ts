/*
FNXC:BranchConflictRecovery 2026-11-04-14:45 (RUFU-395) — the Retry-surface structural guard.

RUFU-395 gives the branch-conflict recovery a register of its own
(`sourceMetadata.branchConflictRecoveryEpisode.refusalCount`) and makes it the SOLE authority for the
terminal park. That makes the operator's Retry the only exit, and it makes the exit two-part: the pause
state (`paused: false`, which is what the engine's suppression predicate reads) and the register (which
is what decides `terminal` again). A Retry surface that clears only one half is worse than no fix at
all — clearing the pause alone releases the card visually and re-parks it on the next refusal, because
the surviving count still says the budget is spent.

All surfaces reach the lift through `buildManualRetryResetPatch` / `buildManualRetryResetPatchIfCurrent`,
and core's own suite (`packages/core/src/__tests__/manual-retry-reset.test.ts`) pins that the builder
empties both halves. What that cannot catch is a surface that stops using the builder: a hand-rolled
`{ recoveryRetryCount: 0, paused: false }` at a call site typechecks, passes every other test, and
leaves a park that only looks liftable. This scan is the structural guard for exactly that — a
behavioral test cannot cover four transports without four harnesses, and the
invariant is genuinely structural: one shared patch builder, no local reimplementations.

FNXC:ChatRetryPauseLift 2026-12-05-10:59 (RUFU-654) — the enumeration must be as wide as the product.
The wedge descriptor for `branch-conflict-recovery-exhausted` tells its reader "Resolve the conflict,
then retry or reset to todo.", so every surface that answers the word "retry" owes that lift. This list
counted three, and the fourth — the engine's in-process chat tool, `createTaskRetryTool` — was outside
it while its generic arm was still writing a bare `{ status: null, error: null }`. RUFU-432 had already
admitted the pause reason to core's allowlist and RUFU-395 had already nulled the register, so the advice
was true on three doors and a dead end on the one an agent follows mid-conversation: the card came back
`paused: true` with the exhausted reason standing and the scheduler still classifying it `engine-paused`
(RUFU-378 / RUFU-391 measured the same seam on 2026-10-13; RUFU-1195 on its stuck-loop sibling). The
product and `docs/architecture.md` ("all four retry surfaces") had grown to four surfaces while this
enumeration stayed at three, and that gap is the whole defect: a guard that scans fewer surfaces than the
product has is green about a dead end. Widen this list the day a fifth surface appears; narrowing it is
legitimate only when the surface itself leaves the product.
*/
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
FNXC:RetrySurfaceGuardStripping 2026-12-07-14:12 (RUFU-654 residual, measured by agent-d6802303):
this guard read the RAW file, so prose could satisfy it. Every scanned surface is dense with FNXC
notes that name `buildManualRetryResetPatch(` while describing a call that was REMOVED — the exact
shape the negative half exists to catch — so a comment could both satisfy the positive match and,
in the other direction, trip the negative one. Measured on main 3e62c6fd58 the guard still told the
truth (task.ts, extension.ts, register-task-workflow-routes.ts and agent-tools.ts each hold real
calls), so this is not a false green today: it is a green held by the accident that the surrounding
proza writes the name without a parenthesis. That is the same lifecycle defect family as RUFU-378 and
RUFU-391 (a Retry door that looks liftable and is a dead end) one level up — a guard that goes green
over a dead end is worse than no guard, because it retires the suspicion. Same fix as the repo's own
pattern (`agent-log-lane-reader-ratchet.test.ts`, `bridge-clone-parity.test.ts`, `message-timestamp.test.ts`):
blank comments in place before matching, so a comment can never decide either direction, and prove
the scan is non-empty so a file that stripped to nothing cannot pass silently.
*/

// packages/cli/src/__tests__ → the repo root is four levels up, and every path below is
// repo-relative so the guard keeps naming the file it scanned.
const REPO_ROOT = resolve(__dirname, "../../../..");

/**
 * Blank block and line comments while preserving line count and offsets, so an absence check can
 * never be satisfied (or tripped) by prose about a call that no longer exists. Line count is kept
 * because this file's failure message points a human at the call site it found.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

/** A Retry surface's retry call, parenthesised — the shape only a real invocation carries. */
const SHARED_BUILDER_CALL = /buildManualRetryResetPatch(IfCurrent)?\(/;

/** A hand-rolled reset object: the dead end this guard exists to refuse. */
const HAND_ROLLED_RESET = /paused:\s*false,[\s\S]{0,120}recoveryRetryCount:\s*0/;

/** Every surface that can hand a parked card back to the dispatcher. */
const RETRY_SURFACES: Array<{ label: string; file: string }> = [
  { label: "fn task retry (CLI)", file: "packages/cli/src/commands/task.ts" },
  { label: "agent task retry tool (pi extension)", file: "packages/cli/src/extension.ts" },
  { label: "dashboard Retry route", file: "packages/dashboard/src/routes/register-task-workflow-routes.ts" },
  /*
  FNXC:ChatRetryPauseLift 2026-12-05-10:59 (RUFU-654): the fourth surface, the one the wedge sentence
  addressed and this list did not scan. Reading a repo-root-relative file outside the CLI package follows
  this file's own precedent — the "no engine lane zeroes the register by hand" case below already reads
  `packages/engine/src/self-healing.ts` — so the guard reaches as far as the invariant it is named for.
  */
  { label: "agent task retry tool (chat lane)", file: "packages/engine/src/agent-tools.ts" },
];

describe("RUFU-395 — every Retry surface lifts through the one shared patch builder", () => {
  for (const surface of RETRY_SURFACES) {
    it(`${surface.label} routes its retry through the shared builder`, () => {
      const source = stripComments(readFileSync(resolve(REPO_ROOT, surface.file), "utf8"));
      /*
      The scan must be provably looking at code. A read that yielded an empty or near-empty string
      (a stripped-to-nothing read, a truncated file) would satisfy the negative match below and
      still tell nothing about the product, so a green run has to be a non-empty scan first.
      */
      expect(source.length, `${surface.file} yielded no scannable code`).toBeGreaterThan(1_000);
      expect(source).toMatch(SHARED_BUILDER_CALL);
      /*
      The negative half is the point. A surface that wrote its own reset object would satisfy every
      behavioral test that does not specifically read the register, and the failure it produces is a
      card that re-parks after the operator has already retried it.
      */
      expect(source).not.toMatch(HAND_ROLLED_RESET);
    });
  }

  it("no engine lane zeroes the register by hand", () => {
    /*
    The register is written by exactly two places: the family's counter patch (advance) and core's
    Retry patch (clear). A third writer inventing a value is the borrowed-authority defect wearing a
    new name, and the RUFU-356 sweep that clears stale acquisition parks is the likeliest place someone
    would reach for it.
    */
    const sweep = stripComments(readFileSync(resolve(REPO_ROOT, "packages/engine/src/self-healing.ts"), "utf8"));
    expect(sweep.length).toBeGreaterThan(1_000);
    expect(sweep).not.toMatch(/branchConflictRecoveryEpisode\s*:/);
    const retryPatch = stripComments(readFileSync(resolve(REPO_ROOT, "packages/core/src/tasks/manual-retry-reset.ts"), "utf8"));
    expect(retryPatch.length).toBeGreaterThan(100);
    expect(retryPatch).toMatch(/BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY\]:\s*null/);
  });

  /*
  FNXC:RetrySurfaceGuardStripping 2026-12-07-14:12 (RUFU-654 residual): the witness that the guard's
  own mechanism, and not luck, is what refuses prose. Constructing the shape in a fixture — rather
  than citing the file that once carried it — is what makes this case fail against the unfixed
  version and pass against a regression back to a raw read, whatever the surrounding documentation
  happens to say at the time the suite runs.
  */
  it("strips comments so a note naming the shared builder is not read as a call to it", () => {
    expect(stripComments("/* buildManualRetryResetPatchIfCurrent(patch) was removed here */\n")).not.toMatch(
      SHARED_BUILDER_CALL,
    );
    expect(stripComments("  // const patch = buildManualRetryResetPatch(task);\n")).not.toMatch(SHARED_BUILDER_CALL);
    expect(stripComments("/* the old arm wrote paused: false, recoveryRetryCount: 0 */\n")).not.toMatch(HAND_ROLLED_RESET);
    // And stripping must not erase the real call it is guarding for.
    expect(stripComments("const patch = buildManualRetryResetPatch(task); /* see RUFU-395 */")).toMatch(
      SHARED_BUILDER_CALL,
    );
    // Line count survives, so the guard still names the line it matched on.
    expect(stripComments("a\n/* x\ny\nz */\nc").split("\n")).toHaveLength(5);
  });
});
