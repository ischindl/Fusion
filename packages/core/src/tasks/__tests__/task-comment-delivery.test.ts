import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Agent, MessageCreateInput } from "../../types.js";
import {
  deliverTaskComment,
  isPlanningRoleAgent,
  renderTaskCommentMessage,
  resolveTaskCommentRecipient,
} from "../task-comment-delivery.js";
import { commentPlanningColumnIds } from "../task-comment-delivery-host.js";
import type { WorkflowIr, WorkflowIrColumn } from "../../workflows/workflow-ir-types.js";

/*
FNXC:CommentDelivery 2026-09-27-17:48 (RUFU-259):
These tests are the acceptance contract for the delivery seam: one comment resolves to exactly one
recipient, the body becomes durable in that recipient's inbox, and a comment that cannot be routed is
reported instead of vanishing. RUFU-251 is the motivating failure — the operator's steering text was
written to a row and nobody was ever given it.
*/

function agent(id: string, roles: Agent["roles"], name = id): Agent {
  return {
    id,
    name,
    roles,
    role: roles[0],
    state: "idle",
    createdAt: "2026-09-27T00:00:00.000Z",
    updatedAt: "2026-09-27T00:00:00.000Z",
    metadata: {},
  } as Agent;
}

const planner = agent("agent-planner", ["triage"], "Workflow Planner");
const executor = agent("agent-exec", ["executor"], "Workflow Executor");
const secondExecutor = agent("agent-exec-2", ["executor"], "Audit Executor");
const reviewer = agent("agent-review", ["reviewer"], "Code Reviewer");

function fakeSink(inserted = true) {
  const sends: Array<{ input: MessageCreateInput; key: string }> = [];
  const sink = {
    async sendMessageOnce(input: MessageCreateInput, key: string) {
      sends.push({ input, key });
      return { message: { id: `msg-${sends.length}` }, inserted };
    },
  };
  return { sink, sends };
}

function fakeAudit() {
  const events: Array<Record<string, unknown>> = [];
  return {
    host: { recordRunAuditEvent: (input: Record<string, unknown>) => { events.push(input); } },
    events,
  };
}

function fakeLog() {
  const entries: Array<{ id: string; action: string; dedupeKey: string }> = [];
  return {
    sink: {
      async logEntryOnce(id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) {
        entries.push({ id, action: input.action, dedupeKey: input.dedupeKey });
        return true;
      },
    },
    entries,
  };
}

describe("resolveTaskCommentRecipient", () => {
  it("prefers the card's own assignee over any binding or lane pool", () => {
    const r = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      columnBinding: { agentId: planner.id, mode: "override" },
      pool: [planner, executor],
    });
    expect(r).toMatchObject({ agentId: executor.id, via: "assignee" });
  });

  it("uses the binding on the card's own column before any pool", () => {
    const r = resolveTaskCommentRecipient({
      columnBinding: { agentId: executor.id, mode: "override" },
      pool: [planner, executor, secondExecutor],
    });
    // An ambiguous executor pool must not veto a binding that names the exact agent.
    expect(r).toMatchObject({ agentId: executor.id, via: "column-binding", skippedRungs: [] });
  });

  it("falls to the workflow's bound planner when the card's own column carries no binding", () => {
    const r = resolveTaskCommentRecipient({
      workflowBinding: { agentId: planner.id, mode: "override" },
      pool: [planner, executor, secondExecutor],
      lane: "work",
    });
    expect(r).toMatchObject({ agentId: planner.id, via: "workflow-binding", skippedRungs: [] });
  });

  it("lets a defer binding fall through when the card carries its own model selection", () => {
    const r = resolveTaskCommentRecipient({
      columnBinding: { agentId: planner.id, mode: "defer" },
      taskOwnAgentSetting: true,
      pool: [planner],
      lane: "planning",
    });
    // The deferral must not erase the lane rung: the unique planner still receives the comment.
    expect(r).toMatchObject({ agentId: planner.id, via: "triage-pool", skippedRungs: ["binding-deferred"] });
  });

  it("routes a planning card to the unique triage agent, not to an executor", () => {
    const r = resolveTaskCommentRecipient({ pool: [planner, executor], lane: "planning" });
    expect(r).toMatchObject({ agentId: planner.id, via: "triage-pool" });
  });

  it("rescues the observed RUFU-251 shape: an un-assigned work card with two executors", () => {
    // RUFU-251 measured exactly this board: un-assigned card, several executors, one planner. The old
    // seam woke nobody at all; the ladder must still hand the body to the unique planner.
    const r = resolveTaskCommentRecipient({ pool: [planner, executor, secondExecutor], lane: "work" });
    expect(r).toMatchObject({
      agentId: planner.id,
      via: "triage-pool",
      skippedRungs: ["pool-ambiguous"],
    });
    expect(r.unroutedReason).toBeUndefined();
  });

  it("refuses to fan out when the deciding pool holds more than one agent and nothing rescues it", () => {
    const r = resolveTaskCommentRecipient({ pool: [executor, secondExecutor], lane: "work" });
    expect(r.agentId).toBeUndefined();
    expect(r).toMatchObject({ via: "none", unroutedReason: "pool-ambiguous", poolSize: 2 });
  });

  it("reports an empty ladder distinctly from an ambiguous one", () => {
    const r = resolveTaskCommentRecipient({ pool: [reviewer], lane: "work" });
    expect(r).toMatchObject({ via: "none", unroutedReason: "pool-empty", poolSize: 0 });
  });

  it("records a dangling assignee and keeps walking the ladder", () => {
    const r = resolveTaskCommentRecipient({
      assignedAgentId: "agent-deleted",
      columnBinding: { agentId: "agent-unbound" },
      pool: [executor],
    });
    expect(r).toMatchObject({
      agentId: executor.id,
      via: "executor-pool",
      skippedRungs: ["dangling-assignee", "binding-not-found"],
    });
  });

  it("never routes to an ephemeral task-worker even when it is the only executor", () => {
    const worker = { ...agent("agent-worker", ["executor"], "executor-transient"), reportsTo: null } as Agent;
    const r = resolveTaskCommentRecipient({ pool: [worker] });
    expect(r).toMatchObject({ via: "none", unroutedReason: "pool-empty", poolSize: 0 });
  });
});

