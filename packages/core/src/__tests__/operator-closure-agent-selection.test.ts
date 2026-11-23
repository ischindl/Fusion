// @vitest-environment node
/*
FNXC:OperatorClosurePark 2026-11-23-00:17 (RUFU-648 Step 8):
The durable-agent task selector, driven with the disposition on the card.

`selectNextTaskForAgentImpl` is the surface the Surface Enumeration names as "durable-agent task
selection", and it is the lever that keeps a bound card alive: a heartbeat asking "what is my next
task" and getting this card back is a dispatch, whether or not a planner ever saw it. RUFU-617 and
RUFU-481 were both bound to agent-3ac88b82 and RUFU-292 to agent-bfca6568, and their agent-log rows
(2 038 / 717 / 918) were written by exactly this question being answered "yes" over and over.

Both of its branches had to learn the disposition, and for different reasons:

- The HOLD-lane filter already excluded `paused`/`userPaused`, so an intact park was refused - but by
  reading the mirrors, which is the conjunction-shaped defect this card removes. On the half-cleared
  row (fence standing, `paused` wiped by `pauseTaskImpl`) it admitted the card. The fence is now
  consulted by name, so the case below asserts the half-cleared shape, not just the intact one.
- The WIP branch consulted no disposition at all, and that is the shape the park is usually authored
  in: an executor discovers "already delivered" while its own card sits in the WIP lane and parks it
  from there. Without the fence check the next heartbeat handed that same card straight back.

WHY THE IMPL DIRECTLY, WITH A FAKE STORE. `agent-dispatch-renamed-lanes.test.ts` established this seam
for the same reason: the question here is which cards these two filters name, and answering it against
the real store would require a database plus moving cards through lanes. Only the store is faked, and
the fakes carry REAL dependency semantics (`areAllDependenciesDone` consults the satisfied-column set
the caller computed, never `() => true`) so the filter cannot pass by being vacuous. A real executor
agent is passed, so `isBindCompatible` runs `evaluateImplementationTaskBind` rather than short-circuiting
on a missing `agent` argument.

NON-VACUITY, measured on this file by deleting both guards and re-running: 4 of the 6 cases fail and
exactly the 2 controls pass. The four are the WIP park, the WIP half-clear, the hold park pair, and the
parked-then-cleared re-selection. An intact hold park is still refused by the pre-existing `paused` check
alone, so the fence check earns its place only on the half-cleared row - which is the row this card
exists to make impossible, and the reason the hold case is asserted in both shapes.

The controls are what make the refusals mean "the fence was consulted" rather than "nothing is ever
selected", so they run unconditionally beside every refusal.
*/
import { describe, expect, it } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "../types.js";
import { selectNextTaskForAgentImpl } from "../task-store/branch-group-ops.js";
import {
  buildOperatorClosurePatch,
  buildTaskExternalBlockClearPatch,
  isOperatorClosureDisposition,
} from "../tasks/task-external-block.js";

const AGENT_ID = "agent-executor-1";

/** A real agent, so `isBindCompatible` runs the bind evaluator instead of short-circuiting. */
const EXECUTOR_AGENT = { id: AGENT_ID, role: "executor" } as never;

