/*
FNXC:BuildArtifactTrust 2026-11-21-20:30 (RUFU-565):
The boot seam is where this defect actually reached an operator: a start command that loads a `dist`
which is not what the tree built. These tests cover the two things the wiring must never get wrong —
refusing on evidence that is really there, and never refusing on anything else, because a start command
that refuses healthy trees gets routed around within a day and the guard is then worth less than the
runbook line it replaced.

The last group asserts the call sites, because a gate nothing calls is exactly the "runbook line nobody
ran" state that let a twelve-hour-old artifact ship on 2026-10-05 with a green `pnpm build` behind it.
*/

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { evaluateBootArtifacts } from "../lib/dev-boot-gate.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/** A throwaway tree that looks like this repository: a manifest plus whatever artifacts a test wants. */
function fixture({ entries, files = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "fusion-boot-gate-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
  if (entries) {
    const manifestPath = path.join(root, ".fusion", "cache", "last-build.json");
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify({ version: 1, entries }));
  }
  return root;
}

const CORE_OUTPUT = "packages/core/dist/index.js";
const CORE_ENTRY = {
  decision: "built",
  reason: "changed",
  buildStartedAt: "2026-11-21T10:00:00.000Z",
  sourceHash: "sha256-real",
  requiredOutputs: [CORE_OUTPUT],
};

function run(root, { env = {}, rebuild = null, evaluateFn = null } = {}) {
  const lines = [];
  const result = evaluateBootArtifacts({
    rootDir: root,
    env,
    warn: (line) => lines.push({ stream: "warn", line }),
    error: (line) => lines.push({ stream: "error", line }),
    rebuild,
    evaluateFn,
  });
  return { ...result, lines };
}

/* ---------------------------------------------------------- what may refuse ------------------*/

