# RUFU-1424 — Topology Findings: `managed_docker_nodes`, Role/Config Layer, Deterministic Node Identity

<!--
FNXC:TopologyFindings 2026-12-21-00:10:
This document records the operator's three topology findings from RUFU-1424 and pins them against
drift. Each finding preserves the operator's original Slovak clause verbatim, gives an English
gloss, lists verified file-level evidence with re-measured line anchors, and states an explicit
scope boundary. The document is indexed in docs/README.md and pinned by a docs-contract test
(packages/dashboard/src/__tests__/topology-findings-docs.test.ts) so the record cannot silently
disappear. No runtime behavior changes; implementation of finding 3 stays owned by RUFU-1412.
-->

## Finding 1 — `managed_docker_nodes` is node provisioning, not a workflow sandbox

**Operator clause (verbatim):** "managed_docker_nodes je node provisioning (nie workflow sandbox)"

**English gloss:** The `managed_docker_nodes` table and its tooling are a *node provisioning*
mechanism — they describe and manage Docker containers that *become* Fusion registry nodes. They
are not, and have no relationship to, the workflow sandbox/isolation layer.

**Evidence:**

- `packages/core/src/postgres/schema/central.ts:205` — the `managedDockerNodes` table
  (`central.managed_docker_nodes`) stores provisioning specs: `imageName`, `imageTag`,
  `containerId`, `status` (default `creating`), `hostConfig`, `envVars`, `volumeMounts`,
  `resourceSizing`, `extraClis`, `persistentStorage`, `reachableUrl`, `apiKey` (schema fact only,
  never a value), `errorMessage`, `createdAt`, `updatedAt`. Its `nodeId` column is a foreign key
  to `nodes.id` (`onDelete: set null`), linking a provisioned container to a registry node row.
  This is a provisioning specification, not an execution-isolation record.
- `packages/core/src/docker/docker-provisioning.ts:19` — `DockerProvisioningService` is a service
  that provisions Docker-based Fusion nodes. Its `provision()` method (line 27) pulls or validates
  the image, creates and starts the container, and manages its lifecycle (`deprovision()` at
  line 222). Direct evidence that this is container provisioning for nodes.
- `packages/dashboard/src/routes/register-docker-node-routes.ts` — the `/api/docker-nodes` routes
  (GET at line 266, POST at line 283, GET by id at line 341) plus `/api/docker/contexts` (line 96)
  and `/api/docker/test-connection` (line 108) are the dashboard-side configuration surface for
  managed nodes, linking them to `NodeConfig` registry rows.

**Scope boundary:** The workflow-isolation/sandbox seam is the separate
`packages/engine/src/sandbox/` domain (`SandboxBackend` types, bubblewrap/sandbox-exec/container
backends, documented in `docs/sandbox.md`). It has no relationship to the `managed_docker_nodes`
table. This finding corrects a possible misreading; it removes nothing and renames nothing.

## Finding 2 — The dashboard belongs to the role/config layer

**Operator clause (verbatim):** "dashboard patri do role/config vrstvy"

**English gloss:** In the topology defined by the shared-mesh protocol and the multi-node scaling
roadmap, the dashboard process is the *configuration and role plane* — it serves settings,
membership, and provisioning configuration, plus visibility. It is not itself an execution node
role nor an isolation layer.

**Evidence:**

- `docs/shared-mesh-protocol.md:7` — the canonical multi-node contract states that durable project
  state is shared PostgreSQL while mesh HTTP is membership, optional auth material, and execution
  ownership — not a second database. Line 28 lists the non-goal of treating embedded Postgres as a
  multi-host shared backend.
- `docs/roadmap-shared-multi-node-scaling.md` — the "Target deployment topology" section (line 35)
  defines the progression from single machine to connected multi-device to shared multi-node to
  coordinated robustness.
- `packages/dashboard/src/routes/register-docker-node-routes.ts` — the docker-nodes route registrar
  (lines 96, 108, 266, 283, 341) is dashboard-side configuration/plumbing for managed nodes.
- `packages/core/src/engine-node-identity.ts:119` — `resolveNodeRunMode` derives node ROLES
  (master/full/slave) from the registry row type plus assigned project ids, and
  `resolveConfiguredNodeName` (line 53) resolves the configured identity. The dashboard is not
  itself an execution node role; roles are derived from registry rows and project assignments.

**Scope boundary:** The dashboard sits in the configuration/role layer of the topology. Durable
state lives in shared PostgreSQL; execution ownership lives in engines. The dashboard serves
configuration and visibility, not execution or isolation.

## Finding 3 — Node identity must be deterministic

**Operator clause (verbatim):** "node identity musi byt deterministicka"

**English gloss:** Node identity must be stable across restarts and re-registrations, and derivable
from the node's configured identity (configured name / `FUSION_NODE_NAME` / `FUSION_NODE_ID`), never
re-minted per registration.

**Evidence — current non-deterministic producers (violation sites for future work):**

- `packages/core/src/central/central-core.ts:953` — `registerNode` mints `node_${randomUUID()...}`.
- `packages/core/src/central/central-core.ts:1177` — the managed-docker-node id `dn_${randomUUID()...}`.
- `packages/core/src/engine-node-identity.ts:16` — `resolveEngineNodeId()` falls back to a
  `hostname()-pid` synthetic id when `FUSION_NODE_ID` is unset; this changes after restart.

**Positive evidence (configured identity resolution):**

- `packages/core/src/engine-node-identity.ts:53` — `resolveConfiguredNodeName()` prefers
  `FUSION_NODE_NAME`, then `FUSION_NODE_ID`, and returns `undefined` when neither is set (it never
  falls back to a synthetic id).
- `packages/core/src/engine-node-identity.ts:13` — `resolveEngineNodeId()` uses `FUSION_NODE_ID`
  when configured, with the `hostname()-pid` fallback as the non-deterministic case.

**Explicit non-violation:** `resolveEngineIncarnationId()` (`packages/core/src/engine-node-identity.ts:20`)
mints a per-process UUID. This is deliberately an *incarnation discriminator* — it distinguishes a
restarted slot from its predecessor — and is **NOT** a node-identity violation. The finding must
not be over-applied to it.

**Scope boundary:** This card records the invariant only. The implementation of deterministic node
identity is owned by RUFU-1412's identity-resolution scope (Scope A: node-identity resolution for
the claim/assignments flow; Scope B: shared-DB node configuration; Scope C: the claim producer;
Scope D: measured end-to-end verification), cross-referenced here in prose only. No dependency
edge is created.

## Related Work

- **RUFU-1412** — end-to-end delegation to a remote node: identity resolution + shared-DB
  configuration + claim producer + measured verification. Owns the implementation of finding 3's
  invariant. Referenced as prose context only; no dependency edge.
- **RUFU-961** — honest node naming. Related implementation card; referenced as prose context only;
  no dependency edge.
