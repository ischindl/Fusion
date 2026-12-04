---
"@runfusion/fusion": patch
---

summary: Hold/release sweep on a big board stops spending its whole budget reading finished cards.
category: fix
dev: The scheduler tick now splits its one board read by lane — live lanes keep the audited `SWEEP_READ_FIELDS` declaration, complete-role lanes are read declaring no wide field at all. Measured on a 1 102-card project, the terminal lane carried 82 % of the `workflow_step_results` bytes (8 603 kB of 9 843 kB) and 2 338 kB of `description`, while the tick's five consumers read `id`, `column`, `status` and the pause pair from such a row. A lane carrying a live-work role is never lightened, and a vocabulary that cannot be read lightens nothing.
