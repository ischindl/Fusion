/**
 * PostgreSQL connection layer.
 *
 * FNXC:PostgresConnection 2026-06-24-02:05:
 * Barrel export for the postgres connection subsystem. This module provides
 * backend resolution (embedded vs external), connection pool management with
 * the DATABASE_MIGRATION_URL split, and credential redaction.
 *
 * Consumers:
 *   - The embedded lifecycle feature (U2) calls createConnectionSetFromUrl()
 *     after starting the bundled Postgres.
 *   - The external startup path calls createConnectionSet() with DATABASE_URL set.
 *   - Tests use resolveBackend() and the credential-redact helpers directly.
 */

export {
  resolveBackend,
  resolveBackendWithOptions,
  looksLikePoolerUrl,
  poolerWarning,
  describeBackendForLog,
  DATABASE_URL_ENV,
  DATABASE_MIGRATION_URL_ENV,
  POOLER_PREPARED_STATEMENT_WARNING,
  type BackendMode,
  type ResolvedBackend,
  type ResolveBackendOptions,
} from "./backend-resolver.js";

/*
FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
Backend-key policy is exported with the resolver it constrains: the CLI loader and the
startup-failure text must consume ONE vocabulary or the notice drifts from the code.
*/
export {
  BACKEND_ENV_KEYS,
  isBackendEnvKey,
  DOTENV_BACKEND_OPT_IN_ENV,
  isDotenvBackendOptIn,
  ignoredBackendEnvNotice,
} from "./backend-env-policy.js";

export {
  PlanningLifecycleLockTransportError,
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-16:40 (RUFU-1309):
  The lock-timeout class and its ceiling are exported so the engine's start-failure classifier
  keys on the TYPED identity rather than on prose, and so a ratchet test can read the same
  20 000 ms constant the producer writes. Nothing here opens a connection on its own.
  */
  SchemaMutationLockTimeoutError,
  SCHEMA_MUTATION_LOCK_TIMEOUT_MS,
  withPlanningLifecycleAdvisoryLock,
  /*
  FNXC:PlanningLifecycleLockIdentity 2026-11-11-14:05 (RUFU-600 Steps 1-2):
  The holder-identity and reclaim surface is exported because the operator Retry route and the self-healing
  reclaim sweep both need it: an HTTP handler cannot name a holder or release a key it cannot ask the
  database about, and only this module knows the key derivation. Nothing here opens a connection on its own,
  so importing it stays inert.
   */
  PLANNING_LIFECYCLE_APPLICATION_NAME_PREFIX,
  PLANNING_LIFECYCLE_HOLDER_LABELS,
  PLANNING_LIFECYCLE_RELEASE_AGE_FLOOR_MS,
  PLANNING_LIFECYCLE_TEARDOWN_BUDGET_MS,
  /*
  FNXC:PlanningLifecycleLockMessageDrift 2026-12-11-20:06 (RUFU-014):
  The refusal-message classifier vocabulary is exported because the engine consumer
  (planning-handoff-recovery.ts) must build its match patterns from the SAME literals the
  producer writes, never a restated copy.
  */
  PLANNING_LIFECYCLE_LOCK_TIMEOUT_PHASE_PHRASES,
  PLANNING_LIFECYCLE_LOCK_MILLISECOND_PHRASES,
  PLANNING_LIFECYCLE_LOCK_REFUSAL_PHRASES,
  PLANNING_LIFECYCLE_LOCK_TAILED_REFUSAL_PHRASE,
  planningLifecycleLockTimeoutMessage,
  planningLifecycleLockMillisecondMessage,
  planningLifecycleLockRefusalMessage,
  clearPlanningLifecycleUnprovenTeardown,
  diagnosePlanningLifecycleAdvisoryKey,
  getPlanningLifecycleLiveSessionPids,
  getPlanningLifecycleUnprovenTeardowns,
  isPlanningLifecycleSessionLive,
  listPlanningLifecycleHolderSessions,
  parsePlanningLifecycleApplicationName,
  planningLifecycleApplicationName,
  planningLifecycleLockKey,
  planningLifecycleLockTransportAvailability,
  OPERATOR_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS,
  registerPlanningLifecycleSession,
  releasePlanningLifecycleAdvisoryKey,
  resolvePlanningLifecycleHolderLabel,
  summarizeHolderRows,
  terminatePlanningLifecycleSession,
  unregisterPlanningLifecycleSession,
  withPlanningLifecycleAdvisoryLocks,
} from "./advisory-locks.js";
export type {
  PlanningLifecycleKeyDiagnosis,
  PlanningLifecycleDiagnosisReason,
  PlanningLifecycleLockDiagnosis,
  PlanningLifecycleLockFailureReason,
  PlanningLifecycleLockOptions,
  PlanningLifecycleReleaseGuards,
  PlanningLifecycleReleaseReport,
  PlanningLifecycleTerminateOutcome,
  PlanningLifecycleHolder,
  PlanningLifecycleHolderLabel,
  PlanningLifecycleHolderState,
  PlanningLifecycleLockInput,
  PlanningLifecycleTransportAvailability,
  PlanningLifecycleTeardownProof,
  PlanningLifecycleSessionInput,
  PlanningLifecycleLockAcquireOptions,
  PlanningLifecycleUnprovenTeardown,
  PostgresBackendIdentity,
  PlanningLifecycleLockTimeoutPhasePhrase,
  PlanningLifecycleLockRefusalPhrase,
} from "./advisory-locks.js";