describe("resolveTaskCommentRecipient — spec-change route (RUFU-816)", () => {
  /*
  FNXC:CommentDelivery 2026-12-16-12:43 (RUFU-816):
  These are the AC1/AC3 acceptance shapes for the spec-change route. The motivating failure: an operator
  comment asking for the PLAN to change on a card in the ready lane with an executor assignee resolved to
  `via: "assignee"` and reached the one recipient forbidden from editing an approved plan. The route must
  be readable from `via` + `skippedRungs` — never from comment prose — and a plain note must keep the
  byte-identical ladder it always had.
  */
  it("routes a spec-change request past an executor assignee and executor column binding to the planning column binding", () => {
    const r = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      columnBinding: { agentId: executor.id, mode: "override" },
      workflowBinding: { agentId: planner.id, mode: "override" },
      intent: "spec-change",
      lane: "planning",
      pool: [planner, executor, secondExecutor],
    });
    expect(r).toMatchObject({
      agentId: planner.id,
      via: "workflow-binding",
      skippedRungs: ["assignee-not-planning-owner", "column-binding-not-planning-owner"],
    });
    expect(r.via).not.toBe("assignee");
  });

  it("falls to the triage pool when no planning-lane binding exists", () => {
    const r = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      columnBinding: { agentId: executor.id, mode: "override" },
      intent: "spec-change",
      lane: "planning",
      pool: [planner, executor, secondExecutor],
    });
    expect(r).toMatchObject({
      agentId: planner.id,
      via: "triage-pool",
      skippedRungs: ["assignee-not-planning-owner", "column-binding-not-planning-owner"],
    });
    expect(r.via).not.toBe("assignee");
  });

  it("AC3 guard: a plain note (and an omitted intent) still delivers the identical shape to the executor assignee", () => {
    // The discriminating predicate: SAME card, SAME bindings — only the intent differs. This is the
    // host-design-intent regression: a note about in-flight work must NOT be rerouted to a planner.
    const shape = {
      assignedAgentId: executor.id,
      columnBinding: { agentId: executor.id, mode: "override" },
      workflowBinding: { agentId: planner.id, mode: "override" },
      lane: "planning" as const,
      pool: [planner, executor, secondExecutor],
    };
    expect(resolveTaskCommentRecipient({ ...shape, intent: "note" })).toMatchObject({
      agentId: executor.id,
      via: "assignee",
      skippedRungs: [],
    });
    expect(resolveTaskCommentRecipient({ ...shape })).toMatchObject({
      agentId: executor.id,
      via: "assignee",
      skippedRungs: [],
    });
  });

  it("keeps a planner assignee on the assignee rung even under spec-change", () => {
    const r = resolveTaskCommentRecipient({
      assignedAgentId: planner.id,
      columnBinding: { agentId: executor.id, mode: "override" },
      intent: "spec-change",
      pool: [planner, executor],
    });
    expect(r).toMatchObject({ agentId: planner.id, via: "assignee", skippedRungs: [] });
  });

  it("records a dangling assignee distinctly from a non-planning assignee under spec-change", () => {
    const dangling = resolveTaskCommentRecipient({
      assignedAgentId: "agent-deleted",
      intent: "spec-change",
      workflowBinding: { agentId: planner.id, mode: "override" },
      pool: [planner, executor],
    });
    expect(dangling).toMatchObject({
      agentId: planner.id,
      via: "workflow-binding",
      skippedRungs: ["dangling-assignee"],
    });
    expect(dangling.skippedRungs).not.toContain("assignee-not-planning-owner");
  });

  it("still skips a non-planning column binding when no assignee exists", () => {
    const r = resolveTaskCommentRecipient({
      columnBinding: { agentId: executor.id, mode: "override" },
      intent: "spec-change",
      lane: "planning",
      pool: [planner, executor, secondExecutor],
    });
    expect(r).toMatchObject({
      agentId: planner.id,
      via: "triage-pool",
      skippedRungs: ["column-binding-not-planning-owner"],
    });
  });

  it("never routes a spec-change request to an executor when a planner exists, even with a work lane", () => {
    // Host fail-soft shape: an unreadable IR yields lane "work". The intent itself must still force the
    // planning-side pool preference, because the intent — not the lane — names the planning side.
    const r = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      intent: "spec-change",
      lane: "work",
      pool: [planner, executor, secondExecutor],
    });
    expect(r).toMatchObject({ agentId: planner.id, via: "triage-pool" });
  });

  it("falls back to the executor pool only when no planner is resolvable at all", () => {
    // The never-lose-a-comment fallback: no planner in any rung, one durable executor.
    const r = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      intent: "spec-change",
      lane: "planning",
      pool: [executor, reviewer],
    });
    expect(r).toMatchObject({ agentId: executor.id, via: "executor-pool" });
    expect(r.skippedRungs).toContain("assignee-not-planning-owner");
  });

  it("shares one planning-role membership test between the rungs and the pools", () => {
    expect(isPlanningRoleAgent(planner)).toBe(true);
    expect(isPlanningRoleAgent(executor)).toBe(false);
    // Singular legacy `role` counts, matching the pool rungs' own test.
    expect(isPlanningRoleAgent({ ...executor, roles: [], role: "triage" } as Agent)).toBe(true);
  });
});

