/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
A board write that loses the store-boot race used to report the wrapper's OWN 60 000 ms watchdog
sentence through the boot-stall classifier (BOOT_DEADLINE_CLASS matches any "timed out after Nms"),
so the caller was told to retry a mutation that had landed anyway — the measured duplicate-card
incident (two byte-identical refine cards minted by two timed-out `fn_task_refine` calls). This
module is the ONE place that decides which registered tools mutate the board, so the wrapper can
type a mutation's answer by what the tool DOES rather than by the prose of an error message, and
so a newly registered tool cannot silently keep today's answer: the census completeness test
enumerates the registry and refuses an unclassified name.
*/

/**
 * The explicit write set: every registered extension tool whose `execute` mutates board, agent,
 * mission, goal, workflow, or skills state. A tool NOT in this set is a read and keeps today's
 * timing and wording byte-identically. Reconciled against the registration list in extension.ts
 * (symbol grep by `name: "fn_`), not against a hand-typed wish list.
 */
export const MUTATING_EXTENSION_TOOLS: ReadonlySet<string> = new Set([
  // Agent writers
  "fn_agent_create",
  "fn_agent_delete",
  "fn_agent_evaluation_followup",
  "fn_agent_set_instructions",
  "fn_agent_start",
  "fn_agent_stop",
  "fn_agent_update",
  "fn_delegate_task",
  // Experiment / skills writers
  "fn_experiment_finalize",
  "fn_skills_install",
  // Feature writers
  "fn_feature_add",
  "fn_feature_delete",
  "fn_feature_link_task",
  "fn_feature_repair_validation",
  "fn_feature_repoint_task",
  "fn_feature_set_status",
  "fn_feature_unlink_task",
  "fn_feature_update",
  // Goal writers
  "fn_goal_archive",
  "fn_goal_create",
  // Milestone writers
  "fn_milestone_add",
  "fn_milestone_delete",
  "fn_milestone_update",
  // Mission writers
  "fn_mission_backfill_assertions",
  "fn_mission_clear_blocked",
  "fn_mission_create",
  "fn_mission_delete",
  "fn_mission_link_goal",
  "fn_mission_reconcile",
  "fn_mission_set_status",
  "fn_mission_unlink_goal",
  "fn_mission_update",
  // Slice writers
  "fn_slice_activate",
  "fn_slice_add",
  "fn_slice_delete",
  // Task lifecycle / mutation writers
  "fn_task_archive",
  "fn_task_attach",
  "fn_task_boost",
  "fn_task_bypass_review",
  "fn_task_close_external",
  "fn_task_create",
  "fn_task_delete",
  "fn_task_duplicate",
  "fn_task_import_github",
  "fn_task_import_github_issue",
  "fn_task_import_gitlab_group_issues",
  "fn_task_import_gitlab_merge_requests",
  "fn_task_import_gitlab_project_issues",
  "fn_task_park_for_operator",
  "fn_task_pause",
  "fn_task_plan",
  "fn_task_refine",
  "fn_task_retry",
  "fn_task_unarchive",
  "fn_task_unpause",
  "fn_task_update",
  // Workflow writers
  "fn_workflow_create",
  "fn_workflow_delete",
  "fn_workflow_select",
  "fn_workflow_settings",
  "fn_workflow_step_resume",
  "fn_workflow_update",
]);

/** Whether a registered tool mutates state. The wrapper's answer typing keys on this, never on prose. */
export function isMutatingExtensionTool(name: string): boolean {
  return MUTATING_EXTENSION_TOOLS.has(name);
}

/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
After the whole-`execute` watchdog expires, the wrapper observes the abandoned operation for at
most this window and reports the outcome it actually observed (landed / not-landed / unknown-in-
flight) instead of a retry hint it cannot vouch for. The window is code-owned, not tunable per
call; tests override it through the exported test seam so the observation is provable without a
wall-clock sleep. No budget value elsewhere changes: this window is additive observation, not a
new ceiling on the operation itself.
*/
export const ABANDONED_OUTCOME_GRACE_MS = 5_000;

/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
The settled-result id allowlist. A landed answer may name an id ONLY from these keys of the
settled result's `details` object, and only when the value is a short string — user content, task
descriptions, or free text are unrepresentable by construction, because the extractor reads no
other key and copies no other value.
*/
export const SETTLED_RESULT_ID_KEYS: readonly string[] = [
  "taskId",
  "newTaskId",
  "id",
  "missionId",
  "goalId",
  "sliceId",
  "featureId",
  "workflowId",
  "agentId",
];

/** One row of the budget census: which budget guards which surface, and the symbol that owns it. */
export interface BudgetCensusEntry {
  /** Stable id for the census row. */
  id: string;
  /** The code-owned constant that IS the budget. The census quotes the symbol, never re-declares the value. */
  ownerSymbol: string;
  /** Module that owns the constant, so a rename is greppable to its author. */
  ownerModule: string;
  /** Which surface this budget guards and what an expired budget means to its caller. */
  guards: string;
}

/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
The census the card's closure item 3 demands: every write surface's guarding budget, named by its
owner symbol. Values are NOT re-declared here — a census that restated 30_000 would drift the day
the owner changes it; the completeness test pins the extension-owned values by importing the
constants themselves, and the core-owned symbols are asserted to exist by name. The planning-
lifecycle lock row exists because the family's prose never named it: its 5 000 ms refusal
(composed by `planningLifecycleLockTimeoutMessage`) used to be misread as a boot stall by the
message classifier this card narrows.
*/
export const BUDGET_CENSUS: readonly BudgetCensusEntry[] = [
  {
    id: "store-open",
    ownerSymbol: "EXTENSION_STORE_BOOT_TIMEOUT_MS",
    ownerModule: "packages/cli/src/extension.ts",
    guards: "The extension TaskStore boot race every cold tool call joins; expiry is a real boot stall answered with the shipped retry instruction.",
  },
  {
    id: "boot-failure-cooldown",
    ownerSymbol: "BOOT_FAILURE_COOLDOWN_MS",
    ownerModule: "packages/cli/src/extension.ts",
    guards: "The backoff window after a failed or abandoned boot; a caller inside it is refused with the cooldown sentence, not re-charged a boot budget.",
  },
  {
    id: "execute-watchdog",
    ownerSymbol: "EXTENSION_TOOL_TIMEOUT_MS",
    ownerModule: "packages/cli/src/extension.ts",
    guards: "The whole-`execute` tool watchdog (60 000 ms default). Its expiry is the wrapper's OWN budget: for a mutating tool the abandoned write is observed and its outcome reported, never answered as a boot stall.",
  },
  {
    id: "planning-lifecycle-lock",
    ownerSymbol: "DEFAULT_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS",
    ownerModule: "packages/core/src/postgres/advisory-locks.ts",
    guards: "The planning-lifecycle advisory lock acquisition budget (5 000 ms, composed by planningLifecycleLockTimeoutMessage). Its refusal is lock contention with a named budget, never a boot stall and never a bare refusal.",
  },
  {
    id: "duplicate-guard-window",
    ownerSymbol: "FINGERPRINT_WINDOW_DEFAULT_MS",
    ownerModule: "packages/core/src/duplicates/duplicate-guard.ts",
    guards: "The deterministic duplicate guard's fingerprint window (600 000 ms). The create path runs the guard; the refine path does NOT (census finding B3, filed as follow-up, not fixed here) — an honest abandoned-write ack is the dedup mechanism refine currently relies on.",
  },
];