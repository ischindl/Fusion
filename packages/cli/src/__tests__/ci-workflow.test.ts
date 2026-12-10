import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync, accessSync, constants, existsSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";
/*
FNXC:TestGateCoverage 2026-12-05-03:50 (RUFU-825):
`scripts/assert-pg-gate-executed.mjs` ships no declaration file, so a program that includes this test
file reports TS7016 ("implicitly has an 'any' type") at the import — the same untyped-`.mjs` class
RUFU-446's red census lists for `agent-browser-lifecycle.test.ts` and the dashboard's
`run-quality-tests.test.ts`. This file is now compiled by `pnpm check:changed-test-types`, whose rule is
that an error inside a CHANGED test file blocks the PR that changed it, so the file this card edits owes
its own errors fixed. The suppression is local and self-policing rather than a program-wide `allowJs`
(measured: `allowJs: true` clears TS7016 and replaces it with four TS2322 fixture-shape errors, which is
a different project's work), and it becomes a loud "unused directive" error the day the module gains real
types — which is the outcome that should retire this line.
*/
// @ts-expect-error -- scripts/*.mjs carries no declaration file; the guard's shape is exercised at run time
import { runPgLaneAssertion } from "../../../../scripts/assert-pg-gate-executed.mjs";

const workspaceRoot = join(import.meta.dirname!, "..", "..", "..", "..");

/*
FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
The two Vitest json reports committed under scripts/__tests__/fixtures are REAL captured lane runs, not
hand-written fixtures: one is the `Tests 13 skipped (13)` artifact that exited 0 (the defect), the other
is the same lane green at 13/13. They live in scripts/ because that is where the guard that reads them
lives; these pins reach them so the merge gate refuses the first and accepts the second.
*/
function readFixtureText(name: string): string {
  return readFileSync(join(workspaceRoot, "scripts", "__tests__", "fixtures", name), "utf-8");
}

function readFixture(name: string): {
  success: boolean;
  numTotalTests: number;
  numPassedTests: number;
  testResults: { assertionResults?: { status: string }[] }[];
} {
  return JSON.parse(readFixtureText(name));
}

function loadYamlFile(...pathParts: string[]): any {
  const path = join(workspaceRoot, ...pathParts);
  const content = readFileSync(path, "utf-8");
  const parsed = parse(content) as Record<string, unknown>;

  // Some YAML parsers treat the unquoted `on:` key as boolean `true`.
  // Normalize it so tests can consistently read `workflow.on`.
  if (parsed && parsed.on === undefined) {
    (parsed as any).on = (parsed as any)["on"] ?? (parsed as any).true ?? (parsed as any)["true"];
  }

  return { content, parsed };
}

function loadWorkflow(name: string): any {
  return loadYamlFile(".github", "workflows", name);
}

function findCompositeSetupStep(steps: any[]) {
  return steps.find((step) => step.uses === "./.github/actions/setup-node-pnpm");
}

