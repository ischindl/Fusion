import { createLogger } from "../process/logger.js";
import { classifySchemaDrift } from "../config/schema-repair.js";

const schemaApplierLog = createLogger("schema-applier");

/**
 * PostgreSQL schema applier.
 *
 * FNXC:PostgresSchema 2026-06-24-03:40:
 * Applies the fresh Drizzle migration baseline to a PostgreSQL connection
 * and records it in a migration bookkeeping table. The baseline migration
 * (migrations/0000_initial.sql) is the snapshot of the final SQLite schema
 * (SCHEMA_VERSION=128) translated to PostgreSQL — applying it to an empty
 * database yields final-schema parity (VAL-SCHEMA-001).
 *
 * After the baseline lands, plugin-owned tables are materialized via the
 * schema-init hook (VAL-SCHEMA-007). The applier calls each registered plugin
 * hook so plugins evolve their own tables independently of the core migration.
 *
 * Migration tracking uses a single-row bookkeeping table in the public schema
 * so the applier is idempotent: re-running against an already-migrated database
 * is a no-op. The version-gate discipline (the institutional learning that
 * fresh-DB tests cannot catch a skipped-on-upgrade migration) is carried
 * forward via the applier's explicit baseline marker.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql, type SQL } from "drizzle-orm";
import { runPluginSchemaInitHooks, DEFAULT_PLUGIN_SCHEMA_INIT_HOOKS, type PluginSchemaInitHook } from "./plugin-schema-hook.js";
import { acquireSchemaMutationLocks, SchemaMutationLockTimeoutError } from "./advisory-locks.js";
import {
  probeSchemaBaselineGap,
  readAppliedMarkersLockFree,
  type SchemaBaselineHandle,
} from "./schema-gap-probe.js";

/** The latest PostgreSQL schema version known to this applier. */
/*
FNXC:GitHubImportTranslate 2026-07-17-23:48:
Advances to 0019 for the import-translation legacy-partition backfill. Per-migration identities above stay fixed; only this latest-version marker moves.

/*
FNXC:PostgresBigintCounters 2026-07-19-12:00:
SCHEMA_BASELINE_VERSION advances to 0026 for the bigint counters migration.
Per-migration identities above stay fixed; only this latest-version marker moves.

/*
FNXC:WorkflowTaskContinuations 2026-07-21:
SCHEMA_BASELINE_VERSION advances to 0031 for durable, single-owner task
continuations at workflow column boundaries.

/*
FNXC:LegacyAdoption 2026-07-21-17:30:
SCHEMA_BASELINE_VERSION advances to 0037 for dropping the cross-project concurrency table; it previously advanced to 0036 for normalized Direct conversation tags; it previously advanced to 0032 for fusion_runtime SELECT +
SECURITY DEFINER write access to the legacy-adoption drained marker.

/*
FNXC:TaskWedgeNotifications 2026-07-23-00:00:
Advance the PostgreSQL schema ceiling for the durable wedge episode column. The
forward migration must run before TaskStore writes the new field on fresh and
upgraded databases.

/*
FNXC:MissionTaskPrefix 2026-07-30-21:10 (rebase onto migrated main):
SCHEMA_BASELINE_VERSION advances to 0038 for optional per-mission task_prefix — 0037 is the
capacity-model table drop that landed while this PR was open.
*/
/* FNXC:CrossProcessDeleteObservation 2026-08-01-11:39: advance the schema ceiling so durable consumer state exists before observers begin polling FN-8684's outbox. */
/* FNXC:MissionValidation 2026-08-01-16:21: advance the schema ceiling before validator admission reads durable content fingerprints. */
/* FNXC:PrMergeEventDrivenChecks 2026-08-09-14:35: 0048 registers project-scoped GitHub CI check state. */
/** FNXC:AgentActivityStream 2026-08-09-21:32: 0049 follows the landed 0048 GitHub check-state migration so upgraded projects receive the durable activity outbox. */
/* FNXC:SpecLock 2026-08-09-18:17: 0050 stores immutable plan history and 0051 widens source revisions before Date.now()-based writes. */
/* FNXC:MemoryRecall 2026-08-10-11:03: Explicit baseline registration prevents the recall migration from being silently skipped. */
/* FNXC:SpecLockMissionAlignment 2026-08-10-16:17: advance the schema ceiling so SQLite and PostgreSQL feature projections retain reconciled drift alignment. */
/* FNXC:MultiProjectIsolation 2026-08-11-10:25: schema startup must register project-local agent ratings before bound stores scope their mutations. */
/* FNXC:MessageArchive 2026-08-12-22:14: 0058 persists non-destructive mailbox archival on upgrades. */
/* FNXC:TaskRecommendations 2026-08-13-22:23: upgrades must install the source-agent index before duplicate intake queries it. */
/* FNXC:WorkspaceLease 2026-08-15-12:00: the baseline ceiling must include durable coordination tables so an upgraded database is never rejected by the current binary. */
/* FNXC:ActivityLogTaskSearch 2026-08-20-04:17: advance the schema ceiling so durable central task-ID lookups receive their indexed upgrade. */
/* FNXC:MemoryFocus 2026-08-21-06:10: 0065 adds the per-conversation chat_sessions.memory_focus read-time topic column (RUFU-068); renumbered from 0059 (FN-9037), then 0060 (FN-9059 workspace leases), then 0061 (FN-066 activity-log index), landing on 0065 above the FN-066..FN-101 batch. Advancing the baseline to 0065 keeps the upgrade guard (${SCHEMA_BASELINE_VERSION} vs applied) from rejecting databases that already carry the batch. */
/*
FNXC:ReviewConvergence 2026-08-22-18:58:
Advance the ceiling to 0065 for FN-149's review-convergence columns. FN-149 registered
REVIEW_CONVERGENCE_STAGE_VERSION and wired the migration but left this marker at 0064, which is a
SELF-REJECTION rather than a compatibility guard: the first open applies 0065 and records it in
fusion_schema_migrations, then the NEXT open (the project store, in the same boot) hits
assertBinaryNotOlderThanDatabase, sees 0065 > 0064, and throws StaleBinarySchemaError. Every
startup died with "this binary only knows up to 0064" on fresh and upgraded databases alike. This
marker is ONLY the binary's "highest migration I know" claim — bumping it applies no SQL and
touches no data; it must advance in the same change that ships a new migration file.
*/
/* FNXC:MemoryFocus 2026-08-13-15:57: chat_sessions.memory_focus (RUFU-068) renumbered 0059->0060->0061 as upstream claimed 0059 (FN-9037) and 0060 (FN-9059). */
/* FNXC:MemoryFocus 2026-08-20-22:10: the upstream 2026-08-20 batch (FN-066..FN-094) claimed 0061-0064 after this branch had already taken 0061, so the memory-focus migration was renumbered to 0065 and the baseline ceiling advanced with it. */
/* FNXC:MemoryFocus 2026-08-23-12:50: upstream then shipped FN-149's 0065_fn_149_review_convergence_stage.sql on origin/main, claiming 0065 for its own migration. Upstream's 0065 is canonical (already released), so the memory-focus migration is renumbered to 0066 and the ceiling advances to 0066. Production databases that already applied the memory-focus SQL under ledger row "0065" (v17-era ledger) need a one-time ledger remap 0065->0066 before first boot of a 0066-ceiling binary, or the fresh 0065_fn_149 migration would be skipped as "already applied". */
/* FNXC:WorkspaceContention 2026-08-24-03:34: origin/main owns released migration 0066 for chat memory focus, so FN-179's session-contention wait state moves to 0067 and the binary ceiling advances with it. */
/* FNXC:MigrationCollisionRepair 2026-08-27-05:06: renumbered 0067 -> 0068 when the fusion/rufu-141 squash merge integrated the deploy line: that line owns released 0067 (FN-179). */
/* FNXC:MigrationCollisionRepair 2026-08-30-09:05 (merge origin/main c7a5e74a6a → main): renumbered again 0068 -> 0072 because upstream shipped 0068 (FN-208 task_step_reports), 0069 (FN-209), 0070 (FN-212) and 0071 (FN-227 patchnode). The repair migration must sort after every released migration it repairs, so the ceiling advances to 0072. */
/* FNXC:ExternalBlock 2026-08-28-03:48: advance the schema ceiling so upgraded projects materialize the external-obstacle freeze before task reads begin. */
/* FNXC:PlanApproval 2026-08-28-06:24: advance the ceiling with the per-task approval migration so task reads never precede its column. */
/* FNXC:PatchnodeLedger 2026-08-28-12:16: the permanent ledger table must exist before TaskStore can commit a completion move atomically with its entry. */
/* FNXC:ChatSidebarPerf 2026-09-08-04:48: baseline marker includes the chat-message recency index required for index-backed sidebar previews. */
/* FNXC:OverlapWaitSynchronization 2026-09-13-05:10: the ceiling includes the retired-phase drain, so startup completes it before overlap readers run. */
/* FNXC:WorkflowIdentity 2026-09-14-19:06: the ceiling includes the transactional Coding (Ideas) identity convergence and its recovery archives. */
/* FNXC:HumanPlanApproval 2026-09-15-06:24: the ceiling includes FN-408's per-card decision column, so no release gate reads tasks before it exists. */
/* FNXC:TaskPauseAccounting 2026-09-16-06:16: the ceiling includes FN-457's paused-time columns, so timing readers never query a tasks table that lacks them. */
/* FNXC:ReviewLaneDispatch 2026-09-16-18:30 (merge origin/main): the ceiling includes the renumbered ledger migration. The stale-binary guard compares the DB's highest marker against Number(SCHEMA_BASELINE_VERSION), so a bundled migration ABOVE the ceiling would make the ledger's self-marked version look like a newer Fusion's write and every boot after it would read the database it just migrated as newer than this binary and log the warn-only stale-binary warning.
FNXC:ReviewLaneDispatch 2026-09-18-13:40 (sync the FN-511..526 wave): upstream released FN-509 queue order as 0082 and human merge approval as 0083 while the main-local ledger held 0082 — the ledger renumbered to 0084 (same renumbering as open PR #3619's branch) and the ceiling follows. */
/* FNXC:MigrationVersionCollision 2026-10-01-15:26: upstream FN-9429 claimed 0086, the slot this line had already given its review-lane ledger, so one marker named two migrations. The ledger is re-issued at 0088 and FN-9429's receipts at 0089; the ceiling tracks the highest file so no boot can call a migration it just applied a newer Fusion's write. */ /* Superseded by FNXC:MigrationRestack 2026-10-12-18:24: receipts keep upstream's 0086 and the ledger moved to 0091. Kept because it records which meaning applied databases hold in each slot. */
/* FNXC:MigrationVersionCollision 2026-10-05-08:52 (merge origin/main): upstream FN-9439 shipped PR readiness as 0087, the slot this line already gave its overlap-owner FK repair, so the incoming migration re-issues at 0090 — the same rule that moved FN-9429's receipts to 0089 — and the ceiling follows the highest bundled file. */
/* FNXC:MigrationVersionCollision 2026-10-08-13:06 (merge origin/main): upstream FN-9512 shipped the recovery-disposition column as 0088, the slot this line already gave its review-lane ledger, so the incoming migration re-issues at 0091 and the ceiling tracks the highest bundled file. A DB that ran an upstream build carries marker 0088 for the OTHER meaning — that ambiguity is why the slots are never reused, and it is the reason the ceiling must never sit below the highest file. */ /* Superseded by FNXC:MigrationRestack 2026-10-12-18:24: FN-9512 keeps its own 0088 here; it is this fork's ledger that moved (0091). */
/* FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615): the ceiling includes the derived task-log projection
 * columns, so neither an upgraded nor a freshly-opened database can be told it carries a newer Fusion's
 * write.
FNXC:MigrationRestack 2026-10-12-18:24: the ceiling still equals the highest bundled file (0092), but the
 * tail is now ours (0090 owner-FK repair, 0091 review-lane ledger, 0092 task-log projections) with 0089
 * left free for upstream's FN-9529. Contiguity is not a requirement — upstream itself ships no file between
 * 0073 and 0084 — a number naming two migrations is the only illegal shape. */

/*
FNXC:MigrationVersionCollision 2026-10-13-07:18 (merge origin/main):
Upstream FN-9529 shipped `0089_fn_9529_file_scope_lease_release.sql`, the exact slot the RUFU-615
restack left free. It is now bundled and registered, so 0089 is no longer a gap on this line. The
ceiling stays 0092 because that is still the highest bundled file — the rule is "highest file",
not "highest upstream number", and a number naming two migrations remains the only illegal shape.
*/

/* FNXC:TaskSearchVectorScope 2026-11-01-22:32 (RUFU-312): the ceiling tracks the highest bundled file (0094),
 * so no boot can call the database that just received the narrowed search vector "newer than this binary". */
/* FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299): the ceiling follows the highest bundled
 * file again (0095, `workflow_work_items.deferred_since`). The stale-binary guard compares the DB's highest
 * marker against Number(SCHEMA_BASELINE_VERSION), so leaving it at 0094 would make every boot after this one
 * read the database this very binary migrated as newer and log the warn-only stale-binary warning. Slot 0095
 * was free: no bundled file and no open branch names it, and numbers are never reused. */
/* FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320): the ceiling follows the highest bundled file
 * again (0096, `central.global_task_id_claim`). The stale-binary guard compares the DB's highest marker
 * against Number(SCHEMA_BASELINE_VERSION), so leaving it at 0095 would make every boot after this one
 * read the database this very binary migrated as newer and log the warn-only stale-binary warning.
 * Slot 0096 was free: no bundled file names it, and slot numbers are never reused. */
/* FNXC:ArtifactRetraction 2026-11-11-11:55 (RUFU-433): the ceiling follows the highest bundled file
 * again (0097, the `project.artifacts` tombstone columns). The stale-binary guard compares the DB's
 * highest marker against Number(SCHEMA_BASELINE_VERSION), so leaving it at 0096 would make every boot
 * after this one read the database this very binary migrated as newer and log the warn-only
 * stale-binary warning. Slot 0097 was free: no bundled file names it and no branch claims it, and
 * slot numbers are never reused. */
/* FNXC:TasksListReadIndex 2026-11-20-06:45 (RUFU-585): the ceiling follows the highest bundled file
 * again (0098, `idxTasksProjectLiveCreatedId`). Same rule as every note above: the stale-binary guard
 * compares the DB's highest marker against Number(SCHEMA_BASELINE_VERSION), so a ceiling left at 0097
 * would make every boot read the database this binary just migrated as newer and log the warn-only
 * stale-binary warning. Slot 0098 was free: no bundled file names it, and slot numbers are never
 * reused. Side effect worth naming: the single ceiling equality in
 * `packages/core/src/__tests__/postgres/schema-applier.test.ts` was already STALE on main, asserting
 * "0096" against a ceiling of "0097" left behind by RUFU-433, which bumped the ceiling and updated
 * only `artifact-retraction.test.ts`. This commit moves it to "0098", which repairs that drift. */
/* FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2): the ceiling followed the highest bundled file
 * (0099, the drop of `tasks.plan_review_replan_count`). Slot 0099 was free then: no bundled file named it and
 * no branch claimed it, and slot numbers are never reused. Rollback note, because a DROP looks scarcer than it
 * is: a build old enough to still select the column carries its own `postgres-health.ts` entry for it, so
 * booting that older binary re-adds the column before its first read. */
/* FNXC:WorkItemClaimLease 2026-11-26-11:35 (RUFU-1222): the ceiling follows the highest bundled file
 * again (0100, the `task_reviewer_runs` attribution columns). Same rule as every note above, and one
 * difference worth recording: RUFU-1222 authored this as 0099 on its own branch while RUFU-850 took that slot
 * on `main` first. Two migrations behind one marker is worse than a stale ceiling - recording either one
 * makes the other read as already applied and it silently never runs, which is the hazard
 * `migration-wiring-integrity.test.ts` exists to catch. The later arrival therefore moves to the next free
 * slot, and slot numbers are never reused. A ceiling left at 0099 would instead make every boot read the
 * database this binary just migrated as newer and log the warn-only stale-binary warning. The two
 * ceiling-equality assertions (postgres/schema-applier.test.ts, artifact-retraction.test.ts) move with it in
 * this same change; rufu-585-list-page-plan.test.ts asserts a floor instead (RUFU-850). */
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the ceiling follows the highest bundled
 * file again (0102, the `central.nodes.max_planning_concurrency` per-node planning-cap parameter).
 * Slot 0102 was free: `main`'s head was 0101 (RUFU-701) when this was authored, and slot numbers are
 * never reused. Both ceiling-equality assertions move with it in this same change
 * (postgres/schema-applier.test.ts, artifact-retraction.test.ts); rufu-585-list-page-plan.test.ts
 * asserts a floor, so it needed no edit. */
/* FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458): the ceiling follows the highest bundled
 * file again (0103, the `tasks.executed_node_id` + `tasks.planned_node_id` execution-attribution
 * columns). Slot 0103 was free: `main`'s head was 0102 (RUFU-1446) when this was authored, and slot
 * numbers are never reused. Both ceiling-equality assertions move with it in this same change
 * (postgres/schema-applier.test.ts, artifact-retraction.test.ts); rufu-585-list-page-plan.test.ts
 * asserts a floor, so it needed no edit. */
/* FNXC:CrossRepoProvisioning 2026-12-15-08:56 (RUFU-847, renumbered 0103 -> 0104):
 * the ceiling follows the highest bundled file again (0104, the `tasks.target_repository` per-card
 * declaration column). Slot 0103 was free when this was authored (main's head was 0102, RUFU-1446),
 * but RUFU-1458 took 0103 on `main` first while this card sat in review, and slot numbers are never
 * reused — the later arrival re-issues at the next free slot. Both ceiling-equality assertions move
 * with it in this same change (postgres/schema-applier.test.ts, artifact-retraction.test.ts);
 * rufu-585-list-page-plan.test.ts asserts a floor, so it needed no edit. */
/* FNXC:TaskLogProjections 2026-12-16-20:10 (RUFU-635): the ceiling follows the highest bundled file
 * again (0105, the envelope v2 marker-signal backfill over both authors). Slot 0105 was free: `main`'s
 * head was 0104 (RUFU-847) when this was authored, and slot numbers are never reused. Both ceiling-equality
 * assertions move with it in this same change (postgres/schema-applier.test.ts, artifact-retraction.test.ts);
 * rufu-585-list-page-plan.test.ts asserts a floor, so it needed no edit. */
/* FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): the ceiling follows the highest bundled
 * file again (0106, the `central.project_engine_start_failure` per-project durable start-failure row).
 * Slot 0106 was free: `main`'s head was 0105 (RUFU-635) when this was authored, and slot numbers are
 * never reused. Both ceiling-equality assertions move with it in this same change
 * (postgres/schema-applier.test.ts, artifact-retraction.test.ts). */
export const SCHEMA_BASELINE_VERSION = "0106";
/* FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): the ceiling follows the highest bundled file
 * again (0101, the `agents.builtin_role` ownership column plus its partial unique index). Slot 0101 was
 * free: `main`'s head was 0100 (RUFU-1222) when this was authored, and slot numbers are never reused.
 * Both ceiling-equality assertions move with it in this same change (postgres/schema-applier.test.ts,
 * artifact-retraction.test.ts); rufu-585-list-page-plan.test.ts asserts a floor, so it needed no edit. */
/** FNXC:SymbolLock 2026-07-20-10:00: upgrades need durable task declarations before admission resolves symbols. */
export const TASK_DECLARED_SYMBOLS_VERSION = "0028";
const INITIAL_SCHEMA_VERSION = "0000";
export const AUTOMATION_ISOLATION_SCHEMA_VERSION = "0001";
export const ANALYTICS_ISOLATION_SCHEMA_VERSION = "0002";
/**
 * FNXC:PostgresMigrationIdentity 2026-07-14-01:41:
 * Each migration keeps an immutable bookkeeping identity even as SCHEMA_BASELINE_VERSION advances to newer migrations. Upgrade checks and inserts must use this dedicated 0003 identifier so a later latest-version marker cannot make an unrecorded monitor/approval migration look applied.
 */
export const MONITOR_APPROVAL_ISOLATION_SCHEMA_VERSION = "0003";
export const LEGACY_CUTOVER_PRESERVATION_SCHEMA_VERSION = "0004";
export const MULTI_PROJECT_CUTOVER_SCHEMA_VERSION = "0005";
export const PROJECT_OWNERSHIP_SCHEMA_VERSION = "0006";
export const SQLITE_SCHEMA_PARITY_VERSION = "0007";
/**
 * FNXC:PlannerOversight 2026-07-14-18:49:
 * Version 0008 adds project.tasks.session_advisor_enabled for per-task session
 * advisor overrides. Keep this identity fixed when SCHEMA_BASELINE_VERSION advances.
 */
export const SESSION_ADVISOR_ENABLED_SCHEMA_VERSION = "0008";
export const MISSION_FIX_IDEMPOTENCY_VERSION = "0009";
/*
FNXC:GitHubImportTranslate 2026-07-15-09:30:
Import-translation cache advances to 0010. Migrations are registered here explicitly (not auto-discovered from the migrations dir), so a new .sql file that is not wired through a version constant + bookkeeping check silently never runs.
*/
export const IMPORT_TRANSLATION_CACHE_VERSION = "0010";
/**
 * FNXC:GitHubImportTranslate 2026-07-16-23:30:
 * Existing databases already recorded 0010, so the cache scope correction is
 * deliberately a new forward migration rather than a retroactive SQL edit.
 */
