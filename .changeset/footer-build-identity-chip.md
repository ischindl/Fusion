---
"@runfusion/fusion": minor
---

summary: Add a footer chip showing the running UI and engine build SHAs side by side with a match/mismatch/unknown state.
category: feature
dev: New `GET /api/build-info` route backed by a once-at-startup `version.json` stamp (server) and the engine singleton's published `.fusion/engine-build-info.json` identity file (engine). Unpublished or unreadable identity reports `null` ("unknown"), never a fabricated match. The engine process publishes its identity beside its lock in `acquireEngineSingleton` and retires it on release.
