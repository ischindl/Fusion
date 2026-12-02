---
"@runfusion/fusion": minor
---

summary: Document the Postgres project-isolation session parameters and warn when a binding never landed.
category: feature
dev: Exports `FUSION_PROJECT_ID_GUC` / `FUSION_PROJECT_BYPASS_GUC` and a bounded `probeProjectIsolationBinding` readback from `@fusion/core` postgres connection layer; a project-bound boot reads back its own binding in one round trip (both GUCs plus `is_superuser` and `rolbypassrls`) and warns through the existing startup warning channel when it names no project, names a different one, carries the cross-tenant bypass, or connects as a role that row-level security does not reach. Contract documented in `docs/multi-project.md` and `docs/storage.md`.
