/**
 * FNXC:ReviewInputTypeSafety 2026-11-29-04:52 (RUFU-771) — symptom acceptance for the reported crash.
 *
 * Original symptom: a card died in review dispatch with
 * `TypeError: Cannot read properties of undefined (reading 'trim')`, with NO named cause anywhere, and the
 * persisted step row carried no `reviewInputFingerprint` (rtm3: 10 of 10 crashed rows lacked it, 0 of 117
 * completed rows did). One `null`/`undefined` element inside the persisted `readonlyMcpServers` array
 * reached an unguarded element `.trim()` in `execute-workflow-step.ts`, and because that line sat BEFORE
 * the reviewer session was created and BEFORE the fingerprint was computed, nothing downstream could say
 * what had happened.
 *
 * So this file asserts the exact discriminator rather than a green suite: through the real dispatch seam,
 * the hostile fixture must (a) not throw, (b) refuse, (c) carry the named failure value, (d) carry NO
 * review-input fingerprint, (e) name the field and the refused count in text an operator can act on, and
 * (f) never create a reviewer session. (g) plus the coding-mode case are the no-shrink / no-drift controls:
 * a valid allowlist stays byte-identical and a step that consumes no read-only MCP policy is untouched.
 *
 * A swallowed throw would satisfy (a) and (b) while minting an approval over empty review input, which is
 * why (c)-(f) are asserted as well.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import {
  READONLY_MCP_SERVERS_FIELD,
  WORKFLOW_METADATA_INVALID_PREFIX,
  workflowMetadataInvalidValue,
} from "../executor/json-string-list.js";
import { createMockStore, mockedCreateFnAgent, resetExecutorMocks } from "./executor-test-helpers.js";

const SPEC_TEXT = "# Approved plan\n\nReview the scoped implementation.\n";

function task(overrides: Record<string, unknown> = {}) {
  return {
    id: "RUFU-771-REPRO",
    title: "Malformed review metadata",
    description: "A persisted readonlyMcpServers element that is not a string",
    column: "in-review",
    worktree: "/tmp/rufu-771-repro",
    branch: "fusion/rufu-771",
    baseCommitSha: "base-commit",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  } as any;
}

/** The step shape the reported card carried: a read-only prompt review step declaring MCP servers. */
function reviewStep(readonlyMcpServers: unknown, overrides: Record<string, unknown> = {}) {
  return {
    id: "code-review",
    name: "Code Review",
    description: "",
    mode: "prompt",
    phase: "pre-merge",
    gateMode: "gate",
    prompt: "Review the implementation.",
    toolMode: "readonly",
    readonlyMcpServers,
    enabled: true,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  } as any;
}

type CapturedSession = {
  tools?: "coding" | "readonly";
  allowMcpToolsInReadonly?: boolean;
  readonlyMcpServerAllowlist?: string[];
};

/** Runs the real dispatch seam with a stubbed reviewer, returning both the outcome and the session opts. */
async function dispatch(step: any, subject = task()) {
  const captured: CapturedSession[] = [];
  mockedCreateFnAgent.mockImplementation(async (options: CapturedSession) => {
    // Project the three policy fields instead of holding the whole options bag: an assertion on an
    // ABSENT key has to be made against an object that also lacks it, or "unset" and "set to a value"
    // become indistinguishable in the diff.
    captured.push({
      tools: options.tools,
      allowMcpToolsInReadonly: options.allowMcpToolsInReadonly,
      readonlyMcpServerAllowlist: options.readonlyMcpServerAllowlist,
    });
    return {
      session: {
        state: {},
        subscribe: vi.fn(() => () => {}),
        prompt: vi.fn(async () => undefined),
        dispose: vi.fn(),
      },
    };
  });
  const store = createMockStore();
  store.getTask.mockImplementation(async () => subject);
  const executor = new TaskExecutor(store as any, "/tmp/test");
  vi.spyOn(executor as any, "readTaskArtifact").mockResolvedValue(SPEC_TEXT);
  const outcome = await (executor as any).executeWorkflowStep(
    subject,
    step,
    subject.worktree,
    {},
    undefined,
    // Supplies the content-proof fingerprint so the control case reaches session creation without a real
    // checkout. The hostile case never gets this far, which is the point.
    { reviewInputFingerprint: "fixture-review-fingerprint" },
  );
  return { outcome, captured, store };
}

describe("RUFU-771 symptom: a non-string readonlyMcpServers element", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  it("refuses with a named value instead of throwing an unattributable TypeError", async () => {
    // (a) no throw: a `TypeError` here rejects the awaited call and fails this test outright.
    const { outcome, captured } = await dispatch(reviewStep(["filesystem", undefined]));

    // (b) the step refuses rather than passing or approving.
    expect(outcome.success).toBe(false);
    expect(outcome.verdict).toBeUndefined();
    // (c) the failure value names the class AND the malformed field, so routing and the Workflow tab can
    // both read it without parsing prose.
    expect(outcome.failureValue).toBe(workflowMetadataInvalidValue(READONLY_MCP_SERVERS_FIELD, 1));
    expect(outcome.failureValue?.startsWith(`${WORKFLOW_METADATA_INVALID_PREFIX}${READONLY_MCP_SERVERS_FIELD}`)).toBe(true);
    // (d) the symptom's discriminator: a refusal over unmeasured input never carries a fingerprint.
    expect(outcome).not.toHaveProperty("reviewInputFingerprint");
    // (e) the operator-facing text names the field and how many entries are unusable.
    const text = `${outcome.error ?? ""}\n${outcome.output ?? ""}\n${outcome.notes ?? ""}`;
    expect(text).toContain(READONLY_MCP_SERVERS_FIELD);
    expect(text).toContain("1");
    // (f) no reviewer session exists, so no verdict can be produced over a list that lost entries.
    expect(captured).toHaveLength(0);
  });

  it("records the refusal on the card so the History names the field and the count", async () => {
    const { store } = await dispatch(reviewStep(["filesystem", undefined, null]));

    const logged = store.logEntry.mock.calls.map((call: any[]) => String(call[1])).join("\n");
    expect(logged).toContain(READONLY_MCP_SERVERS_FIELD);
    expect(logged).toContain("2");
  });

  it("keeps a well-formed allowlist byte-identical instead of shrinking it", async () => {
    const { outcome, captured } = await dispatch(reviewStep([" filesystem ", "git"]));

    expect(outcome.failureValue).toBeUndefined();
    expect(captured.at(-1)).toMatchObject({
      tools: "readonly",
      allowMcpToolsInReadonly: true,
      readonlyMcpServerAllowlist: ["filesystem", "git"],
    });
  });

  it("leaves a coding-mode step with the same malformed metadata untouched", async () => {
    const { outcome, captured } = await dispatch(reviewStep([undefined], { toolMode: "coding" }));

    expect(outcome.failureValue).toBeUndefined();
    expect(captured.length).toBeGreaterThan(0);
    expect(captured.at(-1)?.readonlyMcpServerAllowlist).toBeUndefined();
  });

  it("leaves an absent or blank declaration refused by the existing policy, not by this guard", async () => {
    for (const declaration of [undefined, [], ["  "]]) {
      const { outcome, captured } = await dispatch(reviewStep(declaration));
      expect(outcome.failureValue).toBeUndefined();
      expect(captured.at(-1)).toMatchObject({
        tools: "readonly",
        allowMcpToolsInReadonly: undefined,
        readonlyMcpServerAllowlist: undefined,
      });
    }
  });
});
