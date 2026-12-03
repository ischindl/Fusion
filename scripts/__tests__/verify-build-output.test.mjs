/**
 * Unit tests for scripts/verify-build-output.mjs — the report names the tree it inspected.
 *
 * Runner: node --test scripts/__tests__/verify-build-output.test.mjs
 *
 * FNXC:BuildArtifactTrust 2026-12-03-17:14 (RUFU-1311):
 * `docs/cli-reference.md` states that the report "always names the inspected tree as a `root:` line, so a
 * healthy checkout can never vouch for a broken sibling worktree". That sentence shipped with RUFU-1174 and no
 * code path ever wrote such a line, so the only reader of that claim — an operator verifying a SIBLING worktree —
 * received a report that did not say which tree it described. This file is the reason the claim is now a
 * contract instead of a hope.
 *
 * It asserts the BEHAVIOUR on every surface the claim covers, not one reproduction: the plain report, the
 * `--json` document, and the refusal path where the tree is unreadable (the case where borrowing a verdict
 * across trees costs the most). It also pins the counterpart decision: in `--json` mode stdout must stay exactly
 * one JSON document, so a `root:` line printed there would have "fixed" the doc claim by breaking the payload
 * contract in the same table row.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { main } from "../verify-build-output.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

/** Capture writes without a real stream, so no subprocess and no wall-clock is spent. */
function capture() {
  const out = { stdout: "", stderr: "" };
  const streams = {
    stdout: { write: (chunk) => { out.stdout += String(chunk); return true; } },
    stderr: { write: (chunk) => { out.stderr += String(chunk); return true; } },
  };
  return { out, streams };
}

test("the plain report names the inspected tree, first, before any verdict", () => {
  const { out, streams } = capture();
  main(["--package", "@fusion/core"], streams);

  const lines = out.stdout.split("\n").filter((line) => line.length > 0);
  assert.ok(lines.length > 0, "the report printed nothing at all");
  // Ordering is part of the invariant: a reader must learn WHICH tree before reading a verdict about it.
  assert.equal(lines[0], `verify-build-output: root: ${REPO_ROOT}`);
});

test("`--root` reports the tree that was asked for, not the checkout the script lives in", () => {
  const sibling = mkdtempSync(path.join(tmpdir(), "fusion-sibling-root-"));
  try {
    const { out, streams } = capture();
    main(["--root", sibling, "--package", "@fusion/core"], streams);

    assert.ok(out.stdout.includes(`verify-build-output: root: ${sibling}`),
      `the sibling tree was never named; stdout was:\n${out.stdout}`);
    assert.ok(!out.stdout.includes(`verify-build-output: root: ${REPO_ROOT}\n`),
      "the report named the script's own checkout instead of the tree it was pointed at");
  } finally {
    rmSync(sibling, { recursive: true, force: true });
  }
});

test("`--json` carries the tree as a key and keeps stdout a single JSON document", () => {
  const { out, streams } = capture();
  main(["--json", "--package", "@fusion/core"], streams);

  // The `root:` LINE must not leak into JSON stdout: the same reference row promises one JSON document.
  assert.ok(!out.stdout.startsWith("verify-build-output: root:"),
    "a human root line polluted the JSON stream and would break every --json consumer");
  const payload = JSON.parse(out.stdout);
  assert.equal(payload.root, REPO_ROOT);
});

test("a refusal still names the tree it could not read, on the stream that answers", () => {
  const broken = mkdtempSync(path.join(tmpdir(), "fusion-not-a-workspace-"));
  try {
    // Plain mode: the root line already went to stdout ahead of any check, so the refusal adds no duplicate.
    const plain = capture();
    const plainCode = main(["--root", broken], plain.streams);
    assert.equal(plainCode, 2, "an unreadable workspace must not exit as a pass");
    assert.ok(plain.out.stdout.includes(`verify-build-output: root: ${broken}`));

    // JSON mode: no document is emitted on this path, so the tree is named where the answer is (stderr).
    const json = capture();
    const jsonCode = main(["--json", "--root", broken], json.streams);
    assert.equal(jsonCode, 2);
    assert.equal(json.out.stdout, "", "--json must not emit a partial document for a tree it never read");
    assert.ok(json.out.stderr.includes(`verify-build-output: root: ${broken}`),
      `an unreadable tree was refused without saying which tree; stderr was:\n${json.out.stderr}`);
  } finally {
    rmSync(broken, { recursive: true, force: true });
  }
});
