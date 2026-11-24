import test from "node:test";
import assert from "node:assert/strict";
import { runVitestCollectionGuard } from "../lib/vitest-collection-guard.mjs";

/*
FNXC:VitestCollectionScope 2026-11-21-04:30 (RUFU-618):
Dynamic half of the collection-level invariant. Spawns the REAL vitest collector over a fixture
with planted scratch-tree copies under every canonical glob family (.fusion, .fusion/recovery,
.worktrees, .tmp-fn-*, .tmp-kb-*) plus a non-scratch control, and asserts:
  control pass — the collector sees all planted files (a control that collected nothing would make
  the guarded pass vacuous, the vitest-4-upgrade false-green lesson);
  guarded pass — with the canonical excludes applied, no scratch copy is collected and the control
  still is.
Parses of config text (scripts/__tests__/vitest-config-parse.test.mjs) and the static census
(scripts/check-vitest-collection-hygiene.mjs) prove the configs SAY the excludes; this proves the
real collector DOES what they say. It turns red on a vitest upgrade that stops applying them, and
on any edit that un-wires the shared constant. See scripts/lib/vitest-collection-guard.mjs.
*/
test("real vitest collector refuses Fusion scratch-tree copies under the canonical excludes", () => {
  const failures = runVitestCollectionGuard();
  assert.deepEqual(failures, [], "vitest collection guard reported failures");
});
