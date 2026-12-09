import { describe, expect, it } from "vitest";
import { validateMessageMetadata } from "../types.js";

/*
FNXC:MailboxWakeDisposition 2026-12-08-11:17:
RUFU-785: the durable wake disposition is the convergence proof of the mailbox wake reconcile
pass, so a malformed stamp must be rejected loudly at the metadata boundary instead of silently
re-deciding forever. `decisionInput` is the authoritative re-validation key; the two terminal
outcomes are the only accepted values; `mode`/`state` are optional diagnostics.
*/
describe("validateMessageMetadata wakeDisposition", () => {
  it("accepts absent metadata, absent disposition, and both valid terminal stamps", () => {
    expect(() => validateMessageMetadata(undefined)).not.toThrow();
    expect(() => validateMessageMetadata({ subject: "standup" })).not.toThrow();
    expect(() => validateMessageMetadata({
      wakeDisposition: {
        outcome: "deferred-on-heartbeat",
        agentId: "agent-1",
        decisionInput: "on-heartbeat",
        mode: "on-heartbeat",
        at: "2026-12-08T10:00:00.000Z",
      },
    })).not.toThrow();
    expect(() => validateMessageMetadata({
      wakeDisposition: {
        outcome: "deferred-ineligible-state",
        agentId: "agent-1",
        decisionInput: "immediate|ineligible",
        state: "paused",
        at: "2026-12-08T10:00:00.000Z",
      },
    })).not.toThrow();
    // Diagnostics are optional; a bare stamp with only the required keys is valid.
    expect(() => validateMessageMetadata({
      wakeDisposition: {
        outcome: "deferred-on-heartbeat",
        agentId: "agent-1",
        decisionInput: "unset",
        at: "2026-12-08T10:00:00.000Z",
      },
    })).not.toThrow();
  });

  it.each([
    [{ wakeDisposition: "deferred" }, "metadata.wakeDisposition must be an object"],
    [{ wakeDisposition: null }, "metadata.wakeDisposition must be an object"],
    [{ wakeDisposition: [] }, "metadata.wakeDisposition must be an object"],
    [{ wakeDisposition: 42 }, "metadata.wakeDisposition must be an object"],
    [
      { wakeDisposition: { agentId: "agent-1", decisionInput: "on-heartbeat", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.outcome must be deferred-on-heartbeat or deferred-ineligible-state",
    ],
    [
      { wakeDisposition: { outcome: "scheduled", agentId: "agent-1", decisionInput: "on-heartbeat", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.outcome must be deferred-on-heartbeat or deferred-ineligible-state",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", decisionInput: "on-heartbeat", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.agentId must be a non-empty string",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "  ", decisionInput: "on-heartbeat", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.agentId must be a non-empty string",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "agent-1", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.decisionInput must be a non-empty string",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "agent-1", decisionInput: "", at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.decisionInput must be a non-empty string",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "agent-1", decisionInput: "on-heartbeat" } },
      "metadata.wakeDisposition.at must be an ISO timestamp",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "agent-1", decisionInput: "on-heartbeat", at: "not-a-date" } },
      "metadata.wakeDisposition.at must be an ISO timestamp",
    ],
    [
      { wakeDisposition: { outcome: "deferred-on-heartbeat", agentId: "agent-1", decisionInput: "on-heartbeat", mode: 7, at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.mode must be a string",
    ],
    [
      { wakeDisposition: { outcome: "deferred-ineligible-state", agentId: "agent-1", decisionInput: "immediate|ineligible", state: 7, at: "2026-12-08T10:00:00.000Z" } },
      "metadata.wakeDisposition.state must be a string",
    ],
  ])("rejects a malformed wake disposition %#", (metadata, message) => {
    expect(() => validateMessageMetadata(metadata as never)).toThrow(message);
  });
});