export {
  createConnectionSet,
  createConnectionSetFromUrl,
  verifyConnection,
  DatabaseConnectionError,
  redactConnectionString,
  /*
  FNXC:ProjectIsolationGucContract 2026-11-23-05:51 (RUFU-930):
  The GUC names and the startup readback are exported next to `poolerWarning` because they are the same
  class of operator-facing connection fact: a parameter contract whose absence is silently answered
  with zero rows. The docs-parity test imports the constants rather than retyping them, so code and
  documentation cannot drift apart.
  */
  FUSION_PROJECT_ID_GUC,
  FUSION_PROJECT_BYPASS_GUC,
  PROJECT_ISOLATION_BINDING_PROBE_BUDGET_MS,
  probeProjectIsolationBinding,
  formatProjectIsolationBindingNotice,
  type PostgresConnections,
  type CreateConnectionOptions,
  type ProjectIsolationBinding,
  type ProjectIsolationBindingHandle,
  type ProjectIsolationBindingState,
} from "./connection.js";

export {
  registerEmbeddedRuntimeUrl,
  releaseEmbeddedRuntimeLease,
  invalidateEmbeddedRuntimeUrl,
  getActiveEmbeddedRuntimeUrl,
  clearActiveEmbeddedRuntimeUrl,
  type EmbeddedRuntimeLease,
} from "./active-backend-registry.js";

export {
  redactUrlPassword,
  redactUrlQueryPassword,
  redactKeywordPassword,
  redactConnectionString as redactCredentials,
  redactCredentialsFromMessage,
  REDACTED_PASSWORD_PLACEHOLDER,
} from "./credential-redact.js";

// FNXC:RuntimeStartupWiring 2026-06-24-11:05:
// The embedded PostgreSQL lifecycle module (embedded-lifecycle.ts) imports the
// `embedded-postgres` package, which uses dynamic import() for platform-
// specific optional binaries (@embedded-postgres/linux-x64, etc.). Re-exporting
// it from this barrel would pull those unresolved imports into every consumer
// of @fusion/core — including the CLI bundle (tsup/esbuild bundles @fusion/*
// with noExternal), which breaks the build and the boot smoke on platforms
// whose optional binary is absent.
//
// The embedded lifecycle is therefore NOT re-exported here. The runtime
// startup factory (startup-factory.ts) loads it lazily via await import()
// only when FUSION_EMBEDDED_PG=1, and the integration tests import it
// directly from "./embedded-lifecycle.js". This keeps the embedded-postgres
// dependency out of the static import graph of every other consumer.

/**
 * FNXC:PostgresSchema 2026-06-24-03:50:
 * Drizzle schema-as-code for the three application databases (project/central/
 * archive) and plugin-owned tables. The fresh migration baseline
 * (migrations/0000_initial.sql) materializes these definitions; the schema
 * applier applies the baseline + plugin hooks to a connection.
 */
