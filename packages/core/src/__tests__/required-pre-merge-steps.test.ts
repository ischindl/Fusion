import { describe, expect, it, vi } from "vitest";
import { BUILTIN_CODING_WORKFLOW_IR } from "../workflows/builtin-coding-workflow-ir.js";
import { deriveRequiredPreMergeStepIds, resolvePreMergeGateForTask, resolveRequiredPreMergeStepIds, classifyWorkflowGateReadFailure } from "../merge/required-pre-merge-steps.js";

/*
FNXC:OrphanGateRowScope 2026-11-27-18:15 (RUFU-1071, Step 2):
One honest identity derivation for every merge door. The two empties must stay distinguishable:
`not-workflow-aware` proves NO identity (→ `undefined`, which keeps result-only admission), while an
active Fast lane and a selection resolving to explicit `[]` each prove an identity that happens to name
no gate (→ a Set). Collapsing the second pair to `undefined` would hand a Fast card's empty identity to
the row scans as "no identity" and re-widen a scan this card just narrowed; collapsing the first to an
empty Set would let a legacy store's silence read as "requires no gate".
*/
describe("deriveRequiredPreMergeStepIds", () => {
  it("returns undefined for `not-workflow-aware` even though the resolver filled an empty Set", async () => {
    const gate = await resolvePreMergeGateForTask({ getWorkflowDefinition: vi.fn() } as never, "RUFU-1071", undefined);

    expect(gate.resolution).toBe("not-workflow-aware");
    expect(gate.requiredPreMergeStepIds).toEqual(new Set());
    expect(deriveRequiredPreMergeStepIds(gate)).toBeUndefined();
  });

  it("forwards the resolver's set for `no-selection` and `selection`", async () => {
    const noSelection = await resolvePreMergeGateForTask(
      { getTaskWorkflowSelection: vi.fn(() => undefined), getWorkflowDefinition: vi.fn() } as never,
      "RUFU-1071",
      undefined,
    );
    expect(noSelection.resolution).toBe("no-selection");
    expect(deriveRequiredPreMergeStepIds(noSelection)).toEqual(new Set(["plan-review", "code-review"]));

    const selected = await resolvePreMergeGateForTask(
      { getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "WF-explicit", stepIds: ["browser-verification"] })), getWorkflowDefinition: vi.fn() } as never,
      "RUFU-1071",
      ["browser-verification"],
    );
    expect(selected.resolution).toBe("selection");
    expect(deriveRequiredPreMergeStepIds(selected)).toEqual(new Set(["browser-verification"]));
  });

  it("keeps `read-failed` as an identity rather than collapsing it — the door refuses on provenance instead", async () => {
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => undefined),
      getTaskWorkflowSelectionAsync: vi.fn().mockRejectedValue(new Error("database unavailable")),
      getWorkflowDefinition: vi.fn(),
    } as never, "RUFU-1071", undefined);

    expect(gate.resolution).toBe("read-failed");
    /*
    FNXC:WorkflowAdmissionReadCause 2026-12-03-15:10 (RUFU-1322 item 3):
    The same read that produced `read-failed` now names its own kind, so an operator asking "why can't
    this card enter work?" gets a classification instead of a shrug. The assertion pins the READER too:
    a route that reports a selection-read failure as its own would send the operator to the wrong process.
    */
    expect(gate.readFailure).toEqual({ reader: "workflow-selection", kind: "connection" });
    expect(deriveRequiredPreMergeStepIds(gate)).toEqual(new Set(["plan-review", "code-review"]));
  });

  it("distinguishes a proven identity that names nothing (Fast lane, explicit []) from no identity", async () => {
    const fastLane = await resolvePreMergeGateForTask(
      { getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })), getWorkflowDefinition: vi.fn() } as never,
      "RUFU-1071",
      ["plan-review", "code-review"],
      { executionMode: "fast" },
    );
    expect(fastLane.requiredPreMergeStepIds).toEqual(new Set());
    expect(deriveRequiredPreMergeStepIds(fastLane)).toEqual(new Set());
    expect(deriveRequiredPreMergeStepIds(fastLane)).not.toBeUndefined();

    const explicitEmpty = await resolvePreMergeGateForTask(
      { getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })), getWorkflowDefinition: vi.fn() } as never,
      "RUFU-1071",
      [],
    );
    expect(explicitEmpty.requiredPreMergeStepIds).toEqual(new Set());
    expect(deriveRequiredPreMergeStepIds(explicitEmpty)).toEqual(new Set());
    expect(deriveRequiredPreMergeStepIds(explicitEmpty)).not.toBeUndefined();
  });
});

