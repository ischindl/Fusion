/*
FNXC:StaleContentBlockerLeaf 2026-12-13-14:01 (RUFU-1066):
Browser-safe home for the canonical stale-content approval blocker sentence and its classifier.

Why a leaf and not a re-export inside merge/task-merge.ts: the dashboard's production bundle aliases
the `@fusion/core` root to the types-only leaf (packages/dashboard/vite.config.ts), and the card-face
stale-content park copy needs both of these as VALUES. Routing them through task-merge.ts would drag
the whole merge-door graph into the client bundle, and a root-barrel value import silently resolves to
undefined in the shipped bundle (the RUFU-220/RUFU-286 shape). The repo's established answer for a
dashboard-needed core value is a small leaf with no runtime imports that `types.ts` re-exports
(agents/agent-pause-reasons.ts, chat/chat-liveness.ts, agents/heartbeat-recovery-state.ts).

The definitions moved here byte-identically from merge/task-merge.ts, which re-exports them, so every
existing import path (core index.ts, index.gate.ts, engine barrels, relative core imports) resolves to
the same binding. The wording is a named contract: four production sites and three merge doors classify
this blocker after it is wrapped in their own error text, and an editorial change here would silently
disable stale-content recovery at every door.

FNXC:PreMergeApproval 2026-09-06-00:11 (moved verbatim with the definition):
Four production sites and three merge doors classify this blocker after it is wrapped in their
own error text. Keeping the wording as a named contract prevents an editorial change from silently
disabling stale-content recovery at every door.
*/

export const STALE_CONTENT_APPROVAL_BLOCKER =
  "task has a pre-merge approval recorded against different content";

/** True when a merge door or terminal park reports an approval against superseded content. */
export function isStaleContentApprovalBlocker(blocker: string | undefined | null): boolean {
  return typeof blocker === "string" && blocker.trim().endsWith(STALE_CONTENT_APPROVAL_BLOCKER);
}