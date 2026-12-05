---
"@runfusion/fusion": patch
---

summary: A workspace card whose work already landed on main can finish instead of being refused forever.
category: fix
dev: The workspace main-checkout completion guard gains a fourth delivery surface — every task-attributed commit contained in both the acquired `fusion/<id>` task branch and the member main checkout is accepted, recorded as `already-landed` on the existing `worktree:workspace-main-checkout-edit` event, plus a `sourceMetadata.mainCheckoutLanded` episode. No new refusal reason is added, `main_checkout_edit` still refuses a commit that is on main but not on the task branch, and no landing provenance (`landedSha`, `mergeDetails.workspaceLandedShas`, merge confirmation) is written by the guard. `fn task reconcile` and the dashboard retry route now report a missing card as `task-not-found` rather than `not-in-review`.