test("a start command boots a tree nothing has ever been recorded as built", () => {
  const root = fixture({});
  try {
    const verdict = run(root);
    assert.equal(verdict.disposition, "continue");
    assert.equal(verdict.lines.length, 0, "a first checkout must not be shouted at");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a start command boots when the recorded artifact is on disk and is a file", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY }, files: { [CORE_OUTPUT]: "export const core = 1;\n" } });
  try {
    const verdict = run(root);
    assert.equal(verdict.disposition, "continue");
    assert.equal(verdict.lines.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a start command refuses when a recorded output is simply not there", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root);
    assert.equal(verdict.disposition, "refuse");
    assert.deepEqual(verdict.failures.map((failure) => failure.reason), ["missing-output"]);
    const text = verdict.lines.map((entry) => entry.line).join("\n");
    assert.match(text, /missing-output/, "the refusal names the class, not just a count");
    assert.match(text, /pnpm build/, "the refusal states the remedy");
    assert.match(text, /FUSION_SKIP_BUILD_ARTIFACT_CHECK=1/, "the refusal states the escape hatch");
    assert.ok(verdict.lines.some((entry) => entry.stream === "error"), "a refusal is an error, not a note");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a recorded output that is a directory instead of a file refuses the boot", () => {
  /*
   * `existsSync` is true for a directory, which is how a half-written build looks to a naive check —
   * and a process that imports it gets an ERR_MODULE_NOT_FOUND far from the cause.
   */
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    mkdirSync(path.join(root, CORE_OUTPUT), { recursive: true });
    assert.equal(run(root).disposition, "refuse");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only evidence about the file itself refuses; a stamped degenerate hash warns and boots", () => {
  /*
   * A degenerate recorded hash means the build could not prove what it hashed. The build itself
   * refuses a poisoned cache, and the operator command refuses the artifact; a BOOT refusal over a
   * hash the boot cannot re-derive (the digest is a git scan) would stop a working developer from
   * starting their server on a signal the start path cannot investigate. So it shouts here and boots.
   */
  const root = fixture({
    entries: { "@fusion/core": { ...CORE_ENTRY, hashDegenerate: true } },
    files: { [CORE_OUTPUT]: "export const core = 1;\n" },
  });
  try {
    const verdict = run(root);
    assert.equal(verdict.disposition, "warn");
    assert.match(verdict.lines.map((entry) => entry.line).join("\n"), /degenerate-source-hash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manifest from another version or a corrupt file is not evidence, and does not refuse", () => {
  const corrupt = fixture({});
  const foreign = fixture({});
  try {
    for (const [root, body] of [
      [corrupt, "{ this is not json"],
      [foreign, JSON.stringify({ version: 999, entries: { "@fusion/core": CORE_ENTRY } })],
    ]) {
      const manifestPath = path.join(root, ".fusion", "cache", "last-build.json");
      mkdirSync(path.dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, body);
      assert.equal(run(root).disposition, "continue");
    }
  } finally {
    rmSync(corrupt, { recursive: true, force: true });
    rmSync(foreign, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ escape hatches -----------------*/

test("FUSION_SKIP_BUILD_ARTIFACT_CHECK=1 boots a refusing tree silently", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root, { env: { FUSION_SKIP_BUILD_ARTIFACT_CHECK: "1" } });
    assert.equal(verdict.disposition, "continue");
    assert.equal(verdict.lines.length, 0, "an explicit skip does not nag on every restart");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FUSION_BUILD_VERIFY_REBUILD=1 repairs, re-checks, and boots what it just built", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  let calls = 0;
  try {
    const verdict = run(root, {
      env: { FUSION_BUILD_VERIFY_REBUILD: "1" },
      rebuild: () => {
        calls += 1;
        const abs = path.join(root, CORE_OUTPUT);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, "export const core = 1;\n");
        return 0;
      },
    });
    assert.equal(calls, 1, "the repair build runs exactly once");
    assert.equal(verdict.disposition, "continue", "a repaired tree boots, and reports what is true after the repair");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repair build that fails does not boot anyway", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root, { env: { FUSION_BUILD_VERIFY_REBUILD: "1" }, rebuild: () => 1 });
    assert.equal(verdict.disposition, "repair-failed");
    assert.match(verdict.lines.map((entry) => entry.line).join("\n"), /could not produce/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repair build that still cannot produce the artifact is refused, not booted", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root, {
      env: { FUSION_BUILD_VERIFY_REBUILD: "1" },
      rebuild: () => 0, // exits green, produces nothing — the shape a stubbed build script has.
    });
    assert.equal(verdict.disposition, "refuse");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rebuild request with no build available refuses instead of silently booting", () => {
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root, { env: { FUSION_BUILD_VERIFY_REBUILD: "1" } });
    assert.equal(verdict.disposition, "refuse");
    assert.match(verdict.lines.map((entry) => entry.line).join("\n"), /no build is available/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broken check costs the check, never the dev server", () => {
  /*
   * Same best-effort contract `warnIfDistStale()` has kept since FN-6638: a guard that can take down a
   * start command gets routed around, and the routing-around is invisible from the board. A fault is
   * announced and the boot proceeds.
   */
  const root = fixture({ entries: { "@fusion/core": CORE_ENTRY } });
  try {
    const verdict = run(root, {
      env: {},
      evaluateFn: () => {
        throw new Error("git exploded");
      },
    });
    assert.equal(verdict.disposition, "check-unavailable");
    const text = verdict.lines.map((entry) => entry.line).join("\n");
    assert.match(text, /git exploded/, "the fault names itself");
    assert.match(text, /booting without it/, "and says the boot continues");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable manifest file is not turned into a refusal by the wrapper's own fault handling", () => {
  const root = fixture({});
  try {
    const manifestPath = path.join(root, ".fusion", "cache", "last-build.json");
    mkdirSync(path.dirname(manifestPath), { recursive: true });
    mkdirSync(manifestPath, { recursive: true }); // a directory where a file is read
    const verdict = run(root, { env: {} });
    assert.notEqual(verdict.disposition, "refuse");
    assert.notEqual(verdict.disposition, "repair-failed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------- the call sites exist -------------*/

/*
 * Structural guards, and deliberately so: the behavior above is the gate's, but the defect this card
 * exists for is a verification that was TRUE and never RUN. Asserting the call sites is the only
 * assertion that distinguishes "wired" from "available" — the distinction `pnpm build` got wrong on
 * 2026-10-05 while exiting 0.
 */
const bootWrappers = [
  { file: "scripts/dev-with-memory.mjs", why: "the source-tree start path (`pnpm dev`, `pnpm start`, and `pnpm local`, which spawns this script)" },
  { file: "scripts/boot-smoke.mjs", why: "the merge gate's own boot proof" },
];

for (const wrapper of bootWrappers) {
  test(`${wrapper.file} consults the artifact gate — ${wrapper.why}`, () => {
    const body = readFileSync(path.join(REPO_ROOT, wrapper.file), "utf8");
    assert.match(body, /evaluateBootArtifacts/, "it calls the gate rather than describing it");
    const calls = body.split("evaluateBootArtifacts(").length - 1;
    assert.ok(calls >= 1);
    assert.match(body, /disposition === "refuse"/, "it acts on the refusal instead of logging past it");
  });
}

test("the source-tree start gate runs inside runApp, after the prebuild", () => {
  /*
   * Position is the contract: checked before the prebuild, the gate would refuse a `--prebuild client`
   * tree whose outputs the prebuild was about to write; checked once at the top of the script, it would
   * never see a watch-mode restart booting a `dist` that changed underneath it.
   */
  const body = readFileSync(path.join(REPO_ROOT, "scripts/dev-with-memory.mjs"), "utf8");
  const runAppBody = body.slice(body.indexOf("function runApp("));
  const gateAt = runAppBody.indexOf("evaluateBootArtifacts(");
  const spawnAt = runAppBody.indexOf("const tsx = spawn(");
  assert.ok(gateAt >= 0 && spawnAt >= 0, "the gate call and the child spawn both live in runApp");
  assert.ok(gateAt < spawnAt, "the gate decides before the child is spawned");
});