describe("task:comment-delivery metadata closure under spec-change (RUFU-816 AC4)", () => {
  it("keeps the emitted metadata inside the closed key set and never carries the comment body", async () => {
    const { sink } = fakeSink();
    const audit = fakeAudit();
    const recipient = resolveTaskCommentRecipient({
      assignedAgentId: executor.id,
      columnBinding: { agentId: executor.id, mode: "override" },
      workflowBinding: { agentId: planner.id, mode: "override" },
      intent: "spec-change",
      lane: "planning",
      pool: [planner, executor],
    });
    const result = await deliverTaskComment({
      taskId: "RUFU-816",
      comment: {
        id: "c-1",
        text: "The acceptance criteria are wrong — rewrite step 3 before anyone executes.",
        author: "user",
        kind: "comment",
      },
      recipient,
      source: "dashboard-comment",
      intent: "spec-change",
      messageSink: sink,
      auditHost: audit.host,
    });
    expect(result.via).toBe("workflow-binding");
    expect(audit.events).toHaveLength(1);
    const metadata = audit.events[0].metadata as Record<string, unknown>;
    // The closed set from run-audit.ts (FNXC:CommentDelivery 2026-09-27-17:36), plus the optional keys.
    // `intent` joined the set with RUFU-816: a fixed enum ("note" | "spec-change"), never prose.
    const closedKeys = new Set([
      "source", "kind", "commentId", "via", "outcome", "unroutedReason", "skippedRungs",
      "poolSize", "messageStoreAvailable", "messageId", "noticeDelivered", "intent",
    ]);
    for (const key of Object.keys(metadata)) expect(closedKeys.has(key)).toBe(true);
    expect(metadata.via).toBe("workflow-binding");
    expect(metadata.intent).toBe("spec-change");
    expect(metadata.skippedRungs).toEqual(["assignee-not-planning-owner", "column-binding-not-planning-owner"]);
    // AC4: the comment body is operator prose and never reaches the row.
    expect(JSON.stringify(audit.events[0])).not.toContain("acceptance criteria are wrong");
  });
});

