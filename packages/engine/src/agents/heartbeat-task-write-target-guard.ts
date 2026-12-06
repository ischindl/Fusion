/**
 * The heartbeat lane's write-target rule: a heartbeat may write to the card it is running ON, and to no
 * other card.
 *
 * FNXC:HeartbeatWriteTarget 2026-12-06-00:15 (RUFU-215):
 * MEASURED LEG, not an assumption. `createTaskLogToolWithContext` (the `fn_task_log` variant built with run
 * correlation) has exactly ONE production caller: `agent-heartbeat.ts` builds it into the tool set of a
 * TASK-BOUND heartbeat run. That factory resolves its target through
 * `resolveWriteTarget(..., { disposition: "honours" })`, which is the executor lane's authority — RUFU-281
 * gave `fn_task_log` cross-card write authority because an executor legitimately annotates another card, and
 * the heartbeat inherited that authority by sharing the factory rather than by being granted it. So a timer
 * tick could open any card's History tab and write a line into it, while the row that line describes — the
 * tick itself — belongs to no card's work.
 *
 * That is the same defect RUFU-215 removes on the agent-log side, one surface over: a heartbeat write that
 * reads as task-lane work. It is worse here, because the History tab is what an operator and the review lane
 * read as the card's own narrative. `agent: agent.role as AgentRole` meant an executor-role durable agent's
 * idle poll could also land under the executor name; the lane attribute (Step 1) fixed what the ROW claims,
 * and this guard fixes what the WRITE may do.
 *
 * The rule deliberately reuses {@link resolveWriteTarget} with `disposition: "refuses"` rather than restating
 * it, so the four canonical refusals (`unsafe-target-id` for a non-string, the RUFU-663 whitespace-target arm,
 * `conflicting-targets`, `cross-card-target`) stay ONE implementation and the refusal a heartbeat caller sees
 * has the same shape, ids, and fixed codes as every other coordinator refusal. What this file adds is the
 * `no-bound-card` arm below, which the shared seam cannot express because it assumes a bound card exists.
 *
 * Cost contract: this is a PURE decision over the caller's arguments — no store read, no `getTask`, no
 * filesystem probe. It sits on the write path of a lane that fires on a timer, so an authority check that
 * loaded the target card first would put a database round trip in front of every heartbeat write and turn a
 * store hiccup into a refused write. Failing OPEN is therefore the correct direction for anything this guard
 * cannot decide from its arguments alone: an id it cannot resolve is not evidence that a write is illegal.
 */
import {
  resolveWriteTarget,
  type WriteTargetRefusal,
  type WriteTargetResolution,
} from "../task-write-target.js";
import { isBlankSuppliedTargetId } from "../task-write-target.js";

/**
 * Resolve the card a heartbeat-lane write may target.
 *
 * @param boundTaskId the card the heartbeat run is executing on (`""` when the run is bound to no card)
 * @param params the raw tool arguments, including the undeclared `task_id`/`id` the runtime still delivers
 * @param options.toolName the tool whose refusal text and audit identity the answer carries
 */
export function resolveHeartbeatWriteTarget(
  boundTaskId: string,
  params: unknown,
  options: { toolName: string },
): WriteTargetResolution {
  const { toolName } = options;

  /*
  A heartbeat with no bound card has no card of its own to write to, so EVERY target — including the absence
  of one — names somebody else's card. Unreachable through today's wiring (the task-scoped tool set is built
  only under `if (taskId)`, and the no-task set excludes `fn_task_log` entirely), and kept because the
  alternative is worse: `resolveWriteTarget("", …)` answers `ok` with `taskId: ""` for a target-less call, so
  a future wiring that handed the task-scoped set to a no-task run would silently write History lines against
  an empty id. Refusing is the only answer that cannot be wrong.
  */
  if (!boundTaskId.trim()) {
    const requested = readSuppliedTarget(params);
    const refusal: WriteTargetRefusal = {
      code: "cross-card-target",
      toolName,
      boundTaskId: "",
      requestedTaskId: requested ?? "",
      message:
        `ERROR: ${toolName} cannot write on this heartbeat run: the run is bound to no card, so the heartbeat `
        + `lane has no card whose History it may append to${requested ? ` and ${JSON.stringify(requested)} is a card it did not run` : ""}. `
        + "Nothing was written.",
    };
    return { ok: false, refusal };
  }

  return resolveWriteTarget(boundTaskId, params, { toolName, disposition: "refuses" });
}

/*
One argument read, mirroring `resolveWriteTarget`'s own precedence (`task_id` first, then the `id` alias) and
its blank handling through the shared {@link isBlankSuppliedTargetId} predicate rather than a second opinion.
Used only to NAME the requested card in the no-bound-card refusal; every real decision above stays in the
shared seam, so this cannot become a rival resolver.
*/
function readSuppliedTarget(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const record = params as Record<string, unknown>;
  for (const key of ["task_id", "id"] as const) {
    const raw = record[key];
    if (typeof raw !== "string") continue;
    if (isBlankSuppliedTargetId(raw)) return raw;
    const trimmed = raw.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return undefined;
}
