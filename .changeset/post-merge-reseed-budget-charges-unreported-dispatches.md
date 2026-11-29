---
"@runfusion/fusion": patch
---

summary: Stop runaway post-merge gate re-dispatches and tell the operator when a gate can never report.
category: fix
dev: The re-seed clamp counts max(counted re-seed markers, dispatches the gate never reported on) on both the missing-evidence and rejected-evidence arms, anchored on the gate's last report instant so evidence-producing rechecks stay uncharged. The merge pump and the post-merge recovery passes now surface a terminal refusal through the existing unreachable-gate notice instead of discarding it. `manualRetry` still overrides the clamp and nothing else.
