---
"@runfusion/fusion": patch
---

summary: Agent memory writes now target the agent whose memory the session's prompt inlined; mismatches refuse loudly.
category: fix
dev: resolveSessionMemoryIdentity (packages/engine/src/agents/session-memory-identity.ts) names the session's single durable memory identity and both the executor prompt's inlined memory section and fn_memory_append's agent-scope target consume it; an undeclared or mismatched append target is refused with both agent ids and both .fusion/agent-memory/<id>/MEMORY.md paths. Heartbeat and triage lanes route through the same resolver without prompt-byte changes.