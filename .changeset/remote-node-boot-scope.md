---
"@runfusion/fusion": patch
---

summary: Remote nodes boot engines only for projects mapped to them; serve's fallback arm no longer kills the process.
category: fix
dev: ProjectEngineManager.filterBootableProjects restricts engine boot to path-mapped projects when the machine's own registry row is type="remote" (shared-DB workhorse flip measured a 27-project boot storm with CONNECTION_ENDED pool failures); serve.ts resolvePrimaryEngine's fallback ensure() was the one uncaught arm - a single project failure exited 1 into a docker crash loop. Central/unnamed identities keep the exact prior behavior; broken reads fail safe. Pinned by packages/engine/src/__tests__/remote-node-boot-filter.test.ts (6 cases) + project-engine-manager.test.ts 84/84.
