/*
FNXC:OutsideWorkflowClosure 2026-11-30-13:32 (RUFU-1144):
RUFU-1144 landed the closure in the store, the CLI verb, the policy category, and the gating classification,
but the pi-extension tool was never registered, so no agent lane could carry a closure at all — every other
surface existed as if the door were there while the door itself was not. These are the narrow seams of that
missing surface, deliberately store-free: the identity refusal runs BEFORE any store access, so this file
proves the ordering by running against a cwd no TaskStore can boot from — if the guard ever moves behind
`getStore`, this test fails on a store-boot error instead of on the refusal sentence.

The authority itself (durable human reference, resolved agent policy, measured checkout legs) is pinned in
`packages/core/src/__tests__/closure-no-fabricated-evidence.test.ts` and is NOT re-proved here: the tool is a
carrier, never the authority.
*/
import { afterEach, describe, expect, it } from "vitest";
import {
  registerFusionSessionIdentity,
  __clearFusionSessionIdentityRegistryForTests,
} from "@fusion/core";
import { createMockApi, registerExtension, requireTool } from "./pg-extension-harness.js";

describe("fn_task_close_external extension surface", () => {
  afterEach(() => {
    __clearFusionSessionIdentityRegistryForTests();
  });

  it("registers the closure tool with a reason + optional comment-id shape and no approval-id parameter", () => {
    const api = createMockApi();
    registerExtension(api);
    const tool = requireTool(api, "fn_task_close_external");

    /*
    The mock API's RegisteredTool type carries name + execute only; the object actually stored is the real
    registration, so the parameter schema is read through a widening cast rather than by widening the shared
    harness type for one test.
    */
    const schema = JSON.stringify((tool as unknown as { parameters?: unknown }).parameters ?? "");
    expect(schema).toContain("operatorCommentId");
    expect(schema).toContain("reason");
    /*
    FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
    The content-probe tier of the delivery ladder is a named parameter on this surface — a probe nobody
    named proves nothing, so the schema must make the naming possible and visible.
    */
    expect(schema).toContain("deliveryProbe");
    // The redeemed approval id is provable only by the gate that consumed it, so it stays unrepresentable in params.
    expect(schema).not.toContain("approvalRequestId");
  });

  /*
  FNXC:CommentOrigin 2026-12-20-17:50 (RUFU-1269):
  The closure's human-authorization door must stay un-mintable from the agent tool surface: the tool
  schema carries the comment ID and never an origin/authority field (the gate resolves the origin off
  the stored row), and no registered agent tool writes a comment row at all — agents reach comments
  only through the CLI shell, which stamps its own origin. This is a code-construct guard on the
  registry, not a comment assertion.
  */
  it("carries no origin or authority field in its parameters", () => {
    const api = createMockApi();
    registerExtension(api);
    const tool = requireTool(api, "fn_task_close_external");

    /*
    Read the property NAMES, not substrings of the serialized schema: the descriptions carry prose
    (e.g. "carries the same authority") that a raw substring check would match by accident.
    */
    const parameters = (tool as unknown as { parameters?: { properties?: Record<string, unknown> } }).parameters;
    const propertyNames = Object.keys(parameters?.properties ?? {});
    expect(propertyNames).toContain("id");
    expect(propertyNames).toContain("reason");
    expect(propertyNames).toContain("operatorCommentId");
    expect(propertyNames).not.toContain("origin");
    expect(propertyNames.some((name) => /author|authority/i.test(name))).toBe(false);
  });

  it("registers no agent tool that writes a comment row", () => {
    const api = createMockApi();
    registerExtension(api);

    const commentWriters = [...api.tools.keys()].filter((name) => /comment|steer/i.test(name));
    expect(commentWriters).toEqual([]);
  });

  it("refuses an ambiguous principal before any store access, quoting the store's own refusal clause", async () => {
    // A cwd no TaskStore can boot from: reaching the store would change the outcome, which IS the assertion.
    const cwd = "/tmp";
    const api = createMockApi();
    registerExtension(api);
    const tool = requireTool(api, "fn_task_close_external");

    const disposeA = registerFusionSessionIdentity(cwd, { agentId: "agent-one" });
    const disposeB = registerFusionSessionIdentity(cwd, { agentId: "agent-two" });

    const refused = await tool.execute("call-1", { id: "RUFU-1144", reason: "branch tip already in main" }, undefined, undefined, { cwd });
    disposeA();
    disposeB();

    expect(refused.isError).toBe(true);
    expect(refused.details?.deniedFor).toBe("agent-principal-ambiguous");
    expect(refused.content[0]?.text).toContain("may close a card as delivered outside the workflow");
  });
});
