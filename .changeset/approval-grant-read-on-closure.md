---
"@runfusion/fusion": patch
---

summary: An approval you already granted is now read back — no second approval request for the same decision.
category: fix
dev: Two reads were missing on the approval path. (1) The permanent-agent gate looked up only PENDING requests, so once the operator decided, the row was invisible and the next gated call minted a duplicate request for the same decision; the context gained status-aware `findApprovalRequestByDedupeKey` + `markApprovalCompleted` (wired on the chat, executor, triage and heartbeat surfaces) and the gate now consumes an approved grant once, refuses a denied one without a new request, and re-mints only after the approval-grant TTL. (2) `fn_task_close_external` consulted its redeemed-grant resolver only when the caller named no reference at all, so a retry carrying a comment id never saw the click; it now gathers the grant on every call that does not name an approval request itself and lets the store's proof-strength ladder decide.
