---
"@runfusion/fusion": minor
---

summary: `fn task close-outside --dry-run` answers whether a card may close, and writes nothing.
category: feature
dev: `closeTaskOutsideWorkflow` gained `dryRun`, which short-circuits at the write site only. A refused dry run returns the same refusal a live run returns, so the preview can never disagree with the attempt. The agent-transport refusal now guards the write only, so an agent can diagnose a batch it is not allowed to close.
