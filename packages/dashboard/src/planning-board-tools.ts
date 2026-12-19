import * as fusionCore from "@fusion/core";
import { storeErrorResult } from "@fusion/engine";
import { MAX_TASK_LIST_TEXT_CHARS, TASK_BOARD_READ_CAVEAT, applyTaskListNarrowing, type TaskStore } from "@fusion/core";
import { taskOwnershipCompactSuffix, taskOwnershipShowLine, readTaskOwnershipEnrichment } from "@fusion/engine";
import { completeColumnsForTask } from "./task-lifecycle-lanes.js";
import type { WorkflowIr } from "@fusion/core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

type TaskListClamp = (lines: string[], opts?: { maxChars?: number }) => string;
type TaskListFormatter = (
  lines: string[],
  opts?: { maxChars?: number; clamp?: TaskListClamp },
) => string;

export function inlineTaskListFallback(
  lines: string[],
  opts: { maxChars?: number } = {},
): string {
  /*
  FNXC:TaskListOutput 2026-06-18-03:20:
  FN-6629 requires stale-runtime fallback formatting to mirror the shared host-safe task-list budget; otherwise missing @fusion/core formatter exports can re-emit imageified board listings.
  */
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? MAX_TASK_LIST_TEXT_CHARS));
  try {
    const text = lines.join("\n");
    if (text.length <= maxChars) {
      return text;
    }
    return text.slice(0, Math.max(0, maxChars - 1)) + "…";
  } catch {
    return "";
  }
}

export function resolveTaskListFormatter(core: { formatTaskListText?: unknown }): TaskListFormatter {
  return typeof core.formatTaskListText === "function"
    ? (core.formatTaskListText as TaskListFormatter)
    : inlineTaskListFallback;
}

