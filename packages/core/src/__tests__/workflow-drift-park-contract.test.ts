/*
FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
The drift-park refusal-class contract. RUFU-1093 sat in `in-review` with an APPROVED `code-review` row
because the drift park's sentence promised "Stale IR pin cleared" while `workflowIrPin` was still on the
row, and every recovery consumer reads THAT field, not the prose. The class therefore gets one
owner-side name, and these tests pin the two things that make the name worth having:

  1. PRODUCER/CONSUMER COUPLING (AGENTS.md "A Refusal Class Must Have an Owner"): the classifier accepts
     the producer's own exported constant, so a rewording cannot silently orphan the parked population.
     This asserts BEHAVIOR of the classifier over the constant - never that a comment exists.
  2. THE PIN VERDICT is derived from a freshly resolved graph through the same `detectWorkflowDrift`
     authority the runner uses, and a `live` pin is never classified `stale` - including the measured
     empty-string column spelling, which `''`-as-a-column would have wrongly declared dead.
*/
import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "@fusion/core"; // registers built-in traits so IR construction matches production
import type { WorkflowIr } from "@fusion/core";
import {
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  WORKFLOW_DRIFT_PARK_MESSAGE,
  WORKFLOW_DRIFT_PARK_PREFIX,
  WORKFLOW_DRIFT_STALE_PIN_CLAUSE,
  buildWorkflowDriftParkClearPatch,
  classifyWorkflowDriftPin,
  isWorkflowDriftParkError,
  readWorkflowDriftParkClearEpisode,
  workflowDriftParkClearBudgetExhausted,
  workflowDriftPinFromRow,
  workflowDriftRetryPinClear,
} from "../tasks/workflow-drift-park.js";
import { computeWorkflowIrPin, hashWorkflowIr } from "../workflows/workflow-ir-resolver.js";

