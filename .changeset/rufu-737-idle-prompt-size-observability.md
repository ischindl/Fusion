---
"@runfusion/fusion": minor
---

summary: An idle heartbeat now shows its real prompt size in the agent prompt-size chart instead of 0.
category: fix
dev: The idle pre-flight turn persists the exact bytes it sent onto its own run row (`systemPrompt` / `executionPrompt`, same 100k truncation as the full path) and writes the same `prompt-size` log line with `template: "idle-preflight"`. Nothing else about the tick changes: the verdict vocabulary, the zero tool calls, and the wake-cursor acknowledgement are byte-unchanged, and a `WORK` tick still persists only the full briefing's prompt pair.