export function createPlanningBoardTools(store: TaskStore): ToolDefinition[] {
  /*
  FNXC:CommentDelivery 2026-09-27-17:05 (RUFU-259):
  The planning interview lane receives operator steering too, so its `fn_task_show` carries the same
  optional comment-id read as the engine factory, the planner lane, and the pi extension. A fourth
  variant without it would just move the unreadable-comment bug to whichever surface the planner
  happens to be holding.
  */
  const taskGetParams = {
    type: "object",
    properties: {
      id: { type: "string", description: "Task ID (e.g. KB-001)" },
      commentIds: {
        type: "array",
        items: { type: "string" },
        maxItems: 20,
        description: "Optional comment or steering-comment ids to return bodies for. Resolved against both `comments` and `steeringComments`.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  } as const;

  const taskList: ToolDefinition = {
    name: "fn_task_list",
    label: "List Tasks",
    description:
      "List all tasks that aren't done. Returns ID, label, column, " +
      "owner (the derived ownership answer: agent, lease, lane, none, or unknown), " +
      "and dependencies for each. Use to check for duplicates before planning. " +
      TASK_BOARD_READ_CAVEAT,
    /*
    FNXC:TaskListNarrowingHonesty 2026-12-15-01:15 (RUFU-1338):
    The planning-board copy declared an empty parameter object while the shared truncation hint it prints
    told callers to "narrow with column/limit". The interviews are the surface that most often holds a
    454-card board in front of them, so this copy now declares both parameters in the same hand-written
    JSON-schema style as `taskGetParams` and executes them through the one pure core helper.
    */
    parameters: {
      type: "object",
      properties: {
        column: {
          type: "string",
          description: "Filter to one exact column id (e.g. 'in-review'). A project may rename its lanes, so this is the column's own id, not a generic role. Omitted lists every active task.",
        },
        limit: {
          type: "number",
          description: "Max tasks to list. Omitted lists every active task; a sub-1 or non-integer value is treated as omitted.",
        },
      },
      additionalProperties: false,
    },
    execute: async (_callId: string, params: { column?: string; limit?: number } = {}) => {
      const tasks = await store.listTasks({ slim: true, includeArchived: false });
      /*
      FNXC:WorkflowResolvedColumns 2026-07-30-06:05 (batch-core):
      "Not finished yet" for the planner's duplicate check. Keyed on the literal, a renamed board
      listed every FINISHED task as active, so the planner was told to check for duplicates against
      work that was already done — the opposite of the tool's purpose, and it degrades quietly
      because the list is merely wrong rather than empty.

      Complete only (the query already passes `includeArchived: false`), and one shared IR cache
      across the scan so this costs one workflow read per distinct workflow rather than per task.
      */
      const activeIrCache = new Map<string, WorkflowIr>();
      const active: typeof tasks = [];
      for (const t of tasks) {
        if (!(await completeColumnsForTask(store, t.id, activeIrCache)).has(t.column)) active.push(t);
      }
      const narrowingRequested = params.column !== undefined || params.limit !== undefined;
      /*
      FNXC:TaskListNarrowingHonesty 2026-12-15-01:15 (RUFU-1338): the filter this surface advertises,
      executed AFTER the terminal filter so `column` narrows active tasks only and `limit` caps rows
      after the match. With no parameters the output stays byte-identical to before.
      */
      const narrowed = applyTaskListNarrowing(active, { column: params.column, limit: params.limit });
      if (active.length === 0 && !narrowingRequested) {
        return {
          content: [{ type: "text" as const, text: "No active tasks." }],
          details: {},
        };
      }
      /*
      FNXC:TaskListNarrowingHonesty 2026-12-15-01:15 (RUFU-1338): a filter that matched nothing returns
      explicit non-empty text naming the column and how many active tasks exist elsewhere (FN-6630:
      an agent tool never returns empty or whitespace-only text; hosts imageify empty blocks).
      */
      if (narrowingRequested && narrowed.matchedTotal === 0) {
        const text = params.column !== undefined
          ? `No active tasks in ${params.column}. ${narrowed.totalActive} active task(s) exist in other columns.`
          : "No active tasks.";
        return {
          content: [{ type: "text" as const, text }],
          details: {
            totalActive: narrowed.totalActive,
            column: narrowed.appliedColumn ?? null,
            limit: narrowed.appliedLimit ?? null,
          },
        };
      }
      const header = narrowingRequested
        ? (params.column !== undefined
          ? `Active tasks in ${params.column} (${narrowed.matchedTotal} of ${narrowed.totalActive}):`
          : `Active tasks (${narrowed.matchedTotal} of ${narrowed.totalActive}):`)
        : null;
      const lines = narrowed.rows.map((t) => {
        // FNXC:TaskTitleDerivation 2026-09-26-02:43: RUFU-295 — planning-board task listings show the
        // canonical derived label instead of a raw 80-character description prefix.
        const desc = t.title?.trim() || fusionCore.deriveTaskLabelFromDescription(t.description, 80);
        const deps = t.dependencies.length ? ` [deps: ${t.dependencies.join(", ")}]` : "";
        // FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): the same compact owner token every other
        // row renders, through the same guarded derivation (a stale @fusion/core dist degrades to the
        // previous row shape — the FN-6573 pattern — never crashes the board read).
        return `${t.id} (${t.column}): ${desc}${deps}${taskOwnershipCompactSuffix(t)}`;
      });
      /*
      FNXC:TaskListOutput 2026-06-16-17:47:
      FN-6492 keeps dashboard planning-board duplicate checks within the shared plain-text budget so large boards stay readable to non-vision agents.

      FNXC:TaskListOutput 2026-06-17-05:46:
      FN-6570 keeps the planning-board fn_task_list surface resilient when runtime @fusion/core lacks clampTaskListText by passing the namespace binding through the defensive formatter fallback.

      FNXC:TaskListOutput 2026-06-17-07:25:
      FN-6573 requires dashboard fn_task_list to resolve formatTaskListText from the runtime @fusion/core namespace with a typeof guard and a self-contained bounded fallback. A stale @fusion/core dist missing the FN-6570 formatter export crashed ambient heartbeat agents as `(0 , _core.formatTaskListText) is not a function`; duplicate checks must now return bounded text instead.
      */
      const formatter = resolveTaskListFormatter(fusionCore);
      const body = header ? [header, ...lines] : lines;
      const text = formatter(body, { clamp: fusionCore.clampTaskListText }).trimEnd();
      return {
        content: [{ type: "text" as const, text: text.trim().length > 0 ? text : "No active tasks." }],
        details: narrowingRequested
          ? {
            totalActive: narrowed.totalActive,
            column: narrowed.appliedColumn ?? null,
            limit: narrowed.appliedLimit ?? null,
          }
          : {},
      };
    },
  };

  /**
   * FNXC:AgentTooling 2026-06-27-00:00:
   * Planning-board interviews must expose the task detail read tool as canonical `fn_task_show`, matching prompt text and the FN-7118 shared read-tool factory so every agent surface learns one model-visible show-tool name.
   *
   * FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
   * The planning board is where an interview decides whether the idea it is being told about already exists,
   * and it could not see that a candidate's gates were already passed or that its merge was confirmed. The
   * canonical bounded gate/merge evidence block is rendered before the PROMPT.md body for the same reason on
   * every surface: a card with a very large spec is the one card whose tail a reader never reaches, and gate
   * state is exactly what the reader needed. The block comes from `@fusion/core` so this bespoke lane cannot
   * word the facts differently from the other four.
   */
  const taskShow: ToolDefinition = {
    name: "fn_task_show",
    label: "Get Task",
    description:
      "Get full details of a specific task including its PROMPT.md content and a canonical bounded block of gate and merge evidence (gate statuses, verdicts, an operator waiver, an automatic remediation archive, a retired planning episode marked as not current evidence, an enabled gate with zero result rows, and mergedAt/mergeConfirmed/commitSha). " +
      "Use to verify duplicates and to read dependency task specs before writing a new PROMPT.md. " +
      "Read the evidence block here rather than relying on another agent's account of what a gate said. " +
      "Pass commentIds to read the body of comment or steering comments by id.",
    parameters: taskGetParams,
    execute: async (_callId: string, params: { id: string; commentIds?: string[] }) => {
      try {
        const task = await store.getTask(params.id);
        /*
        FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): single-card enrichment (one indexed work-item
        read for one card) through the guarded core formatter, so a card an execution lane holds never reads
        as unclaimed on this surface either. A missing formatter or a failed read degrades to no Owner line /
        `unknown`, never to a fabricated "nobody".
        */
        const ownershipEnrichment = await readTaskOwnershipEnrichment(store, task.id);
        const ownershipLine = taskOwnershipShowLine(task, ownershipEnrichment);
        const parts = [
          `ID: ${task.id}`,
          `Column: ${task.column}`,
          ownershipLine || null,
          fusionCore.renderTaskGateEvidenceSection(task),
          `Description: ${task.description}`,
          task.dependencies.length ? `Dependencies: ${task.dependencies.join(", ")}` : null,
          "",
          "PROMPT.md:",
          task.prompt || "(not yet specified)",
          fusionCore.renderTaskCommentSection(task, params.commentIds) || null,
        ].filter(Boolean);
        return {
          content: [{ type: "text" as const, text: parts.join("\n") }],
          details: {},
        };
      } catch (err: unknown) {
        // A store outage is not a missing card: only the store's own not-found may say so.
        if (!fusionCore.isTaskNotFoundError(err)) {
          return storeErrorResult(`Task ${params.id} could not be read`, err);
        }
        return {
          content: [{ type: "text" as const, text: `Task ${params.id} not found.` }],
          details: {},
        };
      }
    },
  };

  return [taskList, taskShow];
}
