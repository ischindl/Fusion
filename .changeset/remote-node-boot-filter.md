---
"@runfusion/fusion": patch
---

summary: Remote nodes boot engines only for projects mapped to them; serve no longer dies on one failed project.
category: fix
dev: ProjectEngineManager.filterBootableProjects restricts boot/reconciliation to path-mapped projects when the machine's own registry row is type="remote" (measured 2026-12-10: a 27-project boot storm on the shared DB caused pool saturation and, via serve's unguarded fallback arm, a crash loop). serve.ts resolvePrimaryEngine fallback arm now catches like the other two arms. Pinned by packages/engine/src/__tests__/remote-node-boot-filter.test.ts.
