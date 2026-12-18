---
"@runfusion/fusion": patch
---

summary: A card waiting behind a finished blocker whose work already landed now resumes instead of being refused again.
category: fix
dev: reconcileTaskOverlapWaits now retires the durable file-scope overlap obligation to the terminal `ready` phase when the predecessor's release face has spoken and every observed delivery is concrete, so the acquisition gate no longer refuses the waiting card a second time and no execution-rearm strike is spent. The retired row stays inside the pending-obligation vocabulary and keeps its claim and retained `landedSha` snapshot as a forensic record; no later pass re-proves freshness for it, and the kept claim lets a real executor entry acknowledge the retained briefing once so the row reaches `delivered`. Each retirement writes one History line on the card and one `task:overlap-wait-released` audit row; that event gained a fixed `source` facet naming the producing lane. Holders still in a WIP lane or keeping an unmerged checkout are untouched.
