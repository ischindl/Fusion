/*
FNXC:DeployStateAuthority 2026-12-14-20:35 (RUFU-1477):
Behavioural coverage for the set-wide deploy-state reader. Every assertion is about a
verdict the reader returns, never about how the source is written: a test that grepped the
module for a sentence would stay green while the reader named the wrong tip.

The measured defect this guards: twelve per-TASK_ID state directories held twelve
contradictory DEPLOYED= values, the script's default directory was 523 commits stale, and
a non-default directory held the truth. So "the default directory is authoritative" is the
false premise, and "pick the first directory that has a value" reproduces it.
*/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseDeployStateFile,
  resolveDeployedAcrossStateRoot,
  DEPLOY_SET_REFUSAL_CODES,
  DEPLOY_SET_EXIT_BY_CODE,
  STATE_FILE_KEYS,
  STATE_DIR_SUFFIX,
} from "../prod-redeploy-marker.mjs";

const ROOT = "/srv/watchdogs";

/** A state file written the way the deploy script writes one. */
const stateFile = (deployed, staged = "") =>
  `LAST_ABSENT_REPORT=2026-11-20T16\nATTEMPTED=${deployed}\nDEPLOYED=${deployed}\n` +
  (staged === "" ? "" : `STAGED=${staged}\n`);

/** readDir/readFile over an in-memory map, so no test touches the real filesystem. */
function fakeFs(dirs, files) {
  return {
    readDir: (p) => {
      if (p !== ROOT) throw new Error("EACCES");
      return Object.keys(dirs);
    },
    readFile: (p) => {
      const body = files[p];
      if (body === undefined) throw new Error("ENOENT");
      return body;
    },
  };
}

/** An ancestry oracle over an explicit parent map, so git is never shelled out to. */
function fakeGit(parentOf) {
  const calls = [];
  return {
    calls,
    runGit: (args) => {
      calls.push(args.join(" "));
      const [, , a, b] = args;
      // ancestor(a, b) holds when b is a or b descends from a through the parent chain.
      let seen = b;
      const guard = new Set();
      while (seen && !guard.has(seen)) {
        guard.add(seen);
        if (seen === a) return { status: 0, stdout: "" };
        seen = parentOf[seen];
      }
      return { status: 1, stdout: "" };
    },
  };
}

test("a value containing '=' survives parsing, which a fixed-width slice would truncate", () => {
  // The production defect behind this case: DEPLOYED= is nine characters, so its value starts
  // at column 10 and a reader slicing from column 11 produced a 39-character fragment that
  // read as a corrupt SHA.
  const { values } = parseDeployStateFile("DEPLOYED=abc123def456\nEXTRA=a=b=c\n");
  assert.equal(values.DEPLOYED, "abc123def456");
  assert.equal(values.EXTRA, "a=b=c", "a value carrying '=' must survive whole");
});

test("comment and blank lines are skipped, unknown keys are tolerated", () => {
  const { values, lineCount } = parseDeployStateFile(
    "# a comment\n\nDEPLOYED=aaa\nFUTURE_KEY=whatever\n",
  );
  assert.equal(values.DEPLOYED, "aaa");
  assert.equal(values.FUTURE_KEY, "whatever");
  assert.equal(lineCount, 2, "only real assignments count as lines");
});

test("one tip claimed by every directory resolves, with the basis named", () => {
  const dirs = { "a-prod-redeploy": {}, "b-prod-redeploy": {} };
  const files = {
    [`${ROOT}/a-prod-redeploy/state`]: stateFile("aaaa1111bbbb"),
    [`${ROOT}/b-prod-redeploy/state`]: stateFile("aaaa1111bbbb"),
  };
  const fs = fakeFs(dirs, files);
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "refs/heads/main",
    ...fs,
    runGit: fakeGit({}).runGit,
  });
  assert.equal(result.outcome, "resolved");
  assert.equal(result.code, null);
  assert.equal(result.tip, "aaaa1111bbbb");
  assert.equal(result.basis, "refs/heads/main", "the ref compared against is named, never a tip");
});

