import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ENGINE_SRC = join(process.cwd(), "src");

function productionTypescriptFiles(dir = ENGINE_SRC): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "dist" || entry === "node_modules") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) files.push(...productionTypescriptFiles(path));
    else if (entry.endsWith(".ts")) files.push(path);
  }
  return files;
}

function directMoveWindows(source: string): string[] {
  const windows: string[] = [];
  let cursor = 0;
  while ((cursor = source.indexOf(".moveTask(", cursor)) >= 0) {
    const start = cursor;
    let index = cursor + ".moveTask".length;
    let depth = 0;
    let quote: "'" | '"' | "`" | undefined;
    let escaped = false;
    for (; index < source.length; index += 1) {
      const char = source[index]!;
      if (quote) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === quote) quote = undefined;
        continue;
      }
      if (char === "'" || char === '"' || char === "`") {
        quote = char;
        continue;
      }
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) {
          index += 1;
          break;
        }
      }
    }
    windows.push(source.slice(start, index));
    cursor = index;
  }
  return windows;
}

const BACKWARD_TARGET_PATTERN = /resolve(?:ContainedBackwardTargetForTask|ReboundTargetForTask|ReboundColumnFor)|resolveMergerLifecycleColumn[\s\S]*?"rebound"|\b(?:reboundColumn|reboundTarget|requeueTarget|retryTarget|replanColumn)\b/;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

describe("engine lifecycle move reason census", () => {
  it("pins the production move authority inventory", () => {
    const count = productionTypescriptFiles()
      .map((file) => readFileSync(file, "utf8"))
      .flatMap(directMoveWindows)
      .length;

    /*
     * FNXC:RecoveryOwnership 2026-10-06-17:39:
     * FN-9512 adds three owner-preserving rebound moves: planning-lock transport retry,
     * exhausted transient execution reseed, and exhausted branch-conflict reseed. Each first
     * fences durable state, clears only automatic recovery metadata, and returns to its resolved
     * current-lifecycle lane rather than introducing a direct terminal or backward move.
     *
     * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
     * 54 -> 33. RUFU-670 routed the engine's rebound family through ONE seam,
     * `moveTaskToReboundLane`, which asks containment for the destination before it moves. Twenty-one
     * raw `.moveTask(id, reboundColumn, …)` sites became 21 seam calls and the seam keeps the single
     * remaining direct move (20 net). Those 21 calls were the hole: they passed no `moveSource`, and
     * core's direction policy reads the RAW option, so an option-less move is the documented
     * operator-compatible legacy route and the policy never saw it — which is how an approved card in
     * review got rebound into the ready lane, where its own merge retry can no longer leave.
     *
     * Stated because a pin that is quietly off by one is worse than no pin: the base commit
     * (aebafbc6f4) measured 53 windows on this tree, not 54, so this assertion was already red
     * before this change landed. The value below is measured (`node`-replica of `directMoveWindows`
     * over the 803 production files), not derived from the previous pin.
     */
    expect(count).toBe(33);
  });

  it("requires direct backward-target moves to carry a registered reason", () => {
    const violations: string[] = [];
    for (const file of productionTypescriptFiles()) {
      /*
      FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
      Scan the CODE, not the prose. `directMoveWindows` tracks quotes and parens over raw source, so
      one apostrophe inside a comment opens a string that the scanner never closes and the window runs
      on for tens of kilobytes: `self-healing.ts`'s `reconcile-undeclared-column` move carries the
      sentence "this card's SOURCE column is undeclared too", and the swallowed tail happened to
      mention `reboundTarget`, so a move with no backward target at all was reported as an
      unregistered backward move on the base commit (measured red at aebafbc6f4, in the file this task
      already had to touch).

      Comments are blanked BEFORE windowing — in place, so byte offsets and the window count are
      untouched — because the question this assertion asks (does this CALL target a backward column)
      is a question about the call. Prose that merely names a resolver must never answer it.
      */
      const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
      directMoveWindows(source).forEach((window, index) => {
        if (!BACKWARD_TARGET_PATTERN.test(window)) return;
        if (!/moveSource:\s*"(?:engine|scheduler)"/.test(window)) return;
        if (window.includes("lifecycleReason:") || window.includes("moveTaskWithLifecycleReason(")) return;
        violations.push(`${relative(ENGINE_SRC, file)}#${index + 1}`);
      });
    }

    expect(violations).toEqual([]);
  });

  it("keeps review-capable recovery families off the hold-first resolver", () => {
    const reviewCapableFamilies = [
      "auto-recovery-handlers/contamination.ts",
      "recovery/foreign-only-contamination.ts",
      "healing/restart-recovery-coordinator.ts",
      "project-engine.ts",
      "merge/merger-ai.ts",
      "merger.ts",
    ];
    const violations = reviewCapableFamilies.filter((file) => {
      const source = stripComments(readFileSync(join(ENGINE_SRC, file), "utf8"));
      return /resolveReboundTargetForTask|resolveReboundTarget\(ir\)/.test(source);
    });

    expect(violations).toEqual([]);
  });
});
