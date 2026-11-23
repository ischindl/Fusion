/*
FNXC:BuildArtifactTrust 2026-11-21-19:55 (RUFU-565):
The boot-time decision, extracted from the dev wrapper so it is testable without booting a dashboard.
`scripts/dev-with-memory.mjs` (which `pnpm local` also runs through) calls `evaluateBootArtifacts()` on
EVERY entry into `runApp` — first boot and every watch-mode restart — and exits non-zero when this
returns `refuse`. It belongs inside `runApp`, after the prebuild, because a check that runs before
`--prebuild client` would refuse a tree whose outputs the prebuild was about to write.

Why the seam exists at all: on 2026-10-05 a deploy restarted from an artifact twelve hours old with
every signal green. The verification that would have caught it was a runbook line, and a procedure that
depends on someone remembering a line is a procedure that eventually ships the old build.
*/

import { evaluateDevBootArtifacts, formatVerificationLines } from "./build-artifact-guard.mjs";

/**
 * @param {object} options
 * @param {string} options.rootDir repository root whose recorded artifacts are about to be loaded
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(line: string) => void} [options.warn] receives every warning/violation line
 * @param {(line: string) => void} [options.error] receives the refusal and its remedy
 * @param {() => number} [options.rebuild] runs a repair build, returns its exit code; only used when
 *        FUSION_BUILD_VERIFY_REBUILD=1 asks for it
 * @param {() => object} [options.evaluateFn] the evaluation itself; injectable so the fault path (a
 *        broken check must cost the check, never the server) is reachable without an unreadable filesystem
 * @returns {{ disposition: "continue"|"warn"|"refuse"|"check-unavailable"|"repair-failed", lines: string[], failures: object[] }}
 */
export function evaluateBootArtifacts({
  rootDir,
  env = process.env,
  warn = () => {},
  error = () => {},
  rebuild = null,
  evaluateFn = null,
} = {}) {
  if (env.FUSION_SKIP_BUILD_ARTIFACT_CHECK === "1") {
    return { disposition: "continue", lines: [], failures: [] };
  }

  const evaluate = (evaluateEnv) => {
    try {
      return {
        verdict: evaluateFn
          ? evaluateFn({ rootDir, env: evaluateEnv })
          : evaluateDevBootArtifacts({ rootDir, env: evaluateEnv }),
      };
    } catch (fault) {
      return { fault };
    }
  };

  const report = (verdict) => {
    const lines = formatVerificationLines(verdict, { prefix: "fusion:artifacts", maxLines: 12 });
    for (const line of lines) warn(line);
    return lines;
  };

  const first = evaluate(env);
  if (first.fault) {
    // The check itself broke. Losing the check must not cost the operator their server — the same
    // best-effort contract `warnIfDistStale()` has kept since FN-6638.
    warn(`fusion:artifacts: the check could not run (${first.fault instanceof Error ? first.fault.message : String(first.fault)}); booting without it`);
    return { disposition: "check-unavailable", lines: [], failures: [] };
  }
  let verdict = first.verdict;
  let lines = report(verdict);

  if (verdict.disposition === "rebuild") {
    if (!rebuild) {
      error("fusion:artifacts: FUSION_BUILD_VERIFY_REBUILD=1 asked for a repair build, but no build is available here.");
      return { disposition: "refuse", lines, failures: verdict.failures };
    }
    warn(`fusion:artifacts: rebuilding ${verdict.packages.join(", ")} before boot…`);
    const status = rebuild();
    if (typeof status !== "number" || status !== 0) {
      error(`fusion:artifacts: the repair build exited ${status ?? "null"}; not booting over an artifact it could not produce.`);
      return { disposition: "repair-failed", lines, failures: verdict.failures };
    }
    const after = evaluate({});
    /*
     * One bounded repair attempt. The second pass deliberately drops FUSION_BUILD_VERIFY_REBUILD: with
     * it still set, a tree the repair build could not fix answers `rebuild` again, and reporting that as
     * `repaired` would boot the exact artifact the repair failed to produce — a stubbed build script that
     * exits 0 without emitting anything is the shape this catches.
     */
    if (after.fault) return { disposition: "continue", lines, failures: [] };
    verdict = after.verdict;
    lines = lines.concat(report(verdict));
    if (verdict.disposition === "rebuild") {
      error("fusion:artifacts: the repair build exited 0 and the recorded artifact is still not there; refusing rather than looping.");
      return { disposition: "refuse", lines, failures: verdict.failures };
    }
  }

  if (verdict.disposition !== "refuse") {
    // Post-repair, the second pass already replaced `rebuild` with what it measured (continue or warn),
    // so the caller sees the disposition that is true now, not the one that triggered the repair.
    return { disposition: verdict.disposition, lines, failures: verdict.failures ?? [] };
  }

  error(
    `fusion:artifacts: refusing to boot — ${verdict.failures.length} recorded boot-critical output(s) is not there to load ` +
      `(packages: ${verdict.packages.join(", ")}). The process would resolve whatever else is importable and run it, ` +
      `which is the phantom-old-code shape this check exists to stop.`,
  );
  error("fusion:artifacts: remedy — `pnpm build` (add `--force` to ignore the cache). To boot anyway: FUSION_SKIP_BUILD_ARTIFACT_CHECK=1 pnpm dev.");
  return { disposition: "refuse", lines, failures: verdict.failures };
}
