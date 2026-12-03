#!/usr/bin/env node
/*
FNXC:BuildArtifactTrust 2026-11-21-18:00 (RUFU-565):
The callable answer to one question, which until now no command in the repository could ask: "is the
`dist` on disk really the artifact I am about to boot or publish?" On 2026-10-05 `pnpm build` exited 0
while printing `skipped unchanged packages: @runfusion/fusion, @fusion/dashboard`, and
`packages/cli/dist/bin.js` still carried the previous deploy's mtime with zero occurrences of the
markers that existed only in the merged code — a restart would have shipped the old build with every
signal green. The build now refuses that shape at its own decision site, and this command is the
half a DEPLOY path calls: it never rebuilds, it only refuses.

The check classes and their scoping are defined once, in ./lib/build-artifact-guard.mjs, and the
scoping is the contract worth reading before using this tool: the caller-marker check runs for every
named package whose artifact exists, whatever the last build decided and whether or not a freshness
baseline exists. Scoping it to "packages a run rebuilt" would verify nothing in exactly the shape it
exists to catch, because the incident's own verdict for the two shipped packages was
`{ shouldBuild: false, reason: "unchanged" }`.

Exit codes follow the AXI conventions this repository's agent-facing scripts use: 0 = every check
passed, 1 = a violation was found, 2 = the invocation itself is unusable. Violations go to stderr so
a deploy log shows what was rejected without parsing stdout, and `--json` puts the whole structured
result on stdout for a script to branch on.
*/

import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fg from "fast-glob";

import { discoverWorkspacePackages, emptyScanDigest, isBuildResponsiblePackage, readPluginBuildCache } from "./build-workspace.mjs";
import {
  buildVerificationTargets,
  formatVerificationLines,
  isMainModule,
  priorBaselinesFromCache,
  readBuildManifest,
  verifyBuildArtifacts,
} from "./lib/build-artifact-guard.mjs";
import { DEFAULT_SLACK_MS } from "./lib/dist-freshness.mjs";

const HELP = `verify-build-output — refuse an artifact that is not the build it claims to be

Usage:
  node scripts/verify-build-output.mjs [options]

Options:
  --package <name>      Verify this package (repeatable). Selects exact workspace package names.
  --scope <glob>        Verify every package whose directory matches the glob (e.g. 'packages/*').
                        A single glob: a second --scope REPLACES the first rather than adding to
                        it, so verify several exact packages with repeated --package instead.
  --marker <string>     Require this string in each selected package's artifact files (repeatable).
                        Always checked for every selected package whose artifact exists, whatever
                        the last build decided and whether or not a freshness baseline exists.
  --since <epoch|iso>   Relax the FRESHNESS class only, for the named packages: their outputs must
                        be newer than this instant instead of their own recorded build start.
                        Never relaxes 'marker' or 'artifact-truth'.
  --root <dir>          Repo root to verify (default: this script's repository).
  --strict              Anything the tool could not VERIFY counts against the exit code, not just
                        anything it disproved. Use it on a deploy path where "unknown" must not ship.
  --json                Print the structured result on stdout.
  --help                Show this help.

Checks (classes, reported apart because the remedies differ):
  artifact-truth  Required outputs exist, are regular files, the artifact tree is not empty, and the
                  recorded source hash is not the provably degenerate zero-file digest.
  marker          Each --marker string occurs somewhere in the package's artifact files.
  freshness       The emitted outputs are not older than the package's own baseline (its last build
                  start, else its cache built-at minus slack). No baseline => 'unverified', not a
                  refusal — but marker and artifact-truth still run and still fail the command.

Exit codes: 0 = every check that ran was satisfied, 1 = a violation was found (or, under --strict,
something could not be verified), 2 = the invocation itself is unusable: a flag error, a --package name
no workspace package holds, or a selection that resolved to ZERO packages (a glob that matched nothing,
or one whose every match owns no root-build artifact). 2 is deliberately distinct from 1 so a typo and
an empty selection never read as a stale artifact: exit 1 says "rebuild these bytes", exit 2 says "you
asked me to check nothing".

Examples:
  node scripts/verify-build-output.mjs --package @runfusion/fusion --marker PULL_REQUEST_READINESS_VERSION
  node scripts/verify-build-output.mjs --scope 'packages/*' --json
  node scripts/verify-build-output.mjs --package @fusion/dashboard --since $(date +%s)
`;

