---
"@runfusion/fusion": minor
---

summary: A completion claim citing a commit the repository cannot corroborate now holds the card instead of closing it.
category: feature
dev: New guard `merge/completion-claim-evidence-guard.ts` runs at `fn_task_done` intake (commit existence only) and at finalization (ancestry, then the squash landing proof plus commit ownership), so squash-landed cards are unaffected. Refusals carry the class token `completion-claim-evidence-unproven:` on the card, notify the Mailbox once per window, and record run-audit event `task:completion-claim-evidence-refused` with ids, counts and closed enums only.