export const IMPORT_TRANSLATION_CACHE_SCOPE_FIX_VERSION = "0016";
/*
FNXC:GitHubImportTranslate 2026-07-17-23:48:
0016 aligned future cache writes with the normalized legacy partition, but a
pre-0016 cache row can still carry a historic blank project_id. Migration 0019
backfills that durable data before a restarted store scopes cache reads to
__legacy_unscoped__, preventing an avoidable re-translation.
*/
export const IMPORT_TRANSLATION_CACHE_LEGACY_PARTITION_BACKFILL_VERSION = "0019";
/*
FNXC:MultiProjectIsolation 2026-07-15-23:40:
Version 0011 splits the domain "project" field from the RLS partition on the tables
that conflated them: `project_id` stays the trigger/GUC-owned isolation partition,
`owner_project_id` becomes the caller-supplied domain field. Writing domain values
into the partition put parent rows and child rows in different partitions and broke
the composite FKs (SQLSTATE 23503). Keep this identity fixed when
SCHEMA_BASELINE_VERSION advances.
*/
export const OWNER_PROJECT_ID_SPLIT_VERSION = "0011";
/*
FNXC:ChatPinned 2026-07-16-12:30:
Version 0012 makes the persisted pin timestamp available on databases that
already applied the baseline before Direct conversations can be pinned.
*/
export const CHAT_SESSION_PINS_VERSION = "0012";
/** FNXC:ExecutorToolFailureRetry 2026-07-16-12:00: upgrades existing PostgreSQL task rows before retry-state reads. */
export const EXECUTOR_TOOL_FAILURE_RETRY_VERSION = "0013";
/** FNXC:ExecutorEscalation 2026-07-16-21:00: Existing clusters need the durable single-shot latch before executor reads it during post-FN-7996 escalation. */
export const EXECUTOR_ESCALATION_ATTEMPT_VERSION = "0014";
/** FNXC:PostgresSchema 2026-07-16-22:00: central global routines follow main's already-landed 0014 migration. */
export const GLOBAL_ROUTINES_SCHEMA_VERSION = "0015";
/** FNXC:Settings-MergerModel 2026-07-16-12:00: per-task merger lane is an additive upgrade. */
export const TASK_MERGER_MODEL_LANE_VERSION = "0017";
/**
 * FNXC:Lifecycle 2026-07-16-22:35:
 * Version 0018 lands project.tasks.bulk_completion_refusal_at (FN-8141) on
 * existing clusters. PR #2260 added the column to the model + 0000 baseline but
 * forgot the forward migration, so every pre-#2260 database crashed on its first
 * TaskStore SELECT. Keep this identity fixed when SCHEMA_BASELINE_VERSION advances.
 */
export const BULK_COMPLETION_REFUSAL_AT_VERSION = "0018";
/** FNXC:EphemeralAgentTaskCreation 2026-07-30-12:00: durable project-scoped proposal key/index protects task creation across crash and reclaim races. */
export const TASK_PROPOSAL_CLAIM_VERSION = "0020";
/** FNXC:ConfigVersioning 2026-07-18-00:00: existing clusters need immutable configuration history before write paths use it. */
export const CONFIGURATION_REVISIONS_VERSION = "0021";
/** FNXC:Ideation 2026-07-30-15:30: Persisted ideation needs its own forward migration because configuration revisions already own 0021. */
export const IDEATION_SCHEMA_VERSION = "0022";
/** FNXC:ResearchMissionBridge 2026-07-18-12:00: forward migration stores stable research finding provenance on canonical features. */
export const RESEARCH_FEATURE_PROVENANCE_VERSION = "0023";
/** FNXC:TaskVerificationRequest 2026-07-30-00:00: upgrades need the project-scoped chat-to-executor verification queue. */
export const TASK_VERIFICATION_REQUEST_VERSION = "0024";
/** FNXC:SymbolLock 2026-07-30-14:10: upgraded projects need the durable lock table and RLS contract before scheduler admission can use it. */
export const SYMBOL_LOCKS_SCHEMA_VERSION = "0025";
/** FNXC:PostgresBigintCounters 2026-07-18-21:45: widen overflow-prone counters to bigint before SQLite migration. */
export const BIGINT_COUNTERS_VERSION = "0026";
/** FNXC:TaskTiming 2026-07-20-10:00: existing clusters need planning-session timing columns. */
export const PLANNING_ACTIVE_TIMING_VERSION = "0029";
/** Dashboard health needs project-scoped, read-only runtime access to the SQLite cutover ledger. */
export const SQLITE_MIGRATION_RUNTIME_READ_VERSION = "0030";
export const WORKFLOW_TASK_CONTINUATIONS_VERSION = "0031";
/** FNXC:LegacyAdoption 2026-07-21-17:30: runtime role needs drained-marker read + restricted write. */
export const LEGACY_ADOPTION_DRAINED_MARKER_RUNTIME_GRANTS_VERSION = "0032";
/** FNXC:TaskWedgeNotifications 2026-07-23-00:00: manually register the durable wedge episode migration for PostgreSQL upgrades. */
export const TASK_WEDGE_NOTIFICATION_VERSION = "0033";
/** FNXC:MissionValidation 2026-07-23-14:30: provenance-safe milestone criteria require an explicit upgrade. */
export const MILESTONE_ASSERTION_PROVENANCE_VERSION = "0034";
/** FNXC:MissionLineageBudget 2026-07-22-12:00: migration is explicit because upgraded clusters need durable root stop tombstones. */
export const MISSION_LINEAGE_STOP_VERSION = "0035";
/** FNXC:ChatTags 2026-07-25-10:55: existing clusters need normalized project-scoped Direct conversation tags. */
export const CHAT_SESSION_TAGS_VERSION = "0036";
/*
FNXC:CapacityModel 2026-07-29-08:10 (drop the cross-project cap — table half):
Drops `central.global_concurrency`. Registered EXPLICITLY, per this file's own
warning that migrations are not auto-discovered and an unwired .sql silently never
runs — which is exactly what happened on the first attempt here: the file existed,
the model was updated, and the table was still present in a fresh database.
*/
export const DROP_GLOBAL_CONCURRENCY_VERSION = "0037";
/*
FNXC:MissionTaskPrefix 2026-07-30-21:10 (rebase onto migrated main — RENUMBERED 0037 -> 0038):
Upgraded projects need the optional mission prefix before mission reads and triage task creation use
it. This shipped as 0037 when the PR was written; main has since taken 0037 for the capacity-model
table drop, and two migrations cannot share a number — the runner keys bookkeeping on it, so the
second would read as already-applied and silently never run. Renumbered rather than reordered: 0037
is landed on real databases and its identity is immutable, per the MONITOR_APPROVAL note above.
*/
export const MISSION_TASK_PREFIX_VERSION = "0038";
/** FNXC:CredentialInstanceSelection 2026-08-01-05:43: explicit registration prevents migration 0039 from being silently skipped on upgraded PostgreSQL databases. */
export const CREDENTIAL_INSTANCE_SELECTION_VERSION = "0039";
/** FNXC:LifecycleOutbox 2026-08-01-10:33: migrations are explicitly registered; 0040 installs both writer tables for fresh and upgraded projects. */
export const TASK_LIFECYCLE_OUTBOX_VERSION = "0040";
/** FNXC:CrossProcessDeleteObservation 2026-08-01-11:39: 0041 creates project-scoped consumer registration, cursor, receipt, and dead-letter state. */
export const TASK_LIFECYCLE_CONSUMERS_VERSION = "0041";
/** FNXC:MissionValidation 2026-08-01-16:21: durable input fingerprints and budget-block provenance. */
export const VALIDATOR_INPUT_FINGERPRINT_VERSION = "0042";
/** FNXC:PlanningDependencyReseed 2026-08-04-02:14: durable per-episode unplanned-dispatch diagnostics. */
export const UNPLANNED_EXECUTION_BLOCK_DEDUPE_VERSION = "0043";
/** FNXC:QueuedTaskLogging 2026-08-04-18:03: upgraded databases need the durable full queue-episode signature before concurrent producers can suppress repeats safely. */
export const QUEUED_EPISODE_SIGNATURE_VERSION = "0044";
/** FNXC:WorkflowAgentRouting 2026-08-07-03:12: explicit registration keeps role-tag upgrades from being skipped. */
export const MULTI_ROLE_WORKFLOW_AGENTS_VERSION = "0045";
/** FNXC:WorkflowAgentRouting 2026-08-07-03:25: upgraded projects need durable principal fencing before graph dispatch can route permanent agents. */
export const WORKFLOW_PRINCIPAL_FENCE_VERSION = "0046";
/** FNXC:TaskRecommendations 2026-08-08-05:02: explicit registration prevents recommendation JSONB upgrades being skipped. */
export const TASK_RECOMMENDATIONS_VERSION = "0047";
/** FNXC:PrMergeEventDrivenChecks 2026-08-09-14:35: explicit registration prevents event-driven merge state migration from being skipped. */
export const GITHUB_CHECK_STATES_VERSION = "0048";
/** FNXC:AgentActivityStream 2026-08-09-21:32: Migration 0049 avoids the already-landed 0048 bookkeeping identity. */
export const AGENT_ACTIVITY_EVENTS_VERSION = "0049";
/** FNXC:SpecLock 2026-08-09-18:17: immutable lock/report storage follows the already-landed activity migration. */
export const SPEC_LOCK_DRIFT_REPORT_VERSION = "0050";
/** FNXC:SpecLock 2026-08-09-18:17: widen source revisions before Date.now()-based current-plan writes overflow integer storage. */
export const SPEC_LOCK_SOURCE_REVISION_BIGINT_VERSION = "0051";
/** FNXC:MemoryRecall 2026-08-10-11:03: explicit migration bookkeeping for project recall rows. */
export const MEMORY_RECALL_RECORDS_VERSION = "0052";
/** FNXC:SpecLockMissionAlignment 2026-08-10-16:17: durable feature alignment is registered after all existing migration identities. */
export const MISSION_FEATURE_SPEC_ALIGNMENT_VERSION = "0053";
/** FNXC:MultiProjectIsolation 2026-08-11-10:25: keep rating identity project-local after the universal ownership migration. */
export const AGENT_RATING_PROJECT_ISOLATION_VERSION = "0054";
/** FNXC:AgentRatingsProjectIsolation 2026-08-12-01:00: targeted idempotent reconciliation protects historical rating ownership drift. */
export const AGENT_RATINGS_PROJECT_PARTITION_VERSION = "0055";
/** FNXC:MultiProjectIsolation 2026-08-12-02:12: register FN-8997 predicate indexes explicitly; migration files are never auto-discovered. */
export const PROJECT_OWNERSHIP_DECLARATION_DRIFT_VERSION = "0056";
/** FNXC:MultiProjectIsolation 2026-08-12-15:43: register the 0048 default reconciliation explicitly for upgrades. */
export const PROJECT_OWNERSHIP_DEFAULT_RECONCILIATION_VERSION = "0057";
/** FNXC:MessageArchive 2026-08-12-22:14: explicit registration prevents the archived-message migration from being skipped. */
export const MESSAGE_ARCHIVE_SCHEMA_VERSION = "0058";
export const TASK_SOURCE_AGENT_INDEX_VERSION = "0059";
export const WORKSPACE_COORDINATION_LEASES_SCHEMA_VERSION = "0060";
/** FNXC:ActivityLogTaskSearch 2026-08-20-04:17: explicit registration prevents the central durable task-ID index from being skipped on upgrades. */
export const ACTIVITY_LOG_TASK_ID_INDEX_VERSION = "0061";
export const REMOVE_TASK_SUBTASK_SPLITTING_VERSION = "0062";
export const AI_MERGE_REVIEW_RECONCILIATION_VERSION = "0063";
/** FNXC:RepositoryScope 2026-08-20-23:07: upgraded projects need explicit task repository intent before workspace lifecycle readers use it. */
export const TASK_REPOSITORY_SCOPE_VERSION = "0064";
/** FNXC:ReviewConvergence 2026-08-22-05:42: explicit migration registration preserves bounded review recovery state on upgraded projects. */
export const REVIEW_CONVERGENCE_STAGE_VERSION = "0065";
/** FNXC:WorkspaceContention 2026-08-24-03:34: upgrades must persist owner-visible scheduling waits at 0067 because released chat memory focus owns 0066. */
export const SESSION_CONTENTION_WAIT_STATE_VERSION = "0067";
/** FNXC:TaskHistory 2026-08-28-02:23: upgraded projects persist implementation reports under a dedicated immutable migration identity. */
export const TASK_STEP_REPORTS_VERSION = "0068";
/** FNXC:ExternalBlock 2026-08-28-03:48: upgraded projects persist the freeze reason and exact resume point under an immutable migration identity. */
export const TASK_EXTERNAL_BLOCK_VERSION = "0069";
/** FNXC:PlanApproval 2026-08-28-06:24: upgraded projects persist the per-task approval opt-in under an immutable migration identity. */
export const TASK_REQUIRE_PLAN_APPROVAL_VERSION = "0070";
/** FNXC:PatchnodeLedger 2026-08-28-12:16: upgraded projects need the durable delivery ledger before any completion transaction runs. */
export const PATCHNODE_ENTRIES_VERSION = "0071";
/** FNXC:TriagePlanningState 2026-09-07-19:49: upgraded projects require durable validator-free planning retry evidence. */
export const TASK_PLANNING_FAILURE_VERSION = "0072";
/** FNXC:ChatSidebarPerf 2026-09-08-04:48: upgrades need the descending per-session recency index before sidebar lateral lookups run. */
export const CHAT_MESSAGES_SESSION_RECENCY_INDEX_VERSION = "0073";
/** FNXC:ProjectNotes 2026-09-09-17:08: upgraded projects require revision-fenced personal notes before the API is served. */
export const PROJECT_NOTES_VERSION = "0074";
/** FNXC:OverlapWaitSynchronization 2026-09-09-23:53: upgraded projects need durable wait episodes before transient blocker markers may clear. */
export const OVERLAP_WAIT_SYNC_VERSION = "0075";
/** FNXC:WhiteboardAlpha 2026-09-10-05:42: Upgraded projects must install both Whiteboard tables before project routes resolve their lazy store. */
export const WHITEBOARDS_SCHEMA_VERSION = "0076";
/** FNXC:OverlapWaitSynchronization 2026-09-13-05:10: 0075's phase CHECK omitted `repair-required`, so existing delta REVISE rows can be migrated before the drain retires that phase. */
export const OVERLAP_WAIT_REPAIR_REQUIRED_PHASE_VERSION = "0077";
/** FNXC:OverlapWaitSynchronization 2026-09-13-05:10: upgrades drain model-verdict overlap phases after 0077 has made all historical states readable. */
export const OVERLAP_REVALIDATION_DRAIN_VERSION = "0078";
/** FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205): upgraded projects need the live-reviewer-run partial unique index before the dispatch sweep can claim one attempt per card. */
/* FNXC:ReviewLaneDispatch 2026-09-15-00:24 (STAS-205 landing onto main): renumbered 0077 -> 0079 -> 0082: upstream released its own 0079/0080/0081 in the 2026-09-16 merge, so the ledger takes the next free slot; the bookkeeping-string rationale below still holds. Bookkeeping keys on the version STRING, so a branch claiming a slot main already recorded (0077 = the overlap repair phase) would make `applied.includes(...)` report the ledger as applied, the SQL would never run, and the sweep would lose its one-live-attempt-per-card enforcement silently. The deploy line owns released 0077-0078. */
/* FNXC:OverlapWait 2026-09-21-09:55: this line's original 0075 owner FK is not ON UPDATE CASCADE /
DEFERRABLE; project-partition promotion refuses it, so applied databases get upstream b1db055c27's
repair as an additive migration. Fresh databases get the hardened FK inline in 0075.

FNXC:MigrationRestack 2026-10-12-18:24 (RUFU-615): the repair moved from 0087 to the free tail (0090).
The rule that put it at 0087 was wrong in the only direction that matters: when upstream released a
migration into a slot this line already held, this line re-issued UPSTREAM's file at a later number and
kept its own file on the upstream slot. `fusion_schema_migrations.version` is a BARE NUMBER and
`applied.includes(version)` is the only skip test, so a number can carry exactly one meaning per database —
renumbering the incoming file means the slot it vacated still names the OLD migration in every applied
database, and the file that now legitimately owns the slot is skipped there forever. Upstream numbers are
now adopted verbatim and OUR migrations move to the tail, which is also what makes a database written by
an upstream build and one written by ours converge on the same number set. */
export const OVERLAP_OWNER_FK_DEFERRABLE_REPAIR_VERSION = "0090";
/** FNXC:MigrationRestack 2026-10-12-18:24: the ledger keeps its own SQL and moves to the tail; 0088 is upstream FN-9512's marker now. */
export const REVIEW_LANE_LEDGER_VERSION = "0091";
/** FNXC:WorkflowIdentity 2026-09-14-19:06: upgraded projects converge the temporary Coding (Ideas) v2 identity without losing conflicting settings or prompts. */
export const WORKFLOW_IDENTITY_AND_MODEL_LANES_VERSION = "0079";
/** FNXC:HumanPlanApproval 2026-09-15-06:24: upgraded projects need the per-card human plan decision column before any release gate evaluates it. */
export const TASK_HUMAN_PLAN_APPROVAL_VERSION = "0080";
/** FNXC:TaskPauseAccounting 2026-09-16-06:16: upgraded projects need the durable paused-time columns before the card chip subtracts pause from worked time. */
export const TASK_PAUSE_ACCOUNTING_VERSION = "0081";
/** FNXC:TaskQueueOrder 2026-09-17-12:07: upgraded projects need the durable Boost column and its ordering sequence before any queue read runs. */
export const TASK_QUEUE_ORDER_VERSION = "0082";
/** FNXC:HumanMergeApproval 2026-09-17-18:09: upgraded projects need the per-card delivery lock column before any merge door evaluates it. */
export const TASK_HUMAN_MERGE_APPROVAL_VERSION = "0083";
/*
FNXC:MigrationRestack 2026-10-12-18:24 (RUFU-615):
These three markers now equal the numbers upstream released them at (FN-9429 0086, FN-9439 0087,
FN-9512 0088) and the bundled .sql files are upstream's, byte for byte. The earlier
`FNXC:MigrationVersionCollision` notes on this block re-issued upstream's files at 0089/0090/0091 to dodge
local collisions; that dodge is what this block removes — see the rationale at
OVERLAP_OWNER_FK_DEFERRABLE_REPAIR_VERSION. The re-adoption is DDL-safe on every database this line has
deployed: each of the three migrations already ran there (under the re-issued number), so the slot the
fork now frees up for the upstream meaning needs no repair, and each step keeps a live-schema probe
alongside the marker check, so a database that recorded a slot without its DDL still converges.
 */
/** FN-9429: durable receipts for a stale review-callback waiver. */
export const STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_VERSION = "0086";
/** FN-9439: provider-neutral current-head readiness snapshot columns. */
export const PULL_REQUEST_READINESS_VERSION = "0087";
/**
 * FN-9512: privacy-safe route code for a recovery owner that has reseeded work.
 * FNXC:MigrationRestack 2026-10-12-18:24: upstream's own number. The marker value and the .sql basename
 * must stay equal — migration-wiring-integrity.test.ts requires every `^\d{4}_` file to be named in this source.
 */
export const RECOVERY_DISPOSITION_VERSION = "0088";
/**
 * RUFU-615: `tasks.timing_total_ms` + `tasks.log_recent` and their one-time backfill. The marker value
 * and the .sql basename stay equal, and the file is registered below rather than left to a scan — an
 * unwired `.sql` in `migrations/` silently never runs.
 * FNXC:MigrationRestack 2026-10-12-18:24: 0092 again, now because upstream took 0089 (FN-9529 file-scope
 * lease release) and our tail moved one slot up behind it. 0089 stays a gap on this line: we do not
 * implement FN-9529, and an unshipped gap is harmless while a reused number is fatal.
 */
export const TASK_LOG_PROJECTIONS_VERSION = "0092";

/*
FNXC:TaskLogSideTable 2026-11-01-17:28 (RUFU-312):
RUFU-312 step 1: `project.task_log_entries` (the append-only activity log), its envelope rollup, the
per-project backfill marker, and `tasks.log_projection_at`. The marker value and the .sql basename stay
equal, and the file is registered below rather than left to a scan — an unwired `.sql` in `migrations/`
silently never runs.
*/
export const TASK_LOG_ENTRIES_VERSION = "0093";

/*
FNXC:TaskSearchVectorScope 2026-11-01-22:32 (RUFU-312):
RUFU-312 step 4: `project.tasks.search_vector` is rebuilt from title + description under the `simple`
configuration, dropping the `id` hex lexemes and the `comments::text` document whose every write used to
recompute the vector. The marker value and the .sql basename stay equal, and the file is registered below
rather than left to a scan — an unwired `.sql` in `migrations/` silently never runs.
*/
export const TASK_SEARCH_VECTOR_SCOPE_VERSION = "0094";

/*
FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299):
`workflow_work_items.deferred_since` — the durable episode anchor that bounds the stranded-continuation
deferral ladder (an unbounded `retryAfter` re-stamp hides a card from every due-gated reader). The marker
value and the .sql basename stay equal, and the file is registered below rather than left to a scan — an
unwired `.sql` in `migrations/` silently never runs (`migration-wiring-integrity.test.ts`).
*/
export const WORKFLOW_DEFERRED_SINCE_VERSION = "0095";

/*
FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320):
Database-wide task-id claim registry in the unpartitioned `central` schema. Explicit registration — an
unwired `.sql` in `migrations/` silently never runs (`migration-wiring-integrity.test.ts`) — and the
table must exist before ANY create path mints an id, because the insert now writes its claim in the
same transaction as the task row.
*/
export const GLOBAL_TASK_ID_CLAIM_VERSION = "0096";

/*
FNXC:ArtifactRetraction 2026-11-11-11:55 (RUFU-433):
`project.artifacts` tombstone columns (`retracted_at` / `retracted_by` / `retract_reason`) — the only
way out of a registry that had only a way in. The marker value and the .sql basename stay equal, and the
file is registered below rather than left to a scan — an unwired `.sql` in `migrations/` silently never
runs (`migration-wiring-integrity.test.ts`). The columns must exist before any read surface can filter on
them, because `listArtifacts` names them in a metadata-only select.
*/
export const ARTIFACT_RETRACTION_VERSION = "0097";

