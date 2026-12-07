/*
FNXC:AgentCharter 2026-12-05-18:40 (RUFU-353) — THE SWEEP THE OPERATOR ASKED FOR.

Reported defect: implementation-class cards created from agent heartbeats arrived already owned by an
audit-only lane (Audit Executor: roles `[executor]`, no `assignmentPolicy`, charter written only in its
instructions text). Four sightings in six days (RUFU-277, RUFU-350, RUFU-351, RUFU-352), each rescued by
hand; the wake-burn cost of an audit-lane binding was separately proven on RUFU-281. Root cause: every
automatic owner-selection path asked `isAgentAutoAssignable`, which read `assignmentPolicy` alone, so a
lane with no policy resolved to the default `"auto"` and was an ordinary implementer candidate. Prose is
not machine-readable, so nothing could honour the charter.

This file is the regression gate for the fix, and it is deliberately a SWEEP rather than a unit test of
one predicate: the defect was not that a single check was missing, it was that several automatic paths each
trusted the one field that could not express the charter. Fixing one and missing another reproduces the
bug exactly, so every automatic entry point available from `@fusion/core` is enumerated here against an
Audit-Executor-shaped agent, each paired with the control that ordinary routing must keep working —
because an over-broad gate that also refuses explicit human routing is a different defect (see the
`Out of Scope` list in the task: refusing a human route is forbidden).

Two substitutions, recorded because the task spec named files that cannot host these assertions:
  - The workflow ROLE-POOL path lives in `@fusion/engine`, which `@fusion/core` must not import
    (see the `@fusion/*` static-import rule in AGENTS.md). Its assertions are in
    `packages/engine/src/__tests__/workflow-agent-routing.test.ts`, the only test that drives
    `routeWorkflowPrincipal` — the spec named `stranded-continuation-owner-routing.test.ts`, which only
    uses `workflow-role-pool-exhausted:executor` as an opaque string fixture and never calls the router.
  - `auto-claim-resolved-columns.test.ts` / `auto-claim-snapshot.test.ts` assert TASK runnability
    (columns, dependencies); `resolveFreshAutoClaimCandidates` takes no agent argument at all, so agent
    eligibility cannot be asserted there. The heartbeat's real gate is
    `canAgentTakeImplementationTask(agent, candidate, …)` at `agent-heartbeat.ts:5093`, called verbatim
    below, so the invariant is proven at the predicate that actually decides.

Run against unpatched behaviour the first three automatic assertions are RED: with the charter exclusion
removed from `isAgentAutoAssignable`, the audit lane is pool-selected as `executor-pool` and every
automatic verdict reads `allowed`.
*/
import { describe, expect, it } from "vitest";
import type { Agent, Task } from "../types.js";

import {
  canAgentReceiveImplementationTasks,
  canAgentTakeImplementationTask,
  canAgentTakeImplementationTaskForBacklogPickup,
  canAgentTakeImplementationTaskForExplicitRouting,
  evaluateImplementationTaskBind,
  formatRoleMismatchReason,
  isAgentAuditOnly,
  isAgentAutoAssignable,
} from "../agents/agent-role-policy.js";
import { resolveTaskIntakeOwner } from "../tasks/task-intake-owner-resolver.js";
// The engine-core merge-gate project resolves @fusion/core through the gate barrel, so the predicate an
// engine lane consumes must be the same binding from both barrels. Asserted here as well as in
// agent-role-policy.test.ts because THIS file is the defect's regression gate.
import { isAgentAuditOnly as isAgentAuditOnlyFromBarrel } from "../index.js";
import { isAgentAuditOnly as isAgentAuditOnlyFromGate } from "../index.gate.js";

const IMPLEMENTATION_COLUMN = "todo";
const todoTask = { id: "RUFU-353", column: IMPLEMENTATION_COLUMN } as Task;

/** The shape Audit Executor actually had: an executor role tag, no assignmentPolicy, prose-only charter. */
function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    name: id,
    roles: ["executor"],
    role: "executor",
    state: "idle",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    metadata: {},
    ...overrides,
  } as Agent;
}

