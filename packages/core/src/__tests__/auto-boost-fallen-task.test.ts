/*
FNXC:AutoBoostFallenTask 2026-12-08-02:36:
Covers the operator decision of 2026-12-08: a card the engine falls back into the intake lane keeps
its queue position; a user-driven fall does not. The predicate is pure (trait-based, never literal);
the helper is tested against a fake store for the three contract shapes that matter — a successful
delegation, an honest refusal (scope-changed / active / deleted are NOT warnings), and a throwing
backend that must never propagate (the move is the lifecycle contract, the rank is a courtesy).
*/
import { describe, it, expect, vi } from "vitest";
import { shouldAutoBoostFallenTask, autoBoostFallenTaskImpl } from "../task-store/moves.js";
import type { TaskStore } from "../store.js";

const LIFECYCLE = {
  intake: "todo",
  hold: "hold",
  wip: "in-progress",
  review: "in-review",
  complete: "done",
  archived: "archived",
};
const REVIEW_COLUMNS = new Set(["in-review", "merge-orchestration"]);

describe("shouldAutoBoostFallenTask (FNXC:AutoBoostFallenTask)", () => {
  it("ranks a non-user fall from WIP into the intake lane", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "in-progress",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(true);
  });

  it("ranks scheduler falls from hold and from a review/merge-orchestration lane", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "scheduler",
      fromColumn: "hold",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(true);
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "merge-orchestration",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(true);
  });

  it("defaults an unset moveSource to the engine class (the seam resolves undefined to engine)", () => {
    // The seam computes `moveSource = options?.moveSource ?? "engine"`, so the helper only ever sees
    // the resolved value; an explicit "engine" here pins the contract the seam relies on.
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "in-progress",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(true);
  });

  it("never ranks a user-driven fall (the operator's own move is intent; boost stays manual)", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "user",
      fromColumn: "in-progress",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(false);
  });

  it("never ranks a fall that does not land in the intake lane", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "in-progress",
      toColumn: "in-review",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(false);
  });

  it("never ranks a same-column write (a stay is not a return)", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "todo",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(false);
  });

  it("never ranks the pre-intake (ideas) lane — that is an arrival, not a return", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "ideas",
      toColumn: "todo",
      moveLifecycle: LIFECYCLE,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(false);
  });

  it("conservatively skips when the workflow IR gives no lifecycle vocabulary", () => {
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "in-progress",
      toColumn: "todo",
      moveLifecycle: undefined,
      moveReviewColumns: undefined,
    })).toBe(false);
  });

  it("is trait-based, not literal: a renamed board ranks its own intake column", () => {
    const renamed = { ...LIFECYCLE, intake: "queue", wip: "building" };
    expect(shouldAutoBoostFallenTask({
      moveSource: "engine",
      fromColumn: "building",
      toColumn: "queue",
      moveLifecycle: renamed,
      moveReviewColumns: REVIEW_COLUMNS,
    })).toBe(true);
  });
});

describe("autoBoostFallenTaskImpl (FNXC:AutoBoostFallenTask)", () => {
  const args = {
    taskId: "FN-9001",
    toColumn: "todo",
    workflowId: "builtin:coding",
    columnEntryAt: "2026-12-08T02:22:26.363Z",
  };

  function makeStore(boostTask: ReturnType<typeof vi.fn>): TaskStore {
    return { boostTask } as unknown as TaskStore;
  }

  it("delegates to the single mechanical writer with a stay-scoped, idempotent request id", async () => {
    const boostTask = vi.fn(async () => ({ ok: true as const, task: {}, boost: {}, idempotent: false }));
    await autoBoostFallenTaskImpl(makeStore(boostTask), args);
    expect(boostTask).toHaveBeenCalledTimes(1);
    const [id, options] = boostTask.mock.calls[0] as unknown as [string, Record<string, string>];
    expect(id).toBe("FN-9001");
    expect(options.requestId).toBe("auto-fall:FN-9001:2026-12-08T02:22:26.363Z");
    expect(options.workflowId).toBe("builtin:coding");
    expect(options.expectedColumn).toBe("todo");
    expect(options.expectedColumnEntryAt).toBe("2026-12-08T02:22:26.363Z");
  });

  it("treats an honest refusal as a no-op (the card moved on; the lifecycle wins)", async () => {
    const boostTask = vi.fn(async () => ({ ok: false as const, reason: "scope-changed" }));
    await expect(autoBoostFallenTaskImpl(makeStore(boostTask), args)).resolves.toBeUndefined();
  });

  it("never propagates a throwing backend — the committed move must not fail over a rank", async () => {
    const boostTask = vi.fn(async () => { throw new Error("database is down"); });
    await expect(autoBoostFallenTaskImpl(makeStore(boostTask), args)).resolves.toBeUndefined();
  });
});