function parseArgs(argv) {
  const options = { packages: [], markers: [], scope: null, since: null, root: null, json: false, strict: false, help: false };
  const errors = [];
  const takeValue = (flag, index, inline) => {
    if (inline !== null && inline !== undefined && inline !== "") return { value: inline, next: index };
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      errors.push(`${flag} requires a value`);
      return { value: null, next: index };
    }
    return { value: next, next: index + 1 };
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const eq = arg.indexOf("=");
    const inline = arg.startsWith("--") && eq !== -1 ? arg.slice(eq + 1) : null;
    const flag = eq !== -1 ? arg.slice(0, eq) : arg;
    if (flag === "--package") {
      const { value, next } = takeValue("--package", index, inline);
      if (value !== null) options.packages.push(value);
      index = next;
    } else if (flag === "--marker") {
      const { value, next } = takeValue("--marker", index, inline);
      if (value !== null) options.markers.push(value);
      index = next;
    } else if (flag === "--scope") {
      const { value, next } = takeValue("--scope", index, inline);
      if (value !== null) options.scope = value;
      index = next;
    } else if (flag === "--since") {
      const { value, next } = takeValue("--since", index, inline);
      if (value !== null) options.since = value;
      index = next;
    } else if (flag === "--root") {
      const { value, next } = takeValue("--root", index, inline);
      if (value !== null) options.root = value;
      index = next;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--strict") {
      options.strict = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      errors.push(`unknown argument: ${arg}`);
    }
  }

  if (options.since !== null) {
    const asNumber = Number(options.since);
    const parsed = Number.isFinite(asNumber)
      ? (asNumber < 1e12 ? asNumber * 1000 : asNumber)
      : Date.parse(options.since);
    if (!Number.isFinite(parsed)) {
      errors.push(`--since is neither an epoch second/millisecond nor an ISO timestamp: ${options.since}`);
    } else {
      options.sinceMs = parsed;
    }
  }
  return { options, errors };
}

/**
 * Resolve which workspace packages to verify.
 *
 * `--package` wins when present (exact names, and an unknown name is a usage error rather than a
 * silent empty plan — a deploy that verifies zero packages and exits 0 is the failure this tool
 * exists to prevent). Otherwise `--scope` filters by directory and the default is every package a
 * root build would consider, and BOTH of those paths apply `isBuildResponsiblePackage`.
 *
 * ```
 * FNXC:BuildArtifactTrust 2026-11-24-11:21 (RUFU-1174):
 * The measured defect: `--scope 'packages/*'` over a healthy tree reported `artifact-truth`/
 * `missing-output` for all seven packages a root build takes no responsibility for - the six
 * `packages/*` manifests with no `build` script (`runfusion.ai`, `@fusion/droid-cli`, `@fusion/i18n`,
 * `@fusion/mobile`, `@fusion/pi-claude-cli`, `@fusion/pi-llama-cpp`) plus `@fusion/desktop`, which HAS
 * a build script and is excluded from the root build, so a `hasBuild` filter alone cannot drop it.
 * The scope branch filtered nothing and the default branch filtered only `hasBuild`; the predicate that
 * `planWorkspaceBuild` decides with is now the same one used here, so `--scope`/default selection equals
 * the build's planned+skipped set by construction. `--package` deliberately keeps exact-match: a name
 * an operator typed is honored and refused on the artifact's own evidence, never dropped by a filter -
 * silence about an explicitly requested package is the same class of false green as the zero-package
 * pass this command exists to refuse.
 * ```
 */
function selectPackages(allPackages, { packages, scope, rootDir }) {
  if (packages.length > 0) {
    const byName = new Map(allPackages.map((pkg) => [pkg.name, pkg]));
    const missing = packages.filter((name) => !byName.has(name));
    if (missing.length > 0) {
      return { error: `no workspace package named: ${missing.join(", ")}` };
    }
    return { selected: missing.length === 0 ? packages.map((name) => byName.get(name)) : [] };
  }
  if (scope) {
    const matched = new Set(fg.globSync(scope, { cwd: rootDir, onlyDirectories: true, dot: false }).map((dir) => path.normalize(dir).replaceAll(path.sep, "/")));
    const inScope = allPackages.filter((pkg) => matched.has(pkg.dir));
    return { selected: inScope.filter(isBuildResponsiblePackage), scopeMatched: inScope.length };
  }
  return { selected: allPackages.filter(isBuildResponsiblePackage) };
}