describe("host planning-side lane resolution (RUFU-816)", () => {
  /*
  FNXC:CommentDelivery 2026-12-16-12:43 (RUFU-816):
  The three lane inputs the host must answer for: a plan-in-place workflow whose pre-WIP hold lane IS
  the card's current column (positional planning, unchanged for notes), a workflow whose intake is the
  planning lane while the card sits in a plan-in-place column (the widened spec-change set is what makes
  that column the planning side), and — covered by the fail-soft contract — an unreadable workflow that
  must never throw out of the delivery funnel (pinned by the host's catch returning lane "work").
  */
  const column = (id: string, ...traits: string[]): WorkflowIrColumn =>
    ({ id, name: id, traits: traits.map((trait) => ({ trait })) }) as WorkflowIrColumn;

  it("keeps the positional planning set for a note, including a pre-WIP hold lane", () => {
    const columns = [
      column("triage", "intake"),
      column("hold1", "hold"),
      column("wip1", "wip"),
      column("done", "complete"),
    ];
    const ir = { version: "v2", columns, nodes: [{ id: "plan", column: "triage" }] } as unknown as WorkflowIr;
    // Positional placement: intake + the hold that sits BEFORE wip. The planning node's column is
    // irrelevant for a note — the design intent (hold after wip is a review-side dwell) stands.
    expect(commentPlanningColumnIds(ir, columns, "note")).toEqual(["triage", "hold1"]);
  });

  it("widens the set with plan-in-place columns for a spec-change request", () => {
    // The symptom shape: intake is the planning lane, the card sits in `todo`, and the workflow draws
    // its planning node in `todo`. Position alone calls `todo` "work"; the widened set does not.
    const columns = [
      column("triage", "intake"),
      column("todo", "wip"),
      column("done", "complete"),
    ];
    const ir = { version: "v2", columns, nodes: [{ id: "plan", column: "todo" }] } as unknown as WorkflowIr;
    expect(commentPlanningColumnIds(ir, columns, "note")).toEqual(["triage"]);
    expect(commentPlanningColumnIds(ir, columns, "spec-change")).toEqual(["triage", "todo"]);
    // Lane derivation is set membership of the card's current column:
    const noteLane = commentPlanningColumnIds(ir, columns, "note").includes("todo") ? "planning" : "work";
    const specLane = commentPlanningColumnIds(ir, columns, "spec-change").includes("todo") ? "planning" : "work";
    expect(noteLane).toBe("work");
    expect(specLane).toBe("planning");
  });

  it("never widens for a note even when the workflow plans in the card's column", () => {
    // AC3 at the host layer: an in-flight note's lane never moves because of where planning nodes are drawn.
    const columns = [column("triage", "intake"), column("in-progress", "wip"), column("done", "complete")];
    const ir = { version: "v2", columns, nodes: [{ id: "plan", column: "in-progress" }] } as unknown as WorkflowIr;
    expect(commentPlanningColumnIds(ir, columns, "note")).toEqual(["triage"]);
  });

  it("completes delivery with today's shape when the workflow read misbehaves (fail-soft)", async () => {
    // The third lane input: an unreadable/misbehaving workflow must never throw out of the delivery
    // funnel — the host's contract is that the comment is delivered (or honestly reported), never lost.
    const { deliverTaskCommentFromStore } = await import("../task-comment-delivery-host.js");
    const fusionDir = mkdtempSync(join(process.cwd(), ".tmp-fn-rufu816-host-"));
    try {
      const store = {
        getFusionDir: () => fusionDir,
        getAsyncLayer: () => undefined,
        // A selection read that throws is exactly the "unreadable workflow" shape; the resolver's
        // degrade path plus the host's catch must still produce a completed delivery result.
        getTaskWorkflowSelection: () => { throw new Error("selection store down"); },
        getWorkflowDefinition: async () => null,
      };
      const result = await deliverTaskCommentFromStore({
        store: store as never,
        task: { id: "RUFU-816", column: "todo", assignedAgentId: null },
        comment: { id: "c-failsoft", text: "rewrite the plan please", author: "user", kind: "comment" },
        source: "dashboard-comment",
        intent: "spec-change",
      });
      // Delivery completed without throwing; with no message transport the honest outcome is reported.
      expect(result).toBeTruthy();
      expect(["delivered", "already-delivered", "unrouted", "no-message-store", "send-failed"]).toContain(result.outcome);
    } finally {
      rmSync(fusionDir, { recursive: true, force: true });
    }
  });
});

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The host's inline re-entry wiring, end to end: a spec-change delivery on a card that HAS current plan
evidence must write the durable replan signal (status needs-replan + the episode) in the same funnel,
while a plain note on the SAME card must not — the discriminating pair is the AC3 guard at the host
layer. The roster is injected through the documented test seam (`agentPool`) because the store-derived
query is SQL-backed and unavailable here; production callers never pass it.
*/
describe("host inline re-entry wiring (RUFU-816)", () => {
  const SPEC_CHANGE_TEXT = "please rewrite step 3 of the plan";

  function buildHostFixture() {
    const audit = fakeAudit();
    const log = fakeLog();
    const sink = fakeSink();
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const store = {
      getFusionDir: () => process.cwd(),
      getAsyncLayer: () => undefined,
      getTaskWorkflowSelection: () => undefined,
      getWorkflowDefinition: async () => null,
      recordRunAuditEvent: audit.host.recordRunAuditEvent,
      logEntryOnce: log.sink.logEntryOnce,
      updateTask: async (id: string, patch: Record<string, unknown>) => {
        updates.push({ id, patch });
        return { id };
      },
    };
    return { audit, log, sink, updates, store };
  }

  it("re-queues the card inline when a spec-change comment is delivered", async () => {
    const { deliverTaskCommentFromStore } = await import("../task-comment-delivery-host.js");
    const { audit, log, sink, updates, store } = buildHostFixture();

    const result = await deliverTaskCommentFromStore({
      store: store as never,
      task: {
        id: "FN-001",
        column: "todo",
        assignedAgentId: executor.id,
        approvedPlanFingerprint: "fp-1",
      },
      comment: { id: "cmt-1", text: SPEC_CHANGE_TEXT, author: "user", kind: "comment" },
      source: "dashboard-comment",
      intent: "spec-change",
      agentPool: [planner, executor],
      messageSink: sink.sink,
    });

    // The planning side receives the body: the executor assignee was walked past, not used.
    expect(result.outcome).toBe("delivered");
    expect(result.via).toBe("triage-pool");
    expect(result.skippedRungs).toContain("assignee-not-planning-owner");

    // The durable re-entry landed in the same funnel: ONE updateTask with status + episode together.
    expect(result.reentry).toMatchObject({ applied: true, outcome: "requeue" });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.patch.status).toBe("needs-replan");
    expect(updates[0]!.patch.sourceMetadataPatch).toMatchObject({
      specChangeReplanRequest: {
        commentId: "cmt-1",
        source: "dashboard-comment",
        attempts: 1,
      },
    });

    // The History line is the card-visible fact, deduped per (card, comment).
    expect(log.entries.some((entry) => entry.dedupeKey === "spec-change-reentry:FN-001:cmt-1")).toBe(true);

    // The audit row is the closed id/enum set (AC4): no comment body, no prose.
    const reentryRow = audit.events.find((entry) => entry.mutationType === "task:spec-change-reentry");
    expect(reentryRow, "the re-entry row must be emitted for an applied re-entry").toBeTruthy();
    expect(reentryRow!.metadata).toMatchObject({
      taskId: "FN-001",
      column: "todo",
      commentId: "cmt-1",
      source: "inline",
      attempts: 1,
      outcome: "requeued",
    });
    expect(JSON.stringify(audit.events)).not.toContain("rewrite step 3");
  });

  it("never re-queues for a plain note on the same card (AC3 at the host layer)", async () => {
    const { deliverTaskCommentFromStore } = await import("../task-comment-delivery-host.js");
    const { audit, updates, store } = buildHostFixture();

    const result = await deliverTaskCommentFromStore({
      store: store as never,
      task: {
        id: "FN-001",
        column: "todo",
        assignedAgentId: executor.id,
        approvedPlanFingerprint: "fp-1",
      },
      comment: { id: "cmt-2", text: "the migration test is flaky, keep an eye on it", author: "user", kind: "comment" },
      source: "dashboard-comment",
      agentPool: [planner, executor],
      messageSink: fakeSink().sink,
    });

    // The in-flight note stays with the executor assignee, exactly as before this card existed.
    expect(result.outcome).toBe("delivered");
    expect(result.via).toBe("assignee");
    expect(result.reentry).toBeUndefined();
    expect(updates).toHaveLength(0);
    expect(audit.events.some((entry) => String(entry.mutationType).startsWith("task:spec-change-reentry"))).toBe(false);
  });

  it("holds the re-entry for a user-paused card and reports the fixed refusal", async () => {
    const { deliverTaskCommentFromStore } = await import("../task-comment-delivery-host.js");
    const { audit, updates, store } = buildHostFixture();

    const result = await deliverTaskCommentFromStore({
      store: store as never,
      task: {
        id: "FN-001",
        column: "todo",
        assignedAgentId: executor.id,
        approvedPlanFingerprint: "fp-1",
        userPaused: true,
      },
      comment: { id: "cmt-3", text: SPEC_CHANGE_TEXT, author: "user", kind: "comment" },
      source: "dashboard-steer",
      intent: "spec-change",
      agentPool: [planner, executor],
      messageSink: fakeSink().sink,
    });

    // The body still reaches the planning side; only the durable write is held.
    expect(result.outcome).toBe("delivered");
    expect(result.reentry).toMatchObject({ applied: false, outcome: "held", refusal: "user-paused" });
    expect(updates).toHaveLength(0);
    const noAction = audit.events.find((entry) => entry.mutationType === "task:spec-change-reentry-no-action");
    expect(noAction, "a withheld re-entry must be countable").toBeTruthy();
    expect(noAction!.metadata).toMatchObject({ taskId: "FN-001", reason: "user-paused", source: "inline" });
  });
});

