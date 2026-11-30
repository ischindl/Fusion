import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

/*
FNXC:TaskReadImmutability 2026-11-30-12:19 (RUFU-1004 — the class ratchet, not the one repro):
`store.listTasks` may hand out ONE FROZEN SHARED SNAPSHOT rather than a private copy of each row. Both
sharing seams in `packages/core/src/task-store/reads.ts` freeze at fill time: the RUFU-201 startup slim-list
memo (`Object.freeze(memoTask)`) and the RUFU-627 in-flight read coalescing (`for (const row of rows)
Object.freeze(row)`), and the coalescing seam hands the frozen array to the caller that STARTED the fetch, so
this is the shape of an ordinary lone read, not a curiosity of concurrent callers. The freeze is deliberate:
N consumers share one materialisation, so an in-place patch would silently corrupt every other consumer's
view of the same board, and freezing is what turns that corruption into a loud failure instead.

RUFU-1004 is the measured cost of ignoring that. `clearStaleMergingStatuses` persisted its stale
`merging` / `merging-pr` clear and then ALSO wrote the cleared value into the row it was handed
(`(t as any).status = null`). The assignment predates the freeze by half a year (0690c9ee84, 2026-04-13);
what made it fatal was RUFU-627's freeze (5507da7d58, 2026-10-23). Because that sweep is awaited UNWRAPPED
on the critical startup path (`FNXC:FasterStartup`), the resulting
`TypeError: Cannot assign to read only property 'status'` aborted `engine.start()` for every project holding
a leftover merging row — no scheduler, no heartbeats, no merge enqueue — while `agent_runs` kept reading
`status = 'active'`. Six journald lines were the only durable trace.

The invariant this ratchet holds: **a consumer that needs a different view of a store row derives a copy; it
never assigns through the row.** The rule is invisible to lint, typecheck and build — an `as any` cast erases
exactly the type that would have objected — and the unit suite missed the bug for a week because its fixture
was an editable object, so the only durable guard left is a structural one over the source itself.

Scope is measured, not guessed: `t`, `task` and `row` are the loop-variable names a task row is bound to in
this package, and exactly ONE production assignment through them existed — the line RUFU-1004 removes — so the
allowlist below is empty by measurement. Assignment through an `as any` on some other name (a mocked store, a
session handle) is a different class and is deliberately outside what this file claims.
*/

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const ENGINE_SRC = join(REPO_ROOT, "packages/engine/src");

/**
 * Deliberate exceptions, keyed `"<repo-relative path>:<1-based line>"`. Empty by measurement: the only
 * production assignment this pattern matched was removed in RUFU-1004. An entry needs a reason that is not
 * "the sweep wants to patch a store row" — that reason is the bug this file exists to refuse.
 */
const ALLOWLIST: Array<{ where: string; why: string }> = [];

/**
 * Assignment through a task-row `as any` cast: `(<t|task|row> as any).<field> =`, excluding a comparison
 * (`==`, `===`) and a bare read. The cast is part of the pattern on purpose: a typed `task.status = null`
 * is already refused by `Task["status"]` being `status?: string`, and it is the cast that hides the write
 * from the compiler and hands it to the frozen row at runtime.
 *
 * A source string plus a factory, not one shared `/g` RegExp: `.test()` advances `lastIndex` on a global
 * regex, so a single instance used by several assertions makes each result depend on assertion order.
 */
const ROW_ASSIGNMENT = String.raw`\(\s*(?:t|task|row)\s+as\s+any\s*\)\s*\.\s*[A-Za-z_$][\w$]*\s*=(?!=)`;
const matcher = (): RegExp => new RegExp(ROW_ASSIGNMENT, "g");

/**
 * Strip block and line comments first, the way `legacy-tombstones.test.ts` does: an FNXC note that quotes
 * the forbidden line to explain why it is forbidden must not read as a live use of it — RUFU-1004's own fix
 * leaves exactly such a note inside `clearStaleMergingStatuses`. Non-vacuity is asserted below, because the
 * same stripping can also erase real code.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

/** Production `.ts` files under `packages/engine/src`, excluding every test surface. */
function productionSources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "__mocks__") continue;
      productionSources(full, acc);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      acc.push(full);
    }
  }
  return acc;
}

/** Every production assignment as `"<repo path>:<line>"`, scanned whole-file so a write wrapped across
 * lines still matches (splitting per line first would hide exactly that shape). */
function findRowAssignments(): string[] {
  const found: string[] = [];
  for (const file of productionSources(ENGINE_SRC)) {
    const source = stripComments(readFileSync(file, "utf8"));
    for (const match of source.matchAll(matcher())) {
      const line = source.slice(0, match.index).split("\n").length;
      found.push(`${relative(REPO_ROOT, file)}:${line}`);
    }
  }
  return found;
}

describe("a task row from store.listTasks is never mutated in place", () => {
  it("has no production assignment through a task-row `as any` cast", () => {
    const offenders = findRowAssignments().filter((where) => !ALLOWLIST.some((e) => e.where === where));
    expect(offenders).toEqual([]);
  });

  /*
  Non-vacuity. A source-scan ratchet that matches nothing is indistinguishable from a passing invariant,
  and this one can rot silently three ways: a regex too narrow to see the write, comment stripping that
  swallows real code, or a file walk that finds no files at all. Each assertion below names one failure
  mode, and together they pin the boundary — the scan must see the write and must NOT see the read.
  */
  it("matches the exact line that caused the outage (the ratchet is not vacuous)", () => {
    const historical = [
      "await store.updateTask(t.id, { status: null });",
      "// Update in-memory object so canMergeTask sees the cleared status",
      "(t as any).status = null;",
      "cleared.push(t);",
    ].join("\n");
    expect(historical.match(matcher())).toHaveLength(1);
  });

  it("matches the same write under each row variable name and across a wrapped line", () => {
    for (const source of [
      "(task as any).status = null;",
      '(row as any).column = "todo";',
      "(t as any)\n  .paused = true;",
      'if (stale) (t as any).status = null;',
    ]) {
      expect(matcher().test(source), source).toBe(true);
    }
  });

  it("does not match a read or a comparison through the same cast", () => {
    // `project-engine.ts` reads `this.isRetryCooldownElapsed(task as any)`. A ratchet that flagged reads
    // would be unusable, and "make it stop crying" is how a guard gets widened into nothing.
    for (const source of [
      "this.isRetryCooldownElapsed(task as any)",
      "if ((t as any).status === null) {",
      "const s = (row as any).status;",
      '(task as any).status !== "merging"',
    ]) {
      expect(matcher().test(source), source).toBe(false);
    }
  });

  it("does not mistake a stripped comment for live code, and keeps the code around it", () => {
    const commented = ["/*", "(t as any).status = null;", "*/", "const kept = 1;"].join("\n");
    expect(stripComments(commented).match(matcher())).toBeNull();
    // The strip removed the comment and nothing else, so a real write after a comment block is still seen.
    expect(stripComments(commented)).toContain("const kept = 1;");
    expect(`${stripComments(commented)}\n(t as any).status = null;`.match(matcher())).toHaveLength(1);
  });

  it("walks real production source, so an empty result is a measurement and not an empty scan", () => {
    const files = productionSources(ENGINE_SRC);
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.endsWith("project-engine.ts"))).toBe(true);
    expect(files.some((f) => f.includes("__tests__"))).toBe(false);
  });
});
