---
"@runfusion/fusion": minor
---

summary: Comments can declare a spec change (--replan): routed to the planner and the card is re-queued for replanning.
category: feature
dev: Adds TaskCommentIntent ("note" | "spec-change") to the comment delivery seam. The CLI gains --replan on task comment/steer, the dashboard comment/steer routes accept a typed replan field, and the Comments-tab composer gains a labelled checkbox. When a spec-change delivery lands, the host writes the durable re-entry in place (status needs-replan plus the specChangeReplanRequest episode, reusing the preserved-plan supersession patch); the bounded self-healing sweep reconcile-spec-change-replan-requests is the recovery owner. Audit rows task:spec-change-reentry and task:spec-change-reentry-no-action carry ids/counts/fixed enums only, and the task:comment-delivery pair gains one additive intent key.