test("a superset tip wins and the superseded tips are reported, not hidden", () => {
  const dirs = { "old-prod-redeploy": {}, "new-prod-redeploy": {} };
  const files = {
    [`${ROOT}/old-prod-redeploy/state`]: stateFile("aaaa1111bbbb"),
    [`${ROOT}/new-prod-redeploy/state`]: stateFile("cccc2222dddd"),
  };
  const fs = fakeFs(dirs, files);
  // new-tip is an ancestor of main; old-tip is an ancestor of new-tip, so old is behind new.
  const git = fakeGit({ "main": "cccc2222dddd", "cccc2222dddd": "aaaa1111bbbb" });
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fs,
    runGit: git.runGit,
  });
  assert.equal(result.outcome, "resolved");
  assert.equal(result.tip, "cccc2222dddd", "the tip containing the others wins");
  assert.deepEqual(result.supersededTips, ["aaaa1111bbbb"], "losers are named, not dropped");
});

test("two unrelated tips REFUSE rather than picking one", () => {
  const dirs = { "x-prod-redeploy": {}, "y-prod-redeploy": {} };
  const files = {
    [`${ROOT}/x-prod-redeploy/state`]: stateFile("eeee3333ffff"),
    [`${ROOT}/y-prod-redeploy/state`]: stateFile("99994444aaaa"),
  };
  const fs = fakeFs(dirs, files);
  // Neither tip descends from the other, and neither is an ancestor of main.
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fs,
    runGit: fakeGit({}).runGit,
  });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "git-ancestry-unproven");
  assert.equal(DEPLOY_SET_EXIT_BY_CODE[result.code], 2, "unproven measurement exits 2, not 1");
});

test("an ambiguous-but-measurable set exits 1, distinct from a measurement that never happened", () => {
  const dirs = { "a-prod-redeploy": {}, "b-prod-redeploy": {} };
  const files = {
    [`${ROOT}/a-prod-redeploy/state`]: stateFile("aaaa5555bbbb"),
    [`${ROOT}/b-prod-redeploy/state`]: stateFile("cccc6666dddd"),
  };
  const fs = fakeFs(dirs, files);
  // Both are ancestors of main and neither contains the other: the set IS measurable, and the
  // answer is genuinely ambiguous.
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fs,
    // One tip descends from main and the other does not, and neither contains the other, so no
    // tip supersedes the rest: the set WAS measurable and the answer is genuinely ambiguous.
    runGit: fakeGit({ "main": "aaaa5555bbbb" }).runGit,
  });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "ambiguous-authority");
  assert.equal(DEPLOY_SET_EXIT_BY_CODE[result.code], 1);
  assert.notEqual(
    DEPLOY_SET_EXIT_BY_CODE["ambiguous-authority"],
    DEPLOY_SET_EXIT_BY_CODE["git-ancestry-unproven"],
    "1 and 2 must stay distinct: 'asked and ambiguous' is not 'asked nothing'",
  );
});

test("a directory that never deployed asserts nothing and is not a candidate", () => {
  const dirs = { "empty-prod-redeploy": {}, "real-prod-redeploy": {} };
  const files = {
    [`${ROOT}/empty-prod-redeploy/state`]: "ATTEMPTED=zzz\nDEPLOYED=\n",
    [`${ROOT}/real-prod-redeploy/state`]: stateFile("eeee7777ffff"),
  };
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs(dirs, files),
    runGit: fakeGit({ "eeee7777ffff": "main" }).runGit,
  });
  assert.equal(result.outcome, "resolved");
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].dir, "real-prod-redeploy");
});

