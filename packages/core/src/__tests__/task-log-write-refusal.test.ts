import { describe, expect, it } from "vitest";
import {
  buildTaskLogReadOnlyMessage,
  buildTaskNotFoundMessage,
  buildTaskLogNotPersistedMessage,
  isTaskLogWriteRefusal,
} from "../task-store/task-log-write-refusal.js";

describe("isTaskLogWriteRefusal", () => {
  it("recognizes current, historical, and not-found task log refusals", () => {
    expect(isTaskLogWriteRefusal(new Error(buildTaskLogReadOnlyMessage("FN-1")), "FN-1")).toBe(true);
    expect(isTaskLogWriteRefusal(new Error("Task FN-1 is archived — logging is read-only"), "FN-1")).toBe(true);
    expect(isTaskLogWriteRefusal(new Error(buildTaskNotFoundMessage("FN-1")), "FN-1")).toBe(true);
  });

  it("does not swallow unrelated or malformed errors", () => {
    expect(isTaskLogWriteRefusal(new Error("db locked"), "FN-1")).toBe(false);
    expect(isTaskLogWriteRefusal(new Error(buildTaskLogReadOnlyMessage("FN-2")), "FN-1")).toBe(false);
    expect(isTaskLogWriteRefusal("Task FN-1 is archived — logging is read-only", "FN-1")).toBe(true);
    expect(isTaskLogWriteRefusal(undefined, "FN-1")).toBe(false);
  });

  /*
  FNXC:TaskLogAppendProof 2026-12-17-16:55 (RUFU-817):
  The not-persisted error is a FAILED write, not a benign refusal: the card exists, the write was
  attempted, and the persisted state cannot confirm it. It must never classify as a refusal, so
  safeLogTaskEntry/reportTaskListenerFailure keep rethrowing it instead of downgrading it to a warning
  about a deleted task. The archived/deleted/not-found classifications above are the regression half.
  */
  it("never classifies the not-persisted append error as a benign refusal", () => {
    expect(isTaskLogWriteRefusal(new Error(buildTaskLogNotPersistedMessage("RUFU-817")), "RUFU-817")).toBe(false);
    expect(isTaskLogWriteRefusal(buildTaskLogNotPersistedMessage("RUFU-817"), "RUFU-817")).toBe(false);
    // The wording still names the task and the loss, so the operator can act on it.
    expect(buildTaskLogNotPersistedMessage("RUFU-817")).toMatch(/RUFU-817/);
    expect(buildTaskLogNotPersistedMessage("RUFU-817")).toMatch(/did not land/);
  });
});