function findSetupJavaStep(steps: any[]) {
  return steps.find((step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-java@"));
}

function resolveCapacitorAndroidGradlePath(): string {
  const primaryPath = join(
    workspaceRoot,
    "packages",
    "mobile",
    "node_modules",
    "@capacitor",
    "android",
    "capacitor",
    "build.gradle",
  );
  if (existsSync(primaryPath)) {
    return primaryPath;
  }

  const pnpmStoreCandidates = [
    join(workspaceRoot, "node_modules", ".pnpm"),
    join(workspaceRoot, "packages", "mobile", "node_modules", ".pnpm"),
  ];

  for (const pnpmStore of pnpmStoreCandidates) {
    if (!existsSync(pnpmStore)) {
      continue;
    }

    for (const entry of readdirSync(pnpmStore)) {
      if (!entry.startsWith("@capacitor+android@")) {
        continue;
      }

      const candidate = join(
        pnpmStore,
        entry,
        "node_modules",
        "@capacitor",
        "android",
        "capacitor",
        "build.gradle",
      );
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  throw new Error(
    "Unable to resolve @capacitor/android capacitor/build.gradle from packages/mobile/node_modules or the pnpm store",
  );
}

function readCapacitorAndroidSourceCompatibilityMajor(): number {
  const gradleContent = readFileSync(resolveCapacitorAndroidGradlePath(), "utf-8");
  const match = gradleContent.match(/sourceCompatibility\s+JavaVersion\.VERSION_(\d+)/);
  if (!match) {
    throw new Error("Unable to parse @capacitor/android sourceCompatibility JavaVersion.VERSION_<major>");
  }
  return Number.parseInt(match[1], 10);
}

function expectAndroidBuildJobJavaVersionAtLeast(workflow: any, workflowName: string, minimumJavaVersion: number) {
  const buildAndroidJob = workflow.jobs?.["build-android"];
  expect(buildAndroidJob, `${workflowName} must define a build-android job`).toBeDefined();

  const setupJavaStep = findSetupJavaStep(buildAndroidJob?.steps ?? []);
  expect(setupJavaStep, `${workflowName} build-android must provision Java`).toBeDefined();
  expect(setupJavaStep.name).toBe("Setup Java 21");

  const javaVersion = setupJavaStep.with?.["java-version"];
  expect(javaVersion, `${workflowName} build-android must pin JDK 21`).toBe("21");
  expect(Number.parseInt(javaVersion, 10), `${workflowName} JDK must satisfy @capacitor/android sourceCompatibility`).toBeGreaterThanOrEqual(
    minimumJavaVersion,
  );
}

describe("Merge gate (.github/workflows/pr-checks.yml)", () => {
  let workflow: any;
  let content: string;
  let compositeAction: any;
  let contributingContent: string;
  let readmeContent: string;
  let rootPackageJson: any;
  let corePackageJson: any;
  let enginePackageJson: any;
  let cliPackageJsonContent: string;
  let engineVitestConfigContent: string;
  let extensionSuiteContent: string;
  let agentExportSuiteContent: string;
  let buildExeSuiteContent: string;

  beforeAll(() => {
    const result = loadWorkflow("pr-checks.yml");
    workflow = result.parsed;
    content = result.content;
    compositeAction = loadYamlFile(".github", "actions", "setup-node-pnpm", "action.yml").parsed;
    contributingContent = readFileSync(join(workspaceRoot, "docs", "contributing.md"), "utf-8");
    readmeContent = readFileSync(join(workspaceRoot, "README.md"), "utf-8");
    rootPackageJson = JSON.parse(readFileSync(join(workspaceRoot, "package.json"), "utf-8"));
    corePackageJson = JSON.parse(readFileSync(join(workspaceRoot, "packages", "core", "package.json"), "utf-8"));
    enginePackageJson = JSON.parse(readFileSync(join(workspaceRoot, "packages", "engine", "package.json"), "utf-8"));
    cliPackageJsonContent = readFileSync(join(workspaceRoot, "packages", "cli", "package.json"), "utf-8");
    engineVitestConfigContent = readFileSync(join(workspaceRoot, "packages", "engine", "vitest.config.ts"), "utf-8");
    extensionSuiteContent = readFileSync(
      join(workspaceRoot, "packages", "cli", "src", "__tests__", "extension-integration.test.ts"),
      "utf-8",
    );
    agentExportSuiteContent = readFileSync(
      join(workspaceRoot, "packages", "cli", "src", "commands", "__tests__", "agent-export.test.ts"),
      "utf-8",
    );
    buildExeSuiteContent = readFileSync(
      join(workspaceRoot, "packages", "cli", "src", "__tests__", "build-exe-cross.test.ts"),
      "utf-8",
    );
  });

  it("is valid YAML", () => {
    expect(workflow).toBeDefined();
    expect(typeof workflow).toBe("object");
  });

  it("runs on pull requests targeting main and ONLY there", () => {
    expect(workflow.on?.pull_request?.branches).toContain("main");
    // Post-merge signal lives in full-suite.yml; the gate workflow must not
    // double-run on push (that conflates blocking and non-blocking surfaces).
    expect(workflow.on?.push).toBeUndefined();
  });

  it("blocks PRs on exactly lint, typecheck, build, and gate", () => {
    expect(Object.keys(workflow.jobs ?? {}).sort()).toEqual(["build", "gate", "lint", "typecheck"]);
  });

  it("contains no shard matrix or full-suite invocation (demoted to full-suite.yml)", () => {
    expect(workflow.jobs?.["test-shards"]).toBeUndefined();
    expect(workflow.jobs?.["test-slow"]).toBeUndefined();
    expect(workflow.jobs?.["test-inventory-guard"]).toBeUndefined();
    expect(content).not.toContain("test:ci:shard");
    expect(content).not.toContain("run: pnpm test\n");
    expect(content).not.toContain("pnpm verify:workspace");
  });

  it("gate job runs boot smoke and the dedicated test:gate command", () => {
    const gateSteps = workflow.jobs?.gate?.steps ?? [];
    expect(
      gateSteps.some(
        (step: any) => typeof step.run === "string" && step.run.includes("node scripts/boot-smoke.mjs"),
      ),
    ).toBe(true);
    // The gate must use the dedicated command — `pnpm test` routes through
    // scripts/test-changed.mjs whose selection semantics are for local runs.
    expect(
      gateSteps.some(
        (step: any) => typeof step.run === "string" && step.run.includes("pnpm test:gate"),
      ),
    ).toBe(true);
  });

  /*
  FNXC:PgCredentialRefusal 2026-11-18-05:33 (RUFU-724):
  FN-9563 made the core pg-gate lane build its golden PostgreSQL template during
  participating global setup, so a credential-bearing target is now a hard
  dependency of the merge gate itself, not just of the non-blocking Full Suite.
  Before this pin the merge-gate describe carried no PostgreSQL assertion at all
  (only the Full Suite jobs were pinned), so dropping or renaming the gate job's
  service container or its job-level env would have turned the lane red on CI and
  28P01-ing on every dev box replicating CI, with no test naming the change.
  Mirror the Full Suite pin onto the gate job, asserting the exact credential URL
  literal so a rename fails here instead of surfacing as an opaque auth error.

  FNXC:PgTestReservedPorts 2026-12-09-23:02 (RUFU-848):
  Reconciliation note for the RUFU-848 port policy. The 5432 asserted here is the CI
  service container's own port mapping (5432:5432 inside the runner) - CI never runs
  pg:test:up and never binds a host reserved port, so this pin is unchanged by the policy.
  The code-owned LOCAL provisioning default is 25432 (scripts/pg-test-server.mjs and
  packages/core/src/__test-utils__/pg-test-defaults.ts), and 4040/5432 are the reserved
  set for local provisioning only. scripts/__tests__/pg-test-server.test.mjs drift guard (c)
  keeps workflows on 5432 (foreign service) or 25432 (code-owned default) and forbids any
  workflow from running the provisioning command; do not "fix" this pin to 25432.
  */
  it("keeps PostgreSQL provisioned and credentialed for the merge-gate pg lane", () => {
    const job = workflow.jobs?.gate;
    expect(job?.services?.postgres?.image).toBe("postgres:15");
    expect(job?.services?.postgres?.env?.POSTGRES_USER).toBe("postgres");
    expect(job?.services?.postgres?.env?.POSTGRES_PASSWORD).toBe("postgres");
    expect(job?.services?.postgres?.env?.POSTGRES_DB).toBe("postgres");
    expect(job?.services?.postgres?.ports).toContain("5432:5432");
    expect(job?.services?.postgres?.options).toContain("pg_isready");
    expect(job?.env?.FUSION_PG_TEST_URL_BASE).toBe("postgresql://postgres:postgres@localhost:5432");
    expect(job?.env?.PGPASSWORD).toBe("postgres");
  });

  /*
  FNXC:CIGateSpeed 2026-07-22-23:30:
  The Gate job's dist cache is INCREMENTAL (`gate-dist-*` with restore-keys), which is only
  safe because `pnpm build` always runs after restore and reconciles a near-match restore via
  the content-hash skip cache (.fusion/cache/plugin-build-cache.json, cached alongside dist).
  Pin the coupled invariants so no future edit keeps restore-keys while dropping the build
  (stale-dist FN-4232/FN-4605), drops the hash-cache path (full rebuild every run), or lets
  the exact-hit-only seed step fire on a near-hit restore.
  */
  it("gate dist cache is incremental and reconciled by a mandatory build", () => {
    const gateSteps = workflow.jobs?.gate?.steps ?? [];
    const cacheStep = gateSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(cacheStep).toBeDefined();
    expect(cacheStep.with?.key).toContain("gate-dist-");
    expect(cacheStep.with?.["restore-keys"]).toContain("gate-dist-");
    expect(cacheStep.with?.path).toContain(".fusion/cache/plugin-build-cache.json");
    expect(cacheStep.with?.path).toContain("packages/cli/dist");
    expect(cacheStep.with?.path).not.toContain("node_modules");

    // restore-keys is only safe with the reconciling build; the build must run
    // AFTER the cache restore and BEFORE boot smoke / gate tests.
    const buildIndex = gateSteps.findIndex(
      (step: any) => step.name === "Build" && typeof step.run === "string" && step.run.includes("pnpm build"),
    );
    expect(buildIndex).toBeGreaterThan(gateSteps.indexOf(cacheStep));
    const smokeIndex = gateSteps.findIndex(
      (step: any) => typeof step.run === "string" && step.run.includes("boot-smoke.mjs"),
    );
    expect(smokeIndex).toBeGreaterThan(buildIndex);

    // Fast CLI packaging in the gate (verify:fast shape); the blocking Build
    // job keeps full CI packaging coverage.
    expect(gateSteps[buildIndex].env?.FUSION_CLI_FULL_PACKAGE).toBe("0");

    /*
    FNXC:BuildArtifactGuard 2026-11-19-20:05 (RUFU-565):
    The gate restores `dist` AND `.fusion/cache/plugin-build-cache.json` from actions/cache onto a
    fresh runner, so file mtimes there describe the archive transport rather than the source. The
    root build now rejects a skip whose own inputs are newer than its outputs regardless of the
    content hash, so this job has to say "mtimes here are not evidence" explicitly — otherwise the
    near-match cache stops buying anything and every gate run pays a full rebuild.

    The assertion is deliberately narrow: this opt-out disables the MTIME comparison only. The
    content hash, `missing-output`, and `unproven-content` verdicts stay active on the restored
    tree, which is what keeps `restore-keys` from becoming the FN-4232/FN-4605 stale-dist failure
    mode. A future edit that widens the opt-out (an env var that also disables the hash) or drops
    it (reintroducing a full rebuild per run) has to break this pin.
    */
    expect(gateSteps[buildIndex].env?.FUSION_BUILD_SKIP_MTIME_CHECK).toBe("1");

    // The mtime-defeating seed must stay exact-hit-only: on a near-hit restore
    // the dist is stale for changed packages until the build reconciles it.
    const seedStep = gateSteps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("--seed-artifact-cache"),
    );
    expect(seedStep?.if).toContain("cache-hit == 'true'");
  });

  /*
  FNXC:CITestGate 2026-08-04-15:44:
  FN-8783 runs independent read-only static validators concurrently, but they
  still must all finish successfully before the curated lanes begin. Pin the
  runner and its manifest composition separately: putting the exact inventory
  only in test:gate would encourage a future serial regression, while checking
  only the runner could hide a removed policy guard.
  */
  it("pins test:gate to the fail-closed guard runner and curated suites", () => {
    const testGateScript = rootPackageJson.scripts?.["test:gate"] ?? "";
    const staticGateScript = rootPackageJson.scripts?.["test:gate:static"] ?? "";

    expect(testGateScript).toContain("node scripts/run-static-gate-checks.mjs");
    expect(staticGateScript).toContain("node scripts/check-no-" + "no" + "hup" + ".mjs"); // process-supervisor-allowlist: asserts the gate wires the checker; not a real spawn
    expect(staticGateScript).toContain("node scripts/check-no-kill-" + "40" + "40" + ".mjs"); // port-4040-allowlist: asserts the gate wires the checker; not a real port bind
    expect(staticGateScript).toContain("node scripts/check-no-test-timeout-appeasement.mjs");
    expect(staticGateScript).toContain("node scripts/check-changeset-format.mjs");
    /*
     * FNXC:i18nParityGate 2026-11-30-20:39 (RUFU-1033):
     * Pinned here rather than only in scripts/__tests__, because this file is the one that runs INSIDE the
     * gate (test:gate ends with `pnpm --filter @runfusion/fusion test:ci-shape`), which makes the gate's own
     * membership gate-enforced. A card that shipped 11 English-only keys reached main with green CI because the
     * parity test lives in @fusion/i18n, a package no required check executes, and the blocking review note
     * naming those keys had no authority: it became a History line at 04:36 UTC, the code-review gate answered
     * APPROVE_WITH_NOTES at 04:44:10Z, and the merge ran eight minutes later. Enforcing membership in the gate is
     * what turns that note into a refusal the introducing card actually feels.
     */
    expect(staticGateScript).toContain("node scripts/check-i18n-parity-gate.mjs");
    expect(testGateScript).toContain("pnpm --filter @fusion/engine test:core");
    expect(testGateScript).toContain("pnpm --filter @fusion/core test:pg-gate");
    expect(testGateScript).toContain("pnpm --filter @fusion/core test:unit-gate");
    expect(testGateScript).toContain("pnpm --filter @runfusion/fusion test:ci-shape");
  });

  /*
  FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
  The merge gate read an exit code as evidence that tests ran, and `test:pg-gate` proved that wrong:
  on a host whose PostgreSQL refuses the process identity it printed `Test Files 3 skipped (3) /
  Tests 13 skipped (13)` and exited 0, so the only merge-blocking carrier of the transactional-handoff
  and task-lifecycle invariants reported green without executing one assertion.
  scripts/lib/engine-gate-policy.mjs already refuses that lane being EMPTY in text (`empty-gate`) and
  the static policy test floors its member count, but both read the script TEXT; a lane that registers
  13 tests and runs none is a RUNTIME fact. These three pins hold the runtime half in place: the lane
  must route through the guard, the guard's own tests must run in this blocking job, and the artifact
  they feed it must stay shaped like the defect. Deleting any one of them turns the gate green over an
  unexecuted lane again, which is exactly what a text-only check could not see.
  */
  it("routes the blocking pg-gate lane through the execution guard", () => {
    const pgGateScript: string = corePackageJson.scripts?.["test:pg-gate"] ?? "";
    expect(
      pgGateScript.trim().startsWith("node ../../scripts/assert-pg-gate-executed.mjs"),
      "test:pg-gate must run through the execution guard, not a bare vitest invocation",
    ).toBe(true);
    expect(existsSync(join(workspaceRoot, "scripts", "assert-pg-gate-executed.mjs"))).toBe(true);

    // The three canaries must stay whitespace-delimited ARGUMENTS of the script text: the static
    // policy parser's gateFileArguments regex and the `empty-gate` policy both read this text, and
    // the wrapper forwards them to Vitest as argv. A rewrite that buries them in a quoted string or
    // a config file would keep the lane looking named while nothing collected it.
    const argv = pgGateScript.trim().split(/\s+/);
    for (const canary of [
      "src/__tests__/postgres/handoff-to-review-atomicity.pg.test.ts",
      "src/__tests__/postgres/review-lane-entry-lifecycle.pg.test.ts",
      "src/__tests__/postgres/task-lifecycle-e2e.pg.test.ts",
    ]) {
      expect(argv, `test:pg-gate must name ${canary}`).toContain(canary);
    }
  });

  it("refuses the committed all-skipped artifact through the guard the gate runs", () => {
    // Driving the real wrapper here, rather than pinning a CI step that would run its tests, is
    // deliberate: the claim an operator needs from the merge gate is "this artifact can no longer
    // exit 0", and that is only proven by executing the guard on it. The spawn is injected, so this
    // costs no nested Vitest run (FN-5048), and the report path is a throwaway temp file.
    const fixtureText = readFixtureText("pg-gate-report-all-skipped.json");
    const reportDir = mkdtempSync(join(tmpdir(), "fusion-ci-shape-pg-"));
    const printed: string[] = [];
    try {
      const outcome = runPgLaneAssertion({
        files: [
          "src/__tests__/postgres/handoff-to-review-atomicity.pg.test.ts",
          "src/__tests__/postgres/review-lane-entry-lifecycle.pg.test.ts",
          "src/__tests__/postgres/task-lifecycle-e2e.pg.test.ts",
        ],
        env: {},
        reportPath: join(reportDir, "report.json"),
        spawnImpl: (_command: string, args: string[]) => {
          /*
          FNXC:TestGateCoverage 2026-12-05-03:50 (RUFU-825): `Array.prototype.find` answers `string | undefined`,
          so the old one-liner dereferenced a possibly-undefined value (TS2532) as soon as this file was
          compiled at all. The named failure keeps the fixture's intent — a missing `--outputFile=` is a
          broken harness, and it must say so instead of throwing `undefined.slice`.
          */
          const outputArg = args.find((arg) => arg.startsWith("--outputFile="));
          if (!outputArg) {
            throw new Error("fixture: vitest invocation carried no --outputFile= argument");
          }
          const outputFile = outputArg.slice("--outputFile=".length);
          writeFileSync(outputFile, fixtureText);
          return { status: 0 };
        },
        log: (line: string) => printed.push(line),
        errorLog: (line: string) => printed.push(line),
      });
      expect(outcome.exitCode, "the artifact that once exited 0 must no longer be able to").not.toBe(0);
      expect(outcome.verdict).toBe("all-skipped");
      expect(printed.join("\n")).toContain("executed=0");
    } finally {
      rmSync(reportDir, { recursive: true, force: true });
    }
  });

  it("keeps the committed all-skipped artifact shaped like the defect the guard refuses", () => {
    const statusesOf = (fixture: { testResults: any[] }) =>
      fixture.testResults.flatMap((file: any) => (file.assertionResults ?? []).map((a: any) => a.status));

    const allSkipped = readFixture("pg-gate-report-all-skipped.json");
    expect(allSkipped.success, "Vitest itself called the empty lane a success").toBe(true);
    expect(allSkipped.numTotalTests).toBeGreaterThan(0);
    expect(allSkipped.numPassedTests).toBe(0);
    // Per-ASSERTION status is the only honest signal: the json reporter labels an all-skipped FILE
    // "passed", which is why a guard reading file status would have called this lane green.
    expect(new Set(statusesOf(allSkipped))).toEqual(new Set(["skipped"]));

    const populated = readFixture("pg-gate-report-populated.json");
    expect(populated.numTotalTests).toBe(allSkipped.numTotalTests);
    expect(statusesOf(populated)).toContain("passed");
  });

  it("pins engine test:core to the engine-core vitest project", () => {
    expect(enginePackageJson.scripts?.["test:core"] ?? "").toContain("--project=engine-core");
    expect(engineVitestConfigContent).toContain('name: "engine-core"');
  });

  /*
   * FNXC:CliRuntimeContract 2026-08-11-09:30:
   * The modern Node 24 default must remain above the CLI's 22.4 engine floor;
   * FN-8954's gap was missing init coverage, not an outdated CI runtime.
   */
  it("pins the composite action to the modern Node 24 default", () => {
    expect(compositeAction.inputs?.["node-version"]?.default).toBe("24");
  });

  it("pins dependency bootstrap to frozen lockfile in every job", () => {
    for (const jobName of ["lint", "typecheck", "build", "gate"]) {
      expect(findCompositeSetupStep(workflow.jobs?.[jobName]?.steps ?? [])).toBeDefined();
    }
    expect(content).not.toContain("run: pnpm install\n");
    expect(content).not.toContain("--no-frozen-lockfile");
    expect(compositeAction.inputs?.["install-args"]?.default).toBe("--frozen-lockfile");
  });

  /*
  FNXC:CI 2026-07-26-23:05:
  skip-install pack jobs never create a pnpm store; setup-node must not enable
  cache: pnpm on that path or post-job cache save fails the whole job after a
  successful pack (agent-browser-install pack-fixture).

  FNXC:CI 2026-08-03-06:26:
  setup-node@v5+ also defaults package-manager-cache:true, which reintroduces the
  same Path Validation Error even when cache is omitted — pin it false on the
  no-install path (PR #3307 agent-browser pack fixture post-step).
  */
  it("disables pnpm store cache when skip-install is true", () => {
    const setupSteps = (compositeAction.runs?.steps ?? []).filter(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"),
    );
    const withCache = setupSteps.find((step: any) => step.with?.cache === "pnpm");
    const withoutCache = setupSteps.find((step: any) => step.with?.cache === undefined || step.with?.cache === "");
    expect(withCache?.if).toContain("skip-install");
    expect(withCache?.if).toContain("!=");
    expect(withoutCache?.if).toContain("skip-install");
    expect(withoutCache?.if).toContain("==");
    expect(withoutCache?.with?.cache).toBeUndefined();
    expect(withoutCache?.with?.["package-manager-cache"]).toBe(false);
  });

  it("keeps lint as install + lint only, without Bun/setup build coupling", () => {
    const lintSteps = workflow.jobs?.lint?.steps ?? [];
    expect(
      lintSteps.some(
        (step: any) =>
          typeof step.uses === "string" && step.uses.includes("./.github/actions/setup-node-pnpm"),
      ),
    ).toBe(true);
    expect(
      lintSteps.some((step: any) => step.name === "Lint" && typeof step.run === "string" && step.run.includes("pnpm lint")),
    ).toBe(true);
    expect(
      lintSteps.some(
        (step: any) =>
          step.name === "Install Bun" ||
          (typeof step.uses === "string" && step.uses.includes("oven-sh/setup-bun")) ||
          (typeof step.run === "string" && step.run.includes("pnpm build")),
      ),
    ).toBe(false);
  });

  it("keeps build coverage as an explicit Node/pnpm PR gate", () => {
    const buildSteps = workflow.jobs?.build?.steps ?? [];
    expect(findCompositeSetupStep(buildSteps)).toBeDefined();
    expect(
      buildSteps.some(
        (step: any) =>
          step.name === "Install Bun" ||
          (typeof step.uses === "string" && step.uses.includes("oven-sh/setup-bun")),
      ),
    ).toBe(false);
    expect(
      buildSteps.some(
        (step: any) => step.name === "Build" && typeof step.run === "string" && step.run.includes("pnpm build"),
      ),
    ).toBe(true);
  });

  /*
  FNXC:CIGateSpeed 2026-07-23-00:05:
  The Build job taps the gate's incremental dist cache RESTORE-ONLY: it runs full CLI
  packaging (CI=true), and saving that shape would swap the cache's canonical fast-CLI
  contents out from under the Gate job. Pin restore-only, path parity with the gate block,
  and that the Build step does NOT opt out of full CLI packaging (that coverage is this
  job's distinctive value — ensureFullPackageCliPlanned force-plans the CLI in full mode
  regardless of cache state).
  */
  it("build job restores the gate dist cache without saving and keeps full CLI packaging", () => {
    const buildSteps = workflow.jobs?.build?.steps ?? [];
    const restoreStep = buildSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(restoreStep).toBeDefined();
    expect(restoreStep.uses).toContain("actions/cache/restore");
    expect(restoreStep.with?.key).toContain("gate-dist-");
    expect(restoreStep.with?.["restore-keys"]).toContain("gate-dist-");

    /*
    FNXC:BuildArtifactGuard 2026-11-19-20:05 (RUFU-565):
    The warmer restores with `restore-keys` too, so it is the same mtime-not-evidence shape as the
    gate it feeds, and its build opts out of the mtime comparison for the same reason. Pinned here
    as well because the two jobs are otherwise free to drift apart, and the drift that matters is
    one of them rebuilding everything on every main push.
    */

    const gateCache = (workflow.jobs?.gate?.steps ?? []).find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(restoreStep.with?.path).toBe(gateCache?.with?.path);

    const buildStep = buildSteps.find(
      (step: any) => step.name === "Build" && typeof step.run === "string" && step.run.includes("pnpm build"),
    );
    expect(buildStep).toBeDefined();
    expect(buildStep.env?.FUSION_CLI_FULL_PACKAGE).toBeUndefined();
    /*
    FNXC:BuildArtifactGuard 2026-11-19-20:05 (RUFU-565):
    This job restores a partial `gate-dist-*` cache and then always builds, which is the shape whose
    mtimes come from the archive. It opts out of the mtime comparison only — the content hash,
    `missing-output`, and `unproven-content` all still reconcile the restored tree, which is why
    `restore-keys` is safe here and forbidden on the shard jobs that consume dist without building.
    */
    expect(buildStep.env?.FUSION_BUILD_SKIP_MTIME_CHECK).toBe("1");
    expect(buildStep.env?.FUSION_SKIP_BUILD_ARTIFACT_CHECK).toBeUndefined();
    expect(buildSteps.indexOf(buildStep)).toBeGreaterThan(buildSteps.indexOf(restoreStep));
  });

  /*
  FNXC:CIGateSpeed 2026-07-23-00:05:
  Typecheck caches tsc incremental buildinfo. Restored buildinfo is self-validating (tsc
  re-checks every input that changed), so restore-keys is correctness-neutral. The cache
  only works if the dashboard's THREE typecheck programs (tsconfig.json + tsconfig.app.json
  + tsconfig.test-check.json) keep DISTINCT tsBuildInfoFile paths — all inherit
  ${configDir}/dist/.tsbuildinfo from tsconfig.base.json otherwise and clobber each other,
  silently re-checking the full program every run. Pin the cache shape and the distinct
  app buildinfo path together.
  */
  it("typecheck job caches self-validating tsc buildinfo with distinct dashboard paths", () => {
    const typecheckSteps = workflow.jobs?.typecheck?.steps ?? [];
    const cacheStep = typecheckSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(cacheStep).toBeDefined();
    expect(cacheStep.with?.key).toContain("typecheck-tsbuildinfo-");
    expect(cacheStep.with?.["restore-keys"]).toContain("typecheck-tsbuildinfo-");
    expect(cacheStep.with?.path).toContain("packages/*/dist/.tsbuildinfo");
    expect(cacheStep.with?.path).toContain("packages/dashboard/dist/.tsbuildinfo-app");
    expect(cacheStep.with?.path).toContain("plugins/*/dist/.tsbuildinfo");

    const typecheckIndex = typecheckSteps.findIndex(
      (step: any) => typeof step.run === "string" && step.run.includes("pnpm typecheck"),
    );
    expect(typecheckIndex).toBeGreaterThan(typecheckSteps.indexOf(cacheStep));

    const appTsconfig = readFileSync(join(workspaceRoot, "packages", "dashboard", "tsconfig.app.json"), "utf-8");
    expect(appTsconfig).toContain('.tsbuildinfo-app');
  });

  /*
  FNXC:DashboardTestCheckGate 2026-08-22-03:19 (step command superseded by RUFU-1085):
  RUFU-159 (operator budget decision per RUFU-140's plan) promoted the dashboard test-file
  typecheck program to a blocking step of the Typecheck job. tsconfig.app.json excludes every
  __tests__ directory and *.test.* pattern, so that step is still the only compile-time typing
  of dashboard test code in the gate.

  FNXC:DashboardTestCheckBudget 2026-12-01-23:25 (RUFU-1085):
  The step's `run` no longer spells tsc directly; it runs pnpm check:dashboard-test-check-budget,
  which compiles the same program and refuses a per-file RISE over the committed ceiling. Measured
  at sha 28b849e85ee9eabeb4c7d3acdefcda3deb3f2594 on 2026-12-01: 624 errors across 159 files. The
  step stays in the same position and still writes the same .tsbuildinfo-test-check.

  What is pinned is a CODE CONSTRUCT, never comment prose (standing rule: a test may not assert
  that a comment exists). Two halves, and the second is the one that keeps the first honest: the
  job must still contain a step invoking the guard, ordered after the cache step with the distinct
  buildinfo path cached; AND the guard's own source must still contain the literal program flag.
  Without the second half, the first would be satisfied by repointing the guard at a smaller
  program, which is precisely the weakening this gate must not be able to perform quietly. The
  config itself stays ratcheted by scripts/__tests__/dashboard-test-check-config.test.mjs.
  */
  it("typecheck job gates the dashboard test-file typecheck with its own buildinfo path", () => {
    const typecheckSteps = workflow.jobs?.typecheck?.steps ?? [];
    const testCheckStep = typecheckSteps.find(
      (step: any) =>
        typeof step.run === "string" &&
        step.run.includes("check:dashboard-test-check-budget"),
    );
    expect(testCheckStep, "Typecheck job must run the dashboard test-check budget guard").toBeDefined();

    const cacheStep = typecheckSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(typecheckSteps.indexOf(testCheckStep)).toBeGreaterThan(typecheckSteps.indexOf(cacheStep));
    expect(cacheStep.with?.path).toContain("packages/dashboard/dist/.tsbuildinfo-test-check");

    // The root script the step calls must exist and name the guard, or the step is a green no-op.
    expect(typeof rootPackageJson?.scripts?.["check:dashboard-test-check-budget"]).toBe("string");
    expect(rootPackageJson.scripts["check:dashboard-test-check-budget"]).toContain(
      "scripts/check-dashboard-test-check-budget.mjs",
    );

    // The anti-shrink half: the guard must still compile THIS program.
    const guardSource = readFileSync(
      join(workspaceRoot, "scripts", "check-dashboard-test-check-budget.mjs"),
      "utf-8",
    );
    expect(guardSource, "the guard must compile tsconfig.test-check.json, not a smaller program").toContain(
      "-p tsconfig.test-check.json",
    );
  });

  /*
  FNXC:TestGateCoverage 2026-12-05-04:45 (RUFU-825):
  Every package tsconfig.json in this repository (26 of the 27 that exist) excludes its own test files,
  so the blocking `Typecheck` job never compiled one of the 2 759 test files on main: a type error that
  existed only in a test file reached main and surfaced, if at all, in the NON-blocking full-suite run
  (RUFU-446 found five deterministically red ones that way; RUFU-813 proved a red file can sit unnoticed
  and then block every PR that touches it). `pnpm check:changed-test-types` closes that by compiling the
  changed test files in each package's own dialect and blocking on an error inside one of them.

  Pinned as code constructs, in the shape the surrounding tests use: the checkout must fetch full history
  (the checker proves its comparison base with `git merge-base`, and at the default depth-1 the base
  object is not in the clone -- so the step would refuse on every PR rather than pass blind); the root
  script must exist and name the validator; the step must be ORDERED after the buildinfo restore and
  after the full typecheck, since it reuses the buildinfo those wrote; and the overlay's own buildinfo
  path must be in the cached path list, which is what keeps a warm run at seconds instead of minutes.
  */
  it("typecheck job gates changed test files with a full-history checkout and cached overlay buildinfo", () => {
    const typecheckSteps = workflow.jobs?.typecheck?.steps ?? [];

    const checkoutStep = typecheckSteps.find((step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/checkout"));
    expect(checkoutStep, "Typecheck job must check out the repository").toBeDefined();
    // YAML parses `fetch-depth: 0` as the number 0; the string form would be a different value to git.
    expect(checkoutStep.with?.["fetch-depth"]).toBe(0);

    const changedStep = typecheckSteps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("check:changed-test-types"),
    );
    expect(changedStep, "Typecheck job must run the changed test-file typecheck").toBeDefined();
    /*
    The single property that decides whether this step can ever pass while checking nothing. With the
    flag unset, a run that resolves no comparison base reports `coverage-degraded` and exits 0; measured
    on a `git clone --depth 1` of this checkout, unset exited 0 and set exited 1 naming the remedy. The
    flag lives in the CI step precisely so a local developer on a shallow clone still gets a warning
    rather than a refused command.
    */
    expect(changedStep.env?.FUSION_CHANGED_TEST_TYPES_REQUIRE_BASE).toBe("1");

    // The root script the step calls must exist and name the validator, or the step is a green no-op.
    expect(typeof rootPackageJson?.scripts?.["check:changed-test-types"]).toBe("string");
    expect(rootPackageJson.scripts["check:changed-test-types"]).toContain("scripts/check-changed-test-types.mjs");
    expect(existsSync(join(workspaceRoot, "scripts", "check-changed-test-types.mjs"))).toBe(true);

    const cacheStep = typecheckSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(typecheckSteps.indexOf(changedStep)).toBeGreaterThan(typecheckSteps.indexOf(cacheStep));
    expect(typecheckSteps.indexOf(changedStep)).toBeGreaterThan(
      typecheckSteps.findIndex((step: any) => typeof step.run === "string" && step.run.includes("pnpm typecheck")),
    ); // after the full typecheck, so it inherits the buildinfo that run just wrote
    // The overlay writes a DISTINCT buildinfo; caching it is what makes the step seconds and not minutes.
    expect(cacheStep.with?.path).toContain("packages/*/dist/.tsbuildinfo-test-check-changed");
    expect(cacheStep.with?.path).toContain("plugins/*/dist/.tsbuildinfo-test-check-changed");

    /*
    The validator must still be diff-scoped and still refuse a blind run, checked in its source because
    both properties are invisible from the YAML: a step that silently checked nothing would look exactly
    like this one. The refusal literal is the one the step prints on an unresolvable base.
    */
    const validatorSource = readFileSync(join(workspaceRoot, "scripts", "check-changed-test-types.mjs"), "utf-8");
    expect(validatorSource).toContain("base-unresolvable");
    expect(validatorSource).toContain("merge-base");
  });

  it("keeps contributing docs aligned with the gate contract", () => {
    expect(contributingContent).toContain("pnpm test:full` must be runnable in a clean worktree without requiring a prior `pnpm build`.");
    expect(contributingContent).toContain("`pnpm test:gate` is the merge gate");
    expect(contributingContent).toContain("`pnpm verify:workspace` is the deep opt-in verification (not the merge gate)");
    expect(contributingContent).toContain("1. `pnpm lint`");
    expect(contributingContent).toContain("2. `pnpm test:full`");
    expect(contributingContent).toContain("3. `pnpm build`");
    expect(contributingContent).toContain("`pnpm test` now uses a changed-only entrypoint");

    expect(contributingContent).toContain("pnpm test:slow-cli");
    expect(contributingContent).toContain("test:pre-release");
    expect(contributingContent).toContain("test:extension-integration");
  });

  it("keeps docs aligned with default and explicit build commands", () => {
    expect(readmeContent).toContain("pnpm build                    # Build default workspace packages (excludes desktop/mobile)");
    expect(readmeContent).toContain("pnpm build:all                # Build all packages (including desktop/mobile)");

    expect(contributingContent).toContain("pnpm build      # default build (excludes desktop/mobile)");
    expect(contributingContent).toContain("pnpm build:all  # full recursive build including desktop/mobile");
  });

  it("keeps explicit gating for audited CLI integration suites", () => {
    expect(cliPackageJsonContent).toContain('"test:slow-cli"');
    expect(cliPackageJsonContent).toContain("FUSION_TEST_SLOW_CLI=1");
    expect(cliPackageJsonContent).toContain('"test:extension-integration"');
    expect(cliPackageJsonContent).toContain("FUSION_TEST_EXTENSION_INTEGRATION=1");
    expect(cliPackageJsonContent).toContain("extension-integration.test.ts");
    expect(cliPackageJsonContent).toContain('"test:build-exe"');
    expect(cliPackageJsonContent).toContain("FUSION_TEST_BUILD_EXE=1");

    expect(extensionSuiteContent).toContain("describe.skipIf(!SHOULD_RUN_EXTENSION_INTEGRATION)");
    expect(extensionSuiteContent).toContain("FUSION_TEST_EXTENSION_INTEGRATION");
    expect(extensionSuiteContent).toContain("dist/extension.js");

    expect(agentExportSuiteContent).toContain("describe.skipIf(!SHOULD_RUN_SLOW_CLI)");
    expect(agentExportSuiteContent).toContain("FUSION_TEST_SLOW_CLI");

    expect(buildExeSuiteContent).toContain('process.env.FUSION_TEST_BUILD_EXE === "1"');
    expect(buildExeSuiteContent).toContain('process.env.FUSION_TEST_BUILD_EXE === "true"');
    expect(buildExeSuiteContent).not.toContain("Boolean(process.env.FUSION_TEST_BUILD_EXE)");
  });

  it("the deleted manual CI workflow stays deleted", () => {
    // ci.yml was the trigger-disabled (FN-1541) 3-shard manual workflow; the
    // merge-gate redesign removed it. Reintroducing it would resurrect a
    // second, drift-prone definition of the test pipeline.
    expect(() => loadWorkflow("ci.yml")).toThrow();
  });
});

describe("Full suite workflow (.github/workflows/full-suite.yml)", () => {
  let workflow: any;
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("full-suite.yml");
    workflow = result.parsed;
    content = result.content;
  });

  it("is valid YAML", () => {
    expect(workflow).toBeDefined();
    expect(typeof workflow).toBe("object");
  });

  it("runs ONLY on push to main — never as a PR gate", () => {
    expect(workflow.on?.push?.branches).toEqual(["main"]);
    expect(workflow.on?.pull_request).toBeUndefined();
  });

  it("checks lifecycle-column drift after main receives a merge", () => {
    const job = workflow.jobs?.["lifecycle-ratchet-drift"];
    const steps = job?.steps ?? [];

    expect(job).toBeDefined();
    expect(steps.some((step: any) => step.uses === "./.github/actions/setup-node-pnpm")).toBe(true);
    const ratchet = steps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("pnpm check:lifecycle-columns"),
    );
    expect(ratchet).toBeDefined();
    expect(ratchet?.["continue-on-error"]).not.toBe(true);
  });

  /*
  FNXC:DashboardTestCheckBudget 2026-12-01-23:25 (RUFU-1085):
  The warm-gate job used to only recompile tsconfig.test-check.json, so main's error count was
  reported nowhere: the required Typecheck job never runs on a direct merge to main, and this
  non-blocking run wrote no verdict. It now runs the same guard the pull-request gate runs, so a
  per-file rise is recorded on the push that caused it. Two facts are pinned, both code constructs:
  the step invokes the guard (so it cannot quietly revert to a bare recompile that reports nothing),
  and it carries no `continue-on-error`. The second is the shape, not a detail: this repo's
  post-merge observers stay failing-but-visible (the lifecycle-ratchet-drift job above is the
  precedent), and a green-with-a-flag observer discards the only signal it produces. Making this
  job branch protection would be the opposite error and is out of scope.
  */
  it("records dashboard test-check ledger drift after main receives a merge", () => {
    const steps = workflow.jobs?.["warm-gate-build-cache"]?.steps ?? [];
    const observer = steps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("check:dashboard-test-check-budget"),
    );
    expect(observer, "warm-gate-build-cache must run the test-check guard, not a bare recompile").toBeDefined();
    expect(observer?.["continue-on-error"]).not.toBe(true);

    // It still warms the buildinfo the required Typecheck job restores. actions/cache versions
    // caches BY PATH LIST, so the two workflows must name the same buildinfo paths byte-for-byte
    // or every PR silently goes cold. A job can hold several cache steps (this one caches dist
    // output as well), so the buildinfo step is selected by its path, not by position.
    const buildinfoPathsFor = (file: string) => {
      const parsed = loadWorkflow(file).parsed;
      const steps = [
        ...(parsed.jobs?.["warm-gate-build-cache"]?.steps ?? []),
        ...(parsed.jobs?.typecheck?.steps ?? []),
      ];
      const cacheSteps = steps.filter(
        (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
      );
      const buildinfoStep = cacheSteps.find((step: any) =>
        String(step?.with?.path ?? "").includes("packages/*/dist/.tsbuildinfo"),
      );
      expect(buildinfoStep, `${file} must have a buildinfo cache step`).toBeDefined();
      return String(buildinfoStep.with.path);
    };

    const fullSuitePaths = buildinfoPathsFor("full-suite.yml");
    const prCheckPaths = buildinfoPathsFor("pr-checks.yml");
    expect(fullSuitePaths).toContain("packages/dashboard/dist/.tsbuildinfo-test-check");
    expect(prCheckPaths).toContain("packages/dashboard/dist/.tsbuildinfo-test-check");
    /*
    FNXC:TestGateCoverage 2026-12-05-04:50 (RUFU-825): the changed test-file typecheck writes its own
    per-package overlay buildinfo; cached here, a warm run re-checks only the changed files instead of
    building every touched program cold (measured ~60 s warm for 21 files across 16 packages).
    */
    expect(prCheckPaths).toContain("packages/*/dist/.tsbuildinfo-test-check-changed");
    expect(fullSuitePaths).toContain("packages/*/dist/.tsbuildinfo-test-check-changed");
    expect(prCheckPaths).toContain("plugins/*/dist/.tsbuildinfo-test-check-changed");
    expect(fullSuitePaths).toContain("plugins/*/dist/.tsbuildinfo-test-check-changed");
    expect(fullSuitePaths, "cache path lists must stay byte-identical or every PR goes cold").toBe(prCheckPaths);
  });

  it("carries the demoted tier: 4-way shards, engine slow, inventory guard", () => {
    expect(workflow.jobs?.["test-shards"]?.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(content).toContain("pnpm test:ci:shard --shard ${{ matrix.shard }} --total 4");
    expect(workflow.jobs?.["test-slow"]).toBeDefined();
    expect(workflow.jobs?.["test-inventory-guard"]).toBeDefined();
  });

  it("keeps full clones where real-git consumers need history", () => {
    const shardSteps = workflow.jobs?.["test-shards"]?.steps ?? [];
    const slowSteps = workflow.jobs?.["test-slow"]?.steps ?? [];
    const pipelineSteps = workflow.jobs?.["test-pipeline-smoke"]?.steps ?? [];
    for (const steps of [shardSteps, slowSteps, pipelineSteps]) {
      expect(
        steps.some((step: any) => step.uses?.includes("actions/checkout") && step.with?.["fetch-depth"] === 0),
      ).toBe(true);
    }
  });

  it("keeps PostgreSQL healthy for the Full Suite runtime consumers", () => {
    for (const jobName of ["test-shards", "test-pipeline-smoke"]) {
      const job = workflow.jobs?.[jobName];
      expect(job?.services?.postgres?.image).toBe("postgres:15");
      expect(job?.services?.postgres?.options).toContain("pg_isready");
      expect(job?.env?.FUSION_PG_TEST_URL_BASE).toBe("postgresql://postgres:postgres@localhost:5432");
      expect(job?.env?.PGPASSWORD).toBe("postgres");
    }
  });

  it("reconciles workspace artifacts before every Full Suite runtime consumer", () => {
    const shardSteps = workflow.jobs?.["test-shards"]?.steps ?? [];
    const pipelineSteps = workflow.jobs?.["test-pipeline-smoke"]?.steps ?? [];
    const assertReconciledBuild = (steps: any[], consumer: (step: any) => boolean) => {
      const buildIndex = steps.findIndex((step: any) => step.name === "Build reconciled workspace artifacts");
      const consumerIndex = steps.findIndex(consumer);
      expect(buildIndex).toBeGreaterThanOrEqual(0);
      expect(steps[buildIndex]?.run).toContain("pnpm build");
      expect(steps[buildIndex]?.env?.FUSION_CLI_FULL_PACKAGE).toBe("0");
      expect(consumerIndex).toBeGreaterThan(buildIndex);
    };

    // The source hash is calculated from checked-out sources before the exact-only
    // restore. A cold or incomplete cache cannot reach the shard consumer without
    // the mandatory reconciliation build.
    const shardHashIndex = shardSteps.findIndex((step: any) => step.name === "Compute dist source hash");
    const shardCacheIndex = shardSteps.findIndex((step: any) => step.name === "Cache built dist artifacts");
    const shardSeedIndex = shardSteps.findIndex(
      (step: any) => typeof step.run === "string" && step.run.includes("--seed-artifact-cache"),
    );
    expect(shardHashIndex).toBeGreaterThanOrEqual(0);
    expect(shardCacheIndex).toBeGreaterThan(shardHashIndex);
    expect(shardSteps[shardSeedIndex]?.if).toContain("cache-hit == 'true'");
    assertReconciledBuild(
      shardSteps,
      (step) => typeof step.run === "string" && step.run.includes("pnpm test:ci:shard"),
    );
    expect(shardSteps.findIndex((step: any) => step.name === "Build reconciled workspace artifacts")).toBeGreaterThan(
      shardSeedIndex,
    );

    assertReconciledBuild(
      pipelineSteps,
      (step) => typeof step.run === "string" && step.run.includes("pnpm smoke:pipeline"),
    );
  });

  it("always retains hidden per-shard timing artifacts for post-landing evidence", () => {
    const timingStep = (workflow.jobs?.["test-shards"]?.steps ?? []).find(
      (step: any) => step.name === "Upload per-shard test timings",
    );
    expect(timingStep?.if).toBe("always()");
    expect(timingStep?.with?.name).toBe("test-timings-shard-${{ matrix.shard }}");
    expect(timingStep?.with?.["include-hidden-files"]).toBe(true);
    expect(timingStep?.with?.path).toContain("packages/*/.timings/timings-*.json");
    expect(content).toContain("test-timings-shard-${{ matrix.shard }}");
  });

  it("retains fail-closed diagnostic evidence when a post-merge producer download or validation fails", () => {
    const steps = workflow.jobs?.["post-merge-evidence-gate"]?.steps ?? [];
    const shardDownload = steps.find((step: any) => step.name === "Download required shard timing artifacts");
    const smokeDownload = steps.find((step: any) => step.name === "Download required pipeline smoke report");
    const normalizeIndex = steps.findIndex((step: any) => step.name === "Validate and normalize shard and Pipeline smoke evidence");
    const retainIndex = steps.findIndex((step: any) => step.name === "Retain normalized post-merge evidence");

    expect(shardDownload?.["continue-on-error"]).toBe(true);
    expect(smokeDownload?.["continue-on-error"]).toBe(true);
    expect(steps[normalizeIndex]?.run).toBe("node scripts/post-merge-full-suite-evidence.mjs");
    expect(steps[retainIndex]?.if).toBe("always()");
    expect(retainIndex).toBeGreaterThan(normalizeIndex);
    expect(steps[retainIndex]?.with?.path).toBe("post-merge-evidence/manifest.json");
  });

  /*
  FNXC:CIGateSpeed 2026-07-22-23:30:
  Caches saved on a PR merge ref are invisible to other PRs, so the gate's
  incremental `gate-dist-*` cache must be warmed from main or every PR's first
  gate run builds cold. Pin the warm job's existence AND that its cache path
  list is byte-identical to the Gate job's — actions/cache versions caches by
  path list, so a drifted list silently makes the warm cache unrestorable.
  */
  it("warms the gate build cache from main with a path list identical to the gate's", () => {
    const warmSteps = workflow.jobs?.["warm-gate-build-cache"]?.steps ?? [];
    const warmCache = warmSteps.find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(warmCache).toBeDefined();
    expect(warmCache.with?.key).toContain("gate-dist-");
    expect(warmCache.with?.["restore-keys"]).toContain("gate-dist-");

    const gateWorkflow = loadWorkflow("pr-checks.yml").parsed;
    const gateCache = (gateWorkflow.jobs?.gate?.steps ?? []).find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(warmCache.with?.path).toBe(gateCache?.with?.path);
    expect(warmCache.with?.key).toBe(gateCache?.with?.key);

    // The warm job must actually build (that is what populates dist + the
    // content-hash cache), in the gate's fast-CLI-packaging shape.
    const warmBuild = warmSteps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("pnpm build"),
    );
    expect(warmBuild).toBeDefined();
    expect(warmBuild.env?.FUSION_CLI_FULL_PACKAGE).toBe("0");
    // FNXC:BuildArtifactGuard 2026-11-19-20:05 (RUFU-565): the warmer restores a near-match tree
    // from actions/cache, so its mtimes are the archive's; see the gate's pin for the reasoning.
    expect(warmBuild.env?.FUSION_BUILD_SKIP_MTIME_CHECK).toBe("1");
  });

  /*
  FNXC:BuildArtifactGuard 2026-11-19-19:50 (RUFU-565):
  A job that restores `dist` from actions/cache and then runs the root build is a host on which an
  mtime describes the archive transport, not the source. The root build's new mtime cross-check is
  deliberately hash-independent — a seeded content hash no longer suppresses it, which is the whole
  point of the check — so each such job has to declare "mtimes here are not evidence" by name,
  or the near-match cache stops buying anything and the job rebuilds its artifact set per hit.

  Measured census at HEAD, which is why the floor is 2 and not 3: of full-suite.yml's three
  `run: pnpm build` steps, the deterministic shards and the gate warmer restore `dist` from
  actions/cache, while `test-pipeline-smoke` has no cache step at all (cold tree, every package
  already planned by `missing-output`). The floor is a floor, not a claim about the shape — a job
  added later that restores `dist` inherits this assertion the moment it appears, and the drift it
  catches reads as "a slow CI lane" rather than as a missing declaration, which is why it is pinned
  here instead of left to a code comment.
  */
  it("every full-suite job that restores dist from cache opts out of the mtime check it cannot measure", () => {
    const fullSuite = loadWorkflow("full-suite.yml").parsed;
    const jobs = fullSuite.jobs ?? {};
    const restoreAndBuild = Object.entries(jobs).filter(([, job]: any) => {
      const steps = job?.steps ?? [];
      const restoresDist = steps.some(
        (step: any) =>
          typeof step?.uses === "string" &&
          step.uses.startsWith("actions/cache") &&
          typeof step?.with?.path === "string" &&
          step.with.path.includes("dist"),
      );
      const builds = steps.some((step: any) => typeof step?.run === "string" && step.run.includes("pnpm build"));
      return restoresDist && builds;
    });

    expect(restoreAndBuild.length).toBeGreaterThanOrEqual(2);
    for (const [jobName] of restoreAndBuild) {
      const steps = jobs[jobName].steps ?? [];
      const buildStep = steps.find((step: any) => typeof step?.run === "string" && step.run.includes("pnpm build"));
      expect(buildStep?.env?.FUSION_BUILD_SKIP_MTIME_CHECK, `${jobName} restores dist from a cache and must not judge it by mtime`).toBe("1");
      // And nothing else about the build's trust model is switched off with it.
      expect(buildStep?.env?.FUSION_BUILD_ALLOW_POISONED_CACHE).toBeUndefined();
      expect(buildStep?.env?.FUSION_SKIP_BUILD_ARTIFACT_CHECK).toBeUndefined();
    }
  });

  /*
  FNXC:BuildArtifactGuard 2026-11-19-19:50 (RUFU-565):
  The opt-out is uniform across the five root builds in the two `dist`-restoring workflows, and the
  uniformity is deliberate: the pipeline-smoke job is a cold build where the flag is inert, and an
  opt-out that only exists where today's measured shape needs it silently becomes load-bearing the
  moment someone adds a cache restore beside it. What must NOT spread is the reverse — every other
  workflow in the repository builds a cold checkout and is left untouched, so this pins the count
  rather than sweeping the flag across the whole `.github/workflows` tree.
  */
  it("the two dist-restoring workflows opt all five of their root builds out of the mtime check", () => {
    for (const file of ["pr-checks.yml", "full-suite.yml"]) {
      const workflow = loadWorkflow(file).parsed;
      const steps = Object.values(workflow.jobs ?? {}).flatMap((job: any) => job?.steps ?? []);
      const buildSteps = steps.filter((step: any) => typeof step?.run === "string" && step.run.includes("pnpm build"));
      expect(buildSteps.length, `${file} build-step census`).toBe(file === "pr-checks.yml" ? 2 : 3);
      for (const step of buildSteps) {
        expect(step.env?.FUSION_BUILD_SKIP_MTIME_CHECK, `${file}: every root build answers the mtime question the same way`).toBe("1");
      }
    }
  });

  /*
  FNXC:CIGateSpeed 2026-07-23-00:05:
  The warm job also warms the Typecheck job's tsc buildinfo cache (PR caches are
  invisible to other PRs, so main must seed first-run PRs). Path parity with the
  Typecheck job's block is load-bearing for the same actions/cache versioning reason
  as the dist cache.
  */
  it("warms the typecheck buildinfo cache from main with a path list identical to the typecheck job's", () => {
    const warmSteps = workflow.jobs?.["warm-gate-build-cache"]?.steps ?? [];
    const warmTsCache = warmSteps.find(
      (step: any) =>
        typeof step.uses === "string" &&
        step.uses.startsWith("actions/cache") &&
        typeof step.with?.key === "string" &&
        step.with.key.includes("typecheck-tsbuildinfo-"),
    );
    expect(warmTsCache).toBeDefined();
    expect(warmTsCache.with?.["restore-keys"]).toContain("typecheck-tsbuildinfo-");

    const gateWorkflow = loadWorkflow("pr-checks.yml").parsed;
    const typecheckCache = (gateWorkflow.jobs?.typecheck?.steps ?? []).find(
      (step: any) => typeof step.uses === "string" && step.uses.startsWith("actions/cache"),
    );
    expect(warmTsCache.with?.path).toBe(typecheckCache?.with?.path);
    expect(warmTsCache.with?.key).toBe(typecheckCache?.with?.key);

    const warmTypecheck = warmSteps.find(
      (step: any) => typeof step.run === "string" && step.run.includes("pnpm typecheck"),
    );
    expect(warmTypecheck).toBeDefined();
    expect(warmSteps.indexOf(warmTypecheck)).toBeGreaterThan(warmSteps.indexOf(warmTsCache));
  });
});

describe("Version & Release workflow (.github/workflows/version.yml)", () => {
  let workflow: any;
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("version.yml");
    workflow = result.parsed;
    content = result.content;
  });

  it("is valid YAML", () => {
    expect(workflow).toBeDefined();
    expect(typeof workflow).toBe("object");
  });

  it("uses workflow_dispatch trigger (auto release disabled)", () => {
    expect(workflow.on).toHaveProperty("workflow_dispatch");
  });

  it("does not auto-trigger on push", () => {
    expect(workflow.on.push).toBeUndefined();
  });

  it("pins release bootstrap to frozen lockfile", () => {
    expect(content).toContain("run: pnpm install --frozen-lockfile");
    expect(content).not.toContain("run: pnpm install\n");
    expect(content).not.toContain("--no-frozen-lockfile");
  });

  it("includes pnpm build step", () => {
    expect(content).toContain("pnpm build");
  });

  it("uses changesets/action", () => {
    expect(content).toContain("changesets/action");
  });

  it("has publish command for npm", () => {
    expect(content).toContain("pnpm -r publish");
  });

  it("uses OIDC publishing (no NPM_TOKEN secret)", () => {
    expect(content).not.toContain("secrets.NPM_TOKEN");
    expect(workflow.permissions["id-token"]).toBe("write");
  });

  it("has required permissions", () => {
    expect(workflow.permissions.contents).toBe("write");
    expect(workflow.permissions["pull-requests"]).toBe("write");
  });

  it("has id-token write permission for npm provenance", () => {
    expect(workflow.permissions["id-token"]).toBe("write");
  });

  it("publishes with --provenance flag", () => {
    expect(content).toContain("--provenance");
  });

  it("configures npm registry-url", () => {
    const steps = workflow.jobs.release.steps;
    const compositeStep = findCompositeSetupStep(steps);
    expect(compositeStep?.with?.["registry-url"]).toBe("https://registry.npmjs.org");
  });
});

