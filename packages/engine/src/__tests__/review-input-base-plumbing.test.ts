/*
FNXC:ReviewInputBaseIdentity 2026-12-12-00:55 (RUFU-734):
Plumbing coverage for the base frozen with the approval and the base-drift observability.

The defect: the review input git base was re-derived independently at review dispatch, at recapture,
and at the merge door, and never recorded with the approval. The same head carried two fingerprints
depending on which base a lane happened to resolve, and the card parked behind
`AUTO_MERGE_RETRY_REJECTED: ... task has a pre-merge approval recorded against different content`
forever. The contract under test here:

1. The door measures from the base RECORDED with the approval (`reviewInputBaseSha` on the latest
   content-review row), not from a fresh derivation.
2. Absence of a recorded base (legacy rows) means unknown and NEVER drift: today's derivation runs.
3. A disagreement between recorded and resolved base is ONE deduped audit row plus ONE History line
   with ids/SHAs/fixed enums only — never a merge-blocker sentence, never a human wait.
4. A hostile sink (absent, rejecting) cannot change the door's answer: the descriptor and the
   History half are independent of the audit half.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunAuditEventInput, Task, WorkflowStepResult } from "@fusion/core";

const gitRefs = vi.hoisted(() => ({ resolveDiffBaseRef: vi.fn(), resolveDiffBaseRefWithProvenance: vi.fn() }));
vi.mock("../executor/worktree-git-refs.js", () => ({
  resolveDiffBaseRef: gitRefs.resolveDiffBaseRef,
  resolveDiffBaseRefWithProvenance: gitRefs.resolveDiffBaseRefWithProvenance,
}));

const probe = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../worktree/review-diff-fingerprint.js", () => ({
  probeSingularReviewDiffFingerprint: probe.fn,
}));

vi.mock("../merge/integration-branch.js", () => ({ resolveIntegrationBranch: vi.fn(async () => "main") }));

const audit = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("../util/emit-bounded-run-audit.js", () => ({ emitBoundedRunAudit: (...args: unknown[]) => audit.emit(...args) }));

import { captureMergeContentDescriptor } from "../merge/merge-content-capture.js";

const FINGERPRINT_A = "a".repeat(64);
const FINGERPRINT_B = "b".repeat(64);

function contentReviewRow(baseSha?: string, fingerprint: string = FINGERPRINT_A): WorkflowStepResult {
  return {
    stepId: "code-review",
    workflowStepId: "code-review",
    reviewKind: "code",
    reviewInputFingerprint: fingerprint,
    ...(baseSha ? { reviewInputBaseSha: baseSha } : {}),
  } as unknown as WorkflowStepResult;
}

function taskFixture(rows: readonly WorkflowStepResult[], id: string = "RUFU-734-DOOR"): Task {
  return {
    id,
    column: "in-review",
    worktree: "/worktree",
    branch: "fusion/rufu-734-door",
    workflowStepResults: rows as WorkflowStepResult[],
  } as unknown as Task;
}

function driftStore() {
  const events: RunAuditEventInput[] = [];
  const history: Array<{ action: string; outcome: string; dedupeKey: string }> = [];
  return {
    events,
    history,
    store: {
      recordRunAuditEvent: vi.fn(async (input: RunAuditEventInput) => {
        events.push(input);
      }),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async (_taskId: string, entry: { action: string; outcome: string; dedupeKey: string; windowMs: number }) => {
        history.push(entry);
      }),
    },
  };
}

describe("RUFU-734 review-input base identity plumbing", () => {
  beforeEach(() => {
    gitRefs.resolveDiffBaseRef.mockReset();
    probe.fn.mockReset();
    audit.emit.mockReset();
    /*
    The mock FORWARDS to the store's recordRunAuditEvent so the test observes the same call shape the
    real bounded seam makes (store first, event input second); a no-op mock would observe nothing.
    A rejecting store therefore propagates the throw into the emit's own catch, which is the hostile
    sink behavior under test.
    */
    audit.emit.mockImplementation(async (store: { recordRunAuditEvent?: (input: RunAuditEventInput) => unknown }, input: RunAuditEventInput) => {
      if (typeof store?.recordRunAuditEvent === "function") await store.recordRunAuditEvent(input);
    });
    gitRefs.resolveDiffBaseRef.mockImplementation(async (_path: string, options?: { baseCommitSha?: string }) =>
      options?.baseCommitSha ?? "derived-base");
    probe.fn.mockResolvedValue({ state: "fingerprint", fingerprint: FINGERPRINT_B, baseSha: "derived-base", baseProvenance: "integration-merge-base" });
  });

  it("measures from the base RECORDED with the approval, never a fresh derivation", async () => {
    const { store, events, history } = driftStore();
    const descriptor = await captureMergeContentDescriptor(
      taskFixture([contentReviewRow("recorded-base")]),
      { workspaceRootDir: process.cwd(), settings: {} },
      { store },
    );

    // The door handed the recorded base to the resolver and the probe, verbatim.
    expect(gitRefs.resolveDiffBaseRef).toHaveBeenCalledWith("/worktree", expect.objectContaining({ baseCommitSha: "recorded-base" }));
    expect(probe.fn).toHaveBeenCalledWith(expect.objectContaining({ recordedBaseCommitSha: "recorded-base" }));
    // The probe measured a DIFFERENT base: drift is observable, and the door's answer is unchanged.
    expect(descriptor).toMatchObject({ kind: "singular", diff: { state: "fingerprint", fingerprint: FINGERPRINT_B } });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]?.metadata).toMatchObject({
      taskId: "RUFU-734-DOOR",
      workflowStepId: "code-review",
      recordedBaseSha: "recorded-base",
      resolvedBaseSha: "derived-base",
      outcome: "base-moved",
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.outcome).toBe("review-input-base-drift");
  });

  it("emits no drift when the resolved base IS the recorded base", async () => {
    const { store, events, history } = driftStore();
    probe.fn.mockResolvedValue({ state: "fingerprint", fingerprint: FINGERPRINT_B, baseSha: "recorded-base", baseProvenance: "recorded" });
    await captureMergeContentDescriptor(taskFixture([contentReviewRow("recorded-base")]), {
      workspaceRootDir: process.cwd(), settings: {},
    }, { store });
    expect(events).toHaveLength(0);
    expect(history).toHaveLength(0);
  });

  it("treats a legacy row with no recorded base as unknown and never as drift", async () => {
    const { store, events, history } = driftStore();
    await captureMergeContentDescriptor(taskFixture([contentReviewRow(undefined)]), {
      workspaceRootDir: process.cwd(), settings: {},
    }, { store });
    // Today's derivation ran (no recorded base to honour), and silence is the honest answer.
    expect(gitRefs.resolveDiffBaseRef).toHaveBeenCalledWith("/worktree", expect.objectContaining({ baseCommitSha: undefined }));
    expect(events).toHaveLength(0);
    expect(history).toHaveLength(0);
  });

  it("dedupes the drift signal per recorded/resolved pair episode", async () => {
    const { store, events, history } = driftStore();
    // A distinct card id: the dedupe map is module state and earlier tests already spent this key.
    const task = taskFixture([contentReviewRow("recorded-base")], "RUFU-734-DEDUP");
    const deps = { workspaceRootDir: process.cwd(), settings: {} };
    await captureMergeContentDescriptor(task, deps, { store });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await captureMergeContentDescriptor(task, deps, { store });
    // Same pair inside the refresh floor: ONE row and ONE History line, not one per attempt.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toHaveLength(1);
    expect(history).toHaveLength(1);
  });

  it("reports a recorded base the checkout can no longer re-measure as its own outcome", async () => {
    const { store, events } = driftStore();
    probe.fn.mockResolvedValue({ state: "fingerprint", fingerprint: FINGERPRINT_B });
    await captureMergeContentDescriptor(taskFixture([contentReviewRow("vanished-base")], "RUFU-734-VANISHED"), {
      workspaceRootDir: process.cwd(), settings: {},
    }, { store });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]?.metadata).toMatchObject({
      recordedBaseSha: "vanished-base",
      outcome: "recorded-base-unresolvable",
    });
    expect(events[0]?.metadata?.resolvedBaseSha).toBeUndefined();
  });

  it("keeps the door's answer independent of a rejecting audit sink", async () => {
    const rejecting = {
      recordRunAuditEvent: vi.fn(async () => {
        throw new Error("audit sink hostile");
      }),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async () => undefined),
    };
    const descriptor = await captureMergeContentDescriptor(taskFixture([contentReviewRow("recorded-base")]), {
      workspaceRootDir: process.cwd(), settings: {},
    }, { store: rejecting });
    expect(descriptor).toMatchObject({ kind: "singular", diff: { state: "fingerprint", fingerprint: FINGERPRINT_B } });
  });

  it("keeps the door's answer independent of an absent store", async () => {
    const descriptor = await captureMergeContentDescriptor(taskFixture([contentReviewRow("recorded-base")]), {
      workspaceRootDir: process.cwd(), settings: {},
    });
    expect(descriptor).toMatchObject({ kind: "singular", diff: { state: "fingerprint", fingerprint: FINGERPRINT_B } });
  });
});