export * as schema from "./schema/index.js";
export {
  applySchemaBaseline,
  getAppliedMigrations,
  readBaselineMigrationSql,
  SCHEMA_BASELINE_VERSION,
  assertBinaryNotOlderThanDatabase,
  WORKFLOW_IR_PIN_AND_LEGACY_ADOPTION_VERSION,
  PROJECT_OWNERSHIP_SCHEMA_VERSION,
  SESSION_ADVISOR_ENABLED_SCHEMA_VERSION,
  /* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408's per-card decision column version. */
  TASK_HUMAN_PLAN_APPROVAL_VERSION,
  TASK_PAUSE_ACCOUNTING_VERSION,
  /*
  FNXC:TaskSearchVectorScope 2026-11-01-21:05 (RUFU-312 step 6):
  Re-exported so the pg convergence test can delete the 0094 ledger row and re-apply by NAME, the way every
  other migration-convergence test in schema-applier.test.ts does, instead of hardcoding a version string that
  can drift from the applier's own constant.
  */
  TASK_SEARCH_VECTOR_SCOPE_VERSION,
  MIGRATION_BOOKKEEPING_TABLE,
} from "./schema-applier.js";
export {
  roadmapPluginSchemaInit,
  cePluginSchemaInit,
  whatsappPluginSchemaInit,
  evenRealitiesPluginSchemaInit,
  reportsPluginSchemaInit,
  cliPressPluginSchemaInit,
  DEFAULT_PLUGIN_SCHEMA_INIT_HOOKS,
  runPluginSchemaInitHooks,
  runLoadedPluginSchemaInitHooks,
  assertLoadedPluginSchemaInitHooksSupported,
  type PluginSchemaInitHook,
  type LoadedPluginSchemaContract,
} from "./plugin-schema-hook.js";

/**
 * FNXC:AsyncDataLayer 2026-06-24-10:30:
 * Async data-layer foundation (U4). The stable `AsyncDataLayer` interface that
 * replaces the synchronous `DatabaseSync` adapter. Plugin stores and the
 * decomposed task-store modules program against this interface so the
 * SQLite→PostgreSQL backend swap is invisible to them (VAL-DATA-016).
 *
 * The `getDatabase()` accessor on `TaskStore` will return an async-capable
 * connection backed by this interface; the direct-`prepare()` consumers that
 * relied on the synchronous `Database` shape are converted in U15.
 *
 * Consumers:
 *   - U12-U14 (task-store module migrations) call `layer.transactionImmediate()`
 *     and `recordRunAuditEventWithinTransaction(tx, ...)` to preserve the
 *     run-audit-event-within-transaction atomicity.
 *   - U6 (satellite stores) construct an `AsyncDataLayer` per database.
 *   - Plugin stores (`fusion-plugin-roadmap`) consume the stable interface.
 */
export {
  createAsyncDataLayer,
  recordRunAuditEvent,
  recordRunAuditEventWithinTransaction,
  projectTable,
  type AsyncDataLayer,
  type DrizzleDb,
  type DbTransaction,
  type TransactionOptions,
  type RunAuditEventInput,
  type RunAuditEvent,
} from "./data-layer.js";

/**
 * FNXC:PostgresHealth 2026-06-24-16:00:
 * PostgreSQL health and maintenance surface (U8). Replaces SQLite-specific
 * surfaces (PRAGMA integrity_check, VACUUM-on-SQLite, WAL checkpointing,
 * PRAGMA table_info schema self-heal) with PostgreSQL equivalents:
 *   - Health check via connectivity probe + pg_stat_database (VAL-HEALTH-001/002)
 *   - Schema drift detection via information_schema with self-heal (VAL-HEALTH-004)
 *   - Explicit VACUUM/ANALYZE compaction with stats (VAL-HEALTH-005)
 *   - Async task-ID integrity detector (VAL-HEALTH-003)
 */
export {
  checkPostgresHealth,
  detectSchemaDrift,
  healSchemaDrift,
  validateAndHealSchema,
  vacuumAnalyze,
  EXPECTED_PROJECT_COLUMNS,
  type PostgresHealthSnapshot,
  type PostgresHealthVerdict,
  type SchemaDriftFinding,
  type SchemaValidationReport,
  type VacuumAnalyzeStats,
  type VacuumAnalyzeResult,
} from "./postgres-health.js";
export {
  detectTaskIdIntegrityAnomaliesAsync,
  /*
  FNXC:TaskIdPrefixCorpusCoherence 2026-12-06-11:45 (RUFU-582):
  Project registration's prefix corpus read, exported on the same shipped path as the async detector so the
  dashboard route and the CLI ask the metric's own question instead of counting ids a second way.
  */
  readTaskIdPrefixCorpus,
  /*
  FNXC:TaskIdIntegrityCanary 2026-10-18-22:31 (RUFU-333):
  This stays a RE-EXPORT, not a definition. `TaskIdIntegrityMeasurementError` is defined once in
  `tasks/task-id-integrity.ts`; `./async-task-id-integrity.ts` re-exports it purely so this shipped path keeps
  resolving. RUFU-301 put the definition here, which gave the synchronous arm no importable failure type — a
  documented reason that arm stayed fail-open. Both arms must throw ONE class object: every surface catches it
  by identity, so a second class of the same name would type-check and make each arm's `instanceof` guard false
  on the other's error. Importing it from `tasks/task-id-integrity.js` directly would also do, but only this
  path currently re-exports the async detector's budget constants, so the name stays reachable from both barrels.
  */
  TaskIdIntegrityMeasurementError,
} from "./async-task-id-integrity.js";