describe("Android build JDK compatibility", () => {
  let capacitorAndroidSourceCompatibility: number;

  beforeAll(() => {
    capacitorAndroidSourceCompatibility = readCapacitorAndroidSourceCompatibilityMajor();
  });

  /*
  FNXC:MobileAndroidBuild 2026-06-28-00:00:
  Android CI jobs that run Capacitor Gradle builds must provision a JDK version greater than or equal to @capacitor/android's sourceCompatibility. FN-7209 proved JDK 17 silently drifted below Capacitor 7's JavaVersion.VERSION_21 requirement and failed release builds with `invalid source release: 21`.
  */
  it("pins every Android-building workflow to a JDK compatible with Capacitor", () => {
    for (const workflowName of ["release.yml", "test-release.yml", "mobile.yml"]) {
      const workflow = loadWorkflow(workflowName).parsed;
      expectAndroidBuildJobJavaVersionAtLeast(workflow, workflowName, capacitorAndroidSourceCompatibility);
    }
  });
});

describe("Binary release workflow (.github/workflows/release.yml)", () => {
  let workflow: any;
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("release.yml");
    workflow = result.parsed;
    content = result.content;
  });

  it("is valid YAML", () => {
    expect(workflow).toBeDefined();
    expect(typeof workflow).toBe("object");
  });

  it("supports workflow_dispatch and version tag triggers", () => {
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on).toHaveProperty("push");
  });

  it("auto-triggers on v* version tags", () => {
    expect(workflow.on.push.tags).toContain("v*");
  });

  it("has build-binaries job with 4-target matrix", () => {
    const matrix = workflow.jobs["build-binaries"].strategy.matrix.include;
    expect(matrix).toHaveLength(4);
    const targets = matrix.map((m: any) => m.target);
    expect(targets).toContain("bun-linux-x64");
    expect(targets).toContain("bun-linux-arm64");
    expect(targets).toContain("bun-darwin-arm64");
    expect(targets).toContain("bun-windows-x64");
    // bun-darwin-x64 dropped: macos-13 runner scarcity; CLI is Apple-Silicon-only.
    expect(targets).not.toContain("bun-darwin-x64");
  });

  it("has correct OS runners for each target", () => {
    const matrix = workflow.jobs["build-binaries"].strategy.matrix.include;
    const osMap: Record<string, string> = {};
    matrix.forEach((m: any) => { osMap[m.target] = m.os; });
    expect(osMap["bun-linux-x64"]).toBe("ubuntu-latest");
    expect(osMap["bun-linux-arm64"]).toBe("ubuntu-24.04-arm");
    expect(osMap["bun-darwin-arm64"]).toBe("macos-latest");
    expect(osMap["bun-windows-x64"]).toBe("windows-latest");
  });

  it("maps bun-linux-arm64 to fn-cli-linux-arm64 binary name", () => {
    const matrix = workflow.jobs["build-binaries"].strategy.matrix.include;
    const arm64Entry = matrix.find((m: any) => m.target === "bun-linux-arm64");
    expect(arm64Entry?.binary).toBe("fn-cli-linux-arm64");
  });

  it("uses softprops/action-gh-release", () => {
    expect(content).toContain("softprops/action-gh-release");
  });

  it("uses frozen-lockfile install in every matrix job", () => {
    const steps = workflow.jobs["build-binaries"].steps ?? [];
    const setupSteps = steps.filter((step: any) => step.uses === "./.github/actions/setup-node-pnpm");

    const hasValidCompositeSetup = setupSteps.some((step: any) => {
      const installArgs = step.with?.["install-args"];
      return installArgs === undefined || String(installArgs).trim() === "--frozen-lockfile";
    });

    const hasInlineFrozenInstall = steps.some((step: any) =>
      typeof step.run === "string" && /\bpnpm install --frozen-lockfile\b/.test(step.run),
    );

    expect(hasValidCompositeSetup || hasInlineFrozenInstall).toBe(true);

    for (const step of setupSteps) {
      const installArgs = step.with?.["install-args"];
      if (installArgs !== undefined) {
        expect(String(installArgs).trim()).toBe("--frozen-lockfile");
      }
    }

    expect(content).not.toMatch(/run:\s*pnpm install\s*(?:\r?\n)/);
    expect(content).not.toContain("--no-frozen-lockfile");
    expect(content).not.toMatch(/install-args:\s*["']?\s*["']?\s*(?:\r?\n)/);
  });

  it("references signing scripts", () => {
    expect(content).toContain("scripts/sign-macos.sh");
    expect(content).toContain("scripts/sign-windows.ps1");
  });

  it("generates checksums on all platforms", () => {
    expect(content).toContain("sha256sum");
    expect(content).toContain("shasum -a 256");
    expect(content).toContain("Get-FileHash");
  });

  it("has contents: write permission", () => {
    expect(workflow.permissions.contents).toBe("write");
  });

  it("has github-release job that depends on binary and Android builds", () => {
    expect(workflow.jobs["github-release"].needs).toContain("build-binaries");
    expect(workflow.jobs["github-release"].needs).toContain("build-android");
  });

  it("wires signed Android AAB artifacts into release aggregation", () => {
    const androidJob = workflow.jobs["build-android"];
    const collectStep = workflow.jobs["github-release"].steps.find((step: any) => step.name === "Collect release files");

    expect(androidJob.env.ANDROID_KEYSTORE_BASE64).toBe("${{ secrets.ANDROID_KEYSTORE_BASE64 }}");
    expect(content).toContain("./gradlew assembleRelease bundleRelease");
    expect(content).toContain("fusion-android-release.aab");
    expect(collectStep.run).toContain('-name "*.apk"');
    expect(collectStep.run).toContain('-name "*.aab"');
    expect(collectStep.run).toContain('-name "*.sha256"');
  });
});

