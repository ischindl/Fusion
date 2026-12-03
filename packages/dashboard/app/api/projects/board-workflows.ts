/**
 * FNXC:CodeOrganization 2026-07-16-20:00:
 * Board workflow client types/API peeled from legacy.ts.
 */
import type {
  Task,
  WorkflowFieldDefinition,
  WorkflowFieldType,
  WorkflowFieldOption,
  WorkflowFieldRender,
  WorkflowSettingDefinition,
  WorkflowSettingType,
  WorkflowSettingOption,
  WorkflowSettingRender,
  WorkflowSettingRejection,
} from "@fusion/core";
import { api } from "../client/client.js";
import type { FetchOptions } from "../client/client.js";
import { withProjectId } from "../client/health.js";
import { dedupe } from "../client/dedupe.js";

// Workflow field/setting declaration types re-exported from @fusion/core so
// WorkflowSettingsPanel can import them from `../api` (KTD-13/14, U6/KTD-1).
export type {
  WorkflowFieldDefinition,
  WorkflowFieldType,
  WorkflowFieldOption,
  WorkflowFieldRender,
  WorkflowSettingDefinition,
  WorkflowSettingType,
  WorkflowSettingOption,
  WorkflowSettingRender,
  WorkflowSettingRejection,
};

/** Resolved trait flags for a board column (subset the client cares about). */
export interface BoardWorkflowColumnFlags {
  countsTowardWip?: boolean;
  complete?: boolean;
  hiddenFromBoard?: boolean;
  hold?: boolean;
  intake?: boolean;
  /** An intake column that does NOT auto-triage — cards wait for an operator to promote
   *  them. Derived server-side from the `intake` trait's `autoTriage: false` config,
   *  which is configuration rather than a flag and was therefore invisible to clients. */
  manualIntake?: boolean;
  mergeBlocker?: boolean;
  /** Merge/review lane membership used by the shared live-agent predicate. */
  mergeOrchestration?: boolean;
  humanReview?: boolean;
  /*
  FNXC:ForkedProductLine 2026-12-02-09:05 (RUFU-564):
  The ARCHIVED trait, declared rather than left to the index signature below. The server has been
  emitting it all along (the trait registry produces every declared flag), which is why the lane could
  be answered server-side while no typed client could ask. Declaring it is what lets `Board.tsx`,
  `Column.tsx` and the action model read the lane off the same resolved traits the store uses — and it
  is also what makes the flags object structurally comparable to `ColumnRoleFlags`, whose weak-type
  check an index-signature-only source does not satisfy.
  */
  archived?: boolean;
  [key: string]: boolean | undefined;
}

export interface BoardWorkflowColumn {
  id: string;
  name: string;
  /** Optional author-defined explanatory copy from the workflow IR. */
  description?: string;
  flags: BoardWorkflowColumnFlags;
  /*
  FNXC:WorkflowResolvedColumns 2026-07-29-00:00 (U12 — R8):
  Columns this one may move to, from the workflow's own graph adjacency
  (`resolveAllowedColumns`, the same resolver `moveTaskInternal` validates against).
  Optional so a client that predates the field keeps working; the move menu falls back
  to approximating targets from neighbouring columns when it is absent.
  */
  moveTargets?: string[];
}

export interface BoardWorkflowDefinition {
  id: string;
  name: string;
  /** Whether this definition may be selected for new board/task work. Older payloads omit it and remain selectable. */
  selectable?: boolean;
  /** Optional compact custom workflow icon; built-ins render the Fusion mark by id. */
  icon?: string;
  columns: BoardWorkflowColumn[];
  /** Custom field definitions declared by this workflow (U13/KTD-14). Absent on
   *  workflows with no fields, or from older servers. */
  fields?: WorkflowFieldDefinition[];
}

export interface BoardWorkflowsPayload {
  flagEnabled: boolean;
  defaultWorkflowId: string;
  workflows: BoardWorkflowDefinition[];
  taskWorkflowIds: Record<string, string>;
}

/** A typed custom-field rejection surfaced by the PATCH endpoint (KTD-13). */
export interface CustomFieldRejection {
  code: "no-fields-defined" | "unknown-field" | "type-mismatch" | "enum-violation";
  fieldId: string;
  detail: string;
}

/**
 * Patch a task's custom field values (U13/KTD-14). The server validates the
 * patch against the task's workflow field schema and returns the updated task;
 * a validation failure surfaces as a 400 carrying `{ fieldId, code, detail }`.
 * A `null` value for a field deletes it.
 */
export function updateTaskCustomFields(
  id: string,
  customFields: Record<string, unknown>,
  projectId?: string,
): Promise<Task> {
  return api<Task>(withProjectId(`/tasks/${id}/custom-fields`, projectId), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ customFields }),
  });
}

/** Fetch the multi-lane board metadata (U9). When the flag is OFF the server
 *  returns `{ flagEnabled: false }` and the board renders its legacy form.
 *
 *  FNXC:BoardWorkflows 2026-10-01-21:51: `partial` asks the server to answer for `taskIds` ONLY.
 *  Without it the server unions the named ids onto a full current-task scan, so naming ids saved
 *  nothing (14.2 s measured for a request naming ONE card, answering 241). Partial answers are
 *  patches — see `mergePartialBoardWorkflows` — and are only valid together with `taskIds`, which is
 *  what the server requires too.
 */
export function fetchBoardWorkflows(
  projectId?: string,
  options?: FetchOptions & { taskIds?: readonly string[]; partial?: boolean; scope?: "lanes" },
): Promise<BoardWorkflowsPayload> {
  const basePath = withProjectId("/tasks/board-workflows", projectId);
  const separator = basePath.includes("?") ? "&" : "?";
  /*
  FNXC:BoardBootRequestSet 2026-11-08-03:34 (RUFU-493): `scope=lanes` asks for the lane vocabulary only,
  which is the whole question a workflow switcher asks. It is legal ONLY without ids - the server ignores
  it when ids are named, because a caller that names ids wants a mapping, not a vocabulary.

  FNXC:BoardBootRequestSet 2026-11-08-05:30 (RUFU-493 code review, P0):
  Every parameter is appended as a LIST ITEM joined by `&` after the ONE separator, because a query
  string is not a chain of separators. The first cut of the lanes scope rewrote its own leading `&` into
  a `?` and emitted `/tasks/board-workflows?projectId=X?scope=lanes`, which a URL parser reads as
  `projectId="X?scope=lanes"` with `scope` absent. Two failures followed from one character: the server's
  lane-only branch never fired (so the switcher still paid the whole current-task scan the scope exists to
  avoid), and project resolution asked for a project literally named `X?scope=lanes`, so the switcher's
  read answered nothing and the lane drop-down silently disappeared. A test could not see it: the route
  test builds its own URL, the switcher tests mock this function, and a substring check on `scope=lanes`
  matches the corrupted line. Hence the shape is asserted on PARSED `searchParams`, never on a substring.
  */
  const taskIds = [...new Set(options?.taskIds ?? [])].sort();
  const params: string[] = [];
  if (taskIds.length > 0) {
    params.push(`taskIds=${encodeURIComponent(taskIds.join(","))}`);
    if (options?.partial) params.push("partial=1");
  } else if (options?.scope === "lanes") {
    params.push("scope=lanes");
  }
  const path = params.length > 0 ? `${basePath}${separator}${params.join("&")}` : basePath;
  return dedupe(path, () => api<BoardWorkflowsPayload>(path), options);
}