/** Minimal v2 graph in the shape the measured card resolved to: NO node id `merge`. */
function irWithoutMerge(): WorkflowIr {
  return {
    version: "v2",
    name: "drift-contract",
    columns: [
      { id: "in-progress", name: "In-progress", traits: [{ trait: "wip" }] },
      { id: "in-review", name: "In-review", traits: [{ trait: "human-review" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "in-progress" },
      { id: "execute", kind: "prompt", column: "in-progress" },
      { id: "code-review", kind: "prompt", column: "in-review" },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [
      { from: "start", to: "execute" },
      { from: "execute", to: "code-review", condition: "success" },
      { from: "code-review", to: "end", condition: "success" },
    ],
  } as unknown as WorkflowIr;
}

/** The same graph WITH a `merge` node in the review column - the IR the pin was authored against. */
function irWithMerge(): WorkflowIr {
  const ir = irWithoutMerge();
  (ir.nodes as Array<Record<string, unknown>>).push({ id: "merge", kind: "prompt", column: "in-review" });
  return ir;
}

/** A graph where `merge` still exists but its column was dropped - the `column-deleted` half. */
function irWithMergeButNoReviewColumn(): WorkflowIr {
  const ir = irWithMerge();
  (ir.columns as Array<Record<string, unknown>>)
    .splice((ir.columns as Array<Record<string, unknown>>).findIndex((c) => c.id === "in-review"), 1);
  return ir;
}

/** A graph that changed in a way that does NOT touch the pinned node: different hash, still live. */
function irChangedElsewhere(): WorkflowIr {
  const ir = irWithMerge();
  (ir.nodes as Array<Record<string, unknown>>).push({ id: "notify", kind: "prompt" });
  return ir;
}

describe("drift-park refusal class (RUFU-1252)", () => {
  describe("isWorkflowDriftParkError", () => {
    it("accepts the producer's own sentence, byte-identical, so producer and matcher cannot disagree", () => {
      // The coupling proof: the class predicate recognises the constant the producer writes. Any
      // rewording of one side alone turns this red instead of orphaning every parked card.
      expect(isWorkflowDriftParkError(WORKFLOW_DRIFT_PARK_MESSAGE)).toBe(true);
      // The class is identified by its two structural parts, both exported, none re-typed.
      expect(WORKFLOW_DRIFT_PARK_MESSAGE.startsWith(WORKFLOW_DRIFT_PARK_PREFIX)).toBe(true);
      expect(WORKFLOW_DRIFT_PARK_MESSAGE.includes(WORKFLOW_DRIFT_STALE_PIN_CLAUSE)).toBe(true);
    });

    it("accepts the sentence with a diagnostic appended, because the class is the prefix plus the clause", () => {
      expect(isWorkflowDriftParkError(`${WORKFLOW_DRIFT_PARK_MESSAGE} (node merge)`)).toBe(true);
    });

    it("refuses an unrelated failed sentence", () => {
      expect(isWorkflowDriftParkError("Workflow graph failed at node 'unknown'")).toBe(false);
      expect(isWorkflowDriftParkError("task has enabled pre-merge workflow steps that never ran")).toBe(false);
    });

    it("refuses a paraphrase that keeps only one half of the class", () => {
      // Prefix alone: prose ABOUT drift is not the producer's park.
      expect(isWorkflowDriftParkError("Workflow drift park: something happened elsewhere.")).toBe(false);
      // Clause alone: an unrelated error mentioning a pin clear is not this class either.
      expect(isWorkflowDriftParkError("Manual cleanup: Stale IR pin cleared by hand.")).toBe(false);
    });

    it("refuses non-string values rather than coercing them", () => {
      expect(isWorkflowDriftParkError(undefined)).toBe(false);
      expect(isWorkflowDriftParkError(null)).toBe(false);
      expect(isWorkflowDriftParkError(42)).toBe(false);
    });
  });

  describe("workflowDriftPinFromRow", () => {
    it("treats both empty-string spellings of the column as no column", () => {
      // The measured RUFU-1093 row carries workflow_ir_pin_column_id = '' which serializes to
      // undefined; a raw '' reaching a pin must mean the same fact, not "a column that exists".
      expect(workflowDriftPinFromRow({
        workflowIrPin: "b77735ca:127390",
        workflowIrPinNodeId: "merge",
        workflowIrPinColumnId: "",
      })).toEqual({ nodeId: "merge", irHash: "b77735ca:127390", columnId: undefined });
    });

    it("answers absent for a row missing either half of the pin identity", () => {
      expect(workflowDriftPinFromRow(undefined)).toBeUndefined();
      expect(workflowDriftPinFromRow({ workflowIrPin: "h", workflowIrPinNodeId: "" })).toBeUndefined();
      expect(workflowDriftPinFromRow({ workflowIrPin: "", workflowIrPinNodeId: "merge" })).toBeUndefined();
    });
  });

  describe("classifyWorkflowDriftPin", () => {
    it("answers absent when the row carries no pin", () => {
      expect(classifyWorkflowDriftPin(irWithMerge(), undefined)).toBe("absent");
      expect(classifyWorkflowDriftPin(irWithMerge(), {
        workflowIrPin: null, workflowIrPinNodeId: null, workflowIrPinColumnId: null,
      })).toBe("absent");
    });

    it("answers stale when the fresh graph no longer knows the pinned node", () => {
      // The measured shape: pin names `merge`, the resolved workflow has no such node.
      const staleRow = {
        workflowIrPin: hashWorkflowIr(irWithMerge()),
        workflowIrPinNodeId: "merge",
        workflowIrPinColumnId: "in-review",
      };
      expect(classifyWorkflowDriftPin(irWithoutMerge(), staleRow)).toBe("stale");
    });

    it("answers stale when the pinned node survives but its column was dropped", () => {
      const pin = computeWorkflowIrPin(irWithMerge(), "merge");
      expect(classifyWorkflowDriftPin(irWithMergeButNoReviewColumn(), pin)).toBe("stale");
    });

    it("answers live when the graph changed only elsewhere, so an unrelated edit clears nothing", () => {
      // NOT the byte-identical short-circuit: the hash differs, so this exercises real node/column
      // resolution. A card whose workflow moved something unrelated keeps its pin (AC5).
      const row = {
        workflowIrPin: hashWorkflowIr(irWithMerge()),
        workflowIrPinNodeId: "merge",
        workflowIrPinColumnId: "in-review",
      };
      expect(hashWorkflowIr(irChangedElsewhere())).not.toBe(hashWorkflowIr(irWithMerge()));
      expect(classifyWorkflowDriftPin(irChangedElsewhere(), row)).toBe("live");
    });

    it("answers live, never stale, when the column was stored as an empty string", () => {
      // RUFU-1093's row spells the column ''. Read as a column id it matches no column, so an
      // unnormalized '' makes every such pin look dead and gets a LIVE pin cleared.
      // The columnless node is the shape where the row's own value is the only candidate, and the
      // differing hash keeps this off detectWorkflowDrift's byte-identical short-circuit.
      const row = {
        workflowIrPin: hashWorkflowIr(irWithMerge()),
        workflowIrPinNodeId: "notify",
        workflowIrPinColumnId: "",
      };
      expect(classifyWorkflowDriftPin(irChangedElsewhere(), row)).toBe("live");
      // The same row with the column half simply absent is the identical verdict.
      expect(classifyWorkflowDriftPin(irChangedElsewhere(), { ...row, workflowIrPinColumnId: null }))
        .toBe("live");
    });

    it("answers stale for the empty-string column when the node itself is gone", () => {
      const row = {
        workflowIrPin: hashWorkflowIr(irWithMerge()),
        workflowIrPinNodeId: "merge",
        workflowIrPinColumnId: "",
      };
      expect(classifyWorkflowDriftPin(irWithoutMerge(), row)).toBe("stale");
    });
  });

  describe("clear register", () => {
    const t0 = Date.parse("2026-11-29T00:00:00.000Z");
    const iso = (ms: number) => new Date(ms).toISOString();

    it("degrades a malformed or absent register to 'no clears', which admits", () => {
      expect(readWorkflowDriftParkClearEpisode(undefined)).toBeUndefined();
      expect(readWorkflowDriftParkClearEpisode({ [WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]: null })).toBeUndefined();
      expect(readWorkflowDriftParkClearEpisode({ [WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]: "yes" })).toBeUndefined();
      expect(readWorkflowDriftParkClearEpisode({
        [WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]: { clearCount: 0, lastAt: iso(t0) },
      })).toBeUndefined();
      expect(readWorkflowDriftParkClearEpisode({
        [WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]: { clearCount: 2, lastAt: "not-a-date" },
      })).toBeUndefined();
      expect(workflowDriftParkClearBudgetExhausted(undefined, t0)).toBe(false);
    });

    it("bounds at the declared limit inside one window", () => {
      let episode = readWorkflowDriftParkClearEpisode(undefined);
      expect(workflowDriftParkClearBudgetExhausted(episode, t0)).toBe(false);
      // Consume the whole declared budget through the public builder only.
      for (let i = 0; i < MAX_WORKFLOW_DRIFT_PARK_CLEARS; i += 1) {
        const patch = buildWorkflowDriftParkClearPatch(episode, "stale", iso(t0 + i * 1000));
        episode = readWorkflowDriftParkClearEpisode(
          patch.sourceMetadataPatch as Record<string, unknown>,
        );
        expect(episode?.clearCount).toBe(i + 1);
      }
      expect(workflowDriftParkClearBudgetExhausted(episode, t0 + 1000)).toBe(true);
    });

    it("keeps firstAt across refreshes inside the window so the episode age stays readable", () => {
      const first = buildWorkflowDriftParkClearPatch(undefined, "stale", iso(t0));
      const episode = readWorkflowDriftParkClearEpisode(first.sourceMetadataPatch as Record<string, unknown>);
      const second = buildWorkflowDriftParkClearPatch(episode, "live", iso(t0 + 60_000));
      const bumped = readWorkflowDriftParkClearEpisode(second.sourceMetadataPatch as Record<string, unknown>);
      expect(bumped?.clearCount).toBe(2);
      expect(bumped?.firstAt).toBe(iso(t0));
      expect(bumped?.lastAt).toBe(iso(t0 + 60_000));
      expect(bumped?.lastPinClass).toBe("live");
    });

    it("expires the window, so an author who edits the workflow next week gets a fresh budget", () => {
      const first = buildWorkflowDriftParkClearPatch(undefined, "stale", iso(t0));
      const episode = readWorkflowDriftParkClearEpisode(first.sourceMetadataPatch as Record<string, unknown>);
      const spent = buildWorkflowDriftParkClearPatch(
        { ...episode!, clearCount: MAX_WORKFLOW_DRIFT_PARK_CLEARS }, "stale", iso(t0),
      );
      const exhausted = readWorkflowDriftParkClearEpisode(spent.sourceMetadataPatch as Record<string, unknown>);
      expect(workflowDriftParkClearBudgetExhausted(exhausted, t0 + 1000)).toBe(true);
      // One millisecond past the window the episode is expired and admits again at count 1.
      expect(workflowDriftParkClearBudgetExhausted(exhausted, t0 + WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS + 1)).toBe(false);
      const next = buildWorkflowDriftParkClearPatch(exhausted, "stale", iso(t0 + WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS + 1));
      const rekeyed = readWorkflowDriftParkClearEpisode(next.sourceMetadataPatch as Record<string, unknown>);
      expect(rekeyed?.clearCount).toBe(1);
      expect(rekeyed?.firstAt).toBe(iso(t0 + WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS + 1));
    });

    it("writes through sourceMetadataPatch at key level so sibling provenance keys survive", () => {
      const patch = buildWorkflowDriftParkClearPatch(undefined, "stale", iso(t0));
      expect(Object.keys(patch)).toEqual(["sourceMetadataPatch"]);
      expect(Object.keys(patch.sourceMetadataPatch)).toEqual([WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY]);
    });
  });

  describe("workflowDriftRetryPinClear", () => {
    const drift = (over: Record<string, unknown> = {}) => ({
      error: WORKFLOW_DRIFT_PARK_MESSAGE,
      workflowIrPin: "b77735ca6b91e4d40e7cf7ee22052116e2ea557400475afc0c6cfa96cdc7475f:127390",
      workflowIrPinNodeId: "merge",
      workflowIrPinColumnId: "in-review",
      ...over,
    });

    it("nulls all three pin fields when the graph says the pin is unreachable", () => {
      const clear = workflowDriftRetryPinClear(drift(), irWithoutMerge());
      expect(clear).toEqual({ workflowIrPin: null, workflowIrPinNodeId: null, workflowIrPinColumnId: null });
    });

    it("refuses to null a pin the freshly resolved graph still resolves (AC5)", () => {
      const live = drift({
        workflowIrPin: hashWorkflowIr(irWithMerge()),
        workflowIrPinNodeId: "code-review",
        workflowIrPinColumnId: "in-review",
      });
      expect(workflowDriftRetryPinClear(live, irWithMerge())).toEqual({});
      // A graph edited in a way that does not touch the pinned node is still a live pin.
      expect(workflowDriftRetryPinClear(live, irChangedElsewhere())).toEqual({});
    });

    it("fails closed on an unreadable graph rather than guessing (AC5)", () => {
      // The exact degradation `resolveWorkflowIrForTask` would have handed back: the DEFAULT graph, which
      // does not contain a custom workflow's nodes and would call a live pin stale.
      expect(workflowDriftRetryPinClear(drift(), undefined)).toEqual({});
    });

    it("stays out of every non-drift Retry, so no other refusal class loses its pin", () => {
      expect(workflowDriftRetryPinClear({ error: "Merge conflict" }, irWithoutMerge())).toEqual({});
      expect(workflowDriftRetryPinClear({ error: null }, irWithoutMerge())).toEqual({});
    });

    it("does nothing when the pin is already gone, so the patch adds no no-op write", () => {
      expect(workflowDriftRetryPinClear(drift({
        workflowIrPin: null, workflowIrPinNodeId: null, workflowIrPinColumnId: null,
      }), irWithoutMerge())).toEqual({});
    });
  });

  /*
  FNXC:WorkflowDriftPark 2026-11-29-21:20 (RUFU-1252):
  THE POINT OF THE WHOLE CARD, asserted as a repo-wide invariant rather than as a property of one function.
  Before RUFU-1252 the class existed as two independent hand-typed spellings - the producer's sentence and a
  `startsWith` + `includes` pair in the merger's recovery arm - and the population of cards that outlived the
  disagreement was invisible to lint, typecheck, build and the gate. A code-construct scan is what makes that
  shape impossible rather than merely discouraged: comments are STRIPPED first, because a comment naming the
  class is documentation (and AGENTS.md forbids testing that a comment exists), while a second literal in
  CODE is the drift itself.
  */
  describe("single spelling of the class", () => {
    /** Comments are documentation; only a literal in CODE can disagree with a matcher. */
    const stripComments = (source: string): string => source
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1 ");

    /*
    A plain filesystem walk rather than `git grep`: this project's vitest setup isolates the runtime for
    subprocesses (`vitest-setup.ts` wraps `execFileSync` and clears the git environment), so a git-backed
    scan fails for reasons that have nothing to do with the invariant. Walking each package's source tree is
    the same population for our purposes - the class can only be authored in a package's source - and it stays
    deterministic on a dirty or partially-staged worktree, where `git grep` would read the index instead.
    */
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const sourceFiles = (dir: string, into: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
          sourceFiles(full, into);
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          into.push(full);
        }
      }
      return into;
    };
    const scanned = () => {
      const roots = [
        `${repoRoot}/packages/core/src`,
        `${repoRoot}/packages/engine/src`,
        `${repoRoot}/packages/cli/src`,
        `${repoRoot}/packages/dashboard/src`,
      ];
      const out: Array<{ path: string; code: string }> = [];
      for (const root of roots) {
        if (!existsSync(root)) continue;
        for (const path of sourceFiles(root)) {
          out.push({ path, code: stripComments(readFileSync(path, "utf-8")) });
        }
      }
      return out;
    };
    const relative = (path: string): string => path.slice(repoRoot.length + 1);

    it("appears as a code literal in exactly one non-test source file", () => {
      const codeSites = scanned()
        .filter((file) => file.code.includes("Workflow drift park"))
        .map((file) => relative(file.path));

      expect(codeSites).toEqual(["packages/core/src/tasks/workflow-drift-park.ts"]);
    });

    it("leaves every matcher reaching for the exported predicate rather than the words", () => {
      /*
      A surface may consume the class through `workflowDriftRetryPinClear` - that helper applies
      `isWorkflowDriftParkError` itself, so a retry patch builder that calls it cannot act on a non-drift
      card by construction. Both spellings are consumption of the shared module; what the guard forbids is a
      file that reaches the class without going through it.
      */
      const consumers = scanned()
        .filter((file) => file.code.includes("isWorkflowDriftParkError") || file.code.includes("workflowDriftRetryPinClear"))
        .map((file) => relative(file.path))
        .sort();

      // The contract module, both barrels, the producer, the merger's recovery arm, the sweep, and every
      // one of the five surfaces a card can be retried from. A barrel belongs in this list: an export that
      // reaches only one of them resolves to `undefined` for the gate build, which is the U3
      // `classifyReviewLease` shape.
      expect(consumers).toEqual([
        "packages/cli/src/commands/task.ts",
        "packages/cli/src/extension.ts",
        "packages/core/src/index.gate.ts",
        "packages/core/src/index.ts",
        "packages/core/src/tasks/workflow-drift-park.ts",
        "packages/dashboard/src/routes/register-task-workflow-routes.ts",
        "packages/engine/src/executor/handle-graph-failure.ts",
        "packages/engine/src/merge/pre-merge-gate-reseed.ts",
        "packages/engine/src/project-engine.ts",
        "packages/engine/src/self-healing.ts",
      ].sort());
    });
  });
});