describe("Test-release workflow (.github/workflows/test-release.yml)", () => {
  let workflow: any;
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("test-release.yml");
    workflow = result.parsed;
    content = result.content;
  });

  it("is valid YAML", () => {
    expect(workflow).toBeDefined();
    expect(typeof workflow).toBe("object");
  });

  it("has workflow_dispatch trigger", () => {
    expect(workflow.on).toHaveProperty("workflow_dispatch");
  });

  it("has 4-target build matrix", () => {
    const matrix = workflow.jobs["build-binaries"].strategy.matrix.include;
    expect(matrix).toHaveLength(4);
    const targets = matrix.map((m: any) => m.target);
    expect(targets).toContain("bun-linux-x64");
    expect(targets).toContain("bun-linux-arm64");
    expect(targets).toContain("bun-darwin-arm64");
    expect(targets).toContain("bun-windows-x64");
    // bun-darwin-x64 dropped: macos-13 runner scarcity; CLI is Apple-Silicon-only.
    expect(targets).not.toContain("bun-darwin-x64");
  });

  it("maps bun-linux-arm64 to fn-cli-linux-arm64 binary name", () => {
    const matrix = workflow.jobs["build-binaries"].strategy.matrix.include;
    const arm64Entry = matrix.find((m: any) => m.target === "bun-linux-arm64");
    expect(arm64Entry?.binary).toBe("fn-cli-linux-arm64");
  });

  it("includes smoke tests with --help", () => {
    expect(content).toContain("--help");
  });

  it("has signing steps with secret-availability guards", () => {
    expect(content).toContain("APPLE_CERTIFICATE_BASE64 != ''");
    expect(content).toContain("WINDOWS_CERTIFICATE_BASE64 != ''");
  });

  it("uses frozen-lockfile install in every matrix job", () => {
    const steps = workflow.jobs["build-binaries"].steps ?? [];
    const compositeStep = findCompositeSetupStep(steps);
    expect(compositeStep).toBeDefined();
    expect(compositeStep.with?.["install-args"] ?? "--frozen-lockfile").toBe("--frozen-lockfile");
    expect(content).not.toContain("run: pnpm install\n");
    expect(content).not.toContain("--no-frozen-lockfile");
  });

  it("uploads artifacts", () => {
    expect(content).toContain("actions/upload-artifact");
  });

  it("has a collect job that combines binary and Android artifacts", () => {
    expect(workflow.jobs.collect).toBeDefined();
    expect(workflow.jobs.collect.needs).toContain("build-binaries");
    expect(workflow.jobs.collect.needs).toContain("build-android");
    expect(content).toContain("all-binaries");
  });

  it("wires signed Android AAB artifacts into rehearsal aggregation", () => {
    const androidJob = workflow.jobs["build-android"];
    const combineStep = workflow.jobs.collect.steps.find((step: any) => step.name === "Combine artifacts");

    expect(androidJob.env.ANDROID_KEYSTORE_BASE64).toBe("${{ secrets.ANDROID_KEYSTORE_BASE64 }}");
    expect(content).toContain("./gradlew assembleRelease bundleRelease");
    expect(content).toContain("fusion-android-release.aab");
    expect(combineStep.run).toContain('-name "*.apk"');
    expect(combineStep.run).toContain('-name "*.aab"');
    expect(combineStep.run).toContain('-name "*.sha256"');
  });
});