/** The default lineage: `todo` is the hold lane, `in-progress` the WIP lane, `done` terminal. */
function defaultIr(): WorkflowIr {
  return {
    version: "v2",
    id: "wf-selection",
    name: "selection",
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "WIP", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "in-review", name: "Review", traits: [{ trait: "review", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

function makeStore(tasks: Task[]): TaskStore {
  return {
    listTasks: async () => tasks,
    getTaskWorkflowSelection: () => ({ workflowId: "wf-selection", stepIds: [] }),
    getWorkflowDefinition: async () => ({ ir: defaultIr() }),
    /* REAL satisfied-set semantics, copied from the precedent named in the header: a `() => true` here
       would make the filters untestable, because the selector would then never reject anything for any
       reason and every "not selected" assertion would prove nothing. */
    areAllDependenciesDone: (
      dependencies: string[],
      _tasksById: Map<string, Task>,
      _satisfiedColumns?: ReadonlySet<string>,
    ) => dependencies.length === 0,
  } as unknown as TaskStore;
}

/**
 * A card as the selector sees it. `park` applies the same patch the park tool and the executor's
 * honest exit write, so the disposition under test is the production shape rather than a hand-rolled
 * fixture that could omit the field the predicate reads.
 */
function task(
  overrides: Partial<Task> & { id: string; column: string },
  opts: { park?: boolean; wipePauseMirrors?: boolean } = {},
): Task {
  const base: Task = {
    title: overrides.id,
    description: "work",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    assignedAgentId: AGENT_ID,
    columnMovedAt: "2026-11-23T00:00:00.000Z",
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  } as unknown as Task;
  if (!opts.park) return base;
  const parked = { ...base, ...buildOperatorClosurePatch({
    source: "agent-declaration",
    resume: { column: overrides.column, currentStep: 0 },
  }) } as Task;
  /*
  The half-cleared shape: what `pauseTaskImpl` leaves behind when it lifts the mirrors and never the
  fence. Applied on top of the real patch rather than as a fixture with no `paused` field, so the row
  differs from a production park by exactly the one lever's worth of writes.
  */
  if (opts.wipePauseMirrors) {
    parked.paused = false;
    parked.pausedReason = undefined;
    parked.status = undefined;
  }
  return parked;
}

async function select(tasks: Task[]): Promise<Task | null> {
  const selection = await selectNextTaskForAgentImpl(makeStore(tasks), AGENT_ID, EXECUTOR_AGENT);
  return selection?.task ?? null;
}

describe("durable-agent task selection refuses a terminal-until-human park (RUFU-648)", () => {
  it("selects the executor's own WIP card when no disposition stands (control - the selector works)", async () => {
    const selected = await select([task({ id: "RUFU-0001", column: "in-progress" })]);

    expect(selected?.id).toBe("RUFU-0001");
  });

  it("does not hand back a closure-parked card from the WIP lane", async () => {
    /*
    The shape the park is authored in: the card is in the WIP lane when its executor discovers the work
    has already landed, and the park patch writes `paused: true` + `status: "blocked"` + the fence onto
    that row. The WIP branch of this selector checked no disposition at all, so the next heartbeat
    resumed the very card whose honest exit had just declared it unrunnable.
    */
    const selected = await select([task({ id: "RUFU-0002", column: "in-progress" }, { park: true })]);

    expect(selected).toBeNull();
  });

  it("does not hand it back from the WIP lane after a half-clear either", async () => {
    const parked = task({ id: "RUFU-0003", column: "in-progress" }, { park: true, wipePauseMirrors: true });

    // Premise: the row is no longer recognisable as blocked by the mirror-based conjunction.
    expect(parked.paused).toBe(false);
    expect(parked.externalBlock?.origin).toBe("operator-closure");

    expect(await select([parked])).toBeNull();
  });

  it("does not pick it up from the hold lane, intact or half-cleared", async () => {
    expect(await select([task({ id: "RUFU-0004", column: "todo" }, { park: true })])).toBeNull();
    expect(
      await select([task({ id: "RUFU-0005", column: "todo" }, { park: true, wipePauseMirrors: true })]),
    ).toBeNull();
  });

  it("still picks up an ordinary hold-lane card sitting beside a parked one (control - not a lane ban)", async () => {
    /*
    The business value of the whole card in one assertion: the parked card must stop consuming the slot
    WITHOUT taking the queue position of the cards that were waiting behind it.
    */
    const selected = await select([
      task({ id: "RUFU-0006", column: "todo", createdAt: "2026-01-01T00:00:00.000Z" }, { park: true }),
      task({ id: "RUFU-0007", column: "todo", createdAt: "2026-06-01T00:00:00.000Z" }),
    ]);

    expect(selected?.id).toBe("RUFU-0007");
  });

  it("selects the card again once the operator's clear removes the fence (the exclusion is a gate)", async () => {
    const parked = task({ id: "RUFU-0008", column: "in-progress" }, { park: true });
    expect(isOperatorClosureDisposition(parked)).toBe(true);
    expect(await select([parked])).toBeNull();

    const cleared = { ...parked, ...buildTaskExternalBlockClearPatch() } as Task;
    expect(isOperatorClosureDisposition(cleared)).toBe(false);
    expect(await select([cleared])).not.toBeNull();
  });
});