/*
FNXC:TaskIdIntegrityCanary 2026-09-26-01:15 (RUFU-301):
The probe budget is shared across packages so the transport's server-side
statement cap and the probe's client-side deadline cannot drift apart.

FNXC:PostgresHealthProbeTriState 2026-12-06-11:31 (RUFU-1370):
The miss record travels with these constants because it is the budget's other
half: the constants say how long a stage had, `HealthProbeMiss` says that it ran
out and by how much. The dashboard publishes the record verbatim, so the shape is
owned here rather than copied.
*/
export {
  DEFAULT_HEALTH_PROBE_BUDGET_MS,
  HEALTH_SESSION_STATEMENT_SAFETY_MARGIN_MS,
  healthSessionStatementTimeoutMs,
  type HealthProbeMiss,
  type HealthProbeMissReason,
  type HealthProbeStage,
} from "./health-probe-budget.js";

/**
 * FNXC:PostgresMigration 2026-06-24-10:00:
 * SQLite-to-PostgreSQL data migration tool (U9 / VAL-MIGRATE-001..006).
 * Snapshots the current final SQLite schema into PostgreSQL and bulk-copies
 * all data across the three Fusion databases, idempotently and with
 * verification. Used at cutover to migrate a populated SQLite deployment into
 * PostgreSQL. The cutover harness (dual-read-cutover) and SQLite removal
 * (sqlite-removal) features consume this tool.
 */
export {
  migrateSqliteToPostgres,
  isSqliteMigrationComplete,
  getSqliteMigrationState,
  completeSqliteMigration,
  defaultMigrationSources,
  formatMigrationProgress,
  toSnakeCase,
  type SqliteMigrationSource,
  type SchemaName,
  type MigrationOptions,
  type SqliteMigrationState,
  type MigrationReport,
  type MigrationProgressEvent,
  type MigrationProgressPhase,
  type TableMigrationResult,
} from "./sqlite-migrator.js";

/**
 * FNXC:CentralProjectIdentity 2026-07-13-23:10:
 * Post-migration project-partition stamping, shared by the startup-factory
 * first-boot auto-migration and the manual `fn db migrate` cutover command so
 * migrated rows (tasks/archived_tasks/config/workflow settings) are re-keyed to
 * the central-registry project id on BOTH paths.
 */
export {
  stampMigratedProjectRows,
  lookupRegisteredProjectIdByPath,
  rekeyFallbackProjectPartition,
  ProjectPartitionRekeyError,
  selectDegradedBindTarget,
  type StampMigratedProjectRowsInput,
  type StampMigratedProjectRowsResult,
  type ProjectPartitionOwnership,
  type ProjectPartitionRekeyReason,
} from "./migration-stamping.js";

/**
 * FNXC:BackendFlip 2026-06-26-14:30:
 * Runtime startup factory (cutover milestone). `createTaskStoreForBackend()`
 * is the single entry point production construction sites consult to decide
 * how to boot PostgreSQL. Embedded PostgreSQL is the zero-config default and
 * DATABASE_URL selects an external service; the removed SQLite opt-out is
 * rejected so callers always receive a live backend result.
 */
export {
  createTaskStoreForBackend,
  createCentralBackendLayer,
  shouldUsePostgresBackend,
  isEmbeddedPgRequested,
  isEmbeddedPgOptedOut,
  EMBEDDED_PG_ENV,
  NO_EMBEDDED_PG_ENV,
  TEST_MODE_ENV,
  TEST_DATABASE_URL_ENV,
  TEST_DATABASE_MIGRATION_URL_ENV,
  type BackendBootResult,
  type CentralBackendLayerResult,
  type BootStage,
  type CreateTaskStoreForBackendOptions,
} from "./startup-factory.js";

/**
 * FNXC:PostgresBackup 2026-06-24-21:00:
 * PostgreSQL backup and restore via pg_dump/pg_restore (U11 / VAL-REMOVAL-003).
 * After the SQLite cutover, backups are PostgreSQL logical dumps instead of
 * SQLite file copies. This module preserves the project + central pairing.
 */
export {
  PgBackupManager,
  PROJECT_BACKUP_SCHEMAS,
  CENTRAL_BACKUP_SCHEMAS,
  parsePgUrl,
  type PgBackupOptions,
  type PgBackupPair,
  type PgDumpResult,
} from "./pg-backup.js";
