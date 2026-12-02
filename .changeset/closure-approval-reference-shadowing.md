---
"@runfusion/fusion": patch
---

summary: `fn_task_close_external` now reads an approved approval request even when the call also carries a comment id.
category: fix
dev: The store's authorization-reference ladder returned on the first reference PRESENT instead of the first one PROVED, so a call carrying both `operatorCommentId` and `approvalRequestId` was decided by the comment and the approvals row was never read — `principal-not-authorized` against a request the operator had already approved. The ladder is now ordered by proof strength (approval request > operator chat message > comment) and falls through on a carrier that fails to resolve or is unreadable; the History line names the reference that actually carried the closure. A comment-only carry still requires the explicit policy `allow`.
