---
"@runfusion/fusion": minor
---

summary: Refuse squashes whose landed content exists in neither parent, before the integration branch advances.
category: feature
dev: New deterministic read-only detector (packages/engine/src/merge/squash-content-provenance.ts) names `unproven-content` findings; enforced by the shared squash-gate entry point on the live merge lane (single-repo and workspace), the stranded clean-room recovery, and orphan rehome. Reuses the existing `postMergeAuditMode` setting (default `warn`): `block` refuses with `merge:content-provenance-violation` audit row, `warn` logs and lands, `off` skips. Refuse-never-repair: recovery lanes preserve the clean room and reconciliation record.