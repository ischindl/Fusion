---
"@runfusion/fusion": minor
---

summary: Close a card delivered outside the workflow with `fn task close-outside` or `fn_task_close_external`.
category: feature
dev: Writes a durable `outsideWorkflowClosure` record and discharges only pre-merge gates that never ran; a card with undelivered commits in its own checkout is refused. New agent policy category `outside_workflow_closure` defaults to require-approval under every preset, and the pi-extension tool's redeemed approval id is handed to the store only by the gate that consumed it, never by a tool parameter.
