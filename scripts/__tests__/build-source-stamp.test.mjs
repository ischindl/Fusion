import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FUSION_BUILD_STAMP_MARKER,
  composeBuildStampLine,
  defaultReadHeadWindow,
  evaluateBundleStamp,
  parseBuildStamp,
} from "../lib/build-source-stamp.mjs";

/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
The composer and parser are the build-side half of the source-vs-artifact proof. These tests pin
the two honesty rules the launcher mirrors: a fixed HEAD round-trips exactly, and a null HEAD read
is a recorded `sourceCommit=null` stamp - never a crash and never a rebuild trigger (D4).
*/

const SHA_A = "a".repeat(40);
const SHA_B = "0123456789abcdef0123456789abcdef01234567";

test("composer emits the marker and the exact sha for a fixed HEAD", () => {
  let calls = 0;
  const line = composeBuildStampLine({
    readHead: () => {
      calls += 1;
      return SHA_A;
    },
    now: () => new Date("2026-12-17T00:00:00.000Z"),
  });

  assert.ok(line.includes(FUSION_BUILD_STAMP_MARKER), "line must carry the shared marker literal");
  assert.equal(line, `/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=${SHA_A} builtAt=2026-12-17T00:00:00.000Z */`);
  assert.equal(calls, 1, "the composer reads HEAD exactly once through the injected runner");
  assert.ok(!line.includes("\n"), "the stamp must be a single line so the head window always finds it");
});

test("a null HEAD read still produces a stamp with sourceCommit=null and never crashes", () => {
  const line = composeBuildStampLine({
    readHead: () => null,
    now: () => new Date("2026-12-17T00:00:00.000Z"),
  });
  assert.ok(line.includes(FUSION_BUILD_STAMP_MARKER));
  assert.ok(line.includes("sourceCommit=null"));

  // A throwing runner is the same unknown as a null answer.
  const throwing = composeBuildStampLine({
    readHead: () => {
      throw new Error("git exploded");
    },
  });
  assert.ok(throwing.includes("sourceCommit=null"));

  // Garbage answers are rejected by shape, not trusted.
  const garbage = composeBuildStampLine({ readHead: () => "not-a-sha" });
  assert.ok(garbage.includes("sourceCommit=null"));
});

test("parser recovers the composed fields exactly (build-side round trip)", () => {
  const line = composeBuildStampLine({
    readHead: () => SHA_B,
    now: () => new Date("2026-12-17T01:02:03.000Z"),
  });
  const parsed = parseBuildStamp(`#!/usr/bin/env node\n${line}\nimport { createRequire } from "node:module";\n`);
  assert.deepEqual(parsed, { sourceCommit: SHA_B, builtAt: "2026-12-17T01:02:03.000Z" });

  const nullParsed = parseBuildStamp(`/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=null builtAt=2026-12-17T01:02:03.000Z */`);
  assert.deepEqual(nullParsed, { sourceCommit: null, builtAt: "2026-12-17T01:02:03.000Z" });

  // Absent marker and malformed fields are unknown, never a fabricated commit.
  assert.equal(parseBuildStamp("no marker here"), null);
  assert.equal(parseBuildStamp(`/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=deadbeef builtAt=x */`), null);
  assert.equal(parseBuildStamp(null), null);
});

test("evaluateBundleStamp classifies un-stamped, stamped, null-stamped, and unreadable bundles", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fn-1184-stamp-"));
  try {
    const unstamped = path.join(dir, "bin.js");
    writeFileSync(unstamped, "console.log('old bundle');\n");
    assert.deepEqual(evaluateBundleStamp({ absPath: unstamped }), { missing: true, stamped: false });

    const stamped = path.join(dir, "stamped.js");
    writeFileSync(stamped, `/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=${SHA_A} builtAt=2026-12-17T00:00:00.000Z */\nconsole.log(1);\n`);
    assert.deepEqual(evaluateBundleStamp({ absPath: stamped }), { missing: false, stamped: true });

    // D4: a git-less host's null stamp is recorded, NOT missing - no endless rebuild loop.
    const nullStamped = path.join(dir, "null.js");
    writeFileSync(nullStamped, `/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=null builtAt=2026-12-17T00:00:00.000Z */\n`);
    assert.deepEqual(evaluateBundleStamp({ absPath: nullStamped }), { missing: false, stamped: true });

    // Unreadable head: unknown, and the planner's strict direction (rebuild) is the caller's
    // decision from `missing` - here unknown must not be reported as a stamped bundle.
    assert.deepEqual(evaluateBundleStamp({ absPath: path.join(dir, "gone.js") }), { missing: false, stamped: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("defaultReadHeadWindow bounds its read and survives a missing file", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fn-1184-window-"));
  try {
    const file = path.join(dir, "big.js");
    writeFileSync(file, "x".repeat(100_000));
    const head = defaultReadHeadWindow(file, 64);
    assert.equal(head.length, 64);
    assert.equal(defaultReadHeadWindow(path.join(dir, "gone.js"), 64), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});