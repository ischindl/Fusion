---
"@runfusion/fusion": patch
---

summary: Lane-capability sweep names every deferred card and no longer rebinds planning-owned cards mid-wait.
category: fix
dev: reconcile-lane-capability-misbind now counts every exit under a closed LaneCapabilityDeferReason set; the aggregate -no-action row is written whenever the pass examined cards and changed none, naming candidateIds (cap 20) with per-reason deferredBy counts; candidate-threw and rebind-not-stuck narrate on the card via a deduped 6h History line; a planning-lane exemption (the RUFU-766 review-skip analogue) holds cards in their own workflow's planning lanes with planning-capable owners; the wrapper's !agentStore bail emits one named row per process.