export function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  const { options, errors } = parseArgs(argv);
  if (options.help) {
    stdout.write(HELP);
    return 0;
  }
  if (errors.length > 0) {
    for (const error of errors) stderr.write(`verify-build-output: error: ${error}\n`);
    stderr.write("verify-build-output: help: node scripts/verify-build-output.mjs --help\n");
    return 2;
  }

  const rootDir = options.root ? path.resolve(options.root) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  /*
  FNXC:BuildArtifactTrust 2026-12-03-17:14 (RUFU-1311 — the report names the tree it inspected):
  `docs/cli-reference.md` has promised since RUFU-1174 that the report "always names the inspected tree as a
  `root:` line, so a healthy checkout can never vouch for a broken sibling worktree", and NO code path wrote one —
  measured on this file: every emit site is a selection line, a counts line, a verdict line, or the JSON payload.
  So the operator who followed the reference to check a sibling worktree got a report that never said WHICH tree
  it described, which is precisely the false guarantee the sentence was written to prevent.

  Emitted before any check runs, because the refusal paths below are where borrowing a verdict across trees is
  most expensive — a `missing-output` from the wrong checkout reads like a broken package. In `--json` mode stdout
  carries exactly one JSON document, so the tree travels as the `root` KEY there instead of a line, and the refusal
  paths (which write stderr and emit no document) announce it there. Adding the line cannot break a consumer:
  every caller in this repo (`verify-fast.mjs`'s `build-output` step, `build-workspace.mjs`) branches on the exit
  code, never on stdout.
  */
  const announceRoot = (stream) => stream.write(`verify-build-output: root: ${rootDir}\n`);
  if (!options.json) announceRoot(stdout);
  let allPackages;
  try {
    allPackages = discoverWorkspacePackages(rootDir);
  } catch (error) {
    if (options.json) announceRoot(stderr);
    stderr.write(`verify-build-output: error: cannot read the workspace: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  const { selected, error, scopeMatched } = selectPackages(allPackages, { packages: options.packages, scope: options.scope, rootDir });
  if (error) {
    if (options.json) announceRoot(stderr);
    stderr.write(`verify-build-output: error: ${error}\n`);
    stderr.write("verify-build-output: help: check the name against `pnpm -r list --depth -1`\n");
    return 2;
  }

  const manifest = readBuildManifest({ rootDir });
  const cache = readPluginBuildCache(rootDir);
  const { targets, baselineMsByPackage } = buildVerificationTargets({ packages: selected, manifest, cache });
  const selectedPackages = targets.map((target) => target.name).sort();
  if (targets.length === 0) {
    // Zero selected packages is not a pass. Say the zero and refuse, so an empty selection can
    // never read as "everything verified" to a deploy script.
    /*
    FNXC:BuildArtifactTrust 2026-11-24-11:32 (RUFU-1174):
    "Nothing was verified" is a claim about the INVOCATION, not about an artifact, so it may not share an
    exit code with a violation: a caller branching on the number has to tell "rebuild these bytes" (exit
    1) apart from "you asked me to check nothing" (exit 2). This branch returned 1 - measured on
    2026-11-24 - while `--help`, `docs/testing.md`, `AGENTS.md` and
    `docs/solutions/build-errors/workspace-build-skip-cache-certs-stale-dist-as-current.md` all promised
    2, and no test reached it because every `verifyMain` call passed `--package`. The operator's decision
    on the contradiction was explicit: the code moves, the documents do not bend to the bug.
    */
    if (options.json) announceRoot(stderr);
    stderr.write("verify-build-output: error: no package selected, so nothing was verified\n");
    /*
    FNXC:BuildArtifactTrust 2026-11-24-11:21 (RUFU-1174):
    When a glob DID match packages and the responsibility filter removed them all, "no package
    selected" alone is misreadable as "your glob matched nothing", which sends the operator to the glob
    instead of to the filter. Name both numbers so the refusal describes the measurement that produced it.
    */
    if (scopeMatched !== undefined && scopeMatched > 0 && selected.length === 0) {
      stderr.write(`verify-build-output: note: the --scope glob matched ${scopeMatched} package(s) and all ${scopeMatched} were filtered out as not owning a root-build artifact (no build script, or listed in ROOT_BUILD_EXCLUDED_PACKAGES)\n`);
    }
    stderr.write("verify-build-output: help: node scripts/verify-build-output.mjs --help\n");
    return 2;
  }

  // `--since` relaxes only freshness, and only where it was asked for: named packages, or the whole
  // selection when the invocation named none (it then says so, so a wide relaxation is visible).
  let requestedBaselines = {};
  if (options.sinceMs !== undefined) {
    if (options.packages.length > 0) {
      for (const name of options.packages) requestedBaselines[name] = options.sinceMs;
    } else {
      for (const target of targets) requestedBaselines[target.name] = options.sinceMs;
      stderr.write(`verify-build-output: note: --since relaxed freshness for all ${targets.length} selected packages (no --package was named)\n`);
    }
  }

  const result = verifyBuildArtifacts({
    rootDir,
    targets,
    markers: options.markers,
    baselineMsByPackage: requestedBaselines,
    /*
     * The build cache is a second, independent record of when a build believed it produced this package.
     * Offering it as the prior lets two records contradict an artifact that predates both — and a single
     * record alone can only ever answer `unverified`, which a deploy reading an exit code cannot act on.
     * It never sets the baseline; it is only what a recorded baseline may be tested against.
     */
    priorBaselineMsByPackage: priorBaselinesFromCache(cache),
    degenerateHash: emptyScanDigest(rootDir),
    slackMs: DEFAULT_SLACK_MS,
  });
  const lines = formatVerificationLines(result, { prefix: "verify-build-output", maxLines: 50 });

  const ok = result.ok && (!options.strict || result.unverified.length === 0);
  if (options.json) {
    stdout.write(`${JSON.stringify({ root: rootDir, ok, checkedPackages: result.checkedPackages, selectedPackages, checkedFiles: result.checkedFiles, scannedFiles: result.scannedFiles, failures: result.failures, warnings: result.warnings, unverified: result.unverified }, null, 2)}\n`);
  } else {
    for (const line of lines) {
      if (line.includes(": VIOLATION ")) stderr.write(`${line}\n`);
      else stdout.write(`${line}\n`);
    }
    /*
    FNXC:BuildArtifactTrust 2026-11-24-11:21 (RUFU-1174):
    The selection is printed on its own line rather than folded into the counts line because a default
    run spans the whole workspace (31 packages here): `packages=31` is unauditable, while the names are
    what a deploy cross-checks against the set its build was responsible for.
    */
    stdout.write(`verify-build-output: selected (${selectedPackages.length}): ${selectedPackages.join(", ")}\n`);
    stdout.write(
      `verify-build-output: packages=${result.checkedPackages} outputs=${result.checkedFiles} scanned=${result.scannedFiles} violations=${result.failures.length} warnings=${result.warnings.length} unverified=${result.unverified.length}\n`,
    );
    /*
    FNXC:BuildArtifactTrust 2026-12-03-01:05 (RUFU-1174):
    An `ok` line may not be a bare pass while a marker record in `unverified` names a package. The plain
    (non-`--strict`) exit for an incomplete marker scan is 0 - measured on 2026-12-03, not assumed: the run
    prints `UNVERIFIED [marker] ... marker-coverage-incomplete`, prints `ok`, and returns 0 - because that
    is exactly what the documented contract says plain mode tolerates (`0` passed with `unverified > 0`
    allowed, `1` a violation or anything unverified under `--strict`), and AC5's D1 decision keeps the
    documented freshness-`unverified` behavior unchanged rather than inventing a third code. What plain mode
    may NOT do is print an unqualified pass: a verdict that omits the gap is the same false-green family
    this card removed at the size cap, so the line names the packages whose marker coverage is incomplete
    and says the scan was not proven clean. The exit code and the printed verdict then describe one
    measurement; `--strict` remains the caller's way to refuse it.
    */
    const markerGapPackages = [...new Set(result.unverified.filter((entry) => entry.class === "marker").map((entry) => entry.package))].sort();
    const markerGapClause = markerGapPackages.length > 0
      ? `; marker coverage INCOMPLETE for ${markerGapPackages.join(", ")} - not a proven-clean scan`
      : "";
    stdout.write(
      ok
        ? `verify-build-output: ok (freshness baseline known for ${Object.keys(baselineMsByPackage).length} of ${result.checkedPackages} packages${markerGapClause})\n`
        : result.failures.length > 0
          ? `verify-build-output: FAILED (${result.failures.length} violation(s))\n`
          : `verify-build-output: FAILED (--strict: ${result.unverified.length} check(s) could not be verified)\n`,
    );
  }
  return ok ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = main();
}
