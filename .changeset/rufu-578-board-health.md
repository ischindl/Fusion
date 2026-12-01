---
"@runfusion/fusion": minor
---

summary: Add `fn board health`, which reports one verdict plus every measured floor and encodes severity in the exit code.
category: feature
dev: `fn board health [--window-minutes <n>] [--json]` prints one evidence line per floor (movement in the window, review queue depth, review cards the merge door refuses, stall-parked cards, live executing cards) over this project's resolved lanes, and exits 0 only for BOARD MOVING (1 ACTION DUE, 2 BOARD UNKNOWN, 3 BOARD QUIET). A floor that could not be measured prints as `unmeasured` with a named reason and suppresses the good verdict rather than counting as zero; a board that completed nothing in the window while holding live work is reported as ACTION DUE, never as healthy. Agent sessions get the same read as the `fn_board_health` tool.