describe("deliverTaskComment", () => {
  const comment = {
    id: "1758-abc",
    text: "Please cover the empty-catalog case before merging.",
    author: "user:operator",
    createdAt: "2026-09-27T16:00:00.000Z",
    kind: "steering" as const,
  };

  const toExecutor = () => resolveTaskCommentRecipient({ assignedAgentId: executor.id, pool: [executor] });

  it("writes the body durably into the recipient's inbox and records the outcome", async () => {
    const { sink, sends } = fakeSink();
    const audit = fakeAudit();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: toExecutor(),
      source: "dashboard-steer",
      messageSink: sink,
      auditHost: audit.host,
    });

    expect(result).toMatchObject({ outcome: "delivered", via: "assignee", recipientAgentId: executor.id, messageId: "msg-1" });
    expect(sends).toHaveLength(1);
    expect(sends[0].key).toBe("task-comment:RUFU-259:1758-abc");
    expect(sends[0].input).toMatchObject({ toId: executor.id, toType: "agent", fromType: "user", type: "user-to-agent" });
    expect(sends[0].input.content).toContain("Please cover the empty-catalog case");
    expect(sends[0].input.content).toContain('fn_task_show(id: "RUFU-259"');
    expect(sends[0].input.metadata).toMatchObject({
      taskId: "RUFU-259",
      kind: "task-comment",
      commentId: "1758-abc",
      wakeRecipient: true,
    });
    expect(sends[0].input.metadata?.subject).toBe("steering on RUFU-259");

    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({ mutationType: "task:comment-delivery", taskId: "RUFU-259", target: "RUFU-259" });
    expect(audit.events[0].metadata).toMatchObject({ source: "dashboard-steer", kind: "steering", via: "assignee", outcome: "delivered" });
    // The comment body is operator prose and must never reach run-audit.
    expect(JSON.stringify(audit.events[0])).not.toContain("empty-catalog");
  });

  it("reports an idempotent replay as already-delivered without pretending a second write", async () => {
    const { sink, sends } = fakeSink(false);
    const audit = fakeAudit();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: toExecutor(),
      source: "cli-steer",
      messageSink: sink,
      auditHost: audit.host,
    });
    expect(result.outcome).toBe("already-delivered");
    expect(audit.events[0].metadata).toMatchObject({ outcome: "already-delivered" });
    expect(sends).toHaveLength(1);
  });

  it("does not force an immediate wake for agent-authored steering", async () => {
    const { sink, sends } = fakeSink();
    await deliverTaskComment({
      taskId: "RUFU-259",
      comment: { ...comment, author: executor.id, authorType: "agent" },
      recipient: resolveTaskCommentRecipient({ assignedAgentId: planner.id, pool: [planner] }),
      source: "review-address",
      messageSink: sink,
    });
    expect(sends[0].input.metadata?.wakeRecipient).toBeUndefined();
    expect(sends[0].input.type).toBe("agent-to-agent");
  });

  it("surfaces an unrouted comment to the operator instead of dropping it", async () => {
    const { sink, sends } = fakeSink();
    const audit = fakeAudit();
    const log = fakeLog();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: resolveTaskCommentRecipient({ pool: [executor, secondExecutor] }),
      source: "dashboard-comment",
      messageSink: sink,
      auditHost: audit.host,
      logSink: log.sink,
    });

    expect(result).toMatchObject({ outcome: "unrouted", via: "none", unroutedReason: "pool-ambiguous" });
    expect(result.noticeMessageId).toBeTruthy();
    // The only message written is the operator notice — nothing was silently sent to a bystander.
    expect(sends).toHaveLength(1);
    expect(sends[0].input).toMatchObject({ toId: "dashboard", toType: "user", fromType: "system" });
    expect(sends[0].input.content).toContain("could not be routed");
    expect(sends[0].key).toBe("task-comment-unowned:RUFU-259:1758-abc");
    expect(audit.events[0]).toMatchObject({ mutationType: "task:comment-delivery-unowned", taskId: "RUFU-259" });
    expect(audit.events[0].metadata).toMatchObject({ outcome: "unrouted", unroutedReason: "pool-ambiguous", poolSize: 2 });
    // The drop must also be visible on the card the operator typed into, not only in their mailbox.
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0].id).toBe("RUFU-259");
    expect(log.entries[0].action).toContain("Comment written but not delivered");
    expect(log.entries[0].dedupeKey).toBe("task-comment-undelivered:RUFU-259:1758-abc");
  });

  it("still records an unrouted comment when the mailbox itself is down", async () => {
    const audit = fakeAudit();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: resolveTaskCommentRecipient({ pool: [reviewer] }),
      source: "planner-chat",
      messageSink: { async sendMessageOnce() { throw new Error("mailbox unavailable"); } },
      auditHost: audit.host,
    });
    expect(result.outcome).toBe("unrouted");
    expect(result.noticeMessageId).toBeUndefined();
    expect(audit.events[0].metadata).toMatchObject({ outcome: "unrouted", unroutedReason: "pool-empty", noticeDelivered: false });
  });

  it("reports a missing messaging transport instead of claiming delivery", async () => {
    const audit = fakeAudit();
    const log = fakeLog();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: toExecutor(),
      source: "dashboard-comment",
      messageSink: null,
      auditHost: audit.host,
      logSink: log.sink,
    });
    expect(result.outcome).toBe("no-message-store");
    expect(result.messageId).toBeUndefined();
    expect(audit.events[0]).toMatchObject({ mutationType: "task:comment-delivery" });
    expect(audit.events[0].metadata).toMatchObject({ outcome: "no-message-store", messageStoreAvailable: false });
    expect(log.entries).toHaveLength(1);
  });

  it("turns a throwing message write into a send-failed outcome rather than a lost comment", async () => {
    const audit = fakeAudit();
    const log = fakeLog();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: toExecutor(),
      source: "pr-address",
      messageSink: { async sendMessageOnce() { throw new Error("db down"); } },
      auditHost: audit.host,
      logSink: log.sink,
    });
    expect(result.outcome).toBe("send-failed");
    expect(audit.events[0].metadata).toMatchObject({ outcome: "send-failed" });
    expect(log.entries).toHaveLength(1);
  });

  it("tolerates a store with no audit sink or card log at all", async () => {
    const { sink } = fakeSink();
    const result = await deliverTaskComment({
      taskId: "RUFU-259",
      comment,
      recipient: toExecutor(),
      source: "dashboard-comment",
      messageSink: sink,
    });
    expect(result.outcome).toBe("delivered");
  });
});

describe("renderTaskCommentMessage", () => {
  it("clips an oversized paste and says so inside the delivered body", () => {
    const body = "x".repeat(8_001);
    const rendered = renderTaskCommentMessage({ taskId: "RUFU-259", text: body, author: "user", createdAt: "now" });
    expect(rendered).toContain("body clipped at 8000 of 8001 characters");
    expect(rendered).toContain("Reply on the card itself");
  });
});
