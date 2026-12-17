/*
FNXC:GithubTrackingReconcile 2026-09-15-15:19:
Delete-path callers need a drift-proof way to recognize task-log refusals because the reconciler
selects rows that are unloggable by construction. Keep the stable suffix compatible with the
historical archived wording while core remains the single source of current messages.
*/
export const TASK_LOG_READ_ONLY_SUFFIX = "logging is read-only";

export function buildTaskLogReadOnlyMessage(taskId: string): string {
  return `Task ${taskId} is deleted or historical — ${TASK_LOG_READ_ONLY_SUFFIX}`;
}

export function buildTaskNotFoundMessage(taskId: string): string {
  return `Task ${taskId} not found`;
}

/*
FNXC:TaskLogAppendProof 2026-12-17-15:30 (RUFU-817):
The not-persisted refusal is deliberately OUTSIDE the benign-refusal vocabulary above. It says the write
was ATTEMPTED and the persisted state cannot confirm it - a concurrent writer may have replaced the
entry - so it must never end with TASK_LOG_READ_ONLY_SUFFIX and never match the not-found shape:
`isTaskLogWriteRefusal` answers false and `safeLogTaskEntry`/`reportTaskListenerFailure` keep rethrowing.
The wording names the task, states the loss, and tells the operator to re-run; no automatic retry is
allowed inside the CLI because a refused append is not provably absent and a retry could duplicate the note.
*/
export function buildTaskLogNotPersistedMessage(taskId: string): string {
  return `Task ${taskId} task log entry did not land: the append could not be confirmed in the card's persisted history (a concurrent write may have replaced it). Re-run the command to record the note.`;
}

export function isTaskLogWriteRefusal(error: unknown, taskId?: string): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.length === 0 || (taskId !== undefined && !message.includes(`Task ${taskId} `))) return false;
  return message.endsWith(TASK_LOG_READ_ONLY_SUFFIX) || /^Task .+ not found$/.test(message);
}
