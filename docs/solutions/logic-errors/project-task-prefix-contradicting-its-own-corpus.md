---
title: A project registered with a taskPrefix its own cards never used, so the id-integrity metric reported its real cards as foreign
date: 2026-12-06
category: logic-errors
module: core task-prefix / project registration / task-ID integrity metric
problem_type: validation_gap
component: core
symptoms:
  - "The `saneca` project carries `taskPrefix: RUFU` while all 570+ of its cards are `SANE-*`"
  - "`wrongPrefix_24h=6` counted that project's six fresh cards `SANE-576`..`SANE-581` as foreign prefixes, although none of them is foreign"
  - "Every other project matched its own prefix on the same day (`FN`, `AIWO`, `DGXS`, `GEDA`, `ROZV`, `STAS`, `BANKS`, `VLLM`), so the one bad project polluted the metric for everyone"
  - "`RUFU-576`..`RUFU-581` existed simultaneously in the fusion project, so a genuine cross-project id collision was indistinguishable from a settings typo"
  - "Repairing the instance needed a hand-made `PUT /api/settings?projectId=saneca` writing exactly one key of a 348-key payload (`RUFU` to `SANE`)"
root_cause: logic_error
resolution_type: shared_rule_plus_split_metric
severity: high
related_components:
  - "packages/core/src/tasks/task-prefix.ts"
  - "packages/core/src/postgres/async-task-id-integrity.ts"
  - "packages/core/src/tasks/task-id-integrity.ts"
  - "packages/dashboard/src/routes/register-project-routes.ts"
  - "packages/cli/src/project-resolver.ts"
  - "packages/dashboard/src/dashboard-postgres-health.ts"
  - "packages/dashboard/src/server.ts"
  - "packages/dashboard/app/components/TaskIdIntegrityBanner.tsx"
tags:
  - task-prefix
  - id-integrity
  - project-registration
  - metric-classification
  - rufu-582
applies_when:
  - "Adding or editing any surface that chooses, inherits, or persists a project's `taskPrefix`"
  - "Reading or charting `taskIdIntegrity.anomalies[].kind` for prefix mismatch"
  - "Investigating a project whose cards appear to be reported as foreign prefixes"
---

# A project registered with a taskPrefix its own cards never used

## The measured incident

The prefix is the only thing separating two projects' id namespaces. On the day this was measured, the
`saneca` project declared `taskPrefix: RUFU` while every one of its 570+ cards was `SANE-*`. Its six
freshly minted cards `SANE-576`..`SANE-581` were therefore counted by the id-integrity metric as
`wrongPrefix_24h=6` — reported with the same signal as a genuine foreign write. At the same moment
`RUFU-576`..`RUFU-581` existed in the **fusion** project. The one available number could not answer the
only question that mattered: is this board corrupted, or is this one setting wrong?

## Why shape-only validation plus a registered-only write allowed it

Two independent gaps met in the registration path:

1. **Validation checked shape, never content.** Both surfaces accepted any value matching "1-5 letters"
   and nothing else. `RUFU` is a perfectly well-shaped prefix; the check had no way to notice that the
   folder being registered held 570 cards that disagreed with it.
2. **The write ran for one outcome only, inside a swallowing `catch`.** The dashboard route decided the
   prefix only when `outcome === "registered"`, and did so inside a block whose `catch {}` discarded every
   error. `existing` and `reattached` — the outcomes a re-attached long-lived folder takes — wrote no
   prefix at all and silently kept the inherited global default. That inherited default is precisely the
   `saneca` cause shape: nobody ever chose `RUFU` for saneca; it arrived with the default.

The CLI had a third gap of its own: the interactive answer passed through
`.replace(/[^A-Z]/g, "")`, so a typed `sane 6` or `SANE-BOARD` was silently *repaired* into `SANE` and
persisted as though it had been typed that way. An operator who mistyped received a prefix they never
typed — the same "a prefix nobody chose on purpose" defect, produced one layer earlier.

## Why the metric could not tell a broken board from a broken setting

`task_row_outside_known_prefix` answers a real question: *were these ids minted against allocator state
this board owns?* For saneca the answer was yes — the cards are genuinely its own — but because the
project did not claim the prefix they use, the metric's only prefix signal had nothing else to say. One
kind, two mutually exclusive diagnoses, one number. An operator told "task row uses a prefix outside
allocator state" goes looking for foreign writes and an allocator bug; the actual repair was one field in
the project's settings, with no pause and no audit needed, because the ids were intact.

