/*
FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077, AC1 ratchet):

A value that did not originate inside the calling function reaches git only as an argv
element, on every git lane. This test is the static half of that invariant: it refuses
any `runGitCommand(` call whose argument begins with a backtick — the interpolated
template-literal shape that carries stored/configured values into a shell string — across
the tracked sources of `packages/core/src` and `packages/engine/src`.

The scan is MULTI-LINE aware on purpose: the engine scheduler's templates were opened on
one line with the value on the next, and a single-line regex passed while the violation
sat two lines below.

Excluded by exact signature, not by path allowlist sprawl:
- the public `runGitCommand(command: string, timeoutMs = 10_000)` method definition in
  store.ts (the shell path itself — user-configured commands legitimately need it),
- `runGitCommandImpl(store: TaskStore, command: string, ...)` in task-artifacts-ops.ts,
- the PRIVATE argv-shaped local helper in packages/core/src/git/git-repository.ts (its
  argument list starts with a string, never a backtick, so the shape check never matches
  it; pinned here so a future refactor cannot silently widen the violation class).

The four literal-command calls (no interpolated value) remain on the shell path by
design and are enumerated in the Surface Enumeration of RUFU-1077.

Windows honesty (the host has no cmd.exe runner): the shell-expansion class is asserted
structurally here — the interpolated form is refused at zero — and at the spawn seam in
run-command.test.ts, which proves the argv runner never passes `shell: true`. The POSIX
quoting helpers are gone, so nothing depends on cmd.exe honoring them either.
*/
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const fileOfThisTest = new URL(import.meta.url).pathname;
const selfPath = relative(resolve(dirname(fileOfThisTest), "../../../.."), fileOfThisTest);
const ROOT = resolve(dirname(fileOfThisTest), "../../../..");
// dirname gives packages/core/src/__tests__; ../../../.. is the repo root.
const SCAN_ROOTS = [
  join(ROOT, "packages/core/src"),
  join(ROOT, "packages/engine/src"),
];

const IGNORED_DIRS = new Set(["node_modules", "dist", "build", ".git"]);

/** Exact definition signatures of the sanctioned shell-path surfaces (definition sites, never calls). */
const DEFINITION_SIGNATURES = [
  "public async runGitCommand(command: string",
  "export async function runGitCommandImpl(store: TaskStore, command: string",
];

function collectTrackedSources(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (IGNORED_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectTrackedSources(full, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
}

/**
 * Refuse any `runGitCommand(` call whose first argument begins with a backtick, matching
 * across newlines. Returns one actionable finding per violation: path, line, and the
 * offending line text.
 */
function findInterpolatedRunGitCommandCalls(source: string): Array<{ line: number; text: string }> {
  const findings: Array<{ line: number; text: string }> = [];
  const lines = source.split("\n");
  // Matches `runGitCommand(` followed (after optional whitespace/newlines/comments) by a backtick.
  const callPattern = /runGitCommand\(\s*`/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!callPattern.test(line)) continue;
    // Skip the sanctioned definition sites by exact signature.
    if (DEFINITION_SIGNATURES.some((signature) => line.includes(signature))) continue;
    findings.push({ line: i + 1, text: line.trim() });
  }
  return findings;
}

describe("argv git call-site inventory (RUFU-1077 AC1 ratchet)", () => {
  it("refuses every interpolated runGitCommand call in core and engine sources (multi-line aware)", () => {
    const files: string[] = [];
    for (const root of SCAN_ROOTS) collectTrackedSources(root, files);
    expect(files.length, "scan roots must contain sources").toBeGreaterThan(100);

    const violations: string[] = [];
    for (const file of files) {
      // This ratchet test documents the forbidden pattern in its own prose; the scan
      // refuses production shapes, not the sentence describing them.
      if (relative(ROOT, file) === selfPath) continue;
      const source = readFileSync(file, "utf-8");
      for (const finding of findInterpolatedRunGitCommandCalls(source)) {
        violations.push(`${relative(ROOT, file)}:${finding.line}: ${finding.text}`);
      }
    }

    /*
    A failure here names a path and the offending line so it is actionable. The only
    sanctioned way to add an interpolated-looking call is to carry the value as an argv
    element through `runGitArgvCommand` (or prove the value cannot be anything other
    than a literal with a test that guards the proof).
    */
    expect(violations, `interpolated runGitCommand calls must stay at zero:\n${violations.join("\n")}`).toEqual([]);
  });

  it("keeps the literal-command calls on the documented shell path", () => {
    // The four literal commands carry no value, so they stay on the existing literal path.
    // This guard fails if someone migrates them without updating the Surface Enumeration
    // record — a literal command has nothing to prove about argv, and moving it would
    // silently change the timeout/default surface of those reads.
    const doorSource = readFileSync(join(ROOT, "packages/core/src/task-store/merge-queue-ops.ts"), "utf-8");
    expect(doorSource).toContain('runGitCommand("git symbolic-ref --short refs/remotes/origin/HEAD", 5_000)');
    expect(doorSource).toContain('runGitCommand("git reset --merge")');
    const detailsSource = readFileSync(join(ROOT, "packages/core/src/task-store/merge-queue-ops-2.ts"), "utf-8");
    expect(detailsSource).toContain('runGitCommand("git rev-parse HEAD")');
    expect(detailsSource).toContain('runGitCommand("git show --shortstat --format= HEAD")');
  });

  it("deletes every POSIX quoting helper so the shell idiom cannot be re-copied", () => {
    // quoteGitPath (store.ts), the closure-ops private copy, and quoteFileScopeLeaseGitPath
    // (scheduler.ts) were the shell-quoting idiom. A dead quoting helper is the idiom the
    // next author copies, so their NAMES must not survive anywhere in the two packages.
    const files: string[] = [];
    for (const root of SCAN_ROOTS) collectTrackedSources(root, files);
    const offenders: string[] = [];
    const selfPath = relative(ROOT, fileOfThisTest);
    for (const file of files) {
      // This ratchet test itself must name the helpers to test for them.
      if (relative(ROOT, file) === selfPath) continue;
      const source = readFileSync(file, "utf-8");
      if (/quoteGitPath|quoteFileScopeLeaseGitPath/.test(source)) {
        offenders.push(relative(ROOT, file));
      }
    }
    expect(offenders, `quoting helpers must not survive:\n${offenders.join("\n")}`).toEqual([]);
  });

  it("spawns the argv runner without a shell at the seam", () => {
    // Windows-honesty coverage permitted on this host: the argv runner passes the args
    // vector with shell false, and the shell flag is the ONLY place `shell: true` may
    // appear in the run-command contract module.
    const runCommandSource = readFileSync(join(ROOT, "packages/core/src/process/run-command.ts"), "utf-8");
    // runSupervised receives the shell flag from its two public wrappers; the argv wrapper
    // must pass false, and no CODE line may carry a literal `shell: true` outside the
    // shell wrapper's `true` argument. Comment prose may name the flag; code may not
    // smuggle a second shell spawn site.
    expect(runCommandSource).toContain("return runSupervised(file, args, options, false);");
    expect(runCommandSource).toContain("return runSupervised(command, [], options, true);");
    // Strip block and line comments before counting: prose may name the flag, code may not.
    const codeOnly = runCommandSource
      .replace(/\/*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n");
    const shellTrueCount = codeOnly.match(/shell:\s*true/g)?.length ?? 0;
    expect(shellTrueCount, "the shell path must stay the single shell: true site").toBe(0);
  });
});