/*
FNXC:TasksListReadIndex 2026-11-20-06:45 (RUFU-585):
`idxTasksProjectLiveCreatedId` — the only index that matches the board page's own comparator
(project, arrival order, numeric-id tie-break, live rows only). It exists because the ordered page
walk was burning OTHER projects' rows: measured 230 rows removed by filter at `limit=20` and 5450
across 1599 buffers at `limit=600` on a shared cluster, waste that grows with the cluster at a
fixed limit. With it: 5 and 47 buffers, and no `Sort` node. Explicit registration: an unwired
`.sql` in `migrations/` silently never runs (`migration-wiring-integrity.test.ts`). It must exist
on UPGRADED clusters too, because the shared embedded cluster every operator actually runs is the
shape where the planner selects it (measured chosen at 0.25% project share, declined at 10%); the
full truth, including the claim this index does NOT carry, is in the migration's own comment.
*/
export const TASKS_LIST_READ_INDEX_VERSION = "0098";

/*
FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2):
Drops `tasks.plan_review_replan_count` — a ceiling column that was persisted, serialized and reset but
never incremented and never compared, so a card parked as "Plan Review replan cap exhausted" carried a
badge of 0 while the live count it was supposedly bounded by read 9 or 10 (STAS-360 / STAS-357). The live
budget is the revision-keyed ledger that `parkPlanReviewReplanCapExhausted` consumes. Explicit registration:
an unwired `.sql` in `migrations/` silently never runs (`migration-wiring-integrity.test.ts`). The drop must
land together with the removal of every reader, including BOTH explicit slim SELECT projections — a dropped
column still named in a projection is a boot crash, not a cleanup.
*/
export const PLAN_REVIEW_REPLAN_COUNT_DROP_VERSION = "0099";

/*
FNXC:WorkItemClaimLease 2026-11-26-10:45 (RUFU-1222):
`task_reviewer_runs` carried no owner, no lease, and no claiming run id, which is why 15 `running` attempts
older than six hours were unattributable: the reconciliation lane could apply an age floor and an
in-process liveness triple, but could not name who was supposed to be behind the row, so it could neither
close it on a proof nor hand it to an owner. Three nullable TEXT columns (the table's own time vocabulary)
plus the reap's partial index. Explicit registration: an unwired `.sql` in `migrations/` silently never
runs (`migration-wiring-integrity.test.ts`). Additive and pre-migration-safe: existing rows read as
unattributed and are classified by the same proofs as before — nothing is invalidated by this DDL.
*/
export const REVIEWER_RUN_ATTRIBUTION_VERSION = "0100";

/*
FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
Built-in role ownership moves from two droppable jsonb keys onto a real `agents.builtin_role` column with a
partial unique index enforcing ONE owner per (project, role). The keys were read by
`provisionBuiltinWorkflowRoleAgents` to decide ownership and DELETED by its own loser-demoting step, so a
project that lost them wholesale provisioned a second complete built-in set under display names it already
held — saneca measured ~80 rows in ~15 batches with zero audit rows naming a create. Explicit registration:
an unwired `.sql` in `migrations/` silently never runs (`migration-wiring-integrity.test.ts`). Additive and
re-run safe: the file adds the column, backfills it from the jsonb mirror, COLLAPSES to one owner per
(project, role) before the index is built — so already-duplicated data heals instead of failing the index
build and making the project unbootable — then creates the index.
*/
export const AGENT_BUILTIN_OWNERSHIP_VERSION = "0101";

/*
FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
`central.nodes.max_planning_concurrency` moves the planning-session cap from a project-wide shared
semaphore onto a PARAMETER OF THE NODE. Measured 2026-12-12: the RUFU-1440 cap counted running
planning work items by `w.project_id` with no cluster-node filter, so every engine on one project
drew from one pool and a delegated slave node starved behind the owner's planning front (todo
backlog 336). Explicit registration: an unwired `.sql` in `migrations/` silently never runs
(`migration-wiring-integrity.test.ts`). Additive and pre-migration-safe: the column is nullable with
a documented fallback ladder (node parameter -> project setting -> shipped default), so no existing
deployment changes behaviour until an operator sets the parameter.
*/
export const NODE_PLANNING_CAPACITY_VERSION = "0102";

/*
FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
`tasks.executed_node_id` + `tasks.planned_node_id` record WHICH engine node actually took a task,
so the node-scoped work view (RUFU-1446) can answer "the real state on this node" instead of only
"the tasks pinned to this node". Measured 2026-12-13: 3 of ~1120 RunFusion cards carried a pin;
the 787 done cards carried none, because pinning is a routing input and no execution record ever
existed. Explicit registration: an unwired `.sql` in `migrations/` silently never runs
(`migration-wiring-integrity.test.ts`). Additive and live-only: both columns are nullable, no
backfill runs, and a deployment that never stamps keeps its pre-existing view.
*/
export const NODE_EXECUTION_ATTRIBUTION_VERSION = "0103";

/*
FNXC:CrossRepoProvisioning 2026-12-15-08:56 (RUFU-847, renumbered 0103 -> 0104):
A card whose code lives in a repository other than the board project's own checkout records the
absolute target repository path here so provisioning anchors its worktree/branch there instead of
the project root (STAS-259: the lane was provisioned in the wrong repository and the card could
never run). Additive and idempotent (`ADD COLUMN IF NOT EXISTS`), nullable, no backfill — rows that
never declared a target keep today's behavior byte-for-byte. The branch's original migration slot
0092 was shipped on main by other cards through 0102; the 0103 re-issue was then taken by RUFU-1458
while this card sat in review, so this line re-issues at the next free slot (slot numbers are never
reused).
*/
export const TARGET_REPOSITORY_VERSION = "0104";

/*
FNXC:TaskLogProjections 2026-12-16-20:10 (RUFU-635):
The envelope v2 marker-signal backfill (three surfacing prefix slots, the done-marker timestamp, and
the verification-buffer-failure kind on BOTH envelope authors). Slot 0105 was free: `main`'s head was
0104 (RUFU-847) when this was authored, and slot numbers are never reused. Data-only migration — no
DDL — so its registration probe is the bookkeeping marker itself, and the backfill is idempotent
(`v <> '2'` filter + batched loops), making a re-run after a partial apply a no-op. Both ceiling
equality assertions move with the baseline bump in this same change (postgres/schema-applier.test.ts,
artifact-retraction.test.ts).
*/
export const LOG_RECENT_MARKER_SIGNALS_VERSION = "0105";

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The durable per-project engine-start failure carrier. A failed `engine.start()` used to exist only
in the memory of the process that attempted it (`lastStartFailures`), so the board process (a separate
`fn dashboard --no-engine` host) could not read it, and the leftover task row that caused the crash
also made the status read answer `connected: true`. Slot 0106 was free: `main`'s head was 0105
(RUFU-635) when this was authored, and slot numbers are never reused. Additive and idempotent
(`CREATE TABLE IF NOT EXISTS`); the apply block guards on relation presence so an anchorless
fixture without `central.projects` answers "nothing to drift" instead of raising 42P01. Both
ceiling-equality assertions move with the baseline bump in this same change
(postgres/schema-applier.test.ts, artifact-retraction.test.ts).
*/
export const ENGINE_START_FAILURE_VERSION = "0106";

export const FILE_SCOPE_LEASE_RELEASE_VERSION = "0089";

/** FNXC:MemoryFocus 2026-08-21-06:10: explicit registration prevents the per-conversation memory-focus migration from being skipped. Renumbered to 0060, then 0061, then 0065: the upstream FN-066..FN-101 batch (2026-08-21) owns 0061-0064 (activity-log index, splitting removal, AI-merge review, repository scope). */
/* FNXC:MemoryFocus 2026-08-23-07:07: renumbered 0065 -> 0066 in the RUFU-160 origin/main merge: origin/main independently shipped 0065 as FN-149's review-convergence migration (v0.77.0-beta.7); keeping both lines' migrations requires the deploy-line file to take the next free sequence. */
export const CHAT_SESSION_MEMORY_FOCUS_VERSION = "0066";
/* FNXC:MigrationCollisionRepair 2026-08-23-07:07: idempotent re-run of both 0065-collision migrations; repairs databases that recorded 0065 with the other line's content. */
/* FNXC:MigrationCollisionRepair 2026-08-27-05:06: renumbered 0067 -> 0068 in the fusion/rufu-141 merge, and 0068 -> 0072 in the beta.11 merge when upstream released its own 0068 (FN-208). */
/*
FNXC:MigrationCollisionRepair 2026-09-09-15:13 (merge origin/main f59f9ead92 -> main):
the repair leaves the numeric sequence for good. Upstream owns released 0072 (FN-9273 planning-failure
evidence) and 0073 (FN-9275 chat recency index), so any numeric identity here collides again: the
bookkeeping table is keyed on the bare version string, so `applied.includes("0072")` answers "already
applied" for BOTH migrations and upstream's `tasks.planning_failure` column is silently skipped on every
database that recorded this repair. A fourth renumber (0072 -> 0074) only postpones the same collision to
the next upstream batch, so the repair now carries a permanent non-numeric identity, the kind
LEGACY_ADOPTION_DRAINED_MARKER already uses: assertBinaryNotOlderThanDatabase ignores non-numeric rows,
so this row can never read as a newer database than the binary. Every database holding an older numeric
repair row re-runs the step once under this identifier (the SQL is `ADD COLUMN IF NOT EXISTS`, so the
re-run is a no-op); only a database whose repair row collides with an upstream-released number needs the
one-time ledger remap described on this constant before that binary first boots.
*/
export const MIXED_0065_REPAIR_VERSION = "local-repair-mixed-0065";

/** SECURITY DEFINER helper that only inserts LEGACY_ADOPTION_DRAINED_MARKER. */
export const LEGACY_ADOPTION_DRAINED_MARKER_FUNCTION = "fusion_mark_legacy_adoption_drained";

/*
 * Stable class token for the stale-binary condition, interpolated into the guard's warn line.
 * It is the count key for the documented class (docs/solutions/database-issues/
 * stale-binary-schema-warning-is-an-operator-class.md): operators and agents grep this literal to
 * learn how many cards the condition touched, so it must never be reworded. Deliberately NOT
 * re-exported from any barrel — a log marker is consumed by grep and by the docs, not by imports.
 *
 * FNXC:StaleBinaryOperatorClass 2026-11-05-12:28 (RUFU-480):
 * The token is the ONLY machine-readable identity the condition has. The reported failure shape was
 * an agent lane reading a raw version sentence and mis-reading it as a card defect, because nothing
 * in the line could be grepped or counted. Renaming this literal silently breaks the counting method
 * in the doc above.
 */
export const STALE_BINARY_SCHEMA_CLASS = "stale-binary-schema";

/*
FNXC:StaleBinaryGuard 2026-07-19-03:10 (U9b / R10):
Old-binary detection rule. Migration bookkeeping is forward-only, so a database carrying a
version ABOVE this binary's SCHEMA_BASELINE_VERSION was migrated by a newer Fusion. Letting
the old binary proceed writes rows using the previous schema's assumptions (the observed
stale-Homebrew-binary failure mode). Compared numerically, not lexically; unparseable
identifiers are ignored so a plugin marker cannot brick every open.
FNXC:ForkedProductLine 2026-10-05-11:29 made the outcome WARN-ONLY — this block describes the
detection rule, not a write refusal; see the block inside the guard for why.

/*
FNXC:LegacyAdoption 2026-07-19-14:30 (PR #2341 review):
The ignore-unparseable rule is a load-bearing coupling, not just plugin defense:
LEGACY_ADOPTION_DRAINED_MARKER (below) is a deliberately NON-NUMERIC bookkeeping row that
`adoptLegacyTaskRowsOnOpen` (task-store/lifecycle-ops.ts) writes into
fusion_schema_migrations after a fully-drained adoption sweep. This guard MUST keep
skipping non-numeric versions, or the marker would present as a "newer database" and
brick every open.
*/
export function assertBinaryNotOlderThanDatabase(applied: readonly string[]): void {
  /*
  FNXC:SchemaDriftRepair 2026-11-23-03:40 (RUFU-821):
  The rule is now the shared classifier (`classifySchemaDrift`), so the guard and `fn db schema` can
  never disagree about which direction is broken - they read one verdict. The classifier's contract is
  this guard's pre-existing contract: numeric comparison only, unparseable ceiling returns no verdict,
  non-numeric markers such as LEGACY_ADOPTION_DRAINED_MARKER are skipped, and "warn-worthy" is exactly
  the `database-ahead` state. `databaseMarker` is the verbatim stored string for the same reason the
  line below printed `highestRaw`: a marker stored as `9` must be quoted as `9`, never re-padded.
  */
  const drift = classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: applied });
  /*
  FNXC:ForkedProductLine 2026-10-05-11:29 (merge origin/main, adopted from upstream):
  A database newer than this binary is WARN-ONLY, never fatal. This line is a permanently
  feature-reduced fork that will routinely open a database carrying migration slots it will
  never implement (upstream's own 0085 header documents the same shape), and a hard throw here
  bricked every open - including an ordinary upgrade-then-rollback - with StaleBinarySchemaError
  telling the operator to upgrade a binary that is intentionally behind. Unknown tables/columns
  are ignored rather than written to, so continuing is safe. Our own contract already said this:
  schema-applier.test.ts asserts `not.toThrow()` for a newer version and states "it's warn-only
  (padding included)". No test anywhere asserted the throw.

  FNXC:StaleBinaryOperatorClass 2026-11-05-12:28 (RUFU-480):
  The warn-only policy is unchanged; what changed is what the line COMMUNICATES. Because a warning
  is the only thing any surface sees in this state, that one line must carry the whole story: both
  version numbers, `STALE_BINARY_SCHEMA_CLASS` as the greppable count key, the single remedy aimed
  at the operator (run a build whose ceiling is at least the database's version - never an agent
  action), and an attribution clause so no lane mis-reads a healthy boot as a failed card. Severity
  stays `warn`: raising it would invent the failure mode the 2026-10-05 decision removed.

  FNXC:SchemaDriftRepair 2026-11-23-03:40 (RUFU-821):
  RUFU-480 stated the remedy but named no discoverable way to obtain it, so the operator had to know
  their install method before searching; a card parked behind this warning stayed unpromotable until a
  human said the sentence out loud (measured 2026-11-22: 646 lines over 26 cards, 10 of them stuck in
  review for 3-7 days on a 22-slot gap, zero cards recovered). The `Operator action:` clause now points
  at `fn db schema`, which prints the repair command for the install method it detects. Everything else
  about this line - its five other fragments, its single physical line, and the 400-character bound the
  guard test pins - is deliberately unchanged; only this clause was edited, and the docs quoted this
  sample line are refreshed in the same commit.
  */
  if (drift.state === "database-ahead") {
    // The verbatim stored marker, not a re-padded one - see the classifier note above.
    const highestRaw = drift.databaseMarker ?? "";
    schemaApplierLog.warn(
      `[${STALE_BINARY_SCHEMA_CLASS}] Database has schema migration ${highestRaw} applied; this binary's `
      + `ceiling is ${SCHEMA_BASELINE_VERSION}. Continuing: unknown tables/columns are ignored rather `
      + `than written to. Operator action: run \`fn db schema\` for this install's repair command. `
      + `This is not a card failure, and retry cannot change it.`,
    );
  }
}

/** Bookkeeping table for the fresh Drizzle migration history. */
export const MIGRATION_BOOKKEEPING_TABLE = "fusion_schema_migrations";

/*
FNXC:LegacyAdoption 2026-07-19-14:30 (PR #2341 review):
Durable "legacy adoption fully drained" marker row in fusion_schema_migrations.
Written by the store-open adoption sweep after a full paginated drain in which no
row produced a mutating adoption plan; its presence lets subsequent opens skip the
whole-active-census scan (which would otherwise run on every open forever).
Deliberately NON-NUMERIC so assertBinaryNotOlderThanDatabase ignores it by design
(see that guard's FNXC note — the two sites are coupled).
*/
export const LEGACY_ADOPTION_DRAINED_MARKER = "legacy-adoption-drained";

const __dirname = dirname(fileURLToPath(import.meta.url));

/*
FNXC:StandaloneExeMigrations 2026-07-17-13:30:
The bun-compiled standalone `fn` binary runs its bundled code from the virtual
/$bunfs/root filesystem, so the historical `join(__dirname, "migrations")`
resolution points at a path that does not exist on disk (bun --compile does not
embed readFile assets) and every DATABASE_URL boot died with
ENOENT /$bunfs/root/migrations/0000_initial.sql. Resolution order:
  1. FUSION_MIGRATIONS_DIR env override — always wins when set (operator escape hatch).
  2. join(__dirname, "migrations") — the npm/tsup and desktop layout; kept first
     among the probes so nothing changes for existing installs.
  3. join(dirname(process.execPath), "migrations") — the standalone-exe layout,
     where build.ts / the release tarball stage migrations/ next to the binary.
The existsSync probe (not a runtime-detection heuristic) picks between (2) and
(3): inside the compiled binary the module-relative dir simply does not exist,
while for node-based installs it always does, so npm/desktop behavior is untouched.
*/
function resolveMigrationsDir(): string {
  const envDir = process.env.FUSION_MIGRATIONS_DIR;
  if (envDir) return envDir;
  const moduleDir = join(__dirname, "migrations");
  if (existsSync(join(moduleDir, "0000_initial.sql"))) return moduleDir;
  const execDir = join(dirname(process.execPath), "migrations");
  if (existsSync(join(execDir, "0000_initial.sql"))) return execDir;
  // Preserve the historical default (and its historical error message) when
  // neither location exists — the readFile ENOENT remains the diagnostic.
  return moduleDir;
}

const MIGRATIONS_DIR = resolveMigrationsDir();
const BASELINE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0000_initial.sql");
const AUTOMATION_ISOLATION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0001_automation_project_isolation.sql",
);
const ANALYTICS_ISOLATION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0002_analytics_project_isolation.sql",
);
const MONITOR_APPROVAL_ISOLATION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0003_monitor_approval_project_isolation.sql",
);
const LEGACY_CUTOVER_PRESERVATION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0004_legacy_cutover_preservation.sql",
);
const MULTI_PROJECT_CUTOVER_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0005_multi_project_cutover.sql",
);
const PROJECT_OWNERSHIP_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0006_project_ownership.sql",
);
const SQLITE_SCHEMA_PARITY_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0007_sqlite_schema_parity.sql",
);
const SESSION_ADVISOR_ENABLED_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0008_session_advisor_enabled.sql",
);
const MISSION_FIX_IDEMPOTENCY_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0009_mission_fix_idempotency.sql",
);
const IMPORT_TRANSLATION_CACHE_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0010_import_translation_cache.sql",
);
const IMPORT_TRANSLATION_CACHE_SCOPE_FIX_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0016_import_translation_cache_scope_fix.sql",
);
const IMPORT_TRANSLATION_CACHE_LEGACY_PARTITION_BACKFILL_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0019_import_translation_cache_legacy_partition_backfill.sql",
);
const OWNER_PROJECT_ID_SPLIT_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0011_owner_project_id.sql",
);
const CHAT_SESSION_PINS_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0012_chat_session_pins.sql",
);
const EXECUTOR_TOOL_FAILURE_RETRY_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0013_executor_tool_failure_retry.sql",
);
const EXECUTOR_ESCALATION_ATTEMPT_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0014_executor_escalation_attempt.sql",
);
const GLOBAL_ROUTINES_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0015_global_routines.sql",
);
const TASK_MERGER_MODEL_LANE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0017_task_merger_model_lane.sql");
const BULK_COMPLETION_REFUSAL_AT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0018_bulk_completion_refusal_at.sql");
const TASK_PROPOSAL_CLAIM_MIGRATION_PATH = join(MIGRATIONS_DIR, "0020_task_proposal_claim.sql");
const CONFIGURATION_REVISIONS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0021_configuration_revisions.sql");
const IDEATION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0022_ideation.sql");
const RESEARCH_FEATURE_PROVENANCE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0023_research_feature_provenance.sql");
const TASK_VERIFICATION_REQUEST_MIGRATION_PATH = join(MIGRATIONS_DIR, "0024_task_verification_request.sql");
const SYMBOL_LOCKS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0025_symbol_locks.sql");
const BIGINT_COUNTERS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0026_bigint_counters.sql");
/**
 * FNXC:WorkflowIrPin 2026-07-19-03:10 (U9b / KTD-3 + KTD-8; renumbered 0026->0027 after
 * main claimed 0026 for bigint counters):
 * Durable workflow IR pin (+ its node/column entry) and the one-time legacy-adoption
 * stamp. Keep this identity fixed when SCHEMA_BASELINE_VERSION advances.
 */
export const WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_VERSION = "0027";
const WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0027_workflow_ir_pin_and_legacy_adoption.sql",
);

