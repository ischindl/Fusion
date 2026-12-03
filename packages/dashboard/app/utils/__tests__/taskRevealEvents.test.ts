/*
FNXC:TaskReveal 2026-12-03-20:12:
RUFU-1233 — the command seam. Its contract is what keeps a reveal from becoming a silent no-op:

- the ACCEPTANCE decision belongs to the lane, not the caller, so a caller cannot address a lane it does
  not own;
- the returned accept count is how a caller learns that nobody could serve the request — collapsing that
  into "we asked, therefore it happened" is exactly the false success this card forbids;
- project scopes are isolated, because two boards are mounted in this app's lifetime and a reveal must
  never scroll a different project's lane;
- one broken lane cannot stop a healthy lane further along from taking the job, and cannot break the
  operator's click.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __test_clearTaskRevealListeners,
  notifyTaskRevealRequested,
  subscribeTaskReveal,
  type TaskRevealRequest,
} from "../taskRevealEvents";

function request(overrides: Partial<TaskRevealRequest> = {}): TaskRevealRequest {
  return {
    requestId: "req-1",
    taskId: "RUFU-1233",
    column: "todo",
    workflowId: "wf-a",
    onOutcome: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  __test_clearTaskRevealListeners();
});

describe("task reveal command seam", () => {
  it("reports zero accepts when no lane is listening, so the caller can fail honestly", () => {
    expect(notifyTaskRevealRequested("project-a", request())).toBe(0);
  });

  it("counts only the lanes that accepted the request", () => {
    subscribeTaskReveal("project-a", (incoming) => incoming.column === "todo");
    subscribeTaskReveal("project-a", () => true);
    expect(notifyTaskRevealRequested("project-a", request({ column: "review" }))).toBe(1);
  });

  it("hands the request to the accepting lane and nowhere else", () => {
    const owned = vi.fn(() => true);
    const other = vi.fn(() => false);
    subscribeTaskReveal("project-a", other);
    subscribeTaskReveal("project-a", owned);
    notifyTaskRevealRequested("project-a", request());
    expect(owned).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("keeps two projects apart, and the no-project scope apart from both", () => {
    const listenerA = vi.fn(() => true);
    const listenerB = vi.fn(() => true);
    const unscoped = vi.fn(() => true);
    subscribeTaskReveal("project-a", listenerA);
    subscribeTaskReveal("project-b", listenerB);
    subscribeTaskReveal(undefined, unscoped);

    expect(notifyTaskRevealRequested("project-a", request())).toBe(1);
    expect(notifyTaskRevealRequested("project-b", request())).toBe(1);
    expect(notifyTaskRevealRequested(undefined, request())).toBe(1);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);
    expect(unscoped).toHaveBeenCalledTimes(1);
  });

  it("skips a lane that throws and still lets a healthy lane take the job", () => {
    subscribeTaskReveal("project-a", () => { throw new Error("broken lane"); });
    subscribeTaskReveal("project-a", () => true);
    expect(() => notifyTaskRevealRequested("project-a", request())).not.toThrow();
    expect(notifyTaskRevealRequested("project-a", request())).toBe(1);
  });

  it("stops delivering once the lane unsubscribes, so an unmounted lane cannot accept", () => {
    const accept = vi.fn(() => true);
    const unsubscribe = subscribeTaskReveal("project-a", accept);
    unsubscribe();
    expect(notifyTaskRevealRequested("project-a", request())).toBe(0);
    expect(accept).not.toHaveBeenCalled();
  });
});
