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

const BACKWARD_TARGET_PATTERN = /resolve(?:ContainedBackwardTargetForTask|ReboundTargetForTask|ReboundColumnFor)|resolveMergerLifecycleColumn[\s\S]*?"rebound"|\b(?:reboundColumn|reboundTarget|requeueTarget|retryTarget|replanColumn)\b|resolve[A-Za-z]*Rebound[A-Za-z]*/;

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
     * RUFU-1131 (2026-12-19): the pin was measured red at preflight on the base commit
     * (ca75921a38, identical to main): the census counted 35 windows against the pinned 33 —
     * pre-existing drift from RUFU-1211's two added owner-preserving rebound moves, unrelated to
     * this card. RUFU-1131 adds no window: the rebound seam and the mesh-lease recovery keep their
     * single direct move each (now declared `moveSource: "engine"` plus a refusal-conversion catch),
     * and the three raw retry sites gained declarations, not windows. The pin was corrected to the
     * measured 35, not to make the test green by assumption.
     *
     * RUFU-1131 remediation (2026-12-19): the five heartbeat acquisition-rebound raw moves in
     * `agent-heartbeat.ts` (base-refresh, base-diverged, overlap fallback, cap-exhausted, generic
     * strike arms) became `moveTaskToReboundLane` seam calls, so the file no longer carries a raw
     * `.moveTask(` window. Under this raw-source scanner those five calls had collapsed into ONE
     * window — apostrophes inside comments open the scanner's string state and swallow the later
     * calls (measured: 1 raw window before, 0 after; 5 windows once comments are stripped). The
     * net removal is therefore one window: the pin moves 35 -> 34 because sites were converted,
     * not because windows were deleted. The BACKWARD_TARGET_PATTERN gained a resolver-named arm
     * (`resolve[A-Za-z]*Rebound[A-Za-z]*`) so a rebound target named through ANY resolver — the
     * `resolveHeartbeatReboundColumn` shape the reason-scan was blind to — can no longer hide.
     */
    expect(count).toBe(34);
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
        /*
        FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
        The early-return skip is the loophole this card closes. Previously a window was skipped when it
        declared no `moveSource` (`if (!/moveSource:...engine|scheduler.../.test(window)) return;`), so
        the exact shape of the RUFU-625 defect — an option-less automatic rebound — was invisible to
        this gate while core's policy also never saw it (raw option vs resolved source). Now every
        backward-target window must declare its AUTHORITY, and the declaration is evaluated, not
        skipped over:
          - a registered `lifecycleReason` (or the `moveTaskWithLifecycleReason(` seam) — the reason
            the resolved-source policy consumes at runtime for an automatic mover; or
          - `moveSource: "user"` — the declared human/agent-intent door, which the policy exempts by
            design and which therefore never consumes a lifecycle reason; or
          - an EXPLICIT automatic source (`moveSource: "engine"` / `"scheduler"`) — an attributed
            mover. RUFU-1131 moved sanctionedness enforcement for declared movers to the runtime
            authority itself: the resolved-source policy refuses an unsanctioned backward move with a
            typed TransitionRejectionError, loudly in every test that exercises the path. The static
            gate's non-negotiable arm is the ABSENT-source loophole (the RUFU-625 shape), which the
            old raw-option reading made invisible to both gate and policy; a window that says who it
            is can no longer hide from the authority. The two refusal-converted recovery seams
            (`executor/lifecycle-columns.ts`, `project/mesh-lease-manager.ts`) carry exactly this
            declaration plus a catch that converts any residual refusal into the retained disposition.
        A window with NO declaration and NO reason is a violation. The gate and the store authority
        can no longer disagree about which backward moves are sanctioned: the authority refuses an
        undeclared caller, and this gate refuses an undeclared window.
        */
        if (window.includes("lifecycleReason:") || window.includes("moveTaskWithLifecycleReason(")) return;
        if (/moveSource:\s*"(user|engine|scheduler)"/.test(window)) return;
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
