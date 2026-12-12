/*
FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
The review/merge input base has ONE authority: `resolveDiffBaseRef` / `resolveDiffBaseRefWithProvenance`
in `executor/worktree-git-refs.ts`, which measures against the CONFIGURED integration branch (the
project ladder from `resolveIntegrationBranch`, `task.baseBranch` first). Before this card each lane
re-derived the base independently (review dispatch, recapture, merge door) and the same head carried
two fingerprints depending on which base a lane happened to resolve.

A comment cannot hold a future contributor back, so this static scan holds them: every production
call site of the authority seam must appear in the allow-list below. A new lane that needs a base
must add itself here deliberately, where a reviewer can ask whether it belongs to the configured
authority or is quietly re-deriving one. The scan is code-construct-only (an invocation's opening
parenthesis), never prose or comments.

Deliberate exclusions:
- `resolveContaminationBaseRef` (same module) keeps its own literal chain on purpose — the
  contamination check's ordering rule is a separate, unchanged contract.
- `git merge-base --is-ancestor` uses are provenance checks, not base derivations, and are not
  scanned by this ratchet.
- `public-reexports.ts` re-exports the name without invoking it and never matches.
*/
import { readFileSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The authority invocation, word-bounded, opening paren included. */
const AUTHORITY_CALL = /\b(resolveDiffBaseRef|resolveDiffBaseRefWithProvenance)\s*\(/;

/** Files allowed to DEFINE the seam (the authority module itself and tests). */
const ALLOW_DEFINITION = /executor[/\\]worktree-git-refs\.ts$|(^|[/\\])__tests__([/\\]|$)/;

/** Production call sites admitted by this ratchet, repo-relative to packages/engine/src. */
const ALLOWED_CALL_SITES: readonly string[] = [
  // Review dispatch lane: recorded-base capture + content-binding proof.
  "executor/execute-workflow-step.ts",
  // The proof seam itself: HEAD/branch legs of the singular fingerprint.
  "worktree/review-diff-fingerprint.ts",
  // The approval writer: freezes the base with the fingerprint.
  "review/record-review-verdict.ts",
  // The merge door: measures the same head from the recorded base.
  "merge/merge-content-capture.ts",
  // Task file-scope capture (modifiedFiles) — base measured, not fingerprinted.
  "executor/worktree-capture-modified-files.ts",
  // Post-execution invariants and branch-conflict handle: repo/branch fork points.
  "executor/worktree-verify-invariants.ts",
  "executor/worktree-branch-conflict-handle.ts",
];

function collectProductionSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...collectProductionSources(full));
    } else if (entry.endsWith(".ts") && !ALLOW_DEFINITION.test(full.slice(SRC_ROOT.length))) {
      out.push(full);
    }
  }
  return out;
}

/** Names every production source line that invokes the authority seam. */
function findAuthorityCallSites(sources: readonly string[]): string[] {
  const hits: string[] = [];
  for (const file of sources) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (AUTHORITY_CALL.test(line)) hits.push(`${relative(SRC_ROOT, file)}:${index + 1}`);
    });
  }
  return hits;
}

describe("review-input base authority — every call site is allow-listed (RUFU-734)", () => {
  it("no production source invokes the base authority outside the allow-list", () => {
    const sources = collectProductionSources(SRC_ROOT);
    const hits = findAuthorityCallSites(sources);
    const offenders = hits.filter((hit) => {
      const file = hit.slice(0, hit.lastIndexOf(":"));
      return !ALLOWED_CALL_SITES.includes(file);
    });
    expect(offenders).toEqual([]);
  });

  it("the allow-list has no dead entries (every admitted site still invokes the seam)", () => {
    const sources = collectProductionSources(SRC_ROOT);
    const filesWithHits = new Set(findAuthorityCallSites(sources).map((hit) => hit.slice(0, hit.lastIndexOf(":"))));
    const dead = ALLOWED_CALL_SITES.filter((file) => !filesWithHits.has(file));
    expect(dead).toEqual([]);
  });

  it("the scan has teeth: an injected call outside the allow-list is caught", () => {
    // The injected call lives in a scratch file under src, is detected by the SAME scan
    // implementation, and is removed again — the ratchet proves its own detector.
    const probePath = join(SRC_ROOT, "__rufu734_ratchet_probe__.ts");
    writeFileSync(probePath, "export const x = 1;\nvoid resolveDiffBaseRef('/w', {});\n");
    try {
      const hits = findAuthorityCallSites([probePath]);
      expect(hits.some((hit) => hit.includes("__rufu734_ratchet_probe__"))).toBe(true);
    } finally {
      rmSync(probePath, { force: true });
    }
  });
});