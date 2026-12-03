/*
FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232):
Terminal-lane vocabulary is owned by `@fusion/core` (the reconciliation pass and the execution gate must answer
from one rule). This module re-exports it so the engine's overlap consumers — the resume analysis and the
resume gate — import terminality and the rest of their overlap vocabulary from one place instead of pairing a
core barrel import with a private lane list, which is the shape this card removed.
*/
export {
  TERMINAL_LANE_FALLBACK,
  isTerminalLaneColumn,
  resolveTerminalLaneColumns,
  type TerminalLaneContext,
} from "@fusion/core";
