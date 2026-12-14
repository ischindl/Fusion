import test from "node:test";
import assert from "node:assert/strict";

import { scanChangesets } from "../check-changeset-format.mjs";
import {
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const VALIDATOR_SCRIPT = join(REPO_ROOT, "scripts", "check-changeset-format.mjs");

function createTempChangesetDir(changesets) {
  const dir = mkdtempSync(join(tmpdir(), "changeset-lint-test-"));
  for (const [name, content] of Object.entries(changesets)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

const validStructured = `---
"@runfusion/fusion": minor
---

summary: Add a new dashboard widget.
category: feature
dev: Uses the widget framework.
`;

const validMinimal = `---
"@runfusion/fusion": patch
---

summary: Fix a typo.
category: fix
`;

const legacyFreeform = `---
"@runfusion/fusion": patch
---

Fix ntfy test notifications to honor unsaved Settings form config so users can test before saving.
`;

const missingCategory = `---
"@runfusion/fusion": minor
---

summary: Add something.
`;

const invalidCategory = `---
"@runfusion/fusion": minor
---

summary: Add something.
category: enhancement
`;

const overLengthSummary = `---
"@runfusion/fusion": minor
---

summary: ${"a".repeat(121)}
category: feature
`;

const emptyBody = `---
"@runfusion/fusion": minor
---

`;

test("valid structured changeset passes with no errors", () => {
  const dir = createTempChangesetDir({ "valid.md": validStructured });
  try {
    const { errors, warnings } = scanChangesets(dir);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy freeform changeset passes with warning in transition mode", () => {
  const dir = createTempChangesetDir({ "legacy.md": legacyFreeform });
  try {
    const { errors, warnings } = scanChangesets(dir);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes("legacy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing category fails with error", () => {
  const dir = createTempChangesetDir({ "no-cat.md": missingCategory });
  try {
    const { errors } = scanChangesets(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("missing required `category`"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("invalid category value fails with error", () => {
  const dir = createTempChangesetDir({ "bad-cat.md": invalidCategory });
  try {
    const { errors } = scanChangesets(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("invalid"));
    assert.ok(errors[0].includes("enhancement"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("over-length summary fails with error", () => {
  const dir = createTempChangesetDir({ "long.md": overLengthSummary });
  try {
    const { errors } = scanChangesets(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("exceeds max length"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty body fails with error", () => {
  const dir = createTempChangesetDir({ "empty.md": emptyBody });
  try {
    const { errors } = scanChangesets(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("empty or unparseable"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty directory passes with no errors or warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "changeset-lint-test-"));
  try {
    const { errors, warnings } = scanChangesets(dir);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nonexistent directory passes with no errors or warnings", () => {
  const { errors, warnings } = scanChangesets("/nonexistent/path");
  assert.equal(errors.length, 0);
  assert.equal(warnings.length, 0);
});

test("mixed valid and invalid changesets report all errors", () => {
  const dir = createTempChangesetDir({
    "valid.md": validStructured,
    "no-cat.md": missingCategory,
    "bad-cat.md": invalidCategory,
    "legacy.md": legacyFreeform,
  });
  try {
    const { errors, warnings } = scanChangesets(dir);
    assert.equal(errors.length, 2);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid minimal structured changeset (no dev) passes", () => {
  const dir = createTempChangesetDir({ "minimal.md": validMinimal });
  try {
    const { errors, warnings } = scanChangesets(dir);
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * FNXC:ChangesetDeltaGate 2026-12-14-05:35:
 * Delta-mode coverage for RUFU-1260: the merge lane validates ONLY the
 * changesets the card's own diff adds or modifies, so a violation that lives
 * solely on the base side can never be charged to a later card (the negative
 * control below), while the introducing card's own over-length summary is
 * refused. Legacy warning semantics must not move: a legacy file named in the
 * delta is still a warning unless --strict promotes it.
 */

test("delta mode: a 121-char summary named in onlyFiles fails", () => {
  const dir = createTempChangesetDir({ "long.md": overLengthSummary });
  try {
    const { errors, warnings } = scanChangesets(dir, { onlyFiles: [join(dir, "long.md")] });
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("exceeds max length"));
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode: a 120-char summary is valid", () => {
  const dir = createTempChangesetDir({ "exact.md": overLengthSummary.replace("a".repeat(121), "a".repeat(120)) });
  try {
    const { errors, warnings } = scanChangesets(dir, { onlyFiles: [join(dir, "exact.md")] });
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode: an over-length file NOT named in onlyFiles is never charged (negative control)", () => {
  const dir = createTempChangesetDir({
    "long.md": overLengthSummary,
    "valid.md": validStructured,
  });
  try {
    // The base-side violation sits in the directory but the delta names only
    // the innocent file — zero violations, which is the whole point: a later
    // card is never blamed for a violation it did not author.
    const { errors, warnings } = scanChangesets(dir, { onlyFiles: [join(dir, "valid.md")] });
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode: a legacy freeform file named in onlyFiles still warns, exit-0 semantics", () => {
  const dir = createTempChangesetDir({ "legacy.md": legacyFreeform });
  try {
    const { errors, warnings } = scanChangesets(dir, { onlyFiles: [join(dir, "legacy.md")] });
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes("legacy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode: a named file missing from disk is an error naming it", () => {
  const dir = mkdtempSync(join(tmpdir(), "changeset-lint-test-"));
  try {
    const { errors } = scanChangesets(dir, { onlyFiles: [join(dir, "ghost.md")] });
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes("ghost.md"));
    assert.ok(errors[0].includes("does not exist"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode: README.md is skipped", () => {
  const dir = createTempChangesetDir({ "README.md": "# Changesets\nnot a changeset at all\n" });
  try {
    const { errors, warnings } = scanChangesets(dir, { onlyFiles: [join(dir, "README.md")] });
    assert.equal(errors.length, 0);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("delta mode via CLI: --strict promotes a legacy delta file to an error; plain mode warns and exits 0", () => {
  const root = mkdtempSync(join(tmpdir(), "changeset-cli-test-"));
  try {
    mkdirSync(join(root, ".changeset"));
    writeFileSync(join(root, ".changeset", "legacy.md"), legacyFreeform);
    const plain = execFileSync(
      process.execPath, [VALIDATOR_SCRIPT, "--files", ".changeset/legacy.md"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    // The plain run must exit 0 (warning only). execFileSync throws on non-zero,
    // so reaching here with no throw IS the exit-0 assertion.
    assert.ok(plain !== undefined);
    assert.throws(() =>
      execFileSync(
        process.execPath, [VALIDATOR_SCRIPT, "--strict", "--files", ".changeset/legacy.md"],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/*
 * FNXC:ChangesetDeltaGate 2026-12-14-05:40:
 * End-to-end symptom assertion at the seam that owns it: the composed guard
 * command the merge lane prefixes to merge verification, run against a scratch
 * .changeset fixture. Red (121-char summary -> exit 1 with the (N/120 chars)
 * message and the check:changeset-format wedge token) then green (same file
 * shortened -> exit 0). A green build alone is not the symptom assertion.
 */

test("composed guard command refuses a 121-char delta changeset, then passes once shortened", () => {
  const dir = mkdtempSync(join(tmpdir(), "changeset-guard-e2e-"));
  try {
    mkdirSync(join(dir, ".changeset"));
    const changesetPath = join(dir, ".changeset", "long.md");
    writeFileSync(changesetPath, overLengthSummary);

    // Mirror the engine's composed guard segment (merger-workspace-test-commands.ts):
    // validator first, wedge token on failure so describeTaskWedge maps it.
    const guard =
      `${process.execPath} ${JSON.stringify(VALIDATOR_SCRIPT)} --files '.changeset/long.md' ` +
      `|| { echo 'check:changeset-format' >&2; false; }`;

    let red;
    try {
      execFileSync("sh", ["-c", guard], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      red = { status: 0, output: "" };
    } catch (err) {
      const e = err;
      red = { status: e.status ?? null, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
    assert.equal(red.status, 1);
    assert.ok(red.output.includes("(121/120 chars)"), `expected the (N/120 chars) message in: ${red.output}`);
    assert.ok(red.output.includes("check:changeset-format"), `expected the wedge token in: ${red.output}`);

    // Shorten the summary; the same composed command must now pass.
    writeFileSync(changesetPath, overLengthSummary.replace("a".repeat(121), "a".repeat(100)));
    execFileSync("sh", ["-c", guard], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