const PLANNING_ACTIVE_TIMING_MIGRATION_PATH = join(MIGRATIONS_DIR, "0029_planning_active_timing.sql");
const TASK_DECLARED_SYMBOLS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0028_task_declared_symbols.sql");
const SQLITE_MIGRATION_RUNTIME_READ_PATH = join(MIGRATIONS_DIR, "0030_sqlite_migration_runtime_read.sql");
const WORKFLOW_TASK_CONTINUATIONS_PATH = join(MIGRATIONS_DIR, "0031_workflow_task_continuations.sql");
const LEGACY_ADOPTION_DRAINED_MARKER_RUNTIME_GRANTS_PATH = join(
  MIGRATIONS_DIR,
  "0032_legacy_adoption_drained_marker_runtime_grants.sql",
);
const TASK_WEDGE_NOTIFICATION_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0033_fn-8505_wedge_notification.sql",
);
const MILESTONE_ASSERTION_PROVENANCE_MIGRATION_PATH = join(
  MIGRATIONS_DIR,
  "0034_milestone_assertion_provenance.sql",
);
const MISSION_LINEAGE_STOP_MIGRATION_PATH = join(MIGRATIONS_DIR, "0035_fn_8543_mission_lineage_stop.sql");
const CHAT_SESSION_TAGS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0036_chat_session_tags.sql");
const DROP_GLOBAL_CONCURRENCY_MIGRATION_PATH = join(MIGRATIONS_DIR, "0037_drop_global_concurrency.sql");
const MISSION_TASK_PREFIX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0038_mission_task_prefix.sql");
const CREDENTIAL_INSTANCE_SELECTION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0039_fn_8660_credential_instance_selection.sql");
const TASK_LIFECYCLE_OUTBOX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0040_fn_8684_task_lifecycle_outbox.sql");
const TASK_LIFECYCLE_CONSUMERS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0041_fn_8685_task_lifecycle_consumers.sql");
const VALIDATOR_INPUT_FINGERPRINT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0042_fn_8694_validator_input_fingerprint.sql");
const UNPLANNED_EXECUTION_BLOCK_DEDUPE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0043_fn8768_dispatch_dedupe.sql");
const QUEUED_EPISODE_SIGNATURE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0044_fn_8785_queued_episode_signature.sql");
const MULTI_ROLE_WORKFLOW_AGENTS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0045_fn_8764_multi_role_workflow_agents.sql");
const WORKFLOW_PRINCIPAL_FENCE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0046_fn_8764_workflow_principal_fence.sql");
const TASK_RECOMMENDATIONS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0047_fn_8829_task_recommendations.sql");
const GITHUB_CHECK_STATES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0048_fn_8903_github_check_states.sql");
const AGENT_ACTIVITY_EVENTS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0049_fn_8864_agent_activity_events.sql");
const SPEC_LOCK_DRIFT_REPORT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0050_spec_lock_drift_report.sql");
const SPEC_LOCK_SOURCE_REVISION_BIGINT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0051_spec_lock_source_revision_bigint.sql");
const MEMORY_RECALL_RECORDS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0052_fn_8922_memory_recall_records.sql");
const MISSION_FEATURE_SPEC_ALIGNMENT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0053_mission_feature_spec_alignment.sql");
const AGENT_RATING_PROJECT_ISOLATION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0054_fn_8957_agent_rating_project_isolation.sql");
const AGENT_RATINGS_PROJECT_PARTITION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0055_fn_8988_agent_ratings_project_partition.sql");
const PROJECT_OWNERSHIP_DECLARATION_DRIFT_MIGRATION_PATH = join(MIGRATIONS_DIR, "0056_fn_8997_project_ownership_declaration_drift.sql");
const PROJECT_OWNERSHIP_DEFAULT_RECONCILIATION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0057_fn_9004_project_ownership_default_reconciliation.sql");
const MESSAGE_ARCHIVE_SCHEMA_MIGRATION_PATH = join(MIGRATIONS_DIR, "0058_fn_9014_message_archive.sql");
const TASK_SOURCE_AGENT_INDEX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0059_fn_9037_tasks_source_agent_index.sql");
const WORKSPACE_COORDINATION_LEASES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0060_fn_9059_workspace_coordination_leases.sql");
const ACTIVITY_LOG_TASK_ID_INDEX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0061_fn_066_activity_log_task_id_index.sql");
const REMOVE_TASK_SUBTASK_SPLITTING_MIGRATION_PATH = join(MIGRATIONS_DIR, "0062_remove_task_subtask_splitting.sql");
const AI_MERGE_REVIEW_RECONCILIATION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0063_fn_090_ai_merge_review_reconciliation.sql");
const TASK_REPOSITORY_SCOPE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0064_fn_094_task_repository_scope.sql");
const REVIEW_CONVERGENCE_STAGE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0065_fn_149_review_convergence_stage.sql");
/* FNXC:MemoryFocus 2026-08-23-07:07: renumbered 0065 -> 0066 in the RUFU-160 origin/main merge: origin/main shipped 0065 as FN-149's review-convergence migration (v0.77.0-beta.7), so the deploy line's chat_sessions.memory_focus migration takes the next free sequence. */
const CHAT_SESSION_MEMORY_FOCUS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0066_chat_session_memory_focus.sql");
const SESSION_CONTENTION_WAIT_STATE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0067_fn_179_session_contention_wait_state.sql");
const TASK_STEP_REPORTS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0068_fn_208_task_step_reports.sql");
const TASK_EXTERNAL_BLOCK_MIGRATION_PATH = join(MIGRATIONS_DIR, "0069_fn_209_task_external_block.sql");
const TASK_REQUIRE_PLAN_APPROVAL_MIGRATION_PATH = join(MIGRATIONS_DIR, "0070_fn_212_task_require_plan_approval.sql");
const PATCHNODE_ENTRIES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0071_fn_227_patchnode_entries.sql");
const TASK_PLANNING_FAILURE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0072_fn_9273_task_planning_failure.sql");
const CHAT_MESSAGES_SESSION_RECENCY_INDEX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0073_fn_9275_chat_messages_session_recency_index.sql");
/* FNXC:MigrationCollisionRepair 2026-08-23-07:07: re-runs both idempotent 0065-collision migrations so databases that recorded 0065 with the other line's content converge on the full schema. Renumbered 0067 -> 0068 in the fusion/rufu-141 merge: the deploy line owns released 0067 (FN-179 session contention). */
/* FNXC:MigrationCollisionRepair 2026-09-09-15:13: the file moves out of the four-digit namespace (`local_repair_...`) because it is not a released migration — it is this repository's repair step, and sharing a numeric prefix with upstream's released 0072 is exactly what made the two ledger rows indistinguishable. The wiring-integrity inventory scans only `^\d{4}_`, so this step must stay explicitly wired here. */
const MIXED_0065_REPAIR_MIGRATION_PATH = join(MIGRATIONS_DIR, "local_repair_mixed_0065_migrations.sql");
const PROJECT_NOTES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0074_fn_323_project_notes.sql");
const OVERLAP_WAIT_SYNC_MIGRATION_PATH = join(MIGRATIONS_DIR, "0075_fn_332_overlap_sync.sql");
const OVERLAP_WAIT_REPAIR_REQUIRED_PHASE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0077_fn_332_overlap_wait_repair_required_phase.sql");
const WHITEBOARDS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0076_fn_333_whiteboards.sql");
const OVERLAP_REVALIDATION_DRAIN_MIGRATION_PATH = join(MIGRATIONS_DIR, "0078_fn_375_overlap_revalidation_drain.sql");
const REVIEW_LANE_LEDGER_MIGRATION_PATH = join(MIGRATIONS_DIR, "0091_stas_205_review_lane_ledger.sql");
const OVERLAP_OWNER_FK_REPAIR_MIGRATION_PATH = join(MIGRATIONS_DIR, "0090_fn_332_overlap_owner_fk_repair.sql");
const WORKFLOW_IDENTITY_AND_MODEL_LANES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0079_fn_393_workflow_identity_and_project_model_lanes.sql");
const TASK_HUMAN_PLAN_APPROVAL_MIGRATION_PATH = join(MIGRATIONS_DIR, "0080_fn_408_task_human_plan_approval.sql");
const TASK_PAUSE_ACCOUNTING_MIGRATION_PATH = join(MIGRATIONS_DIR, "0081_fn_457_task_pause_accounting.sql");
const TASK_QUEUE_ORDER_MIGRATION_PATH = join(MIGRATIONS_DIR, "0082_fn_509_task_queue_order.sql");
const TASK_HUMAN_MERGE_APPROVAL_MIGRATION_PATH = join(MIGRATIONS_DIR, "0083_fn_514_task_human_merge_approval.sql");
/* FNXC:MigrationRestack 2026-10-12-18:24: upstream's file at upstream's number — see STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_VERSION. */
const STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0086_fn_9429_stale_review_callback_waiver_receipts.sql");
/* FNXC:MigrationRestack 2026-10-12-18:24: upstream's file at upstream's number — see PULL_REQUEST_READINESS_VERSION. */
const PULL_REQUEST_READINESS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0087_fn_9439_pull_request_readiness.sql");
/* FNXC:MigrationRestack 2026-10-12-18:24: upstream's file at upstream's number — see RECOVERY_DISPOSITION_VERSION. */
const RECOVERY_DISPOSITION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0088_fn_9512_recovery_disposition.sql");
const FILE_SCOPE_LEASE_RELEASE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0089_fn_9529_file_scope_lease_release.sql");
/*
FNXC:ForkedProductLine 2026-10-12-18:24 (RUFU-615): upstream's 0084 and 0085 are deliberately NOT bundled.
0084_fn_332_overlap_sync re-ships this line's own 0075 (+0077) overlap-wait schema under a later number; we
already carry it, hardened inline with the ON UPDATE CASCADE / DEFERRABLE owner FK that upstream repaired
separately. 0085_drop_excluded_upstream_feature_schema is upstream's feature-reduced-fork cleanup: it moves
project.notes and the whiteboard tables into a `deprecated_excluded_features` schema and DROPS five task
columns (human_plan_approval, human_merge_approval, queue_boost, cumulative_paused_ms, paused_started_at)
from project.tasks — every one of which this fork implements (0074, 0076, 0079-0083) and serves, so running
it would delete live schema behind our own read path. Slots a fork does not implement stay unbundled rather
than bundled-unwired, because the wiring-integrity guard exists precisely to make an unwired file a failure.
*/
/* FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615): explicit registration; see TASK_LOG_PROJECTIONS_VERSION. */
const TASK_LOG_PROJECTIONS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0092_rufu_615_task_log_projections.sql");
/* FNXC:TaskLogEntries 2026-11-01-17:28 (RUFU-312): explicit registration; see TASK_LOG_ENTRIES_VERSION. */
const TASK_LOG_ENTRIES_MIGRATION_PATH = join(MIGRATIONS_DIR, "0093_rufu_312_task_log_entries.sql");
/* FNXC:TaskLogProjections 2026-12-16-20:10 (RUFU-635): explicit registration; see LOG_RECENT_MARKER_SIGNALS_VERSION. */
const LOG_RECENT_MARKER_SIGNALS_MIGRATION_PATH = join(MIGRATIONS_DIR, "0105_rufu_635_log_recent_marker_signals.sql");
/* FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): explicit registration; see ENGINE_START_FAILURE_VERSION. */
const ENGINE_START_FAILURE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0106_rufu_1268_project_engine_start_failure.sql");
/* FNXC:TaskSearchVectorScope 2026-11-01-22:32 (RUFU-312): explicit registration; see TASK_SEARCH_VECTOR_SCOPE_VERSION. */
const TASK_SEARCH_VECTOR_SCOPE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0094_rufu_312_search_vector_scope.sql");
/* FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299): explicit registration; see WORKFLOW_DEFERRED_SINCE_VERSION. */
const WORKFLOW_DEFERRED_SINCE_MIGRATION_PATH = join(MIGRATIONS_DIR, "0095_rufu_299_workflow_work_items_deferred_since.sql");
/* FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320): explicit registration; see GLOBAL_TASK_ID_CLAIM_VERSION. */
const GLOBAL_TASK_ID_CLAIM_MIGRATION_PATH = join(MIGRATIONS_DIR, "0096_rufu_320_global_task_id_claim.sql");
/* FNXC:ArtifactRetraction 2026-11-11-11:55 (RUFU-433): explicit registration; see ARTIFACT_RETRACTION_VERSION. */
const ARTIFACT_RETRACTION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0097_rufu_433_artifact_retraction.sql");
/* FNXC:TasksListReadIndex 2026-11-16-21:05 (RUFU-585): explicit registration; see TASKS_LIST_READ_INDEX_VERSION. */
const TASKS_LIST_READ_INDEX_MIGRATION_PATH = join(MIGRATIONS_DIR, "0098_rufu_585_tasks_list_read_index.sql");
/* FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2): explicit registration; see PLAN_REVIEW_REPLAN_COUNT_DROP_VERSION. */
const PLAN_REVIEW_REPLAN_COUNT_DROP_MIGRATION_PATH = join(MIGRATIONS_DIR, "0099_rufu_850_drop_plan_review_replan_count.sql");
/* FNXC:WorkItemClaimLease 2026-11-26-10:45 (RUFU-1222): explicit registration; see REVIEWER_RUN_ATTRIBUTION_VERSION. */
const REVIEWER_RUN_ATTRIBUTION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0100_rufu_1222_reviewer_run_attribution.sql");
/* FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): explicit registration; see AGENT_BUILTIN_OWNERSHIP_VERSION. */
const AGENT_BUILTIN_OWNERSHIP_MIGRATION_PATH = join(MIGRATIONS_DIR, "0101_rufu_701_agent_builtin_ownership.sql");
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): explicit registration; see NODE_PLANNING_CAPACITY_VERSION. */
const NODE_PLANNING_CAPACITY_MIGRATION_PATH = join(MIGRATIONS_DIR, "0102_rufu_1446_node_max_planning_concurrency.sql");
/* FNXC:CrossRepoProvisioning 2026-12-13-06:55 (RUFU-847): explicit registration; see TARGET_REPOSITORY_VERSION. */
const TARGET_REPOSITORY_MIGRATION_PATH = join(MIGRATIONS_DIR, "0104_rufu_847_task_target_repository.sql");

/* FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458): explicit registration; see NODE_EXECUTION_ATTRIBUTION_VERSION. */
const NODE_EXECUTION_ATTRIBUTION_MIGRATION_PATH = join(MIGRATIONS_DIR, "0103_rufu_1458_node_execution_attribution.sql");

/**
 * Ensure the migration bookkeeping table exists. Lives in the public schema so
 * it survives across the three application schemas and is queryable without
 * search_path qualification.
 */