describe("Cross-platform agent-browser install workflow", () => {
  let workflow: any;
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("agent-browser-install.yml");
    workflow = result.parsed;
    content = result.content;
  });

  it("runs packed consumer installs on Windows, Linux, and macOS for relevant pull requests", () => {
    expect(workflow.on?.pull_request?.branches).toContain("main");
    expect(workflow.on?.pull_request?.paths).toContain(".github/workflows/agent-browser-install.yml");
    expect(workflow.on?.pull_request?.paths).toContain("packages/cli/agent-browser.mjs");
    expect(workflow.on?.pull_request?.paths).toContain("packages/cli/package.json");
    expect(workflow.on?.pull_request?.paths).toContain("packages/cli/scripts/prepare-publish-manifest.mjs");
    const packFixture = workflow.jobs?.["pack-fixture"];
    const installSmoke = workflow.jobs?.["install-smoke"];
    expect(packFixture?.["runs-on"]).toBe("ubuntu-latest");
    // FNXC:CI 2026-07-26-23:05: pack fixture must keep skip-install so the composite
    // takes the no-store-cache setup-node path (see setup-node-pnpm action).
    expect(findCompositeSetupStep(packFixture?.steps ?? [])?.with?.["skip-install"]).toBe("true");
    /*
    FNXC:AgentBrowserPackaging 2026-09-04-04:42:
    prepack asserts dist/plugin-sdk/index.d.ts, so pack-fixture must install workspace
    deps and build @runfusion/fusion before `pnpm pack`. Do not skip that assertion.
    */
    expect(content).toContain("pnpm install --frozen-lockfile");
    expect(content).toContain("pnpm --filter @runfusion/fusion build");
    expect(installSmoke?.needs).toBe("pack-fixture");
    expect(installSmoke?.["runs-on"]).toBe("${{ matrix.os }}");
    expect(installSmoke?.strategy?.matrix?.os).toEqual(["ubuntu-latest", "macos-latest", "windows-latest"]);
    expect(findCompositeSetupStep(installSmoke?.steps ?? [])).toBeUndefined();
  });

  it("executes npm's generated platform shim and checks the matching native executable", () => {
    expect(content).toContain("pnpm pack --pack-destination");
    expect(content).toContain('dependencies["agent-browser"]');
    expect(content).toContain("agent-browser-version.txt");
    /*
    FNXC:CI 2026-08-01-19:45:
    The CI-shape contract tracks the artifact action pins used by the agent-browser install workflow.
    */
    expect(content).toContain("actions/upload-artifact@v7");
    expect(content).toContain("actions/download-artifact@v8");
    expect(content).toContain("Packed Fusion manifest lost the exact agent-browser pin");
    expect(content).toContain("Packed Fusion manifest lost the agent-browser bin");
    expect(content).toContain("Packed Fusion tarball omitted agent-browser.mjs");
    expect(content).toContain("npm install --ignore-scripts --no-audit --no-fund --install-strategy=nested");
    expect(content).toContain('$shimName = if ($IsWindows) { "agent-browser.cmd" } else { "agent-browser" }');
    expect(content).toContain('"node_modules/.bin/$shimName"');
    expect(content).toContain("& $shim --version");
    expect(content).toContain("does not match declared pin");
    expect(content).toContain("Missing native executable:");
    expect(content).toContain("process.platform + '-' + process.arch");
  });
});

