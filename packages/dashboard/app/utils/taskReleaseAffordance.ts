/*
FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
The operator's release control renders ONLY from the server verdict. `releaseGate` is attached to
hold-lane rows by the GET /api/tasks list enrichment (evaluateTaskReleaseGate), and the promote
endpoint re-arbitrates every press under the same authority as the hold/release sweep. This
predicate is deliberately a pure read of ONE field: no column-id literals, no local trait
arithmetic, no `blockedOnApproval` reasoning. A second client-side authority is exactly what made
the reviewBypass duplicate drift in both directions (RUFU-179) — server answers, UI renders.

A card with no verdict (not held, no release target, or the enrichment truncated its lane) gets
`available: false` and the host omits the item entirely; a verdict blocked with `promoteBlocked:
true` still renders ENABLED, because the server answers with a reason-specific refusal and hiding
on a derived verdict is the unreachable-escape class this card exists to close.
*/
import type { Task } from "@fusion/core";

export interface ReleaseAffordance {
  /** True exactly when the row carries a server release verdict with a non-empty release target. */
  available: boolean;
  /** The server-computed destination column, when a verdict named one. Never chosen by the client. */
  targetColumn?: string;
}

export function resolveReleaseAffordance(task: Task): ReleaseAffordance {
  const target = task.releaseGate?.releaseTargetColumn;
  if (typeof target !== "string" || target.length === 0) {
    return { available: false };
  }
  return { available: true, targetColumn: target };
}