const auditLane = () => agent("audit-executor", { runtimeConfig: { auditOnly: true } });
const ordinaryExecutor = () => agent("engineer-executor");

/** A heartbeat-shaped create: no explicit assignee, so the automatic pool decides the owner. */
function heartbeatCreate(agents: Agent[]) {
  return resolveTaskIntakeOwner({ workflow: "no-workflow-context", agents });
}

describe("RUFU-353 audit-only charter: never the automatic implementation owner", () => {
  it("marks the charter only for a strict boolean true", () => {
    const truthTable: Array<[unknown, boolean]> = [
      [undefined, false],
      [true, true],
      [false, false],
      ["true", false], // a truthy-string read would silently retire a working implementer
      ["", false],
      [1, false],
      [null, false],
      [{}, false],
    ];
    for (const [value, expected] of truthTable) {
      const runtimeConfig = value === undefined ? undefined : { auditOnly: value };
      expect(isAgentAuditOnly(agent("lane", { runtimeConfig: runtimeConfig as Agent["runtimeConfig"] })))
        .toBe(expected);
    }
    // Every agent that exists today carries no charter key, so the fix changes nobody's behaviour.
    expect(isAgentAuditOnly(ordinaryExecutor())).toBe(false);
  });

  it("exports the same predicate from both core barrels", () => {
    expect(isAgentAuditOnlyFromBarrel).toBe(isAgentAuditOnly);
    expect(isAgentAuditOnlyFromGate).toBe(isAgentAuditOnly);
  });

  it("refuses the charter lane at EVERY automatic owner-selection entry point", () => {
    const lane = auditLane();
    const auto = ordinaryExecutor();

    // (1) Creation-time intake pool selection — the writer that bound all four sighting cards. A card
    // created without an explicit assignee must not name the audit lane its owner.
    expect(heartbeatCreate([lane]).status).not.toBe("selected");
    expect(heartbeatCreate([lane])).toEqual({ status: "unowned", reason: "no-eligible-executor" });
    // CONTROL: with an ordinary executor present, that one wins — ordinary routing is byte-identical.
    expect(heartbeatCreate([auto, lane])).toEqual({ status: "selected", agentId: auto.id, source: "executor-pool" });

    // (2) The automatic-assignment bar itself, which intake, auto-claim, and rehome-candidate all read.
    expect(isAgentAutoAssignable(lane)).toBe(false);
    // CONTROL
    expect(isAgentAutoAssignable(auto)).toBe(true);

    // (3) Backlog auto-pickup / heartbeat auto-claim eligibility.
    expect(canAgentTakeImplementationTaskForBacklogPickup(lane, todoTask)).toBe(false);
    // The exact call the heartbeat claim gate makes (agent-heartbeat.ts:5093), options and all.
    expect(canAgentTakeImplementationTask(lane, todoTask, { allowEngineer: false })).toBe(false);
    // CONTROL
    expect(canAgentTakeImplementationTaskForBacklogPickup(auto, todoTask)).toBe(true);
    expect(canAgentTakeImplementationTask(auto, todoTask, { allowEngineer: false })).toBe(true);

    // (4) The bind verdict an automatic (non-explicit) route computes — the rehome-candidate bar.
    expect(evaluateImplementationTaskBind(lane, todoTask, {}).allowed).toBe(false);
    // CONTROL
    expect(evaluateImplementationTaskBind(auto, todoTask, {}).allowed).toBe(true);
  });

  it("names the charter in the refusal sentence without disturbing any existing wording", () => {
    const reason = formatRoleMismatchReason(auditLane(), todoTask);
    expect(reason).toContain("auditOnly");
    // The sentence must tell the operator the human door is still open, or it reads as a hard floor.
    expect(reason.toLowerCase()).toMatch(/assign|delegat/);

    // Byte-identical control: the two policy branches this formatter already had are untouched by the
    // charter branch, which is appended AFTER them. Asserted by exact equality, not `toContain`, because
    // `tasks/lane-capability-decline.ts` composes its decline from these sentences verbatim and must stay
    // green unmodified — a drifted word there is a drifted operator-facing refusal.
    expect(formatRoleMismatchReason(agent("none-lane", { runtimeConfig: { assignmentPolicy: "none" } }), todoTask))
      .toBe('Agent none-lane has assignmentPolicy "none"; implementation task RUFU-353 cannot be routed to it by any path (no override supported).');
    expect(formatRoleMismatchReason(agent("explicit-lane", { runtimeConfig: { assignmentPolicy: "explicit-only" } }), todoTask))
      .toBe('Agent explicit-lane has assignmentPolicy "explicit-only"; implementation task RUFU-353 cannot be routed to it automatically — explicit routing only.');
    // A charter lane with no policy earns the NEW sentence, and the role sentence is untouched too.
    expect(formatRoleMismatchReason(auditLane(), todoTask))
      .toBe("Agent audit-executor has runtimeConfig.auditOnly (advise/audit only); implementation task RUFU-353 cannot be auto-assigned to it — explicit routing only.");
    expect(formatRoleMismatchReason(agent("reviewer-lane", { roles: ["reviewer"], role: "reviewer" }), todoTask))
      .toContain('requires an "executor"-role agent by default');
  });

  it("keeps every explicit human route open — the charter is not a hard floor", () => {
    const lane = auditLane();

    // Explicit routing is the operator's door: the charter must never shut it.
    expect(canAgentTakeImplementationTaskForExplicitRouting(lane, todoTask)).toBe(true);
    expect(evaluateImplementationTaskBind(lane, todoTask, { explicitRouting: true }).allowed).toBe(true);
    expect(canAgentReceiveImplementationTasks(lane)).toBe(true);

    // An explicitly named audit lane still becomes the owner at creation, from the explicit branch.
    expect(
      resolveTaskIntakeOwner({
        workflow: "no-workflow-context",
        explicitAssigneeId: lane.id,
        agents: [lane],
      }),
    ).toEqual({ status: "selected", agentId: lane.id, source: "explicit" });

    // Policy "none" remains the ONLY floor that also refuses explicit routing, and it wins over the
    // charter with its own wording (orthogonality, not precedence-by-accident).
    const charterPlusNone = agent("audit-plus-none", { runtimeConfig: { auditOnly: true, assignmentPolicy: "none" } });
    expect(canAgentReceiveImplementationTasks(charterPlusNone)).toBe(false);
    expect(evaluateImplementationTaskBind(charterPlusNone, todoTask, { explicitRouting: true }).allowed).toBe(false);
    // The policy floor speaks, not the charter: its sentence is the pre-existing one, word for word.
    expect(formatRoleMismatchReason(charterPlusNone, todoTask))
      .toBe('Agent audit-plus-none has assignmentPolicy "none"; implementation task RUFU-353 cannot be routed to it by any path (no override supported).');
  });

  it("treats the charter as orthogonal to assignmentPolicy, not a fourth policy value", () => {
    const charterExplicitOnly = agent("audit-explicit-only", {
      runtimeConfig: { auditOnly: true, assignmentPolicy: "explicit-only" },
    });
    // Automatic: refused by both axes. Explicit: still allowed — that is `explicit-only`'s contract.
    expect(isAgentAutoAssignable(charterExplicitOnly)).toBe(false);
    expect(canAgentTakeImplementationTaskForExplicitRouting(charterExplicitOnly, todoTask)).toBe(true);
    // The charter alone must not have changed what `explicit-only` means on its own.
    const plainExplicitOnly = agent("plain-explicit-only", { runtimeConfig: { assignmentPolicy: "explicit-only" } });
    expect(canAgentTakeImplementationTaskForExplicitRouting(plainExplicitOnly, todoTask)).toBe(true);
    expect(isAgentAutoAssignable(plainExplicitOnly)).toBe(false);
  });

  it("does not gate non-implementation columns for a charter lane", () => {
    // Same rule the assignment policy already followed: the charter speaks about implementation work only.
    const lane = auditLane();
    expect(evaluateImplementationTaskBind(lane, { id: "T", column: "done" } as Task, {}).allowed).toBe(true);
    expect(canAgentTakeImplementationTaskForBacklogPickup(lane, { column: "done" })).toBe(true);
  });
});