describe("Code signing — Release workflow secrets", () => {
  let content: string;

  beforeAll(() => {
    const result = loadWorkflow("release.yml");
    content = result.content;
  });

  it("references macOS signing secrets", () => {
    expect(content).toContain("secrets.APPLE_CERTIFICATE_BASE64");
    expect(content).toContain("secrets.APPLE_CERTIFICATE_PASSWORD");
    expect(content).toContain("secrets.APPLE_IDENTITY");
    expect(content).toContain("secrets.APPLE_ID");
    expect(content).toContain("secrets.APPLE_TEAM_ID");
    expect(content).toContain("secrets.APPLE_APP_PASSWORD");
  });

  it("references Windows signing secrets", () => {
    expect(content).toContain("secrets.WINDOWS_CERTIFICATE_BASE64");
    expect(content).toContain("secrets.WINDOWS_CERTIFICATE_PASSWORD");
  });

  it("generates checksums after signing", () => {
    const signMacIdx = content.indexOf("Sign macOS binary");
    const signWinIdx = content.indexOf("Sign Windows binary");
    const checksumLinuxIdx = content.indexOf("Generate checksum (Linux)");
    const checksumMacIdx = content.indexOf("Generate checksum (macOS)");
    const checksumWinIdx = content.indexOf("Generate checksum (Windows)");

    // All checksum steps come after all signing steps
    expect(checksumLinuxIdx).toBeGreaterThan(signMacIdx);
    expect(checksumLinuxIdx).toBeGreaterThan(signWinIdx);
    expect(checksumMacIdx).toBeGreaterThan(signMacIdx);
    expect(checksumWinIdx).toBeGreaterThan(signWinIdx);
  });
});

describe("Code signing — Scripts", () => {
  const scriptsDir = join(workspaceRoot, "scripts");

  it("sign-macos.sh exists and is executable", () => {
    const scriptPath = join(scriptsDir, "sign-macos.sh");
    expect(() => accessSync(scriptPath, constants.F_OK)).not.toThrow();
    expect(() => accessSync(scriptPath, constants.X_OK)).not.toThrow();
  });

  it("sign-windows.ps1 exists", () => {
    const scriptPath = join(scriptsDir, "sign-windows.ps1");
    expect(() => accessSync(scriptPath, constants.F_OK)).not.toThrow();
  });

  it("sign-macos.sh references codesign, notarytool, and security import", () => {
    const script = readFileSync(join(scriptsDir, "sign-macos.sh"), "utf-8");
    expect(script).toContain("codesign");
    expect(script).toContain("notarytool");
    expect(script).toContain("security import");
  });

  it("sign-windows.ps1 references signtool", () => {
    const script = readFileSync(join(scriptsDir, "sign-windows.ps1"), "utf-8");
    expect(script).toContain("signtool");
  });
});
