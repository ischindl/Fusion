/*
FNXC:MergeLaneEvidence 2026-12-16-11:05 (RUFU-1289):
A `tool_error` row whose detail is the bare word "bash" is indistinguishable from 40 other calls of
the same failing command — the measured RUFU-864 shape where 7 failure rows carried only the tool
name. These tests pin the composed failure detail across every runtime delivery shape: neither args
nor result (the reported shape), args only, result only, both, and a result carrying an exit code
while flagged isError. The detail is never the bare tool name, never an empty string, carries an
exit code ONLY when the payload contained one, and redacts credentials before bounding.
*/
import { describe, it, expect, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import {
  AgentLogger,
  composeToolFailureDetail,
  TOOL_FAILURE_NO_RESULT_MARKER,
  TOOL_FAILURE_NO_COMMAND_MARKER,
} from "../agents/agent-logger.js";

function createMockStore() {
  return {
    appendAgentLog: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskStore & { appendAgentLog: ReturnType<typeof vi.fn> };
}

/** Detail persisted for the Nth appendAgentLog call at the given column index. */
function detailAt(store: ReturnType<typeof createMockStore>, callIndex: number): unknown {
  return store.appendAgentLog.mock.calls[callIndex]?.[3];
}

describe("tool_error failure detail (RUFU-1289)", () => {
  it("records explicit markers when the runtime delivered neither args nor result (the reported shape)", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-A" });
    logger.onToolEnd("bash", true);
    await logger.flush();
    const detail = detailAt(store, 0);
    expect(detail).toBe(`${TOOL_FAILURE_NO_RESULT_MARKER} ${TOOL_FAILURE_NO_COMMAND_MARKER}`);
    expect(detail).not.toBe("bash");
  });

  it("names the command from the start args when only args were delivered", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-B" });
    logger.onToolStart("bash", { command: "git cherry-pick abc123" });
    logger.onToolEnd("bash", true);
    await logger.flush();
    // The start row still records the tool name (verbose args stay off by default, FN-7995);
    // the command identity travels in the logger's own start record, not the persisted tool row.
    expect(store.appendAgentLog.mock.calls[0]?.[2]).toBe("tool");
    const detail = detailAt(store, 1);
    expect(detail).toContain("command=git cherry-pick abc123");
    expect(detail).toContain(TOOL_FAILURE_NO_RESULT_MARKER);
    // No exit code may appear: the runtime delivered none, and none is synthesized.
    expect(detail).not.toContain("exit=");
  });

  it("serializes a delivered result containing an exit code (args only case excluded)", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-C" });
    logger.onToolEnd("bash", true, { exitCode: 1 });
    await logger.flush();
    const detail = String(detailAt(store, 0));
    expect(detail).toContain("exitCode");
    expect(detail).toContain("1");
  });

  it("keeps a result with exit code 0 visible on an isError row (the failure flag, not the code, decides)", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-D" });
    logger.onToolEnd("bash", true, { exitCode: 0, stderr: "killed" });
    await logger.flush();
    const detail = String(detailAt(store, 0));
    expect(detail).toContain("exitCode");
    expect(detail).toContain("killed");
  });

  it("carries both command identity and exit code when both were delivered", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-E" });
    logger.onToolEnd("bash", true, { command: "git rebase origin/main", exitCode: 128 });
    await logger.flush();
    const detail = String(detailAt(store, 0));
    expect(detail).toContain("git rebase origin/main");
    expect(detail).toContain("128");
  });

  it("makes two different failing commands distinguishable instead of repeating the tool name", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-F" });
    logger.onToolStart("bash", { command: "git status" });
    logger.onToolEnd("bash", true);
    logger.onToolStart("bash", { command: "pnpm build" });
    logger.onToolEnd("bash", true);
    await logger.flush();
    expect(detailAt(store, 1)).toContain("git status");
    expect(detailAt(store, 3)).toContain("pnpm build");
    expect(detailAt(store, 1)).not.toBe(detailAt(store, 3));
  });

  it("redacts URL userinfo credentials from the command identity before persisting", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-G" });
    logger.onToolStart("bash", { command: "git clone https://bot:hunter2token@example.com/repo.git" });
    logger.onToolEnd("bash", true);
    await logger.flush();
    const detail = String(detailAt(store, 1));
    expect(detail).toContain("[REDACTED]");
    expect(detail).not.toContain("hunter2token");
    expect(detail).toContain("example.com");
  });

  it("never lets the persisted failure detail be the bare tool name or an empty string", async () => {
    const store = createMockStore();
    const logger = new AgentLogger({ store, taskId: "RUFU-1289-H" });
    logger.onToolEnd("Read", true);
    logger.onToolEnd("edit", true, "");
    logger.onToolEnd("Write", true, "   ");
    await logger.flush();
    for (const callIndex of [0, 1, 2]) {
      const detail = detailAt(store, callIndex);
      expect(typeof detail).toBe("string");
      expect((detail as string).trim()).not.toBe("");
      expect(detail).not.toBe("Read");
      expect(detail).not.toBe("edit");
      expect(detail).not.toBe("Write");
    }
  });
});

describe("composeToolFailureDetail (RUFU-1289)", () => {
  it("extracts an exit code only when the payload carries one", () => {
    expect(composeToolFailureDetail("bash", { command: "false", exitCode: 3 }, undefined))
      .toBe("exit=3 command=false");
    expect(composeToolFailureDetail("bash", { command: "false" }, undefined))
      .toBe("command=false");
    // A string payload with an exit sentence yields the code; no payload yields none.
    expect(composeToolFailureDetail("bash", "exited with code 2", undefined))
      .toContain("exit=2");
  });

  it("names both absences when nothing was delivered", () => {
    expect(composeToolFailureDetail("bash", undefined, undefined))
      .toBe(`${TOOL_FAILURE_NO_RESULT_MARKER} ${TOOL_FAILURE_NO_COMMAND_MARKER}`);
  });

  it("bounds an oversized command identity after redaction", () => {
    const composed = composeToolFailureDetail("bash", undefined, `git checkout ${"z".repeat(500)}`);
    const match = composed.match(/command=(.*?) \[runtime/);
    expect(match).not.toBeNull();
    const commandPart = match![1]!;
    expect(commandPart.length).toBeLessThanOrEqual(201); // 200-char budget + ellipsis
    expect(commandPart.startsWith("git checkout ")).toBe(true);
  });

  it("redacts credentials inside the command identity", () => {
    const composed = composeToolFailureDetail(
      "bash",
      undefined,
      "curl -H 'Authorization: Bearer sk-supersecret' https://api.example.com",
    );
    expect(composed).not.toContain("sk-supersecret");
    expect(composed).toContain("[REDACTED]");
  });
});