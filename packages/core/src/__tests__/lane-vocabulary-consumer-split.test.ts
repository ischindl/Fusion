/*
FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
THE RECURRENCE RATCHET for the memo/live boundary. The defect class this card removes is not "a read is
slow" but "a future caller takes the cheap option for a decision that must be live" - a memoized
vocabulary answering "may this row move / be hidden / be refused" after a lane was renamed away
out-of-process. So the boundary is stated as code on BOTH sides and pinned here:

- MEMO SIDE (opt-in allowed): only read-only consumers whose answer filters a query or names lanes to
  scan. Enumerated below; a fourth file opting in fails this test until it is classified.
- LIVE SIDE (opt-in forbidden): every guard whose answer decides a row move, a hide, or a refusal -
  above all `resolveDeclaredArchivedLanes` (RUFU-564: err toward "don't move"), which has no memo
  parameter at all, and the capacity/hold/move guard files, which must never grow the opt-in token.

The card's reproduction #1 lives here in its seam form: the definition-list counter advances ONCE for
20 memoized calls and exactly once more when the epoch advances (an in-process definition write), while
the archived-lane guard's counter grows with EVERY call even after the memoized readers have run.
`listTasks` itself cannot be driven end-to-end from a unit fake without standing up the SQL backend, so
the "listTasks uses the memoized resolver" leg is pinned statically: `listTasksImpl`'s hidden-lane
filter in reads.ts must contain the memoized call, which the same walk below proves.
*/
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  resolveArchivedLanes,
  resolveDeclaredArchivedLanes,
} from "../project-lane-vocabulary.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url)).replace(/\/+$/, "");

/** The call-site literal the opt-in is written as. Comments are stripped before matching. */
const MEMO_TOKEN = 'memo: "epoch-bound"';