describe("resolveRequiredPreMergeStepIds", () => {
  it("includes default-on pre-merge groups when no explicit selection exists", () => {
    expect(resolveRequiredPreMergeStepIds(BUILTIN_CODING_WORKFLOW_IR, undefined))
      .toEqual(new Set(["plan-review", "code-review"]));
  });

  it("honours an explicit empty selection and excludes post-merge groups", () => {
    expect(resolveRequiredPreMergeStepIds(BUILTIN_CODING_WORKFLOW_IR, [])).toEqual(new Set());
    expect(resolveRequiredPreMergeStepIds(
      BUILTIN_CODING_WORKFLOW_IR,
      ["post-merge-verification"],
    )).toEqual(new Set());
  });

  it("includes explicitly enabled pre-merge groups regardless of their default", () => {
    expect(resolveRequiredPreMergeStepIds(
      BUILTIN_CODING_WORKFLOW_IR,
      ["browser-verification"],
    )).toEqual(new Set(["browser-verification"]));
  });

  it("removes Fast pre-merge requirements even when old selections still enable every group", () => {
    expect(resolveRequiredPreMergeStepIds(
      BUILTIN_CODING_WORKFLOW_IR,
      ["plan-review", "code-review", "browser-verification"],
      { executionMode: "fast" },
    )).toEqual(new Set());
  });

  it("keeps result-only semantics when the store cannot name a workflow", async () => {
    const gate = await resolvePreMergeGateForTask({
      getWorkflowDefinition: vi.fn(),
    } as never, "FN-180", undefined);

    expect(gate.resolution).toBe("not-workflow-aware");
    expect(gate.requiredPreMergeStepIds).toEqual(new Set());
  });

  it("requires default-on groups when a workflow-aware store reports no selection", async () => {
    const store = {
      getTaskWorkflowSelection: vi.fn(() => undefined),
      getWorkflowDefinition: vi.fn(),
    };
    await expect(resolvePreMergeGateForTask(store as never, "FN-180", undefined)).resolves.toMatchObject({
      resolution: "no-selection",
      requiredPreMergeStepIds: new Set(["plan-review", "code-review"]),
    });
    await expect(resolvePreMergeGateForTask(store as never, "FN-180", [])).resolves.toMatchObject({
      resolution: "no-selection",
      requiredPreMergeStepIds: new Set(),
    });
  });

  it("distinguishes a failed selection read from legacy result-only resolution", async () => {
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => undefined),
      getTaskWorkflowSelectionAsync: vi.fn().mockRejectedValue(new Error("database unavailable")),
      getWorkflowDefinition: vi.fn(),
    } as never, "FN-180", undefined);

    expect(gate).toMatchObject({ resolution: "read-failed", provenance: "default", selectionAbsent: false });
  });

  it("retains the degraded-provenance refusal signal for an explicit selection", async () => {
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "WF-missing", stepIds: [] })),
      getWorkflowDefinition: vi.fn().mockResolvedValue(undefined),
    } as never, "FN-180", undefined);

    expect(gate).toMatchObject({ resolution: "selection", provenance: "default", selectionAbsent: false });
  });

  it("retains the exact selection used to classify a gate for transactional recovery fencing", async () => {
    const selection = { workflowId: "builtin:coding", stepIds: ["code-review"] };
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => selection),
      getWorkflowDefinition: vi.fn(),
    } as never, "FN-9373", undefined);

    expect(gate.expectedWorkflowSelection).toEqual(selection);
    expect(gate.expectedWorkflowSelection).not.toBe(selection);
  });
});

