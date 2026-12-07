---
"@runfusion/fusion": patch
---

summary: One incomplete audit diagnostic no longer throws away the unrelated audit rows filed beside it.
category: fix
dev: Four engine emitters now bind both NOT NULL identity columns (agent id + a synthetic run id); the sink shapes every row at submit, repairing a blank identity with a queryable `unattributed` sentinel (`identityRepaired`) and isolating a row the insert could never accept under its own `row-rejected:<field>` reason (`rowRejected`) instead of letting it destroy its coalesced batch of up to 50. Dead-letter replay classifies those rows before offering a transaction, degrades a refused batch row by row, and quarantines permanently uninsertable rows with a named code instead of re-refusing them forever.