/** A file calling any project-lane-vocabulary resolver. */
const VOCABULARY_CALL = /resolveProjectColumnsForRoles\(|resolveArchivedLanes\(|resolveDeclaredArchivedLanes\(/;

/** Files allowed to carry the opt-in, relative to the repo root. A read-only consumer must be added
 *  HERE deliberately - that edit is the ratchet doing its job, not a test nuisance. */
const MEMO_ALLOWED: readonly string[] = [
  // The board read path: listTasksImpl's hidden-lane filter and the page/search/queue filters that
  // compose the same query-only answer.
  "packages/core/src/task-store/reads.ts",
  // The recovery sweeps whose vocabulary only scopes a scan (stranded-hold, planning-admission).
  "packages/engine/src/self-healing.ts",
  // The hottest whole-board reader (listTasksInLaneRoles), where the columns only scope a read.
  "packages/engine/src/project-engine.ts",
];

/** Write guards and move decisions that MUST stay live, named explicitly so their absence from the
 *  memo side is a stated position, not an omission. Every entry must exist AND call a vocabulary
 *  resolver - a renamed or deleted file would silently drop out of the ratchet, so the walk must
 *  still see it. */
const LIVE_REQUIRED: readonly string[] = [
  // The resolver file itself: it DEFINES the option (never consumes the call-site literal).
  "packages/core/src/project-lane-vocabulary.ts",
  // Row movers, hide/refuse gates, and the task-store surfaces that compose them.
  "packages/core/src/task-store/task-mutation-ops.ts",
  "packages/core/src/task-store/task-creation.ts",
  "packages/core/src/task-store/archive-lifecycle-2.ts",
  "packages/core/src/task-store/archive-reintegration.ts",
  "packages/core/src/task-store/task-artifacts-ops.ts",
  "packages/core/src/task-store/comments-ops.ts",
  "packages/core/src/task-store/audit-ops.ts",
  "packages/core/src/task-store/task-id-integrity.ts",
  "packages/core/src/task-store/branch-and-pr-entities.ts",
  "packages/core/src/task-store/branch-group-ops.ts",
  "packages/core/src/task-store/workflow-definitions.ts",
  "packages/core/src/async-stores/async-mission-store.ts",
  "packages/core/src/store.ts",
  // Read-only aggregators: the untraited-project note classifies aggregator inflation as a safe
  // direction, so they stay live by stated position rather than by omission.
  "packages/core/src/board/github-issue-analytics.ts",
  "packages/core/src/board/gitlab-issue-analytics.ts",
  "packages/core/src/board/productivity-analytics.ts",
  "packages/core/src/board/team-analytics.ts",
  "packages/core/src/board/workflow-analytics.ts",
  "packages/core/src/eval/eval-automation.ts",
  // Aggregators, reporters, and notification/ACTION surfaces (the three safe-direction classes of
  // the untraited-project note: aggregator inflation, action misrouting).
  "packages/engine/src/scheduler.ts",
  "packages/engine/src/triage.ts",
  "packages/engine/src/agent-tools.ts",
  "packages/engine/src/eval/evaluator.ts",
  "packages/engine/src/scheduling/backlog-pressure-reporter.ts",
  "packages/engine/src/scheduling/board-health-reporter.ts",
  "packages/engine/src/notification/notification-service.ts",
  "packages/engine/src/healing/stale-task-reporter.ts",
  "packages/engine/src/healing/restart-recovery-coordinator.ts",
  "packages/engine/src/self-healing/intake-ttl.ts",
  "packages/engine/src/executor/resume-orphaned.ts",
  "packages/engine/src/executor/list-wip-lane-tasks.ts",
  "packages/engine/src/executor/create-spawn-agent-tool.ts",
  // Dashboard board surfaces.
  "packages/dashboard/src/routes/register-task-workflow-routes.ts",
  "packages/dashboard/src/routes/register-agent-core-routes.ts",
  "packages/dashboard/src/reliability-metrics.ts",
];

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "__tests__" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
}

interface ScannedFile {
  rel: string;
  source: string;
  callsVocabulary: boolean;
  hasMemoToken: boolean;
}

function scanProductionSources(): ScannedFile[] {
  const roots = [
    join(repoRoot, "packages/core/src"),
    join(repoRoot, "packages/engine/src"),
    join(repoRoot, "packages/dashboard/src"),
  ];
  const files: string[] = [];
  for (const root of roots) collectSourceFiles(root, files);
  return files.map((full) => {
    const source = stripComments(readFileSync(full, "utf8"));
    return {
      rel: full.slice(repoRoot.length + 1),
      source,
      callsVocabulary: VOCABULARY_CALL.test(source),
      hasMemoToken: source.includes(MEMO_TOKEN),
    };
  });
}

/** One fake store whose definition reads are counted; `reads` is the assertion subject everywhere. */
function countingStore() {
  const counted = {
    reads: 0,
    epoch: 0,
    listWorkflowDefinitions: async () => {
      counted.reads += 1;
      return [{ ir: {
        version: "v2", id: "wf-vault", name: "vault", nodes: [], edges: [],
        columns: [{ id: "vault", name: "Vault", traits: [{ trait: "archived" }] }],
      } }];
    },
    workflowDefinitionEpoch: () => counted.epoch,
  };
  return counted;
}

describe("lane vocabulary consumer split: the memo/live boundary", () => {
  it("every production file carrying the opt-in is on the enumerated memo side, and no other", () => {
    const scanned = scanProductionSources();
    const memoFiles = scanned.filter((file) => file.hasMemoToken).map((file) => file.rel).sort();
    expect(memoFiles).toEqual([...MEMO_ALLOWED].sort());
  });

  it("every enumerated live-required file exists, calls the vocabulary, and carries NO opt-in", () => {
    const scanned = scanProductionSources();
    for (const rel of LIVE_REQUIRED) {
      const file = scanned.find((candidate) => candidate.rel === rel);
      // A renamed or deleted file would silently drop out of the ratchet; the walk must still see it.
      expect(file, `live-required file missing from the scan: ${rel}`).toBeDefined();
      expect(VOCABULARY_CALL.test(file!.source), `live-required file no longer calls the vocabulary: ${rel}`).toBe(true);
      expect(file!.hasMemoToken, `write guard opted into the memo: ${rel}`).toBe(false);
    }
    // The resolver file is the option's DEFINITION site, not a call site: it references options.memo,
    // never the call-site literal.
    const resolver = scanned.find((candidate) => candidate.rel === "packages/core/src/project-lane-vocabulary.ts")!;
    expect(resolver.source).not.toContain(MEMO_TOKEN);
    expect(resolver.source).toContain('options.memo === "epoch-bound"');
  });

  it("no file that calls resolveDeclaredArchivedLanes carries the opt-in", () => {
    const scanned = scanProductionSources();
    for (const file of scanned.filter((candidate) => /resolveDeclaredArchivedLanes\(/.test(candidate.source))) {
      expect(file.hasMemoToken, `declared-archived caller opted into the memo: ${file.rel}`).toBe(false);
    }
  });

  it("resolveDeclaredArchivedLanes declares no memo parameter at all", () => {
    const scanned = scanProductionSources();
    const resolver = scanned.find((candidate) => candidate.rel === "packages/core/src/project-lane-vocabulary.ts")!;
    const match = resolver.source.match(/export async function resolveDeclaredArchivedLanes\(([^)]*)\)/);
    expect(match).toBeTruthy();
    expect(match![1]).not.toContain("memo");
  });

  it("listTasksImpl's hidden-lane filter is the memoized resolver call", () => {
    const scanned = scanProductionSources();
    const reads = scanned.find((candidate) => candidate.rel === "packages/core/src/task-store/reads.ts")!;
    // The exact call the board fan-out pays per request; the seam-level proof below counts it.
    expect(reads.source).toContain('resolveArchivedLanes(store, { memo: "epoch-bound" })');
  });
});

describe("lane vocabulary consumer split: the card's reproduction, at the seam", () => {
  it("20 memoized calls advance the definition counter ONCE; an epoch advance adds exactly one", async () => {
    const store = countingStore();
    for (let i = 0; i < 20; i += 1) {
      await resolveArchivedLanes(store, { memo: "epoch-bound" });
    }
    expect(store.reads).toBe(1);
    // "A workflow definition was written": the in-process write seam bumps the epoch.
    store.epoch += 1;
    await resolveArchivedLanes(store, { memo: "epoch-bound" });
    expect(store.reads).toBe(2);
  });

  it("the archived-lane guard still reads LIVE on every call after the memoized readers have run", async () => {
    const store = countingStore();
    await resolveArchivedLanes(store, { memo: "epoch-bound" });
    await resolveArchivedLanes(store, { memo: "epoch-bound" });
    expect(store.reads).toBe(1);
    // The counter grows with EVERY guard call: this assertion is what keeps the guard honest.
    for (let i = 0; i < 5; i += 1) {
      const declared = await resolveDeclaredArchivedLanes(store);
      expect(declared.has("vault")).toBe(true);
    }
    expect(store.reads).toBe(6);
  });

  it("resolveDeclaredArchivedLanes still refuses an unreadable vocabulary instead of answering empty", async () => {
    // RUFU-564: absent and throwing are one case - a caller deciding whether to MOVE cards must not
    // read an unreadable vocabulary as "no board has an archived lane".
    await expect(resolveDeclaredArchivedLanes({} as never)).rejects.toThrow(/cannot list workflow definitions/);
  });
});