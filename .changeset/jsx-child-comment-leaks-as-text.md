---
"@runfusion/fusion": patch
---

summary: Merge-phase rows no longer print source-code comments on the board.
category: fix
dev: The phase list asserts structurally that a row's children are elements or whitespace, so a block comment written in JSX child position (valid TSX, rendered as text) fails the suite instead of shipping.