async function ensureBookkeepingTable(db: PostgresJsDatabase<Record<string, never>>): Promise<void> {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS public.${MIGRATION_BOOKKEEPING_TABLE} (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `));
}

/** Read the baseline migration SQL from disk. Exported for tests. */
export async function readBaselineMigrationSql(): Promise<string> {
  return readFile(BASELINE_MIGRATION_PATH, "utf8");
}

/** Return the set of already-applied migration versions, or empty if none. */
export async function getAppliedMigrations(
  db: PostgresJsDatabase<Record<string, never>>,
): Promise<string[]> {
  await ensureBookkeepingTable(db);
  const rows = (await db.execute(
    sql`SELECT version FROM public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} ORDER BY version`,
  )) as unknown as Array<{ version: string }>;
  return rows.map((row) => row.version);
}

/**
 * Apply the fresh baseline migration to the given connection.
 *
 * Idempotent: if the baseline version is already recorded, this is a no-op.
 * After the baseline lands, all registered plugin schema-init hooks run so
 * plugin-owned tables (e.g. roadmap) materialize (VAL-SCHEMA-007).
 *
 * The baseline SQL is applied as a single batch via postgres.js's file/unsafe
 * execution path. It uses CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT
 * EXISTS throughout, so a partial prior apply is safe to resume.
 */
/*
FNXC:SchemaLockHoldWatch 2026-12-20-18:50 (RUFU-1324):
A locked schema pass that holds the cluster-wide pair beyond a code-owned bound logs ONE warn
naming the advisory keys, the phase the pass was in, and how long it has held — so a future
incident identifies the slow phase from the engine log instead of a pg_locks join during the
outage. This is the schema pass describing its own work: not in-flight phase enumeration
(RUFU-988) and not the runtime-start silence before the 600 s deadline (RUFU-1309). The keys
are module constants and the phases fixed labels; no connection string, credential, project
root, or row content is logged. The bound (10 s) sits above a normal single-marker repair pass
but below the 15.5 s hold that made the RUFU-1324 incident visible; a slow first boot that
applies the whole baseline may log one warn, which is the intended diagnostic, not an alarm.
*/
const SCHEMA_LOCK_HOLD_WARN_BOUND_MS = 10_000;

interface SchemaPassPhase {
  current: string;
}

function startSchemaLockHoldWatch(): { phase: SchemaPassPhase; stop: () => void } {
  const phase: SchemaPassPhase = { current: "bookkeeping" };
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    schemaApplierLog.warn(
      `[schema-lock-hold] locked schema pass still holding fusion:sqlite-migration-state + `
      + `fusion:schema-applier after ${Date.now() - startedAt}ms (phase: ${phase.current})`,
    );
  }, SCHEMA_LOCK_HOLD_WARN_BOUND_MS);
  timer.unref?.();
  return { phase, stop: () => clearTimeout(timer) };
}

/*
FNXC:SchemaBaselineTwoPass 2026-12-18-22:30 (RUFU-1272):
Candidate (c) of the CEO decision: the cluster-wide advisory pair
`fusion:sqlite-migration-state` + `fusion:schema-applier` is requested only AFTER a lock-free
probe pass establishes that the structure actually needs repair. A healthy boot runs the same
baseline body over a probe-mode handle whose execute whitelists read-only statements and refuses
everything else as a gap, so it requests ZERO advisory locks; only a discovered gap takes the pair,
and the locked pass re-verifies the whole body under the lock before repairing. The body is ONE
function (runBaselineBody) run in both modes - a second copy of any marker read, compound probe,
or ownership audit is disallowed. The probe holds no transaction: every statement autocommits on
the migration connection, whose pool is max:1 and has to hold the pair itself later. An unreadable
probe is a gap, never "current", and the locked pass surfaces the real error there.
*/
export async function applySchemaBaseline(
  db: PostgresJsDatabase<Record<string, never>>,
  options: { pluginHooks?: readonly PluginSchemaInitHook[]; schemaMutationLockTimeoutMs?: number } = {},
): Promise<{ applied: boolean; pluginHooksRun: number }> {
  const pluginHooks = options.pluginHooks ?? DEFAULT_PLUGIN_SCHEMA_INIT_HOOKS;
  const probe = await probeSchemaBaselineGap({
    db,
    bookkeepingTable: MIGRATION_BOOKKEEPING_TABLE,
    applicationSchemas: ["project", "central", "archive"],
    runBody: async (handle) => {
      const result = await runBaselineBody(handle, "probe", { pluginHooks });
      return { schemaChanged: result.applied, applied: result.markerSet };
    },
  });
  if (!probe.needsRepair) {
    /*
    FNXC:SchemaBaselineHealthyReturn 2026-12-18-22:31 (RUFU-1272):
    A probe-skip boot runs no hook init and applies no structure, so the honest outcome is
    applied: false and pluginHooksRun: 0 - the hooks' live gap predicates verified their effect
    this boot instead of running their DDL. No cache or memo is written: the skip decision is
    this run's live probe verdict only (AGENTS.md RUFU-565).
    */
    return { applied: false, pluginHooksRun: 0 };
  }
  /*
   * FNXC:PostgresSchema 2026-07-14-00:05:
   * Schema versions are a cluster-wide invariant. Serialize version discovery,
   * DDL, and bookkeeping in one transaction so concurrent Fusion processes
   * cannot both apply a version or race its primary-key marker. The locked pass
   * re-runs the whole body under the pair, so a gap the probe found is re-verified
   * before anything is repaired.
  */
  try {
    return await db.transaction(async (tx) => {
      await acquireSchemaMutationLocks(tx, options.schemaMutationLockTimeoutMs);
      const holdWatch = startSchemaLockHoldWatch();
      try {
        await ensureBookkeepingTable(tx);
        /*
        FNXC:PostgresSchema 2026-07-16-00:55:
        FN-8051 requires project, central, and archive to exist before plugin schema-init hooks run.
        Hooks run even when migration markers are already recorded and target project tables, so
        ensure the namespaces unconditionally inside the advisory-locked transaction rather than
        relying on the baseline batch that a marker-present database skips.
        */
        await tx.execute(sql.raw(`
          CREATE SCHEMA IF NOT EXISTS project;
          CREATE SCHEMA IF NOT EXISTS central;
          CREATE SCHEMA IF NOT EXISTS archive;
        `));
        const result = await runBaselineBody(tx, "locked", { pluginHooks, phase: holdWatch.phase });
        return { applied: result.applied, pluginHooksRun: result.pluginHooksRun };
      } finally {
        holdWatch.stop();
      }
    });
  } catch (error) {
    /*
    FNXC:SchemaGapRefusalMessage 2026-12-18-22:31 (RUFU-1272):
    A probe-found gap whose repair lock is then refused must stay fatal (rejected candidate (b)),
    but the refusal must say WHICH part of the structure is behind instead of only naming a lock.
    The same SchemaMutationLockTimeoutError instance is re-thrown - instanceof, name, lockKey and
    the 55P03 cause chain all survive, so the engine's lock-timeout trace classifier and the CLI
    surfaces keep working - with the probe's closed gap reasons appended to the message and
    exposed as a schemaGaps field for the boot-stage payload. The gap reasons come from the
    probe's closed enum, never from error prose.
    */
    if (error instanceof SchemaMutationLockTimeoutError && probe.gaps.size > 0) {
      const gaps = [...probe.gaps];
      (error as SchemaMutationLockTimeoutError & { schemaGaps?: readonly string[] }).schemaGaps = gaps;
      error.message = `${error.message} — schema repair needed (${gaps.join(", ")}); repair lock refused`;
    }
    throw error;
  }
}

/*
The minimal executor the baseline body runs over. The locked pass passes the real transaction;
the probe pass passes the probe-mode handle. Both satisfy it, so the body's tx.execute call sites
stay byte-identical between the two passes.
*/
interface BaselineExecutor {
  execute(query: SQL<unknown>): Promise<unknown>;
}

async function runBaselineBody(
  tx: BaselineExecutor,
  mode: "locked" | "probe",
  options: { pluginHooks: readonly PluginSchemaInitHook[]; phase?: SchemaPassPhase },
): Promise<{ applied: boolean; pluginHooksRun: number; markerSet: readonly string[] }> {
  const { pluginHooks } = options;
  // RUFU-1324: the long-hold watch reads this label when its bound fires; only locked
  // passes pass a phase object, so the lock-free probe pays nothing for the attribution.
  const markPhase = (label: string): void => {
    if (options.phase) options.phase.current = label;
  };
  markPhase("markers");
  const applied = mode === "probe"
    ? (await readAppliedMarkersLockFree(tx as SchemaBaselineHandle, MIGRATION_BOOKKEEPING_TABLE)).applied
    : await getAppliedMigrations(tx as unknown as PostgresJsDatabase<Record<string, never>>);
    const baselineAlreadyApplied = applied.includes(INITIAL_SCHEMA_VERSION);
    const automationIsolationAlreadyApplied = applied.includes(AUTOMATION_ISOLATION_SCHEMA_VERSION);
    const analyticsIsolationAlreadyApplied = applied.includes(ANALYTICS_ISOLATION_SCHEMA_VERSION);
    const monitorApprovalIsolationAlreadyApplied = applied.includes(MONITOR_APPROVAL_ISOLATION_SCHEMA_VERSION);
    const legacyCutoverPreservationAlreadyApplied = applied.includes(LEGACY_CUTOVER_PRESERVATION_SCHEMA_VERSION);
    const multiProjectCutoverAlreadyApplied = applied.includes(MULTI_PROJECT_CUTOVER_SCHEMA_VERSION);
    const projectOwnershipAlreadyApplied = applied.includes(PROJECT_OWNERSHIP_SCHEMA_VERSION);
    const sqliteSchemaParityAlreadyApplied = applied.includes(SQLITE_SCHEMA_PARITY_VERSION);
    const sessionAdvisorEnabledAlreadyApplied = applied.includes(SESSION_ADVISOR_ENABLED_SCHEMA_VERSION);
    const missionFixIdempotencyAlreadyApplied = applied.includes(MISSION_FIX_IDEMPOTENCY_VERSION);
    const importTranslationCacheAlreadyApplied = applied.includes(IMPORT_TRANSLATION_CACHE_VERSION);
    const importTranslationCacheScopeFixAlreadyApplied = applied.includes(IMPORT_TRANSLATION_CACHE_SCOPE_FIX_VERSION);
    const importTranslationCacheLegacyPartitionBackfillAlreadyApplied = applied.includes(IMPORT_TRANSLATION_CACHE_LEGACY_PARTITION_BACKFILL_VERSION);
    const ownerProjectIdSplitAlreadyApplied = applied.includes(OWNER_PROJECT_ID_SPLIT_VERSION);
    const chatSessionPinsAlreadyApplied = applied.includes(CHAT_SESSION_PINS_VERSION);
    const executorToolFailureRetryAlreadyApplied = applied.includes(EXECUTOR_TOOL_FAILURE_RETRY_VERSION);
    const executorEscalationAttemptAlreadyApplied = applied.includes(EXECUTOR_ESCALATION_ATTEMPT_VERSION);
    const globalRoutinesAlreadyApplied = applied.includes(GLOBAL_ROUTINES_SCHEMA_VERSION);
    const taskMergerModelLaneAlreadyApplied = applied.includes(TASK_MERGER_MODEL_LANE_VERSION);
    const bulkCompletionRefusalAtAlreadyApplied = applied.includes(BULK_COMPLETION_REFUSAL_AT_VERSION);
    const taskProposalClaimAlreadyApplied = applied.includes(TASK_PROPOSAL_CLAIM_VERSION);
    const configurationRevisionsAlreadyApplied = applied.includes(CONFIGURATION_REVISIONS_VERSION);
    const ideationAlreadyApplied = applied.includes(IDEATION_SCHEMA_VERSION);
    const researchFeatureProvenanceAlreadyApplied = applied.includes(RESEARCH_FEATURE_PROVENANCE_VERSION);
    const taskVerificationRequestAlreadyApplied = applied.includes(TASK_VERIFICATION_REQUEST_VERSION);
    const symbolLocksAlreadyApplied = applied.includes(SYMBOL_LOCKS_SCHEMA_VERSION);
    const bigintCountersAlreadyApplied = applied.includes(BIGINT_COUNTERS_VERSION);
    const workflowIrPinAndLegacyAdoptionAlreadyApplied = applied.includes(WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_VERSION);
    const planningActiveTimingAlreadyApplied = applied.includes(PLANNING_ACTIVE_TIMING_VERSION);
    const sqliteMigrationRuntimeReadAlreadyApplied = applied.includes(SQLITE_MIGRATION_RUNTIME_READ_VERSION);
    const workflowTaskContinuationsAlreadyApplied = applied.includes(WORKFLOW_TASK_CONTINUATIONS_VERSION);
    const legacyAdoptionDrainedMarkerRuntimeGrantsAlreadyApplied = applied.includes(
      LEGACY_ADOPTION_DRAINED_MARKER_RUNTIME_GRANTS_VERSION,
    );
    const taskWedgeNotificationAlreadyApplied = applied.includes(TASK_WEDGE_NOTIFICATION_VERSION);
    const milestoneAssertionProvenanceAlreadyApplied = applied.includes(MILESTONE_ASSERTION_PROVENANCE_VERSION);
    const missionLineageStopAlreadyApplied = applied.includes(MISSION_LINEAGE_STOP_VERSION);
    const chatSessionTagsAlreadyApplied = applied.includes(CHAT_SESSION_TAGS_VERSION);
    const dropGlobalConcurrencyAlreadyApplied = applied.includes(DROP_GLOBAL_CONCURRENCY_VERSION);
    const missionTaskPrefixAlreadyApplied = applied.includes(MISSION_TASK_PREFIX_VERSION);
    const credentialInstanceSelectionAlreadyApplied = applied.includes(CREDENTIAL_INSTANCE_SELECTION_VERSION);
    const taskLifecycleOutboxAlreadyApplied = applied.includes(TASK_LIFECYCLE_OUTBOX_VERSION);
    const taskLifecycleConsumersAlreadyApplied = applied.includes(TASK_LIFECYCLE_CONSUMERS_VERSION);
    const validatorInputFingerprintAlreadyApplied = applied.includes(VALIDATOR_INPUT_FINGERPRINT_VERSION);
    const unplannedExecutionBlockDedupeAlreadyApplied = applied.includes(UNPLANNED_EXECUTION_BLOCK_DEDUPE_VERSION);
    const queuedEpisodeSignatureAlreadyApplied = applied.includes(QUEUED_EPISODE_SIGNATURE_VERSION);
    const multiRoleWorkflowAgentsAlreadyApplied = applied.includes(MULTI_ROLE_WORKFLOW_AGENTS_VERSION);
    const workflowPrincipalFenceAlreadyApplied = applied.includes(WORKFLOW_PRINCIPAL_FENCE_VERSION);
    const taskRecommendationsAlreadyApplied = applied.includes(TASK_RECOMMENDATIONS_VERSION);
    const githubCheckStatesAlreadyApplied = applied.includes(GITHUB_CHECK_STATES_VERSION);
    const agentActivityEventsAlreadyApplied = applied.includes(AGENT_ACTIVITY_EVENTS_VERSION);
    const specLockDriftReportAlreadyApplied = applied.includes(SPEC_LOCK_DRIFT_REPORT_VERSION);
    const specLockSourceRevisionBigintAlreadyApplied = applied.includes(SPEC_LOCK_SOURCE_REVISION_BIGINT_VERSION);
    const memoryRecallRecordsAlreadyApplied = applied.includes(MEMORY_RECALL_RECORDS_VERSION);
    const missionFeatureSpecAlignmentAlreadyApplied = applied.includes(MISSION_FEATURE_SPEC_ALIGNMENT_VERSION);
    const agentRatingProjectIsolationAlreadyApplied = applied.includes(AGENT_RATING_PROJECT_ISOLATION_VERSION);
    const agentRatingsProjectPartitionAlreadyApplied = applied.includes(AGENT_RATINGS_PROJECT_PARTITION_VERSION);
    const projectOwnershipDeclarationDriftAlreadyApplied = applied.includes(PROJECT_OWNERSHIP_DECLARATION_DRIFT_VERSION);
    const projectOwnershipDefaultReconciliationAlreadyApplied = applied.includes(PROJECT_OWNERSHIP_DEFAULT_RECONCILIATION_VERSION);
    const messageArchiveSchemaAlreadyApplied = applied.includes(MESSAGE_ARCHIVE_SCHEMA_VERSION);
    const taskSourceAgentIndexAlreadyApplied = applied.includes(TASK_SOURCE_AGENT_INDEX_VERSION);
    const workspaceCoordinationLeasesAlreadyApplied = applied.includes(WORKSPACE_COORDINATION_LEASES_SCHEMA_VERSION);
    const activityLogTaskIdIndexAlreadyApplied = applied.includes(ACTIVITY_LOG_TASK_ID_INDEX_VERSION);
    const removeTaskSubtaskSplittingAlreadyApplied = applied.includes(REMOVE_TASK_SUBTASK_SPLITTING_VERSION);
    const aiMergeReviewReconciliationAlreadyApplied = applied.includes(AI_MERGE_REVIEW_RECONCILIATION_VERSION);
    const taskRepositoryScopeAlreadyApplied = applied.includes(TASK_REPOSITORY_SCOPE_VERSION);
    const reviewConvergenceStageAlreadyApplied = applied.includes(REVIEW_CONVERGENCE_STAGE_VERSION);
    const chatSessionMemoryFocusAlreadyApplied = applied.includes(CHAT_SESSION_MEMORY_FOCUS_VERSION);
    const sessionContentionWaitStateAlreadyApplied = applied.includes(SESSION_CONTENTION_WAIT_STATE_VERSION);
    const taskStepReportsAlreadyApplied = applied.includes(TASK_STEP_REPORTS_VERSION);
    const taskExternalBlockAlreadyApplied = applied.includes(TASK_EXTERNAL_BLOCK_VERSION);
    const taskRequirePlanApprovalAlreadyApplied = applied.includes(TASK_REQUIRE_PLAN_APPROVAL_VERSION);
    const patchnodeEntriesAlreadyApplied = applied.includes(PATCHNODE_ENTRIES_VERSION);
    const taskPlanningFailureAlreadyApplied = applied.includes(TASK_PLANNING_FAILURE_VERSION);
    const chatMessagesSessionRecencyIndexAlreadyApplied = applied.includes(CHAT_MESSAGES_SESSION_RECENCY_INDEX_VERSION);
    const mixed0065RepairAlreadyApplied = applied.includes(MIXED_0065_REPAIR_VERSION);
    const projectNotesAlreadyApplied = applied.includes(PROJECT_NOTES_VERSION);
    const overlapWaitSyncAlreadyApplied = applied.includes(OVERLAP_WAIT_SYNC_VERSION);
    const whiteboardsAlreadyApplied = applied.includes(WHITEBOARDS_SCHEMA_VERSION);
    const overlapWaitRepairRequiredPhaseAlreadyApplied = applied.includes(OVERLAP_WAIT_REPAIR_REQUIRED_PHASE_VERSION);
    const overlapRevalidationDrainAlreadyApplied = applied.includes(OVERLAP_REVALIDATION_DRAIN_VERSION);
    const reviewLaneLedgerAlreadyApplied = applied.includes(REVIEW_LANE_LEDGER_VERSION);
    const overlapOwnerFkRepairAlreadyApplied = applied.includes(OVERLAP_OWNER_FK_DEFERRABLE_REPAIR_VERSION);
    const builtinWorkflowIdentityAlreadyApplied = applied.includes(WORKFLOW_IDENTITY_AND_MODEL_LANES_VERSION);
    const taskHumanPlanApprovalAlreadyApplied = applied.includes(TASK_HUMAN_PLAN_APPROVAL_VERSION);
    const taskPauseAccountingAlreadyApplied = applied.includes(TASK_PAUSE_ACCOUNTING_VERSION);
    const taskQueueOrderAlreadyApplied = applied.includes(TASK_QUEUE_ORDER_VERSION);
    const taskHumanMergeApprovalAlreadyApplied = applied.includes(TASK_HUMAN_MERGE_APPROVAL_VERSION);
    const staleReviewCallbackWaiverReceiptsAlreadyApplied = applied.includes(STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_VERSION);
    const pullRequestReadinessAlreadyApplied = applied.includes(PULL_REQUEST_READINESS_VERSION);
    const recoveryDispositionAlreadyApplied = applied.includes(RECOVERY_DISPOSITION_VERSION);
    const fileScopeLeaseReleaseAlreadyApplied = applied.includes(FILE_SCOPE_LEASE_RELEASE_VERSION);
    const taskLogProjectionsAlreadyApplied = applied.includes(TASK_LOG_PROJECTIONS_VERSION);
    const taskLogEntriesAlreadyApplied = applied.includes(TASK_LOG_ENTRIES_VERSION);
    const logRecentMarkerSignalsAlreadyApplied = applied.includes(LOG_RECENT_MARKER_SIGNALS_VERSION);
    const searchVectorScopeAlreadyApplied = applied.includes(TASK_SEARCH_VECTOR_SCOPE_VERSION);
    const workflowDeferredSinceAlreadyApplied = applied.includes(WORKFLOW_DEFERRED_SINCE_VERSION);
    const globalTaskIdClaimAlreadyApplied = applied.includes(GLOBAL_TASK_ID_CLAIM_VERSION);
    const artifactRetractionAlreadyApplied = applied.includes(ARTIFACT_RETRACTION_VERSION);
    const tasksListReadIndexAlreadyApplied = applied.includes(TASKS_LIST_READ_INDEX_VERSION);
    const replanCapColumnDropAlreadyApplied = applied.includes(PLAN_REVIEW_REPLAN_COUNT_DROP_VERSION);
    const reviewerRunAttributionAlreadyApplied = applied.includes(REVIEWER_RUN_ATTRIBUTION_VERSION);
    const agentBuiltinOwnershipAlreadyApplied = applied.includes(AGENT_BUILTIN_OWNERSHIP_VERSION);
    const nodePlanningCapacityAlreadyApplied = applied.includes(NODE_PLANNING_CAPACITY_VERSION);
    const nodeExecutionAttributionAlreadyApplied = applied.includes(NODE_EXECUTION_ATTRIBUTION_VERSION);
    const targetRepositoryAlreadyApplied = applied.includes(TARGET_REPOSITORY_VERSION);
    const engineStartFailureAlreadyApplied = applied.includes(ENGINE_START_FAILURE_VERSION);
    assertBinaryNotOlderThanDatabase(applied);
    let schemaChanged = false;
    markPhase("baseline");

    if (!baselineAlreadyApplied) {
      const baselineSql = await readBaselineMigrationSql();
      // The baseline contains multiple statements including CREATE SCHEMA, CREATE
      // TABLE, CREATE INDEX, and seed INSERTs. postgres.js executes a single
      // query string as one batch (simple query protocol when unparameterized).
      await tx.execute(sql.raw(baselineSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${INITIAL_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    markPhase("migrations");
  /*
   * FNXC:AutomationIsolation 2026-07-13-22:37:
   * A database that already recorded the initial PostgreSQL baseline must still receive project-scoped automation storage. Apply this version independently of 0000; ambiguous legacy ownership fails closed before any bound cron runner can silently omit those schedules.
   */
    if (!automationIsolationAlreadyApplied) {
      const migrationSql = await readFile(AUTOMATION_ISOLATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AUTOMATION_ISOLATION_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:AnalyticsIsolation 2026-07-14-00:05:
    Existing PostgreSQL databases that already recorded 0001 must independently receive analytics project partitions before project-scoped readers and writers start. Keep 0002 versioned so a fresh baseline cannot hide a skipped upgrade path.
    */
    if (!analyticsIsolationAlreadyApplied) {
      const migrationSql = await readFile(ANALYTICS_ISOLATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${ANALYTICS_ISOLATION_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:CommandCenterTenantIsolation 2026-07-14-01:04:
    Version 0003 supplies durable ownership for monitor and approval analytics. It must run independently after 0002 so databases that already accepted the earlier analytics migration cannot silently skip the remaining tenant partitions.
    */
    if (!monitorApprovalIsolationAlreadyApplied) {
      const migrationSql = await readFile(MONITOR_APPROVAL_ISOLATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MONITOR_APPROVAL_ISOLATION_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:PostgresMigrationCompleteness 2026-07-14-09:27:
    Apply retired-table preservation independently of 0000 so an older partial migration target can retry without losing board, project-auth, or task-reviewer rows. The DDL is additive and idempotent.
    */
    if (!legacyCutoverPreservationAlreadyApplied) {
      const migrationSql = await readFile(LEGACY_CUTOVER_PRESERVATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${LEGACY_CUTOVER_PRESERVATION_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:PostgresMultiProjectCutover 2026-07-14-11:18:
    Existing targets may already contain one completed project plus a partially copied second project. Apply metadata partitioning and collision-safe revision identity before any retry builds its migration plan.
    */
    if (!multiProjectCutoverAlreadyApplied) {
      const migrationSql = await readFile(MULTI_PROJECT_CUTOVER_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MULTI_PROJECT_CUTOVER_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    markPhase("plugin-hooks");
  // Run plugin schema-init hooks regardless of whether the baseline was just
  // applied or already present — plugin tables must exist on every connection
  // the applier touches. The hooks are themselves idempotent (CREATE TABLE IF
  // NOT EXISTS), so re-running is safe. The locked pass runs the hooks; the probe pass evaluates
  // each hook's live gap predicate instead - a hook without a predicate fails closed as
  // hook-predicate-red and forces the pair.
    if (mode === "probe") {
      /*
      FNXC:ProbeHookPredicates 2026-12-18-22:31 (RUFU-1272):
      The probe pass never runs hook DDL: each hook's live gap predicate decides instead, and a
      hook WITHOUT a predicate fails closed as hook-predicate-red and forces the pair. The locked
      pass runs the hooks exactly as before. Two separate ifs (not an if/else pair) keep the
      file's single ownership-audit else-block count at its pre-RUFU-1272 baseline (AC1).
      */
      for (const hook of pluginHooks) {
        if (!hook.requiresSchemaRepair) {
          (tx as SchemaBaselineHandle).recordGap("hook-predicate-red");
          continue;
        }
        if (await hook.requiresSchemaRepair(tx)) {
          (tx as SchemaBaselineHandle).recordGap("hook-predicate-red");
        }
      }
    }
    if (mode === "locked") {
      await runPluginSchemaInitHooks(tx as unknown as PostgresJsDatabase<Record<string, never>>, pluginHooks);
    }

    markPhase("ownership-audit");
    /*
    FNXC:ProjectDataIsolation 2026-07-14-12:10:
    Run universal ownership once, after plugin hooks, so first application covers core and plugin tables without duplicate DDL. Later boots validate that every newly introduced plugin table declared the same ownership contract instead of rebuilding primary keys, foreign keys, and policies on every startup.

/*
    FNXC:ProjectArchiveIsolation 2026-07-14-14:31:
    The steady-state audit includes archive.archived_tasks because archived task IDs are project-local and must retain the same forced-RLS boundary as live task rows.
    */
    if (!projectOwnershipAlreadyApplied) {
      const projectOwnershipSql = await readFile(PROJECT_OWNERSHIP_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(projectOwnershipSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PROJECT_OWNERSHIP_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    } else {
      /*
      FNXC:ProjectDataIsolation 2026-12-20-18:45 (RUFU-1324):
      The ownership gap scan reads pg_attribute directly instead of joining the
      information_schema.columns view. The view permission-checks every column of every
      relation it touches, which made this the slowest read in the file — it runs on every
      boot, in the lock-free probe pass and again under the pair in the locked pass. The
      pg_attribute predicate makes the view's visibility rule explicit: attnum > 0 and
      NOT attisdropped mirror information_schema.columns, so a dropped project_id column
      is still reported as a gap exactly as the view reported it. The two agree on every
      table the applier owns (all project and archive relations are created by the
      migration role); equivalence is proved by schema-pass-lock-scope.pg.test.ts on a
      fixture with a gap, one without, and one with a dropped column.
      */
      const ownershipGaps = (await tx.execute(sql`
        SELECT n.nspname || '.' || c.relname AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attribute col
          ON col.attrelid = c.oid
         AND col.attname = 'project_id'
         AND col.attnum > 0
         AND NOT col.attisdropped
        WHERE (n.nspname = 'project' OR (n.nspname = 'archive' AND c.relname = 'archived_tasks'))
          AND c.relkind = 'r'
          AND (
            col.attnum IS NULL
            OR NOT c.relrowsecurity
            OR NOT c.relforcerowsecurity
            OR NOT EXISTS (
              SELECT 1 FROM pg_policy p
              WHERE p.polrelid = c.oid AND p.polname = 'fusion_project_isolation'
            )
          )
        ORDER BY c.relname
      `)) as unknown as Array<{ table_name: string }>;
      if (ownershipGaps.length > 0) {
        throw new Error(
          `Project-owned tables are missing required isolation: ${ownershipGaps.map(({ table_name }) => table_name).join(", ")}`,
        );
      }
      const relationalGaps = (await tx.execute(sql`
        SELECT c.conrelid::regclass::text AS object_name, c.conname AS detail
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE (n.nspname = 'project' OR (n.nspname = 'archive' AND t.relname = 'archived_tasks'))
          AND c.contype IN ('p', 'u')
          AND NOT EXISTS (
            SELECT 1 FROM unnest(c.conkey) key_attnum
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = key_attnum
            WHERE a.attname = 'project_id'
          )
        UNION ALL
        SELECT t.oid::regclass::text, idx.relname
        FROM pg_index i
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_class idx ON idx.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'project' AND i.indisunique
          AND NOT EXISTS (
            SELECT 1 FROM unnest(i.indkey::smallint[]) key_attnum
            JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key_attnum
            WHERE a.attname = 'project_id'
          )
        UNION ALL
        SELECT c.conrelid::regclass::text, c.conname
        FROM pg_constraint c
        JOIN pg_class child ON child.oid = c.conrelid
        JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
        JOIN pg_class parent ON parent.oid = c.confrelid
        JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
        WHERE c.contype = 'f' AND child_ns.nspname = 'project' AND parent_ns.nspname = 'project'
          AND (
            NOT EXISTS (
              SELECT 1 FROM unnest(c.conkey) key_attnum
              JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = key_attnum
              WHERE a.attname = 'project_id'
            ) OR NOT EXISTS (
              SELECT 1 FROM unnest(c.confkey) key_attnum
              JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = key_attnum
              WHERE a.attname = 'project_id'
            )
          )
        ORDER BY 1, 2
      `)) as unknown as Array<{ object_name: string; detail: string }>;
      if (relationalGaps.length > 0) {
        throw new Error(
          `Project-owned keys or relationships are globally scoped: ${relationalGaps.map(({ object_name, detail }) => `${object_name}.${detail}`).join(", ")}`,
        );
      }
    }

    markPhase("parity");
    /*
    FNXC:PostgresMigrationColumnCoverage 2026-07-14-13:17:
    Apply SQLite schema parity independently of the original baseline and ownership migration. Existing partial cutover targets must gain all late source columns before the idempotent migration retry rebuilds its table plan.
    */
    if (!sqliteSchemaParityAlreadyApplied) {
      const sqliteSchemaParitySql = await readFile(SQLITE_SCHEMA_PARITY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(sqliteSchemaParitySql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SQLITE_SCHEMA_PARITY_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:PlannerOversight 2026-07-14-18:49:
    Apply session_advisor_enabled independently of 0007 so databases that already
    recorded SQLite schema parity still gain the per-task session-advisor column
    before TaskStore/Drizzle SELECT paths run on boot.
    */
    if (!sessionAdvisorEnabledAlreadyApplied) {
      const sessionAdvisorEnabledSql = await readFile(SESSION_ADVISOR_ENABLED_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(sessionAdvisorEnabledSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SESSION_ADVISOR_ENABLED_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:MissionFixIdempotency 2026-07-14-18:55:
    Existing PostgreSQL databases receive the validator-run lineage uniqueness invariant independently of earlier schema versions. Duplicate historical rows fail the migration visibly instead of being silently discarded.

/*
    FNXC:PostgresConflictResolution 2026-07-14-20:52:
    Main assigned migration 0008 to session-advisor state before the cutover landed, so mission lineage uniqueness advances to 0009. Both migrations must run in order; sharing a bookkeeping version would silently skip one invariant.
    */
    if (!missionFixIdempotencyAlreadyApplied) {
      const migrationSql = await readFile(MISSION_FIX_IDEMPOTENCY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MISSION_FIX_IDEMPOTENCY_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:GitHubImportTranslate 2026-07-15-09:30:
    Create the import-translation cache table independently of earlier schema versions so existing databases gain it on boot before any Import Tasks translate/import read runs against it.
    */
    if (!importTranslationCacheAlreadyApplied) {
      const importTranslationCacheSql = await readFile(IMPORT_TRANSLATION_CACHE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(importTranslationCacheSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${IMPORT_TRANSLATION_CACHE_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:MultiProjectIsolation 2026-07-15-23:40:
    Apply the owner_project_id domain/partition split independently of earlier
    schema versions so existing databases gain the domain column (backfilled from
    the previously conflated partition value) before any store read/write path
    that now targets owner_project_id runs on boot.
    */
    if (!ownerProjectIdSplitAlreadyApplied) {
      const ownerProjectIdSplitSql = await readFile(OWNER_PROJECT_ID_SPLIT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(ownerProjectIdSplitSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${OWNER_PROJECT_ID_SPLIT_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:ChatPinned 2026-07-16-12:30:
    Apply the pin timestamp separately from the baseline so all pre-existing
    databases can safely read and write Direct chat pins after this rollout.
    */
    if (!chatSessionPinsAlreadyApplied) {
      const chatSessionPinsSql = await readFile(CHAT_SESSION_PINS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(chatSessionPinsSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CHAT_SESSION_PINS_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    if (!executorToolFailureRetryAlreadyApplied) {
      const executorToolFailureRetrySql = await readFile(EXECUTOR_TOOL_FAILURE_RETRY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(executorToolFailureRetrySql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${EXECUTOR_TOOL_FAILURE_RETRY_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    if (!executorEscalationAttemptAlreadyApplied) {
      const executorEscalationAttemptSql = await readFile(EXECUTOR_ESCALATION_ATTEMPT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(executorEscalationAttemptSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${EXECUTOR_ESCALATION_ATTEMPT_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    if (!globalRoutinesAlreadyApplied) {
      const migrationSql = await readFile(GLOBAL_ROUTINES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${GLOBAL_ROUTINES_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }
    if (!taskMergerModelLaneAlreadyApplied) {
      const migrationSql = await readFile(TASK_MERGER_MODEL_LANE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_MERGER_MODEL_LANE_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }
    /*
    FNXC:Lifecycle 2026-07-16-22:35:
    FN-8141 bulk-completion-refusal taint marker. PR #2260 added the column to
    the model + 0000 baseline but no forward migration, so existing clusters
    (baseline marker already present) never gained it and crashed on the first
    TaskStore SELECT. Apply it as a forward migration so those clusters recover.
    */
    if (!bulkCompletionRefusalAtAlreadyApplied) {
      const migrationSql = await readFile(BULK_COMPLETION_REFUSAL_AT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${BULK_COMPLETION_REFUSAL_AT_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    if (!taskProposalClaimAlreadyApplied) {
      const migrationSql = await readFile(TASK_PROPOSAL_CLAIM_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_PROPOSAL_CLAIM_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:GitHubImportTranslate 2026-07-16-23:30:
    0010's marker prevents its corrected fresh-install definition from running
    on upgrades. Apply 0016 separately before runtime cache reads so existing
    rows, RLS, and unbound compatibility stores share one partition contract.
    */
    /*
    FNXC:ConfigVersioning 2026-07-18-00:00:
    Migrations are explicitly registered rather than discovered. Keep 0021's
    bookkeeping check adjacent to its apply block so upgrades cannot silently
    omit configuration history while fresh installs appear healthy.
    */
    if (!configurationRevisionsAlreadyApplied) {
      const migrationSql = await readFile(CONFIGURATION_REVISIONS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CONFIGURATION_REVISIONS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:Ideation 2026-07-30-15:30:
    Register the ideation migration explicitly. New SQL files are never auto-discovered,
    and upgrades must receive project-scoped session/candidate tables before the store opens.
    */
    if (!ideationAlreadyApplied) {
      const migrationSql = await readFile(IDEATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${IDEATION_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!researchFeatureProvenanceAlreadyApplied) {
      const migrationSql = await readFile(RESEARCH_FEATURE_PROVENANCE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${RESEARCH_FEATURE_PROVENANCE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!importTranslationCacheScopeFixAlreadyApplied) {
      const migrationSql = await readFile(IMPORT_TRANSLATION_CACHE_SCOPE_FIX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${IMPORT_TRANSLATION_CACHE_SCOPE_FIX_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    if (!taskVerificationRequestAlreadyApplied) {
      const migrationSql = await readFile(TASK_VERIFICATION_REQUEST_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_VERIFICATION_REQUEST_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:SymbolLock 2026-07-30-14:10:
    Migration files are manually registered. Apply 0025 independently so both
    fresh and upgraded installations gain forced RLS after 0006 owns its setup.
    */
    if (!symbolLocksAlreadyApplied) {
      const migrationSql = await readFile(SYMBOL_LOCKS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SYMBOL_LOCKS_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!importTranslationCacheLegacyPartitionBackfillAlreadyApplied) {
      const migrationSql = await readFile(IMPORT_TRANSLATION_CACHE_LEGACY_PARTITION_BACKFILL_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${IMPORT_TRANSLATION_CACHE_LEGACY_PARTITION_BACKFILL_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:PostgresBigintCounters 2026-07-18-21:45:
    Existing embedded-PG clusters that were created before this migration still have
    integer columns for unbounded token/usage counters, so the SQLite migrator fails on
    values larger than int4. Apply the column type widening after ownership/parity and
    record the version so fresh baselines already benefit from the bigint DDL.
    */
    if (!bigintCountersAlreadyApplied) {
      const bigintCountersSql = await readFile(BIGINT_COUNTERS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(bigintCountersSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${BIGINT_COUNTERS_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }
    /*
    FNXC:WorkflowIrPin 2026-07-19-03:10 (U9b / KTD-3 + KTD-8):
    Migration files are manually registered — a .sql that is not wired through a version
    constant AND an apply block here silently never runs. Apply 0027 independently of the
    baseline so databases that already recorded 0000 gain the IR-pin and adoption columns;
    without the forward migration those clusters crash on the first slim TaskStore SELECT.
    */
    if (!planningActiveTimingAlreadyApplied) {
      const migrationSql = await readFile(PLANNING_ACTIVE_TIMING_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PLANNING_ACTIVE_TIMING_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!workflowIrPinAndLegacyAdoptionAlreadyApplied) {
      const migrationSql = await readFile(WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!applied.includes(TASK_DECLARED_SYMBOLS_VERSION)) {
      const migrationSql = await readFile(TASK_DECLARED_SYMBOLS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_DECLARED_SYMBOLS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!sqliteMigrationRuntimeReadAlreadyApplied) {
      const migrationSql = await readFile(SQLITE_MIGRATION_RUNTIME_READ_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SQLITE_MIGRATION_RUNTIME_READ_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!workflowTaskContinuationsAlreadyApplied) {
      const migrationSql = await readFile(WORKFLOW_TASK_CONTINUATIONS_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKFLOW_TASK_CONTINUATIONS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:LegacyAdoption 2026-07-21-17:30:
    Explicit registration (migrations are never auto-discovered). Existing
    clusters need fusion_runtime SELECT + SECURITY DEFINER write for the
    drained-marker short-circuit before store-open adoption can stop spamming.
    */
    if (!legacyAdoptionDrainedMarkerRuntimeGrantsAlreadyApplied) {
      const migrationSql = await readFile(LEGACY_ADOPTION_DRAINED_MARKER_RUNTIME_GRANTS_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${LEGACY_ADOPTION_DRAINED_MARKER_RUNTIME_GRANTS_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:TaskWedgeNotifications 2026-07-23-00:00:
    PostgreSQL migrations are explicitly registered rather than discovered.
    Apply the wedge episode column before persistence writes it, including on
    databases that already recorded the prior schema ceiling.
    */
    if (!taskWedgeNotificationAlreadyApplied) {
      const migrationSql = await readFile(TASK_WEDGE_NOTIFICATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_WEDGE_NOTIFICATION_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:MissionValidation 2026-07-23-14:30:
    Register every forward migration explicitly: discovery is intentionally
    disabled, and an unregistered provenance migration would silently leave
    upgraded clusters unable to identify the canonical milestone assertion.
    */
    if (!milestoneAssertionProvenanceAlreadyApplied) {
      const migrationSql = await readFile(MILESTONE_ASSERTION_PROVENANCE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(
        sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MILESTONE_ASSERTION_PROVENANCE_VERSION}) ON CONFLICT (version) DO NOTHING`,
      );
      schemaChanged = true;
    }

    /*
    FNXC:MissionLineageBudget 2026-07-22-12:00:
    PostgreSQL migrations are deliberately registered, never discovered. Apply the
    durable tombstone before any store can make a generated-fix decision.
    */
    if (!missionLineageStopAlreadyApplied) {
      const migrationSql = await readFile(MISSION_LINEAGE_STOP_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MISSION_LINEAGE_STOP_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:ChatTags 2026-07-25-10:55: migrations are explicitly registered; this must run after the baseline on both fresh and upgrade databases. */
    if (!chatSessionTagsAlreadyApplied) {
      const migrationSql = await readFile(CHAT_SESSION_TAGS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CHAT_SESSION_TAGS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:CapacityModel 2026-07-29-08:10 (drop the cross-project cap — table half):
    Runs after the baseline on BOTH fresh and upgrade databases. A fresh database
    still CREATEs the table from 0000_initial (the historical baseline is left
    untouched, as every prior migration does) and then drops it here, so both paths
    converge on the same shape without rewriting history.
    */
    if (!dropGlobalConcurrencyAlreadyApplied) {
      const migrationSql = await readFile(DROP_GLOBAL_CONCURRENCY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${DROP_GLOBAL_CONCURRENCY_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:MissionTaskPrefix 2026-07-30-21:10 (rebase onto migrated main):
    Apply missions.task_prefix independently so databases that already recorded an earlier version
    gain the optional mission namespace before mission reads or task minting. Sequenced AFTER the
    capacity-model drop rather than merged with it: the two are unrelated, and a shared guard would
    make either one's bookkeeping row suppress the other's SQL.
    */
    if (!missionTaskPrefixAlreadyApplied) {
      const migrationSql = await readFile(MISSION_TASK_PREFIX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MISSION_TASK_PREFIX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:CredentialInstanceSelection 2026-08-01-05:43: upgraded task rows need nullable persisted instance companions before model-selection writers can store them; this is data-only and does not resolve credentials at runtime. */
    if (!credentialInstanceSelectionAlreadyApplied) {
      const migrationSql = await readFile(CREDENTIAL_INSTANCE_SELECTION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CREDENTIAL_INSTANCE_SELECTION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:LifecycleOutbox 2026-08-01-10:33: explicit application is required because migration discovery is intentionally disabled; the events table and counter must arrive together. */
    if (!taskLifecycleOutboxAlreadyApplied) {
      const migrationSql = await readFile(TASK_LIFECYCLE_OUTBOX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_LIFECYCLE_OUTBOX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:CrossProcessDeleteObservation 2026-08-01-11:39: consumer migration is separate from the immutable FN-8684 writer migration so upgrades cannot mistake one for the other. */
    if (!taskLifecycleConsumersAlreadyApplied) {
      const migrationSql = await readFile(TASK_LIFECYCLE_CONSUMERS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_LIFECYCLE_CONSUMERS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!validatorInputFingerprintAlreadyApplied) {
      const migrationSql = await readFile(VALIDATOR_INPUT_FINGERPRINT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${VALIDATOR_INPUT_FINGERPRINT_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!unplannedExecutionBlockDedupeAlreadyApplied) {
      const migrationSql = await readFile(UNPLANNED_EXECUTION_BLOCK_DEDUPE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${UNPLANNED_EXECUTION_BLOCK_DEDUPE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!queuedEpisodeSignatureAlreadyApplied) {
      const migrationSql = await readFile(QUEUED_EPISODE_SIGNATURE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${QUEUED_EPISODE_SIGNATURE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!multiRoleWorkflowAgentsAlreadyApplied) {
      const migrationSql = await readFile(MULTI_ROLE_WORKFLOW_AGENTS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MULTI_ROLE_WORKFLOW_AGENTS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!workflowPrincipalFenceAlreadyApplied) {
      const migrationSql = await readFile(WORKFLOW_PRINCIPAL_FENCE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKFLOW_PRINCIPAL_FENCE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskRecommendations 2026-08-08-06:11:
    A copied test/template database can retain migration bookkeeping from a newer binary while its
    project.tasks relation predates this additive column. Verify the materialized column as well as
    the marker, then replay the idempotent migration to prevent TaskStore inserts from failing after
    an otherwise successful startup. Settings-only schemas have no tasks relation and remain no-ops.
    */
    const taskRecommendationColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'tasks'
            AND column_name = 'recommendations'
        ) AS recommendations_exists
    `)) as unknown as Array<{ tasks_exists: boolean; recommendations_exists: boolean }>;
    const taskRecommendationColumnsMissing = taskRecommendationColumnState[0]?.tasks_exists
      && !taskRecommendationColumnState[0]?.recommendations_exists;
    if (!taskRecommendationsAlreadyApplied || taskRecommendationColumnsMissing) {
      const migrationSql = await readFile(TASK_RECOMMENDATIONS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_RECOMMENDATIONS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:PrMergeEventDrivenChecks 2026-08-09-14:35: run after historical baseline for both new and upgraded databases; idempotent SQL converges interrupted upgrades. */
    if (!githubCheckStatesAlreadyApplied) {
      const migrationSql = await readFile(GITHUB_CHECK_STATES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${GITHUB_CHECK_STATES_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!agentActivityEventsAlreadyApplied) {
      const migrationSql = await readFile(AGENT_ACTIVITY_EVENTS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AGENT_ACTIVITY_EVENTS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!specLockDriftReportAlreadyApplied) {
      const migrationSql = await readFile(SPEC_LOCK_DRIFT_REPORT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SPEC_LOCK_DRIFT_REPORT_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    if (!specLockSourceRevisionBigintAlreadyApplied) {
      const migrationSql = await readFile(SPEC_LOCK_SOURCE_REVISION_BIGINT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SPEC_LOCK_SOURCE_REVISION_BIGINT_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!memoryRecallRecordsAlreadyApplied) {
      const migrationSql = await readFile(MEMORY_RECALL_RECORDS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MEMORY_RECALL_RECORDS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!missionFeatureSpecAlignmentAlreadyApplied) {
      const migrationSql = await readFile(MISSION_FEATURE_SPEC_ALIGNMENT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MISSION_FEATURE_SPEC_ALIGNMENT_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!agentRatingProjectIsolationAlreadyApplied) {
      const migrationSql = await readFile(AGENT_RATING_PROJECT_ISOLATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AGENT_RATING_PROJECT_ISOLATION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!agentRatingsProjectPartitionAlreadyApplied) {
      const migrationSql = await readFile(AGENT_RATINGS_PROJECT_PARTITION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AGENT_RATINGS_PROJECT_PARTITION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!projectOwnershipDeclarationDriftAlreadyApplied) {
      const migrationSql = await readFile(PROJECT_OWNERSHIP_DECLARATION_DRIFT_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PROJECT_OWNERSHIP_DECLARATION_DRIFT_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!projectOwnershipDefaultReconciliationAlreadyApplied) {
      const migrationSql = await readFile(PROJECT_OWNERSHIP_DEFAULT_RECONCILIATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PROJECT_OWNERSHIP_DEFAULT_RECONCILIATION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!messageArchiveSchemaAlreadyApplied) {
      const migrationSql = await readFile(MESSAGE_ARCHIVE_SCHEMA_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MESSAGE_ARCHIVE_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!taskSourceAgentIndexAlreadyApplied) {
      const migrationSql = await readFile(TASK_SOURCE_AGENT_INDEX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_SOURCE_AGENT_INDEX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /* FNXC:Workspace 2026-08-15-08:23: register 0060 explicitly; an unregistered migration never protects upgraded multi-node deployments. */
    if (!workspaceCoordinationLeasesAlreadyApplied) {
      const migrationSql = await readFile(WORKSPACE_COORDINATION_LEASES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKSPACE_COORDINATION_LEASES_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!activityLogTaskIdIndexAlreadyApplied) {
      const migrationSql = await readFile(ACTIVITY_LOG_TASK_ID_INDEX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${ACTIVITY_LOG_TASK_ID_INDEX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:TaskSplittingRemoval 2026-08-20-17:42: Explicit registration guarantees upgrades drop only the obsolete split request column before current task persistence runs. */
    if (!removeTaskSubtaskSplittingAlreadyApplied) {
      const migrationSql = await readFile(REMOVE_TASK_SUBTASK_SPLITTING_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${REMOVE_TASK_SUBTASK_SPLITTING_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:AIMergeReviewReconciliation 2026-08-20-21:56:
    FN-090 has one durable, structured review authority. Explicit migration registration is
    required because migrations are never discovered and upgraded projects must not fall back to log parsing.
    */
    if (!aiMergeReviewReconciliationAlreadyApplied) {
      const migrationSql = await readFile(AI_MERGE_REVIEW_RECONCILIATION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AI_MERGE_REVIEW_RECONCILIATION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /* FNXC:RepositoryScope 2026-08-20-23:07: migrations are explicitly registered so upgrade paths cannot silently omit task intent. */
    if (!taskRepositoryScopeAlreadyApplied) {
      const migrationSql = await readFile(TASK_REPOSITORY_SCOPE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_REPOSITORY_SCOPE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!reviewConvergenceStageAlreadyApplied) {
      const migrationSql = await readFile(REVIEW_CONVERGENCE_STAGE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${REVIEW_CONVERGENCE_STAGE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /* FNXC:MemoryFocus 2026-08-14-10:30: register 0066 explicitly (renumbered from 0061 on 2026-08-20 — the upstream FN-066..FN-094 batch owns 0061-0064 — and from 0065 on 2026-08-23 when upstream's FN-149 claimed 0065). */
    /*
    FNXC:MemoryFocus 2026-08-26-08:31:
    VERIFY THE COLUMN, NOT ONLY THE LEDGER ROW — the same defence `recommendations` already carries
    above, for the same reason, one table over.

    A ledger row asserts "a migration with this NUMBER ran". For a migration renumbered four times
    (0059 → 0060 → 0061 → 0065 → 0066, each time because upstream claimed the sequence first) that is
    not the same claim as "this COLUMN exists": a database carrying a row from one numbering while
    another migration owned that number on the boot that recorded it converges to a ledger the applier
    trusts absolutely and a schema that does not match it.

    Measured on a real dev database: `column "memory_focus" does not exist` on every chat-session read,
    because `select()` emits the binary's full column list. Every chat query 500s, the task planner
    chat never opens, and startup reports success — the applier had nothing left to do.

    The SQL is `ADD COLUMN IF NOT EXISTS`, so replaying it is free when the column is already there.
    A settings-only schema has no chat_sessions relation and stays a no-op.
    */
    const chatSessionMemoryFocusColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.chat_sessions') IS NOT NULL AS chat_sessions_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'chat_sessions'
            AND column_name = 'memory_focus'
        ) AS memory_focus_exists
    `)) as unknown as Array<{ chat_sessions_exists: boolean; memory_focus_exists: boolean }>;
    const chatSessionMemoryFocusColumnMissing = chatSessionMemoryFocusColumnState[0]?.chat_sessions_exists
      && !chatSessionMemoryFocusColumnState[0]?.memory_focus_exists;
    if (!chatSessionMemoryFocusAlreadyApplied || chatSessionMemoryFocusColumnMissing) {
      const migrationSql = await readFile(CHAT_SESSION_MEMORY_FOCUS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CHAT_SESSION_MEMORY_FOCUS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:WorkspaceContention 2026-08-26-08:31:
    The OTHER renumbered migration on this branch (0066 → 0067, because released chat memory focus
    owns 0066) carries the identical ledger-versus-schema hazard, so it takes the identical defence:
    verify the materialized columns, not only the marker. Its SQL is `ADD COLUMN IF NOT EXISTS`, so a
    replay over a healthy schema is free.
    */
    const sessionContentionColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'tasks'
            AND column_name = 'session_contention_wait_reason'
        ) AS wait_reason_exists
    `)) as unknown as Array<{ tasks_exists: boolean; wait_reason_exists: boolean }>;
    const sessionContentionColumnsMissing = sessionContentionColumnState[0]?.tasks_exists
      && !sessionContentionColumnState[0]?.wait_reason_exists;
    if (!sessionContentionWaitStateAlreadyApplied || sessionContentionColumnsMissing) {
      const migrationSql = await readFile(SESSION_CONTENTION_WAIT_STATE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${SESSION_CONTENTION_WAIT_STATE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const taskStepReportsColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'tasks'
            AND column_name = 'step_reports'
        ) AS step_reports_exists
    `)) as unknown as Array<{ tasks_exists: boolean; step_reports_exists: boolean }>;
    const taskStepReportsColumnMissing = taskStepReportsColumnState[0]?.tasks_exists
      && !taskStepReportsColumnState[0]?.step_reports_exists;
    if (!taskStepReportsAlreadyApplied || taskStepReportsColumnMissing) {
      const migrationSql = await readFile(TASK_STEP_REPORTS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_STEP_REPORTS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const taskExternalBlockColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'tasks'
            AND column_name = 'external_block'
        ) AS external_block_exists
    `)) as unknown as Array<{ tasks_exists: boolean; external_block_exists: boolean }>;
    const taskExternalBlockColumnMissing = taskExternalBlockColumnState[0]?.tasks_exists
      && !taskExternalBlockColumnState[0]?.external_block_exists;
    if (!taskExternalBlockAlreadyApplied || taskExternalBlockColumnMissing) {
      const migrationSql = await readFile(TASK_EXTERNAL_BLOCK_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_EXTERNAL_BLOCK_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const taskPlanningFailureColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'planning_failure'
        ) AS planning_failure_exists
    `)) as unknown as Array<{ tasks_exists: boolean; planning_failure_exists: boolean }>;
    const taskPlanningFailureColumnMissing = taskPlanningFailureColumnState[0]?.tasks_exists
      && !taskPlanningFailureColumnState[0]?.planning_failure_exists;
    if (!taskPlanningFailureAlreadyApplied || taskPlanningFailureColumnMissing) {
      const migrationSql = await readFile(TASK_PLANNING_FAILURE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_PLANNING_FAILURE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:ChatSidebarPerf 2026-09-08-04:48:
    This mixed-case index was created quoted. The probe must retain quotes inside the
    regclass literal, or PostgreSQL folds the name and re-applies this migration on every open.
    */
    const chatMessagesSessionRecencyIndexState = ((await tx.execute(sql`
      SELECT to_regclass('project.chat_messages') IS NOT NULL AS table_exists,
        to_regclass('project."idxChatMessagesSessionCreatedAtId"') IS NULL AS missing
    `)) as unknown as Array<{ table_exists: boolean; missing: boolean }>)[0];
    if (chatMessagesSessionRecencyIndexState?.table_exists
      && (!chatMessagesSessionRecencyIndexAlreadyApplied || chatMessagesSessionRecencyIndexState.missing)) {
      const migrationSql = await readFile(CHAT_MESSAGES_SESSION_RECENCY_INDEX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${CHAT_MESSAGES_SESSION_RECENCY_INDEX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const projectNotesMissing = ((await tx.execute(sql`
      SELECT to_regclass('project.tasks') IS NOT NULL AND to_regclass('project.notes') IS NULL AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? true;
    if (!projectNotesAlreadyApplied || projectNotesMissing) {
      const migrationSql = await readFile(PROJECT_NOTES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PROJECT_NOTES_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const taskRequirePlanApprovalColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'project'
            AND table_name = 'tasks'
            AND column_name = 'require_plan_approval'
        ) AS require_plan_approval_exists
    `)) as unknown as Array<{ tasks_exists: boolean; require_plan_approval_exists: boolean }>;
    const taskRequirePlanApprovalColumnMissing = taskRequirePlanApprovalColumnState[0]?.tasks_exists
      && !taskRequirePlanApprovalColumnState[0]?.require_plan_approval_exists;
    if (!taskRequirePlanApprovalAlreadyApplied || taskRequirePlanApprovalColumnMissing) {
      const migrationSql = await readFile(TASK_REQUIRE_PLAN_APPROVAL_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_REQUIRE_PLAN_APPROVAL_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const overlapWaitSyncMissing = ((await tx.execute(sql`
      SELECT to_regclass('project.tasks') IS NOT NULL AND to_regclass('project.task_overlap_waits') IS NULL AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? true;
    if (!overlapWaitSyncAlreadyApplied || overlapWaitSyncMissing) {
      const migrationSql = await readFile(OVERLAP_WAIT_SYNC_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${OVERLAP_WAIT_SYNC_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:OverlapWaitSynchronization 2026-09-13-05:10:
    Re-apply whenever the live constraint still rejects `repair-required`, not only when bookkeeping is
    absent: a project that already recorded 0075 carries the narrow CHECK and would otherwise keep raising
    on every delta REVISE.
    */
    const overlapWaitRepairRequiredPhaseMissing = ((await tx.execute(sql`
      SELECT to_regclass('project.task_overlap_waits') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass('project.task_overlap_waits')
          AND conname = 'ck_task_overlap_wait_phase'
          AND pg_get_constraintdef(oid) LIKE '%repair-required%'
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!overlapRevalidationDrainAlreadyApplied && (!overlapWaitRepairRequiredPhaseAlreadyApplied || overlapWaitRepairRequiredPhaseMissing)) {
      const migrationSql = await readFile(OVERLAP_WAIT_REPAIR_REQUIRED_PHASE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${OVERLAP_WAIT_REPAIR_REQUIRED_PHASE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const whiteboardsMissing = ((await tx.execute(sql`
      SELECT to_regclass('project.tasks') IS NOT NULL AND (to_regclass('project.whiteboards') IS NULL OR to_regclass('project.whiteboard_revisions') IS NULL) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? true;
    if (!whiteboardsAlreadyApplied || whiteboardsMissing) {
      const migrationSql = await readFile(WHITEBOARDS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WHITEBOARDS_SCHEMA_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:OverlapWaitSynchronization 2026-09-15-22:18:
    PostgreSQL resolves every relation name in a statement at ANALYSIS time, before any branch is evaluated,
    so an in-statement existence guard cannot protect a relation that the same statement names as a range
    table entry. The previous one-statement probe wrapped the phase-row `EXISTS` in
    `CASE WHEN to_regclass(...) IS NULL THEN false ELSE … END` and still raised 42P01 on a database whose
    bookkeeping recorded 0075+ without the table, so such a project failed to boot instead of self-healing.
    The invariant is a catalog-only predicate: presence is decided by its own statement, and the phase rows
    are read by a second statement the applier runs only when that probe reported the relation present. The
    CHECK-shape half now reads pg_constraint joined to pg_class and pg_namespace through
    pg_get_constraintdef, matching the review-lane-ledger probe and namespace-qualifying what used to be a
    cluster-wide conname lookup.
    */
    const overlapRevalidationDrainTablePresent = ((await tx.execute(sql`
      SELECT to_regclass('project.task_overlap_waits') IS NOT NULL AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present ?? false;
    const overlapRevalidationDrainRowDrift = overlapRevalidationDrainTablePresent
      ? ((await tx.execute(sql`
          SELECT EXISTS (
            SELECT 1 FROM project.task_overlap_waits WHERE phase IN ('revalidation-pending', 'repair-required')
          ) AS needed
        `)) as unknown as Array<{ needed: boolean }>)[0]?.needed ?? true
      : false;
    const overlapRevalidationDrainConstraintDrift = overlapRevalidationDrainTablePresent
      ? ((await tx.execute(sql`
          SELECT EXISTS (
            SELECT 1 FROM pg_constraint c
              JOIN pg_class t ON t.oid = c.conrelid
              JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE n.nspname = 'project'
               AND t.relname = 'task_overlap_waits'
               AND c.conname = 'ck_task_overlap_wait_phase'
               AND pg_get_constraintdef(c.oid) LIKE '%revalidation-pending%'
          ) AS needed
        `)) as unknown as Array<{ needed: boolean }>)[0]?.needed ?? true
      : false;
    const overlapRevalidationDrainNeeded = overlapRevalidationDrainRowDrift || overlapRevalidationDrainConstraintDrift;
    /*
    FNXC:OverlapWaitSynchronization 2026-09-15-22:18:
    The application is gated on the same presence result, not only the probe. Migration 0078 is a run of
    ALTER TABLE / UPDATE statements against that one table and carries no in-SQL guard of its own, unlike
    0077's DO block, so applying it where the table is absent would only move the 42P01 from the probe into
    the migration. Deferring instead leaves the marker unrecorded, so the drain still applies on a later
    boot once the table exists — through this baseline path or 0075's repair — which is the drift-probe
    design intent: a database missing the object is repaired later rather than crashing the boot now. The
    marker-saturated database with zero product relations is the regression fixture for this decision.
    */
    if (overlapRevalidationDrainTablePresent && (!overlapRevalidationDrainAlreadyApplied || overlapRevalidationDrainNeeded)) {
      const migrationSql = await readFile(OVERLAP_REVALIDATION_DRAIN_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${OVERLAP_REVALIDATION_DRAIN_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205):
    Registered after the highest released migration so it sorts after every released schema change.
    The probe checks the two enforceable facts the dispatch sweep depends on instead of trusting the
    bookkeeping row alone: a database that already carries both objects records the version without
    redundant SQL, and a database missing either object gets the migration even if an earlier
    partial run recorded the version.
/*
    FNXC:ReviewLaneDispatch 2026-09-14 (clean-rebase-v2 replay):
    The drift check only makes sense where the product tables exist, so it is gated on their
    presence. A recorded marker in a database without `task_reviewer_runs`/`task_lifecycle_events`
    is either a fresh/empty fixture (the baseline path owns it) or a corrupt install whose real
    failure surfaces at first store read — re-running this SQL there would only fail on missing
    relations. Drift (table present, index or widened CHECK lost) still forces the re-apply.
/*
    FNXC:ReviewLaneDispatch 2026-09-15-00:24 (STAS-205 landing onto main):
    On the branch this block sat after the collision repair (it was the last step there). main keeps
    the repair last in apply order — see the MigrationCollisionRepair note below — so on landing the
    block moved to follow release 0078, which preserves both invariants: it still sorts after every
    released migration, and the repair step stays last.
    */
    const reviewLaneLedgerMissing = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.task_reviewer_runs') IS NOT NULL
        AND to_regclass('project.task_lifecycle_events') IS NOT NULL
        AND (
          to_regclass('project.task_reviewer_runs_live_unique') IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM pg_constraint c
              JOIN pg_class t ON t.oid = c.conrelid
             WHERE t.relname = 'task_lifecycle_events'
               AND c.conname = 'task_lifecycle_events_type_check'
               AND pg_get_constraintdef(c.oid) LIKE '%entered-review%'
          )
        )
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? true;
    if (!overlapOwnerFkRepairAlreadyApplied) {
      const migrationSql = await readFile(OVERLAP_OWNER_FK_REPAIR_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${OVERLAP_OWNER_FK_DEFERRABLE_REPAIR_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!reviewLaneLedgerAlreadyApplied || reviewLaneLedgerMissing) {
      const migrationSql = await readFile(REVIEW_LANE_LEDGER_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${REVIEW_LANE_LEDGER_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    if (!builtinWorkflowIdentityAlreadyApplied) {
      const migrationSql = await readFile(WORKFLOW_IDENTITY_AND_MODEL_LANES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKFLOW_IDENTITY_AND_MODEL_LANES_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:HumanPlanApproval 2026-09-15-06:24:
    Probe the column as well as the bookkeeping row so a restored database that rewound the tasks
    table re-applies the additive column instead of trusting a stale applied-version marker.
    */
    const taskHumanPlanApprovalColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'human_plan_approval'
        ) AS human_plan_approval_exists
    `)) as unknown as Array<{ tasks_exists: boolean; human_plan_approval_exists: boolean }>;
    const taskHumanPlanApprovalColumnMissing = taskHumanPlanApprovalColumnState[0]?.tasks_exists
      && !taskHumanPlanApprovalColumnState[0]?.human_plan_approval_exists;
    if (!taskHumanPlanApprovalAlreadyApplied || taskHumanPlanApprovalColumnMissing) {
      const migrationSql = await readFile(TASK_HUMAN_PLAN_APPROVAL_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_HUMAN_PLAN_APPROVAL_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskPauseAccounting 2026-09-16-06:16:
    Probe the column as well as the bookkeeping row, exactly like FN-408 above, so a restored
    database that rewound the tasks table re-applies the additive columns instead of trusting a
    stale applied-version marker.
    */
    const taskPauseAccountingColumnState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'cumulative_paused_ms'
        ) AS cumulative_paused_ms_exists
    `)) as unknown as Array<{ tasks_exists: boolean; cumulative_paused_ms_exists: boolean }>;
    const taskPauseAccountingColumnMissing = taskPauseAccountingColumnState[0]?.tasks_exists
      && !taskPauseAccountingColumnState[0]?.cumulative_paused_ms_exists;
    if (!taskPauseAccountingAlreadyApplied || taskPauseAccountingColumnMissing) {
      const migrationSql = await readFile(TASK_PAUSE_ACCOUNTING_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_PAUSE_ACCOUNTING_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskQueueOrder 2026-09-17-12:07:
    Probe the column AND the sequence, not only the bookkeeping row: a restored database that
    rewound the tasks table (or was dumped without sequences) must re-apply both halves rather than
    trust a stale applied-version marker. Without the sequence, every boost write would fail.
    */
    const taskQueueOrderState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'queue_boost'
        ) AS queue_boost_exists,
        to_regclass('project.task_queue_boost_seq') IS NOT NULL AS boost_sequence_exists
    `)) as unknown as Array<{ tasks_exists: boolean; queue_boost_exists: boolean; boost_sequence_exists: boolean }>;
    const taskQueueOrderMissing = taskQueueOrderState[0]?.tasks_exists
      && (!taskQueueOrderState[0]?.queue_boost_exists || !taskQueueOrderState[0]?.boost_sequence_exists);
    if (!taskQueueOrderAlreadyApplied || taskQueueOrderMissing) {
      const migrationSql = await readFile(TASK_QUEUE_ORDER_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_QUEUE_ORDER_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:HumanMergeApproval 2026-09-17-18:09:
    FN-514 re-applies on a missing column even when the bookkeeping row exists, for the same reason the
    queue-order migration above does: a delivery door that reads a column the database does not have
    fails every merge, so a stale applied-version marker must never be trusted alone.
    */
    const taskHumanMergeApprovalState = (await tx.execute(sql`
      SELECT
        to_regclass('project.tasks') IS NOT NULL AS tasks_exists,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'human_merge_approval'
        ) AS column_exists
    `)) as unknown as Array<{ tasks_exists: boolean; column_exists: boolean }>;
    const taskHumanMergeApprovalMissing = taskHumanMergeApprovalState[0]?.tasks_exists
      && !taskHumanMergeApprovalState[0]?.column_exists;
    if (!taskHumanMergeApprovalAlreadyApplied || taskHumanMergeApprovalMissing) {
      const migrationSql = await readFile(TASK_HUMAN_MERGE_APPROVAL_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_HUMAN_MERGE_APPROVAL_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    const patchnodeEntriesMissing = ((await tx.execute(sql`
      SELECT to_regclass('project.tasks') IS NOT NULL AND to_regclass('project.patchnode_entries') IS NULL AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? true;
    if (!patchnodeEntriesAlreadyApplied || patchnodeEntriesMissing) {
      const migrationSql = await readFile(PATCHNODE_ENTRIES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PATCHNODE_ENTRIES_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /* FNXC:MigrationCollisionRepair 2026-09-09-15:13: identity is now the non-numeric `local-repair-mixed-0065`, so the step stays last in apply order but no longer rides the numeric ceiling; see MIXED_0065_REPAIR_VERSION for the ledger-remap caveat. */
    /* FNXC:MigrationCollisionRepair 2026-08-30-09:05: register the repair migration LAST; upstream owns released 0068-0071. It is idempotent, so databases that already carry both 0065-collision migrations simply record the version; databases that recorded the repair under its earlier 0068 number re-run it harmlessly. it is idempotent, so databases that already carry both 0065-collision migrations simply record the version. Renumbered from 0067 in the fusion/rufu-141 merge: released 0067 is FN-179's session-contention wait state on the deploy line. */
    if (!mixed0065RepairAlreadyApplied) {
      const migrationSql = await readFile(MIXED_0065_REPAIR_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${MIXED_0065_REPAIR_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:MigrationProbeAbsentRelation 2026-10-04-12:10:
    The previous shape selected FROM pg_class, so on a database that records the marker but carries no
    product relation the query returned ZERO rows and `?? true` reported the table as missing. The applier
    then read the migration and executed it, and its FK to `project.tasks` raised
    `relation "project.tasks" does not exist` inside applySchemaBaseline's transaction — a project that
    cannot boot at all, the RUFU-239 class this file's absent-relation invariant test exists to catch.
    The probe now selects without a FROM so it always yields exactly one row, and "missing" means only:
    (a) the receipt table is gone while its anchor `project.tasks` exists, or (b) the table exists but lost
    RLS/FORCE ROW SECURITY. A database with no product relations answers "nothing to do", which is what the
    baseline path needs; a genuinely dropped table is still recreated.

    FNXC:MigrationProbeAbsentRelation 2026-10-04-12:15: merge `19814793f4` took an earlier copy of the
    FN-9429 migration and lost `ON UPDATE CASCADE` on the composite task FK. Upstream later amended the
    same migration with a DROP/ADD CONSTRAINT for exactly that (its StaleReviewCallbackWaiver note), because
    the fallback-partition rekey refuses a non-cascading satellite FK. Databases that already stamped 0089
    will never re-run the file, so the FK's update action is part of the drift signal: the widened probe
    re-applies the now-idempotent migration once and the rekey stops being refused.

    FNXC:MigrationRestackSlot 2026-11-12-23:40 (RUFU-615 / measured in RUFU-551): the paragraph above names
    slot 0089 because that is where this fork had re-issued FN-9429 when the repair was written. The
    re-stack returned upstream's released slots, so the shipping file is 0086_fn_9429_...sql again and 0089
    is an unrelated migration (FN-9529's file-scope lease release). The sentence stands as history; what
    ships is STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_VERSION = "0086". The reason the slot cannot be the
    drift key is exactly this card's defect: a marker is a bare number, and its MEANING moved under a
    database that had already stamped 0086 for some other migration. So the gate below reads the live
    catalog — relation gone while `project.tasks` exists, RLS/FORCE lost, or the task FK's action is not
    CASCADE — and re-applies the idempotent DDL on any of them, while `applied.includes("0086")` only ever
    suppresses work the catalog confirms is already there.
    */
    const staleReviewCallbackWaiverReceiptsMissing = ((await tx.execute(sql`
      SELECT (
        (
          to_regclass('project.stale_review_callback_waiver_receipts') IS NULL
          AND to_regclass('project.tasks') IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM pg_class c
           WHERE c.oid = to_regclass('project.stale_review_callback_waiver_receipts')
             AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
        )
        OR EXISTS (
          SELECT 1 FROM pg_constraint c
           WHERE c.conname = 'stale_review_callback_waiver_receipts_task_fk'
             AND c.contype = 'f'
             AND (c.confupdtype <> 'c' OR c.confdeltype <> 'c')
        )
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!staleReviewCallbackWaiverReceiptsAlreadyApplied || staleReviewCallbackWaiverReceiptsMissing) {
      const migrationSql = await readFile(STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${STALE_REVIEW_CALLBACK_WAIVER_RECEIPTS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:PullRequestReadiness 2026-10-04-23:13 (upstream FN-9439):
    Upgraded stores must materialize SHA-fenced readiness evidence before PR readers use it. The DDL is
    additive and idempotent (`ADD COLUMN IF NOT EXISTS`), so a re-run after a partial apply is safe.

    FNXC:MigrationRestack 2026-10-12-18:24 (RUFU-615): the step now carries a live-column probe like the
    receipt table above it. Before the restack this migration was bundled at 0090 and 0087 was this line's
    owner-FK repair, so any database this fork deployed recorded 0087 for a DIFFERENT migration. A marker-only
    `applied.includes("0087")` test therefore reports the upstream migration as applied on exactly those
    databases, and the only symptom is every PR reader querying columns that were never created — a silent
    skip, the class of bug the restack exists to remove. The probe makes the marker's meaning provable from
    the live schema: absence of the column behind an existing anchor re-applies the idempotent DDL.
    `information_schema.columns` is queried by string, never as `project.pull_requests`, so the statement
    stays analysis-safe on a database with no product relations (see the absent-relation invariant in
    migration-wiring-integrity.test.ts).
    */
    const pullRequestReadinessMissing = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.pull_requests') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'pull_requests' AND column_name = 'readiness'
        )
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!pullRequestReadinessAlreadyApplied || pullRequestReadinessMissing) {
      const migrationSql = await readFile(PULL_REQUEST_READINESS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PULL_REQUEST_READINESS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /* FNXC:MigrationRestack 2026-10-12-18:24 (RUFU-615): live-column probe for the same reason as PR readiness —
       this fork recorded 0088 for its review-lane ledger before the restack gave the slot back to FN-9512. */
    const recoveryDispositionMissing = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'recovery_disposition'
        )
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!recoveryDispositionAlreadyApplied || recoveryDispositionMissing) {
      const migrationSql = await readFile(RECOVERY_DISPOSITION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${RECOVERY_DISPOSITION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:AbsentRelationProbe 2026-11-01-19:20 (RUFU-312 step 6, measured red at base 7a9981a71f):
    This was the one migration block in the applier that violated the absent-relation invariant the
    VAL-SCHEMA-008 drift probes exist to pin: `EXISTS (… information_schema.columns …)` answers FALSE for a
    database that carries no product relations at all, so `!exists` read as drift and the block re-ran
    `ALTER TABLE project.tasks …` against a table that does not exist — a 42P01 throw inside
    `applySchemaBaseline`, i.e. the boot crash class RUFU-239 recorded. Its three neighbours (PR readiness,
    recovery disposition, task-log projections) already gate on `to_regclass(anchor) IS NOT NULL` first, so the
    repair is that same pattern, not a new one. Drift detection is unchanged: an existing `project.tasks` that
    lacks the column still re-applies the idempotent DDL; only an anchorless database — which by definition has
    nothing to drift — now answers "nothing to do".
    */
    const fileScopeLeaseReleaseExists = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NULL
        OR EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'file_scope_lease_release'
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!fileScopeLeaseReleaseAlreadyApplied || !fileScopeLeaseReleaseExists) {
      const migrationSql = await readFile(FILE_SCOPE_LEASE_RELEASE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${FILE_SCOPE_LEASE_RELEASE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskLogProjections 2026-10-10-19:13 (RUFU-615):
    The two derived columns must exist and be populated BEFORE the read path may ask for a `log`-free
    board read, which is why the backfill rides the migration rather than a background sweep: a one-time
    cost of seconds is acceptable here, a per-read cost is what the rejected prototype proved it is not.
    The DDL is `ADD COLUMN IF NOT EXISTS` and the backfill only picks rows whose derived columns are
    still NULL, so a re-run after a partial apply is safe and idempotent.

    FNXC:MigrationRestack 2026-10-12-18:24 (RUFU-615): the projection step keeps the same live-column probe as
    the two migrations above it. A database that recorded this slot under another migration would otherwise
    hand the slim read path a `log_recent` column that does not exist, and the slim paths now omit the log
    column outright, so the failure surfaces as empty History rather than a missing column.
    */
    const taskLogProjectionsMissing = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'log_recent'
        )
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!taskLogProjectionsAlreadyApplied || taskLogProjectionsMissing) {
      const migrationSql = await readFile(TASK_LOG_PROJECTIONS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_LOG_PROJECTIONS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskLogSideTable 2026-11-01-17:28 (RUFU-312):
    The append destination and its backfill must exist before any writer may route a log entry away from
    the task row, which is why the copy rides the migration instead of a background sweep: the legacy
    column is the only complete copy of history until it finishes. The DDL is IF-NOT-EXIST and both copy
    loops skip a task that already has rows, so a re-run after a partial apply is a no-op. The live-table
    probe matches the migrations above it: a database that recorded this slot under another migration
    re-runs the DDL instead of handing the write path a table that does not exist.
    */
    const taskLogEntriesMissing = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NOT NULL
        AND to_regclass('project.task_log_entries') IS NULL
      ) AS missing
    `)) as unknown as Array<{ missing: boolean }>)[0]?.missing ?? false;
    if (!taskLogEntriesAlreadyApplied || taskLogEntriesMissing) {
      const migrationSql = await readFile(TASK_LOG_ENTRIES_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_LOG_ENTRIES_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskLogProjections 2026-12-16-20:10 (RUFU-635):
    The envelope v2 backfill is data-only — there is no column, index or function for a live-table probe
    to ask about — so the bookkeeping marker is the probe, and the backfill's own `v <> '2'` filter plus
    batched loops make a re-run after a partial apply a no-op. It runs right after the 0092/0093 pair it
    upgrades: a database that has never run those has nothing for this migration to recompute, and the
    write seams' own derivation keeps every NEW envelope v2 from this point on.
    */
    if (!logRecentMarkerSignalsAlreadyApplied) {
      const migrationSql = await readFile(LOG_RECENT_MARKER_SIGNALS_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${LOG_RECENT_MARKER_SIGNALS_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskSearchVectorScope 2026-11-01-22:32 (RUFU-312):
    The narrowed vector is a read-path correctness change as much as a write-path cost change: a board whose
    column was built from a different dictionary, or that still indexes comment bodies, answers searches
    differently from the code that queries it. The probe therefore asks the live question — is the stored-
    generated column's deparsed expression still non-canonical? — instead of trusting the ledger row, because
    a database that recorded the slot but carries an old column (half-migrated, or created by another code
    path) must be repaired. The predicate is the same one the migration's own guard uses, so the two cannot
    disagree about what canonical means, and a canonical database pays one catalog read and no rewrite. The
    read is pg_catalog because `information_schema.generated_columns` does not exist on the PostgreSQL 16
    build this project runs — a probe that raises here fails every boot and every pg test. An absent probe row
    reads as NOT stale: a database with no stored-generated column is handled by the ledger check above (which
    is what creates the column once), and reading absence as staleness would re-run the migration on every boot,
    keep `applied` true forever, and make every idempotency assertion in the schema tests fail.
    */
    /*
    FNXC:TaskSearchVectorScope 2026-11-01-20:35 (RUFU-312 step 6):
    The probe now asks the live question of BOTH task tables — `project.tasks` and the `archive.archived_tasks`
    mirror — because the migration enforces one expression over both, and a probe that watches only the live
    table would let a half-migrated database keep a mirror whose vector indexes different text under the same
    query path. The stale test is the same disjunction per table, so the two tables and this file cannot
    disagree about what canonical means; the UNION ALL shape is deliberate — a row per table, and any stale row
    (or a table whose column is missing entirely, which the ledger check above covers) re-runs the file.
    */
    const searchVectorScopeStale = ((await tx.execute(sql`
      SELECT bool_or(
        position('comments' in pg_get_expr(d.adbin, d.adrelid)) > 0
        OR position('COALESCE(id' in pg_get_expr(d.adbin, d.adrelid)) > 0
        OR position('coalesce(id' in pg_get_expr(d.adbin, d.adrelid)) > 0
        OR pg_get_expr(d.adbin, d.adrelid) ILIKE '%english%'
      ) AS stale
        FROM (VALUES ('project', 'tasks'), ('archive', 'archived_tasks')) AS v(nsp, tbl)
        JOIN pg_class c ON c.relname = v.tbl
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = v.nsp
        JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'search_vector' AND a.attgenerated = 's'
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    `)) as unknown as Array<{ stale: boolean | null } | undefined>)[0]?.stale ?? false;
    if (!searchVectorScopeAlreadyApplied || searchVectorScopeStale) {
      const migrationSql = await readFile(TASK_SEARCH_VECTOR_SCOPE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASK_SEARCH_VECTOR_SCOPE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:StrandedContinuationDeferralHorizon 2026-11-02-12:27 (RUFU-299):
    Additive nullable column on `project.workflow_work_items`. The probe keeps the absent-relation invariant
    the neighbouring blocks pin: a database with no `project.workflow_work_items` at all answers "nothing to
    drift" instead of handing `ALTER TABLE … ` a 42P01 inside `applySchemaBaseline`. A relation that exists
    but lacks the column re-applies the idempotent DDL.
    */
    const workflowDeferredSinceExists = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.workflow_work_items') IS NULL
        OR EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'workflow_work_items' AND column_name = 'deferred_since'
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!workflowDeferredSinceAlreadyApplied || !workflowDeferredSinceExists) {
      const migrationSql = await readFile(WORKFLOW_DEFERRED_SINCE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${WORKFLOW_DEFERRED_SINCE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TaskIdGlobalUniqueness 2026-11-08-09:19 (RUFU-320):
    The DB-wide task-id claim table plus its backfill.

    Marker-only, with NO relation probe, and that absence is deliberate rather than an oversight of the
    absent-relation invariant the neighbouring blocks pin (`runs every drift probe against an
    absent-relation database`): a probe here could only answer "table missing", which on a
    markers-recorded-but-relations-absent fixture database means the applier would CREATE a product
    table that the fixture says is none of its business, report `applied: true`, and break that
    invariant. Re-pairing a dropped table with its still-recorded marker is a question this table does
    not need to ask: unlike the neighbours, nothing here can drift half-applied — the DDL is one
    `CREATE TABLE IF NOT EXISTS`, the backfill is conflict-ignore, and it runs inside a DO block that
    returns early when `project.tasks`/`archive.archived_tasks` do not exist, so an upgrade that crashed
    between DDL and bookkeeping converges by simply running the script again.

    A pre-existing cross-project duplicate id is recorded, never fatal (`rufu-320:cross-project-
    duplicate-task-ids` in `central.__meta` plus the informational `TaskIdIntegrityReport.crossProjectDuplicates`
    listing since RUFU-904), so an operator whose database already holds duplicates still finishes booting
    instead of being bricked by historical damage.
    */
    if (!globalTaskIdClaimAlreadyApplied) {
      const migrationSql = await readFile(GLOBAL_TASK_ID_CLAIM_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${GLOBAL_TASK_ID_CLAIM_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:ArtifactRetraction 2026-11-11-11:55 (RUFU-433):
    Additive nullable tombstone columns on `project.artifacts`. The probe copies the absent-relation
    invariant the 0095 neighbour pins — a database with no `project.artifacts` at all answers "nothing to
    drift" instead of handing `ALTER TABLE` a 42P01 inside `applySchemaBaseline` — and a relation that
    exists but lacks the column re-applies the idempotent DDL. A half-applied marker is a real shape here
    (three separate ALTERs, so a crash between the first and the third leaves the relation present with
    two of three columns), which is exactly why this block probes the column rather than trusting the
    marker alone the way the marker-only 0096 block above may.

    FNXC:MigrationProbeAbsentRelation 2026-11-12-23:40 (RUFU-551):
    The shape above was a single boolean that conflated "the relation is absent" with "the shape is
    satisfied", and the apply gate OR-ed `!alreadyApplied` in front of it, so an absent relation still
    reached the DDL: the probe answered "nothing to do", the marker half of the gate ran the file anyway,
    and `ALTER TABLE project.artifacts` raised 42P01 inside `applySchemaBaseline` — the same boot crash the
    receipts probe two blocks above exists to prevent, re-introduced by a newer migration. Answering an
    absent anchor is only honest if the anchor also gates EXECUTION, so the probe now returns the anchor
    and the column shape as two answers and the gate requires the anchor. An absent anchor defers with the
    marker UNRECORDED (recording it would report a migration that never ran, the forbidden fix); the next
    boot that does hold the relation applies the columns normally.
    */
    const artifactRetractionProbe = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.artifacts') IS NOT NULL
      ) AS "anchor",
      (
        to_regclass('project.artifacts') IS NOT NULL
        AND (
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'artifacts' AND column_name = 'retracted_at'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'artifacts' AND column_name = 'retracted_by'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'artifacts' AND column_name = 'retract_reason'
          )
        )
      ) AS "shape"
    `)) as unknown as Array<{ anchor: boolean; shape: boolean }>)[0] ?? { anchor: false, shape: false };
    if (artifactRetractionProbe.anchor && (!artifactRetractionAlreadyApplied || !artifactRetractionProbe.shape)) {
      const migrationSql = await readFile(ARTIFACT_RETRACTION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${ARTIFACT_RETRACTION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:TasksListReadIndex 2026-11-20-07:40 (RUFU-585):
    Presence is re-probed rather than trusted from the marker, the way the neighbouring
    migrations do it: `CREATE INDEX IF NOT EXISTS` means a cluster that already carries the
    index (a hand-applied repair, or a re-run after a crashed apply) records the marker without
    a DDL round trip, and a marker written without the index present must not silence the apply.

    The absent-relation clause is not decoration and it was the shape this step shipped WRONG:
    `to_regclass('project.tasks') IS NULL OR ...` answers "nothing to drift" for a database that
    carries the bookkeeping but no product relation, which is the invariant
    `postgres/schema-applier.test.ts` pins ("a drift probe must never fail PostgreSQL's analysis
    phase on a database that legitimately lacks its target relation, because a throw inside
    applySchemaBaseline is a project that cannot boot at all"). Without that clause the probe reads
    "index missing", the block runs `CREATE INDEX ... ON project.tasks`, and PostgreSQL answers
    42P01 (RangeVarGetRelidExtended) at ANALYSIS time — before any statement executes — so the
    project cannot boot. That is the same boot crash RUFU-239 recorded, re-authored by this
    migration, and the invariant test is what proved it: the first version of this step probed only
    `pg_indexes` and failed "ensures schemas before hooks when all migration markers are already
    recorded" plus both absent-relation drift-probe cases. The 0095/0097 neighbours carry the clause
    for the identical reason.

    FNXC:MigrationProbeAbsentRelation 2026-12-17-16:20 (RUFU-1227):
    The absent-relation clause above kept the ANSWER honest but the gate stayed defeated, and that is
    the same class RUFU-1015 repaired for the 0097 neighbour: the single boolean folded "anchor
    absent" into "nothing to drift", and `!tasksListReadIndexAlreadyApplied || !present` still let
    the marker half reach `readFile` + `CREATE INDEX ... ON project.tasks` on a database with no
    `project.tasks`, which answers 42P01 (RangeVarGetRelidExtended) at ANALYSIS time and makes the
    project unable to boot. Per the solutions doc ("the anchor has to gate execution, not only the
    answer") the probe now returns `anchor` and `shape` as two answers and the gate requires the
    anchor before reading the .sql. An absent anchor defers with the marker UNRECORDED: stamping it
    would report a migration that never ran, the forbidden fix. The next boot holding the relation
    applies the index normally.
    */
    const tasksListReadIndexProbe = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NOT NULL
      ) AS "anchor",
      (
        to_regclass('project.tasks') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM pg_indexes
           WHERE schemaname = 'project' AND tablename = 'tasks' AND indexname = 'idxTasksProjectLiveCreatedId'
        )
      ) AS "shape"
    `)) as unknown as Array<{ anchor: boolean; shape: boolean }>)[0] ?? { anchor: false, shape: false };
    if (tasksListReadIndexProbe.anchor && (!tasksListReadIndexAlreadyApplied || !tasksListReadIndexProbe.shape)) {
      const migrationSql = await readFile(TASKS_LIST_READ_INDEX_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TASKS_LIST_READ_INDEX_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2):
    Drift probe for the column drop, carrying the same two guards its 0095/0097/0098 neighbours carry: a
    project whose relation does not exist reports the target state (`to_regclass IS NULL`) rather than
    letting `ALTER TABLE ... DROP COLUMN` crash at analysis time with 42P01, and the probe — not the marker —
    decides, so a database that recorded 0099 and still physically holds the column (a restored older
    backup, or an older binary's `postgres-health.ts` self-heal re-adding it after a rollback) is repaired
    instead of being trusted.
    */
    const replanCapColumnAlreadyDropped = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'plan_review_replan_count'
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!replanCapColumnDropAlreadyApplied || !replanCapColumnAlreadyDropped) {
      const migrationSql = await readFile(PLAN_REVIEW_REPLAN_COUNT_DROP_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${PLAN_REVIEW_REPLAN_COUNT_DROP_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
    /*
    FNXC:WorkItemClaimLease 2026-11-26-10:45 (RUFU-1222):
    Three nullable attribution columns on `project.task_reviewer_runs`. The probe carries the absent-relation
    invariant the 0095/0097 neighbours pin — a database with no `project.task_reviewer_runs` answers
    "nothing to drift" rather than handing `ALTER TABLE` a 42P01 inside `applySchemaBaseline`, which is a
    project that cannot boot — and probes all THREE columns because a crash between the ALTERs is a real
    shape and a marker written over a half-applied relation must not silence the re-apply.
    */
    const reviewerRunAttributionExists = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.task_reviewer_runs') IS NULL
        OR (
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'task_reviewer_runs' AND column_name = 'claim_run_id'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'task_reviewer_runs' AND column_name = 'lease_owner'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'task_reviewer_runs' AND column_name = 'lease_expires_at'
          )
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!reviewerRunAttributionAlreadyApplied || !reviewerRunAttributionExists) {
      const migrationSql = await readFile(REVIEWER_RUN_ATTRIBUTION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${REVIEWER_RUN_ATTRIBUTION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
    The probe covers BOTH halves of this file's DDL — the `builtin_role` column AND the partial unique index
    — because a marker written over a half-applied shape would silence the re-apply and leave the project
    with a column no index protects, which is the exact invariant this migration exists to install. A crash
    between the ALTER and the CREATE INDEX is therefore self-healing on the next boot. The relation-absent
    branch matches the 0099/0100 neighbours: a database with no `project.agents` answers "nothing to drift"
    rather than handing `ALTER TABLE` a 42P01 inside the baseline apply, which would be a project that cannot
    boot. Re-applying over already-collapsed rows is a no-op: every statement in the file is guarded.
    */
    const agentBuiltinOwnershipExists = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.agents') IS NULL
        OR (
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'agents' AND column_name = 'builtin_role'
          )
          AND EXISTS (
            SELECT 1 FROM pg_indexes
             WHERE schemaname = 'project' AND tablename = 'agents' AND indexname = 'uq_agents_project_builtin_role'
          )
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!agentBuiltinOwnershipAlreadyApplied || !agentBuiltinOwnershipExists) {
      const migrationSql = await readFile(AGENT_BUILTIN_OWNERSHIP_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${AGENT_BUILTIN_OWNERSHIP_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
    The probe covers the column AND its CHECK constraint, because a marker written over a
    half-applied shape would silence the re-apply and leave the column without the positive-value
    bound the register/update seams validate in TypeScript. Re-applying over an existing column is a
    no-op: both statements are guarded (`IF NOT EXISTS` / the constraint-name probe).

    FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
    the relation-absent guard this comment always CLAIMED is now implemented. The probe's
    `IS NULL OR ...` arm made "no central.nodes" read as present=true, but the apply condition
    `!alreadyApplied || !exists` still fired on any database that had not recorded the marker —
    measured 2026-12-13 on main: the `upgrades 0000 rows` schema-applier test (a project-only
    fixture with no central schema) failed with a 42P01 inside this very migration. The probe now
    reports relation presence separately, and the apply arms are: apply when the relation is
    present and the marker or the shape is missing; SKIP when the relation is absent and unrecorded
    (the documented "nothing to drift"), while a recorded marker over a missing/incomplete shape
    still re-applies when the relation exists.
    */
    const nodePlanningCapacityProbe = ((await tx.execute(sql`
      SELECT (
        to_regclass('central.nodes') IS NULL
        OR (
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'central' AND table_name = 'nodes' AND column_name = 'max_planning_concurrency'
          )
          AND EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'nodes_max_planning_concurrency_check'
          )
        )
      ) AS present,
      to_regclass('central.nodes') IS NOT NULL AS relation_present
    `)) as unknown as Array<{ present: boolean; relation_present: boolean }>)[0];
    const nodePlanningCapacityExists = nodePlanningCapacityProbe?.present === true;
    const nodePlanningCapacityRelationPresent = nodePlanningCapacityProbe?.relation_present === true;
    if ((!nodePlanningCapacityAlreadyApplied && nodePlanningCapacityRelationPresent)
      || (nodePlanningCapacityAlreadyApplied && !nodePlanningCapacityExists)) {
      const migrationSql = await readFile(NODE_PLANNING_CAPACITY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${NODE_PLANNING_CAPACITY_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
    the two execution-attribution columns re-apply until BOTH exist; the relation-absent guard is
    the implemented shape the 0102 block above now carries (see its FNXC note): a database with no
    `project.tasks` answers "nothing to drift" rather than handing `ALTER TABLE` a 42P01, while a
    recorded marker over a missing shape still re-applies when the relation exists.
    */
    const nodeExecutionAttributionProbe = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NULL
        OR (
          EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'executed_node_id'
          )
          AND EXISTS (
            SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'planned_node_id'
          )
        )
      ) AS present,
      to_regclass('project.tasks') IS NOT NULL AS relation_present
    `)) as unknown as Array<{ present: boolean; relation_present: boolean }>)[0];
    const nodeExecutionAttributionExists = nodeExecutionAttributionProbe?.present === true;
    const nodeExecutionAttributionRelationPresent = nodeExecutionAttributionProbe?.relation_present === true;
    if ((!nodeExecutionAttributionAlreadyApplied && nodeExecutionAttributionRelationPresent)
      || (nodeExecutionAttributionAlreadyApplied && !nodeExecutionAttributionExists)) {
      const migrationSql = await readFile(NODE_EXECUTION_ATTRIBUTION_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${NODE_EXECUTION_ATTRIBUTION_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:CrossRepoProvisioning 2026-12-15-08:56 (RUFU-847, renumbered 0103 -> 0104):
    Cross-repo provisioning — upgraded stores must materialize the per-card target repository column
    before provisioning reads it. Additive + idempotent (`ADD COLUMN IF NOT EXISTS`); the
    relation-absent branch matches the neighbours so an anchorless database answers "nothing to
    drift" instead of handing `ALTER TABLE` a 42P01 inside the baseline apply, and the SQL file
    itself carries the migration-0101 `to_regclass` guard so a marker-less hand-built fixture
    without `project.tasks` never raises 42P01 either.
    */
    const targetRepositoryExists = ((await tx.execute(sql`
      SELECT (
        to_regclass('project.tasks') IS NULL
        OR EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'target_repository'
        )
      ) AS present
    `)) as unknown as Array<{ present: boolean }>)[0]?.present === true;
    if (!targetRepositoryAlreadyApplied || !targetRepositoryExists) {
      const migrationSql = await readFile(TARGET_REPOSITORY_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${TARGET_REPOSITORY_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }

    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
    The durable per-project engine-start failure row. The probe reports relation presence separately
    (the RUFU-1458 lesson): the FK references `central.projects`, so a database without the central
    schema answers "nothing to drift" and the apply is skipped rather than raising 42P01 inside the
    baseline apply. A recorded marker over a missing table still re-applies when the relation exists;
    the SQL itself is `CREATE TABLE IF NOT EXISTS`, so re-application is a no-op.
    */
    const engineStartFailureProbe = ((await tx.execute(sql`
      SELECT
        to_regclass('central.projects') IS NOT NULL AS anchor_present,
        to_regclass('central.project_engine_start_failure') IS NOT NULL AS relation_present
    `)) as unknown as Array<{ anchor_present: boolean; relation_present: boolean }>)[0];
    const engineStartFailureAnchorPresent = engineStartFailureProbe?.anchor_present === true;
    const engineStartFailureExists = engineStartFailureProbe?.relation_present === true;
    if (engineStartFailureAnchorPresent && (!engineStartFailureAlreadyApplied || !engineStartFailureExists)) {
      const migrationSql = await readFile(ENGINE_START_FAILURE_MIGRATION_PATH, "utf8");
      await tx.execute(sql.raw(migrationSql));
      await tx.execute(sql`INSERT INTO public.${sql.identifier(MIGRATION_BOOKKEEPING_TABLE)} (version) VALUES (${ENGINE_START_FAILURE_VERSION}) ON CONFLICT (version) DO NOTHING`);
      schemaChanged = true;
    }
  markPhase("complete");
  return { applied: schemaChanged, pluginHooksRun: pluginHooks.length, markerSet: applied };
}
