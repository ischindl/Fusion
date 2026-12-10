---
"@runfusion/fusion": patch
---

summary: Remote nodes resolve their own path mapping for the runtime working directory on shared databases.
category: fix
dev: CentralCore.resolveLocalProjectWorkingDirectory now resolves the machine's own central.nodes registry row (resolveLocalRegistryNodeId, FUSION_NODE_NAME/FUSION_NODE_ID) instead of the shared type="local" row, which on a shared database is the central's identity; a named node previously booted engines at the central's checkout path (EACCES, misreported as "blocked by lockfile"). Unnamed processes keep the exact prior behavior. Pinned by packages/core/src/__tests__/central-local-working-dir-identity.test.ts.