/*
FNXC:WorkflowAdmissionReadCause 2026-12-03-15:10 (RUFU-1322 item 3):
`GET /tasks/:id/workflow-admission` answered "why is this card refused?" with `read-failed` and nothing
else, because the helper that classified the read threw the error away. Measured: STAS-511 returned
`{ allApproved: false, gates: [], requiredGateIds: [], resolution: "read-failed" }`. These cases pin the
closed vocabulary that replaced the shrug, and pin that the vocabulary is the ONLY thing the classifier
is allowed to produce — an operator surface that echoed store error text would echo credentials.
*/
describe("classifyWorkflowGateReadFailure", () => {
  it("separates a transport failure from a server refusal from a programmer fault", () => {
    expect(classifyWorkflowGateReadFailure(new Error("connection terminated unexpectedly"), "workflow-selection"))
      .toEqual({ reader: "workflow-selection", kind: "connection" });
    expect(classifyWorkflowGateReadFailure(
      Object.assign(new Error('canceling statement due to lock timeout'), { code: "57014" }),
      "admission-decision",
    )).toEqual({ reader: "admission-decision", kind: "refused" });
    expect(classifyWorkflowGateReadFailure(new TypeError("selection.stepIds is not iterable"), "workflow-selection"))
      .toEqual({ reader: "workflow-selection", kind: "programmer-fault" });
    expect(classifyWorkflowGateReadFailure("", "workflow-selection"))
      .toEqual({ reader: "workflow-selection", kind: "unknown" });
  });

  it("names a lock-timeout refusal as a refusal, not as a timeout", () => {
    // The measured production shape: a statement that reached the server and was cancelled. Reading it as
    // `timeout` would tell the operator to widen a bound when the real lesson is a contention refusal.
    expect(classifyWorkflowGateReadFailure(new Error("canceling statement due to lock timeout")).kind).toBe("refused");
    expect(classifyWorkflowGateReadFailure(Object.assign(new Error("slow"), { code: "ETIMEDOUT" })).kind).toBe("timeout");
  });

  it("never carries the error text, only the closed enums", () => {
    const secret = new Error("connection refused for postgresql://postgres:secretpassword@127.0.0.1:54321/fusion");
    const failure = classifyWorkflowGateReadFailure(secret, "workflow-selection");
    expect(Object.keys(failure).sort()).toEqual(["kind", "reader"]);
    expect(JSON.stringify(failure)).not.toContain("secretpassword");
    expect(failure.kind).toBe("connection");
  });

  it("reports an absent reader as `unavailable` without ever claiming a read failed", () => {
    expect({ reader: "engine-handle" as const, kind: "unavailable" as const })
      .toEqual({ reader: "engine-handle", kind: "unavailable" });
  });
});

describe("resolvePreMergeGateForTask readFailure field", () => {
  it("carries no readFailure when the selection read succeeded", async () => {
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })),
      getWorkflowDefinition: vi.fn(),
    } as never, "RUFU-1322", undefined);

    expect(gate.resolution).toBe("selection");
    expect(gate.readFailure).toBeUndefined();
  });

  it("classifies a throwing selection reader rather than reporting a bare read-failed", async () => {
    const gate = await resolvePreMergeGateForTask({
      getTaskWorkflowSelection: vi.fn(() => undefined),
      getTaskWorkflowSelectionAsync: vi.fn().mockRejectedValue(
        Object.assign(new Error("canceling statement due to lock timeout"), { code: "57014" }),
      ),
      getWorkflowDefinition: vi.fn(),
    } as never, "RUFU-1322", undefined);

    expect(gate.resolution).toBe("read-failed");
    expect(gate.readFailure).toEqual({ reader: "workflow-selection", kind: "refused" });
  });
});
