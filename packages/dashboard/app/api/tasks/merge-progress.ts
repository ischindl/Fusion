/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Client for `GET /api/tasks/:id/merge-progress`. Rides the shared `api()` client (read scheduler,
dedupe, token header, gateway classification) rather than a bare `fetch`, so this read is queued and
circuit-broken like every other board read instead of bypassing the single-queue scheduler.

`availability` is part of the payload and never an HTTP status: a store whose audit table cannot be
read answers 200 with `availability: "audit-store-unavailable"`, because the card must be able to say
"I cannot read this" instead of "nothing happened".
*/
import type { TaskMergeProgress } from "@fusion/core";
import { api } from "../client/client.js";
import { withProjectId } from "../client/health.js";

export function fetchTaskMergeProgress(taskId: string, projectId?: string): Promise<TaskMergeProgress> {
  const path = `/tasks/${encodeURIComponent(taskId)}/merge-progress`;
  return api<TaskMergeProgress>(withProjectId(path, projectId));
}
