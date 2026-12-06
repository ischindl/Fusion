import { describe, expect, it, vi } from "vitest";
import { OverseerAdvisorRuntime, type OverseerAdvisorAgent } from "../overseer/overseer-advisor-runtime.js";
import { OVERSEER_SESSION_DELTA_MAX_CHARS } from "../overseer/overseer-session-delta.js";

function createFakeAgent(opts?: {
  failTimes?: number;
  onPrompt?: (input: string) => void;
}): OverseerAdvisorAgent & { prompts: string[]; failRemaining: number } {
  const state = { prompts: [] as string[], failRemaining: opts?.failTimes ?? 0 };
  return {
    prompts: state.prompts,
    get failRemaining() {
      return state.failRemaining;
    },
    async prompt(input: string) {
      if (state.failRemaining > 0) {
        state.failRemaining -= 1;
        throw new Error("synthetic advisor failure");
      }
      state.prompts.push(input);
      opts?.onPrompt?.(input);
    },
    abort: vi.fn(),
    reset: vi.fn(),
  };
}

describe("OverseerAdvisorRuntime", () => {
  it("drains a log snapshot into one advisor prompt", async () => {
    const agent = createFakeAgent();
    const host = {
      enqueueAdvice: vi.fn(),
      beginAdvisorUpdate: vi.fn(),
    };
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host,
      sleep: async () => {},
    });

    runtime.onLogSnapshot([
      { type: "text", text: "Starting work on the executor.", agent: "executor" },
    ]);

    // Allow microtask drain
    await vi.waitFor(() => expect(agent.prompts.length).toBe(1));
    expect(agent.prompts[0]).toContain("Starting work on the executor.");
    expect(host.beginAdvisorUpdate).toHaveBeenCalled();
    expect(runtime.backlog).toBe(0);
  });

  it("seedTo skips replaying earlier history", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });

    const history = [
      { type: "text", text: "old turn one", agent: "executor" },
      { type: "text", text: "old turn two", agent: "executor" },
    ];
    runtime.seedTo(history.length);
    runtime.onLogSnapshot([
      ...history,
      { type: "text", text: "new turn three", agent: "executor" },
    ]);

    await vi.waitFor(() => expect(agent.prompts.length).toBe(1));
    expect(agent.prompts[0]).toContain("new turn three");
    expect(agent.prompts[0]).not.toContain("old turn one");
  });

  it("drops backlog after three consecutive failures and notifies once", async () => {
    const agent = createFakeAgent({ failTimes: 3 });
    const notifyFailure = vi.fn();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn(), notifyFailure },
      retryDelayMs: 0,
      sleep: async () => {},
    });

    runtime.onLogDelta([{ type: "text", text: "will fail thrice", agent: "executor" }]);

    await vi.waitFor(() => expect(notifyFailure).toHaveBeenCalledTimes(1));
    expect(runtime.backlog).toBe(0);
    expect(agent.prompts.length).toBe(0);
  });

  it("notifies again on a second three-failure streak after a drop", async () => {
    // Six failures: first streak notifies, second streak notifies again (failureNotified reset on drop).
    const agent = createFakeAgent({ failTimes: 6 });
    const notifyFailure = vi.fn();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn(), notifyFailure },
      retryDelayMs: 0,
      sleep: async () => {},
    });

    runtime.onLogDelta([{ type: "text", text: "streak one", agent: "executor" }]);
    await vi.waitFor(() => expect(notifyFailure).toHaveBeenCalledTimes(1));

    runtime.onLogDelta([{ type: "text", text: "streak two", agent: "executor" }]);
    await vi.waitFor(() => expect(notifyFailure).toHaveBeenCalledTimes(2));
  });

  it("bounds oversized tool rows through both delta and snapshot entry points", async () => {
    const deltaAgent = createFakeAgent();
    const deltaRuntime = new OverseerAdvisorRuntime({
      agent: deltaAgent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });
    const oversizedTool = { type: "tool", text: "fn_run_verification", detail: "x".repeat(4_096), agent: "executor" };

    deltaRuntime.onLogDelta([oversizedTool]);
    await vi.waitFor(() => expect(deltaAgent.prompts).toHaveLength(1));
    expect(deltaAgent.prompts[0]!.length).toBeLessThanOrEqual(OVERSEER_SESSION_DELTA_MAX_CHARS);
    expect(deltaAgent.prompts[0]).toContain("characters omitted");

    const snapshotAgent = createFakeAgent();
    const snapshotRuntime = new OverseerAdvisorRuntime({
      agent: snapshotAgent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });
    snapshotRuntime.onLogSnapshot([oversizedTool]);
    await vi.waitFor(() => expect(snapshotAgent.prompts).toHaveLength(1));
    expect(snapshotAgent.prompts[0]!.length).toBeLessThanOrEqual(OVERSEER_SESSION_DELTA_MAX_CHARS);
    expect(snapshotAgent.prompts[0]).toContain("characters omitted");
  });

  it("reset invalidates in-flight work via epoch", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });
    runtime.onLogDelta([{ type: "text", text: "before reset", agent: "executor" }]);
    runtime.reset();
    expect(runtime.backlog).toBe(0);
    expect(agent.reset).toHaveBeenCalled();
  });

  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-23:55 (RUFU-215): the advisor's cursor is lane-scoped.
  The advisor's output is the INPUT to FN-7512/FN-7513 steering, retry, and confirmation decisions, so a poll
  row reaching it is not cosmetic noise — it is an agent deciding a card's fate from another session's
  meta-reasoning about the board. Two failures are asserted separately because they had two different shapes:
  the row reaching the prompt at all, and the cursor being ADVANCED past rows the card really wrote. Every
  case below is written against a lane-labelled row and its unattributed twin, so the legacy path stays
  covered by the same test that pins the new one.
  */
  it("excludes a heartbeat row from the prompt while keeping the task-lane row beside it", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });

    runtime.onLogDelta([
      { type: "text", text: "executor wrote the failing test", agent: "executor", lane: "executor" },
      { type: "text", text: "heartbeat polled the board and found nothing", agent: "executor", lane: "heartbeat" },
    ]);

    await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
    expect(agent.prompts[0]).toContain("executor wrote the failing test");
    expect(agent.prompts[0]).not.toContain("heartbeat polled the board");
  });

  it("leaves the cursor where it was for a heartbeat-only batch, so the next real row still renders", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });

    // The live seam sees an idle poll between two polls of the store. Advancing the cursor here is the
    // swallow: the cursor is an index into the STORE's row list, so a poll row counted here makes the next
    // snapshot slice START past the card's own row — `real planner output` never reaches the advisor at all.
    runtime.onLogDelta([{ type: "text", text: "heartbeat tick", agent: "executor", lane: "heartbeat" }]);
    runtime.onLogSnapshot([
      { type: "text", text: "real planner output", agent: "executor", lane: "executor" },
      { type: "text", text: "heartbeat tick", agent: "executor", lane: "heartbeat" },
    ]);

    await vi.waitFor(() => expect(agent.prompts.length).toBeGreaterThanOrEqual(1));
    // The card's own row is what the advisor must have seen — in SOME prompt, and never instead of it.
    expect(agent.prompts.join("\n")).toContain("real planner output");
    expect(agent.prompts.join("\n")).not.toContain("heartbeat tick");
  });

  it("never lets a heartbeat row displace the card's own output in a poll snapshot", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });

    runtime.onLogSnapshot([
      { type: "text", text: "card work that matters", agent: "executor", lane: "executor" },
      { type: "text", text: "heartbeat replaced the session output", agent: "executor", lane: "heartbeat" },
    ]);

    await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
    expect(agent.prompts[0]).not.toContain("heartbeat replaced the session output");
    // A prompt built ONLY from refused rows renders nothing at all, and the advisor is not consulted.
    expect(agent.prompts[0]).toContain("card work that matters");
  });

  it("refuses a heartbeat-only snapshot entirely: no prompt, no backlog, no failure notice", async () => {
    const agent = createFakeAgent();
    const notifyFailure = vi.fn();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn(), notifyFailure },
      sleep: async () => {},
    });

    runtime.onLogDelta([{ type: "text", text: "just a poll", agent: "executor", lane: "heartbeat" }]);
    runtime.onLogSnapshot([{ type: "text", text: "just a poll again", agent: "executor", lane: "heartbeat" }]);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(agent.prompts).toHaveLength(0);
    expect(runtime.backlog).toBe(0);
    expect(notifyFailure).not.toHaveBeenCalled();
  });

  it("keeps feeding the advisor from unattributed rows, so a legacy transcript loses no coverage", async () => {
    const agent = createFakeAgent();
    const runtime = new OverseerAdvisorRuntime({
      agent,
      host: { enqueueAdvice: vi.fn() },
      sleep: async () => {},
    });

    runtime.onLogSnapshot([
      { type: "text", text: "row written before lanes existed", agent: "executor" },
    ]);

    await vi.waitFor(() => expect(agent.prompts).toHaveLength(1));
    expect(agent.prompts[0]).toContain("row written before lanes existed");
  });
});
