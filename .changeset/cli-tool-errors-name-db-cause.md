---
"@runfusion/fusion": patch
---

summary: Board tool failures now name the database reason behind the SQL instead of only the statement.
category: fix
dev: Every store or database failure render in `packages/cli/src/extension.ts` whose text is not also a classification input - the shared tool wrapper, the mission/goal/feature handlers, the agent-policy gate's policy denial, `fn_task_plan`, `fn_delegate_task`, and `fn_board_health`'s unreadable-read verdict - goes through `summarizeErrorForOperator`, so Drizzle's innermost `cause` leads and the statement survives as a truncated `(while running: ...)` clause. Single-frame errors and typed refusals render byte-identically. The store-boot family (`startStoreBoot`'s cooldown record, its deadline classifier, the gate's boot denial) stays raw on purpose: a later caller classifies stall-versus-broken off that exact string. The raw spellings are capped by a count ratchet in `extension-store-cause-chain.test.ts`. See docs/diagnostics.md.
