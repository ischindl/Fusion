---
"@runfusion/fusion": patch
---

summary: Show a banner when the live connection behind a login proxy silently stops updating, with cause and one reload.
category: fix
dev: New client classification authority in app/utils/live-transport-health.ts (closed enum proxy-session-lost / fusion-session-lost / transport-healthy / unknown plus producer-side delivery-stalled); SSE bus, resilient streams, and both WebSocket consumers report into it, and auth.ts routes swallowed non-JSON/redirect /api/* answers to it instead of returning silently.