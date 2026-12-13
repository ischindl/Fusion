/*
FNXC:TaskPauseReasonLeaf 2026-12-13-14:01 (RUFU-1066):
Browser-safe home for the engine-authored in-review stall park pause reason.

The dashboard's card face has to recognize the park this reason marks (a card paused with this reason
whose blocker sentence is the canonical stale-content one reads as a review re-check, not a plain
pause), and the dashboard production bundle aliases the `@fusion/core` root to the types-only leaf —
so the constant needs a home `types.ts` can re-export without dragging a Node-heavy module into the
client bundle. This mirrors agents/agent-pause-reasons.ts (RUFU-247): the vocabulary lives in a core
leaf so the writing lane, the CLI, and every rendering surface read one spelling.

The definition moved here byte-identically from tasks/manual-retry-reset.ts, which re-exports it, so
every existing import path (core index.ts, index.gate.ts, engine lanes, relative core imports) keeps
resolving to the same binding. Sibling engine-authored pause-reason constants stay in
manual-retry-reset.ts until a browser surface needs them — this card moves exactly what its own port
consumes, nothing more.
*/

export const IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON = "in-review-stall-deadlock";