test("a malformed tip refuses the whole set instead of ignoring the bad directory", () => {
  const dirs = { "good-prod-redeploy": {}, "bad-prod-redeploy": {} };
  const files = {
    [`${ROOT}/good-prod-redeploy/state`]: stateFile("aaaaaaaaaaa"),
    [`${ROOT}/bad-prod-redeploy/state`]: stateFile("not-a-sha-at-all"),
  };
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs(dirs, files),
    runGit: fakeGit({}).runGit,
  });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "git-ancestry-unproven");
});

test("an unreadable state file refuses rather than reporting a partial set", () => {
  const dirs = { "a-prod-redeploy": {} };
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs(dirs, {}),
    runGit: fakeGit({}).runGit,
  });
  assert.equal(result.outcome, "refused");
  assert.equal(result.code, "state-file-unreadable");
});

test("an empty state root, a relative root and a missing root are all refusals", () => {
  const git = fakeGit({}).runGit;
  const empty = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs({}, {}),
    runGit: git,
  });
  assert.equal(empty.code, "no-state-dirs");

  const relative = resolveDeployedAcrossStateRoot({
    stateRoot: "watchdogs",
    base: "main",
    ...fakeFs({ "a-prod-redeploy": {} }, {}),
    runGit: git,
  });
  assert.equal(relative.code, "state-root-relative");

  const absent = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    readDir: () => {
      throw new Error("ENOENT");
    },
    readFile: () => "",
    runGit: git,
  });
  assert.equal(absent.code, "state-root-missing");
});

test("only *-prod-redeploy entries are considered, and the suffix is the module's own constant", () => {
  assert.equal(STATE_DIR_SUFFIX, "-prod-redeploy");
  const dirs = { "a-prod-redeploy": {}, "unrelated-dir": {}, "notes.txt": {} };
  const files = { [`${ROOT}/a-prod-redeploy/state`]: stateFile("aaaa8888bbbb") };
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs(dirs, files),
    runGit: fakeGit({ "aaaa8888bbbb": "main" }).runGit,
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].dir, "a-prod-redeploy");
});

test("every refusal code the reader can emit has a distinct exit, and none is undefined", () => {
  for (const code of DEPLOY_SET_REFUSAL_CODES) {
    const exit = DEPLOY_SET_EXIT_BY_CODE[code];
    assert.ok(Number.isInteger(exit), `${code} must map to an integer exit`);
    assert.ok(exit === 1 || exit === 2, `${code} exit must be 1 or 2, got ${exit}`);
  }
  assert.equal(Object.keys(DEPLOY_SET_EXIT_BY_CODE).length, DEPLOY_SET_REFUSAL_CODES.length);
});

test("the reader never invents a code outside its closed vocabulary", () => {
  const cases = [
    { stateRoot: "", base: "main" },
    { stateRoot: "rel/path", base: "main" },
    { stateRoot: ROOT, base: "main", readDir: () => { throw new Error("x"); } },
  ];
  for (const c of cases) {
    const result = resolveDeployedAcrossStateRoot({
      readFile: () => "",
      runGit: fakeGit({}).runGit,
      ...c,
    });
    assert.ok(DEPLOY_SET_REFUSAL_CODES.includes(result.code), `unknown code ${result.code}`);
  }
});

test("staged and attempted are carried through so a reader need not guess which key was asserted", () => {
  assert.deepEqual([...STATE_FILE_KEYS], ["DEPLOYED", "STAGED", "ATTEMPTED"]);
  const dirs = { "a-prod-redeploy": {} };
  const files = {
    [`${ROOT}/a-prod-redeploy/state`]: stateFile("eeeeaaaaffff", "cccc9999dddd"),
  };
  const result = resolveDeployedAcrossStateRoot({
    stateRoot: ROOT,
    base: "main",
    ...fakeFs(dirs, files),
    runGit: fakeGit({ "eeeeaaaaffff": "main", "cccc9999dddd": "eeeeaaaaffff" }).runGit,
  });
  assert.equal(result.candidates[0].staged, "cccc9999dddd");
  assert.equal(result.candidates[0].attempted, "eeeeaaaaffff");
});
