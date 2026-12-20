/*
FNXC:GateEvidenceWipeNarration 2026-12-20-10:02 (RUFU-1213 review remediation, P2):
Non-pg unit lane for the move-seam wipe narration helper. The PG sibling
(postgres/move-evidence-wipe-narration.pg.test.ts) pins the committed-move integration (wipe
fires, witness episode, dedupe against the RUFU-297 pair); this file pins the helper's own
contract with a recording fake store: exactly one History line with the contracted shape, and an
absent, sync-throwing, or rejecting `logEntry` can never throw - a hostile History sink must never
fail a committed move (the FN-9175/FN-9177 best-effort discipline, as in
recordCompleteColumnGateRefusal's unit lane).
*/
import { describe, expect, it } from "vitest";
import { recordGateEvidenceWipeNarration } from "../task-store/moves.js";
import type { TaskStore } from "../store.js";

interface LogCall {
  taskId: string;
  message: string;
  kind: string;
}

/** Recording fake store; `logEntry` behaviour is injected per case. */
function makeStore(logEntry?: unknown): { store: TaskStore; calls: LogCall[] } {
  const calls: LogCall[] = [];
  const store = {
    logEntry:
      typeof logEntry === "function"
        ? (taskId: string, message: string, kind: string) => {
            calls.push({ taskId, message, kind });
            return (logEntry as (id: string, m: string, k: string) => unknown)(taskId, message, kind);
          }
        : undefined,
  } as unknown as TaskStore;
  return { store, calls };
}

const baseArgs = {
  taskId: "T-1",
  fromColumn: "in-review",
  toColumn: "todo",
  moveSource: "engine",
  discardedRowCount: 2,
  branchDiscarded: true,
  worktreeDiscarded: false,
} as const;

describe("recordGateEvidenceWipeNarration (RUFU-1213)", () => {
  it("writes exactly one History line with the contracted shape", () => {
    const { store, calls } = makeStore(() => Promise.resolve());
    recordGateEvidenceWipeNarration(store, baseArgs);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.taskId).toBe("T-1");
    expect(call.kind).toBe("gate-evidence-wiped");
    expect(call.message).toContain("Gate evidence wiped by move in-review → todo");
    expect(call.message).toContain("move source: engine");
    expect(call.message).toContain("discarded 2 required gate row(s)");
    expect(call.message).toContain("branch reference discarded");
    expect(call.message).toContain("worktree reference not discarded");
    // No verdict text, findings prose, or error strings enter the line.
    expect(call.message).not.toContain("REVISE");
  });

  it("names retained references when the hooks kept them", () => {
    const { store, calls } = makeStore(() => Promise.resolve());
    recordGateEvidenceWipeNarration(store, { ...baseArgs, branchDiscarded: false, worktreeDiscarded: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.message).toContain("branch reference not discarded");
    expect(calls[0]!.message).toContain("worktree reference not discarded");
  });

  it("a rejecting logEntry cannot throw and is swallowed", async () => {
    const { store, calls } = makeStore(() => Promise.reject(new Error("sink down")));
    expect(() => recordGateEvidenceWipeNarration(store, baseArgs)).not.toThrow();
    expect(calls).toHaveLength(1);
    // Let the attached .catch settle so no unhandled rejection leaks into the worker.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("a sync-throwing logEntry cannot throw", () => {
    const { store } = makeStore(() => {
      throw new Error("sync sink failure");
    });
    expect(() => recordGateEvidenceWipeNarration(store, baseArgs)).not.toThrow();
  });

  it("an absent logEntry cannot throw and writes nothing", () => {
    const { store, calls } = makeStore(undefined);
    expect(() => recordGateEvidenceWipeNarration(store, baseArgs)).not.toThrow();
    expect(calls).toHaveLength(0);
  });
});