## The fix: one rule, one home, two reported classes

The corpus-coherence rule lives once in `@fusion/core`
(`evaluateTaskPrefixCorpusCoherence` + `buildTaskIdPrefixCorpus` + `normalizeTaskPrefix` in
`packages/core/src/tasks/task-prefix.ts`) and is consumed — not re-implemented — by both registration
surfaces and by the PostgreSQL detector. Three dispositions, and the boundaries are the whole design:

| Situation | Disposition | Why |
| --- | --- | --- |
| Explicitly chosen prefix contradicted by the corpus | **Refuse**, write nothing (dashboard `400`, CLI `ProjectResolutionError` with `TASK_PREFIX_CONFLICT`) | The operator asked for a namespace their own history disproves; honoring it silently is what produced the incident |
| Prefix nobody chose (name suggestion / inherited default) contradicted, corpus **unanimous** | **Adopt** the corpus prefix | Nobody chose the contradicted value, and the cards are the better evidence of what the namespace is |
| Contradicted with a **mixed** corpus | **Persist nothing**; the metric reports it | No single prefix is implied by the data; adoption would invent a policy the corpus does not support |
| Corpus read unavailable | **Fail open** to the previous behavior | An unreadable database is not evidence of a contradiction. A *proven* contradiction never fails open |

The metric side gained a second kind, `declared_prefix_conflicts_with_corpus`, alongside the preserved
`task_row_outside_known_prefix`. Each has its own banner label and its own `recommendedAction`; the
allocator-emergency sentence wins whenever an allocator-class anomaly is present at all, because
understating that class is the worse failure. `taskIdIntegrity.anomalies[].kind` is the stable
discriminator for any downstream counter.

Registration reads the corpus through the metric's own read (`readTaskIdPrefixCorpus`), over the same
`tasks` + `archived_tasks` population, the same project partition, and the same deliberate **absence** of a
`deletedAt` filter, so soft-deleted ids keep reserving their prefix. Unparsable ids count toward no prefix
rather than manufacturing a contradiction. The detector builds its corpus from the ids it already read,
never a second query, so declaration and metric can only disagree about data both actually saw.

## The mission-`taskPrefix`-override caveat for mixed corpora

`packages/core/src/missions/mission-store.ts` lets a mission override `taskPrefix`, so cards can be minted
under a non-project prefix **on purpose** (see [docs/missions.md](../../missions.md)). A corpus can
therefore be mixed for a legitimate reason, and no single declared prefix describes it. That is why a
mixed corpus is never auto-adopted, and the anomaly's `details` carries the caveat explicitly so an
operator seeing a conflict does not "fix" a deliberate mission layout. It is an informational limitation
of a per-project declaration, not a bug to suppress.

## Why widening the metric was rejected

The tempting repair is to stop flagging projects whose prefix disagrees with their corpus — one setting
write makes the false positives vanish. It was refused on the operator's explicit instruction, and the
reason is the fusion-project half of the incident: `RUFU-576`..`RUFU-581` were live in another project the
same day. An allow-list, an ignore-list, or a "skip projects with a mismatched prefix" rule silences the
exact cross-project collision class the metric exists to catch, in exchange for a quieter chart. The
correction is to **split the classification**, not to narrow the net: both classes keep firing, and the
kind tells them apart.

The same reasoning keeps `PUT /api/settings` **unrefused**. That route is the seam saneca was actually
repaired through; a hard refusal there can lock a project out of its own repair path, so persistent
contradictions are surfaced by the new anomaly class instead of being blocked.

## What would have caught it earlier

- A registration guard that asks the corpus a question at all — the incident is a validation gap, not a
  race, so no timing argument would have found it. `POST /api/projects` and `fn project add` now share the
  one rule, so neither can drift from the other on the same folder.
- Treating "one anomaly kind covers two diagnoses" as a defect in itself. `wrongPrefix_24h` was not wrong
  about the count; it was wrong about what the count meant.
- Refusing rather than repairing a malformed interactive answer. `normalizeTaskPrefix` returns
  `undefined` and the caller states what it will do — including the one-line notice when a typed answer is
  dropped instead of silently falling back to the default.
