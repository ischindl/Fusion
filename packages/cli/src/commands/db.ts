import {
  createConnectionSetFromUrl,
  createAsyncDataLayer,
  vacuumAnalyze,
  resolveBackend,
  migrateSqliteToPostgres,
  formatMigrationProgress,
  completeSqliteMigration,
  defaultMigrationSources,
  stampMigratedProjectRows,
  lookupRegisteredProjectIdByPath,
  resolveGlobalDir,
  DatabaseSync,
  type MigrationReport,
} from "@fusion/core";
/*
FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821): `fn db schema` reads its verdict, its install-method
detection, its repair plan, and the embedded cluster's on-disk coordinates from core, so this command
holds no rule of its own - the drift answer it prints is the same one the store-boot guard reached.
*/
import {
  classifySchemaDrift,
  describeSchemaDriftState,
  getAppliedMigrations,
  planSchemaRepair,
  readEmbeddedClusterTarget,
  redactCredentialsFromMessage,
  resolveSchemaRepairInstallMethod,
  resolveUpdatesExternallyManaged,
  SCHEMA_BASELINE_VERSION,
  type ResolvedBackend,
  type SchemaDriftState,
  type SchemaRepairInstallMethod,
} from "@fusion/core";
import { resolveProject, closeProjectStore } from "../project-context.js";
import { retryOnLock, LockRetryExhaustedError } from "../lock-retry.js";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { readOwnCliVersion } from "../cli-version.js";
import { result } from "../output.js";

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 2)} ${units[unitIndex]}`;
}

export async function runDbVacuum(_projectName?: string): Promise<void> {
  /*
   * FNXC:PostgresHealth 2026-06-26-16:30:
   * VAL-HEALTH-005 / VAL-REMOVAL-005 — The operator compaction command runs
   * VACUUM/ANALYZE against the PostgreSQL backend and reports per-table stats
   * (dead tuples reclaimed, size delta). The legacy SQLite single-file VACUUM
   * path was removed: the SQLite runtime is gone, and its literal keyword
   * failed the VAL-REMOVAL-005 grep.
   *
   * External mode (DATABASE_URL set): connect and run VACUUM/ANALYZE directly.
   * Embedded mode (DATABASE_URL unset): the embedded PostgreSQL cluster
   * manages its own autovacuum/WAL, and an explicit compaction against the
   * embedded instance is not exposed via this command — print a clear message
   * instead of falling back to a removed SQLite path. This mirrors how
   * `fn db migrate` branches on external mode.
   */
  const backend = resolveBackend(process.env);
  if (backend.mode === "external" && backend.runtimeUrl) {
    return runPostgresVacuumAnalyze(backend);
  }

  console.error(
    "fn db vacuum: requires DATABASE_URL (external PostgreSQL mode). In embedded mode, " +
      "the embedded PostgreSQL cluster manages its own autovacuum and WAL checkpointing. " +
      "Set DATABASE_URL to run an explicit VACUUM/ANALYZE compaction against an external server.",
  );
  process.exit(1);
}

/**
 * FNXC:PostgresHealth 2026-06-24-16:35:
 * Run VACUUM/ANALYZE against the PostgreSQL backend and print per-table stats.
 * This is the explicit operator compaction command for PostgreSQL
 * (VAL-HEALTH-005). Reports dead tuples reclaimed and table-size deltas for
 * each core table so the operator gets actionable feedback.
 */
async function runPostgresVacuumAnalyze(
  backend: ReturnType<typeof resolveBackend>,
): Promise<void> {
  if (!backend.runtimeUrl) {
    console.error("PostgreSQL VACUUM failed: no runtime URL resolved.");
    process.exit(1);
    return;
  }

  let connections;
  try {
    connections = await createConnectionSetFromUrl(backend, { poolMax: 1, connectTimeoutSeconds: 10 });
  } catch (error) {
    console.error(`PostgreSQL connection failed: ${(error as Error).message}`);
    process.exit(1);
    return;
  }

  const layer = createAsyncDataLayer(connections);
  try {
    const result = await vacuumAnalyze(layer.db);
    console.log(`VACUUM/ANALYZE completed at ${result.ranAt}`);
    console.log(`Total dead tuples reclaimed: ${result.totalDeadTuplesReclaimed}`);
    console.log(`Total bytes reclaimed: ${formatBytes(result.totalBytesReclaimed)}`);
    console.log("");
    console.log("Per-table stats:");
    for (const stat of result.tables) {
      console.log(
        `  ${stat.table}: ${stat.rowsBefore} -> ${stat.rowsAfter} rows, ` +
        `${stat.deadTuplesBefore} -> ${stat.deadTuplesAfter} dead tuples, ` +
        `${formatBytes(stat.sizeBytesBefore)} -> ${formatBytes(stat.sizeBytesAfter)}` +
        `${stat.analyzed ? " (analyzed)" : ""}`,
      );
    }
    process.exit(0);
  } catch (error) {
    console.error(`PostgreSQL VACUUM/ANALYZE failed: ${(error as Error).message}`);
    process.exit(1);
  } finally {
    await layer.close().catch(() => {});
  }
}

/** Options for {@link runDbSchema}. */
export interface DbSchemaOptions {
  /** Emit the machine-readable report on stdout through `result()` and nothing else. */
  json?: boolean;
}

/**
 * Machine-readable shape of `fn db schema --json`. The key set is the contract
 * `packages/cli/src/__tests__/db-schema.test.ts` pins, so a renamed key is a breaking change to the
 * operator's scripts, not a refactor.
 */
export interface DbSchemaReport {
  /** Which backend the report read. Never a connection string. */
  backend: "external" | "embedded";
  /** Safe backend descriptor for the human face (mode plus pid/port evidence). */
  backendDetail: string;
  /** This build's schema ceiling, padded (`"0098"`). */
  binaryVersion: string;
  /** Highest marker the database recorded, verbatim (`"9"` stays `"9"`), or null when it recorded none. */
  databaseVersion: string | null;
  /** The drift verdict, or `unreadable` when the database could not be read. */
  drift: SchemaDriftState | "unreadable";
  /** Numeric markers above this build's ceiling, newest first. */
  markersUnknownToBinary: string[];
  /** How Fusion believes this copy was installed. */
  installMethod: SchemaRepairInstallMethod;
  /** The one command to run, or null when a human must perform the upgrade another way. */
  repairCommand: string | null;
  /** The full plan: one entry per sanctioned step in order. */
  repairSteps: Array<{ command: string | null; why: string }>;
  /** Fixed statements of what is never a repair, independent of the drift direction. */
  prohibitions: readonly string[];
  /** Postmaster pid when the embedded cluster was found, else null. */
  embeddedPid: number | null;
  /** Postmaster port read from postmaster.pid, or null. */
  embeddedPort: number | null;
  /** Why the database could not be read, credential-redacted. Null on a successful read. */
  readError: string | null;
  /** Process exit code the human face uses for this verdict. */
  exitCode: number;
}

/**
 * FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821):
 * `fn db schema` — the discoverable repair path for the "installed binary is behind its own database
 * schema" state. RUFU-480 made that state a named, warn-only operator class but named no way to obtain
 * the remedy, so a card sat behind a warning the operator could read and nobody could act on: measured
 * 2026-11-22, 646 warn lines over 26 cards, 10 of them stuck in review 3-7 days on a 22-slot gap with
 * no recorded recovery. Before this command existed, a human had to say the sentence out loud.
 *
 * This command is READ-ONLY, and that is a hard property rather than a description:
 * - it never boots a TaskStore, so no store-open side effects (adoption sweeps, schema apply);
 * - it never applies a migration — the only statement it can issue is the bookkeeping table's
 *   `CREATE TABLE IF NOT EXISTS` inside the same `getAppliedMigrations` reader the store itself uses;
 * - it never starts or joins an embedded postmaster: it reads `postmaster.pid` and, when no cluster is
 *   running, reports that as evidence instead of creating one;
 * - it executes nothing: the repair is PRINTED for a human to run, never run here, because a Fusion
 *   session dies with the artifact it would upgrade and repository policy forbids an agent-performed
 *   install.
 *
 * Exit codes are part of the contract: 0 = aligned or the database is behind (self-healing at the next
 * open), 2 = the database is ahead of this build (the RUFU-480 class; an orchestrator can branch on it),
 * 1 = usage or the database could not be read.
 */
export async function runDbSchema(options: DbSchemaOptions = {}): Promise<void> {
  const json = options.json === true;
  const emit = json
    ? (line: string) => { void line; }
    : (line: string) => console.log(line);

  // The install method is resolved here, once, so the printed plan and the printed method agree.
  const binaryPath = typeof process.argv[1] === "string" && process.argv[1].length > 0 ? process.argv[1] : null;
  const installMethod = resolveSchemaRepairInstallMethod({
    externallyManaged: resolveUpdatesExternallyManaged(process.env),
    binaryPath,
    resolveRealPath: (path) => realpathSync(path),
  });
  const plan = planSchemaRepair({ installMethod });

  const backend = resolveBackend(process.env);
  const embedded = backend.mode === "embedded" ? readEmbeddedClusterTarget() : null;
  const runtimeUrl = backend.mode === "external" ? backend.runtimeUrl : embedded?.runtimeUrl ?? null;
  const backendDetail = backend.mode === "external"
    ? "external (DATABASE_URL)"
    : embedded?.port
      ? `embedded PostgreSQL (postmaster pid ${embedded.pid ?? "unknown"}, port ${embedded.port})`
      : "embedded PostgreSQL (no running cluster found)";

  let applied: string[] | null = null;
  let readError: string | null = null;
  if (runtimeUrl) {
    // A throwaway one-connection pool: this command must not consume the shared pool budget, and it is
    // closed on every path including a failed read. Credentials stay inside this local.
    const target: ResolvedBackend = backend.mode === "external"
      ? backend
      : { ...backend, runtimeUrl, migrationUrl: runtimeUrl };
    let connections: Awaited<ReturnType<typeof createConnectionSetFromUrl>> | null = null;
    try {
      connections = await createConnectionSetFromUrl(target, { poolMax: 1, connectTimeoutSeconds: 10 });
      applied = await getAppliedMigrations(connections.health);
    } catch (error) {
      // A connection error can carry the URL; the report never may. Redact before it becomes a field.
      // Driver failures arrive as PROSE that may embed the whole connection string, so the message-safe
      // redactor is the seam here: `redactConnectionString` rebuilds its output from the URL match alone
      // and would delete the diagnosis around it.
      readError = redactCredentialsFromMessage(String((error as Error)?.message ?? error));
    } finally {
      await connections?.close().catch(() => undefined);
    }
  } else {
    readError = embedded
      ? `no embedded PostgreSQL cluster is running (nothing readable in ${embedded.dataDir})`
      : "no connection URL resolved";
  }

  const verdict = applied === null
    ? null
    : classifySchemaDrift({ binaryVersion: SCHEMA_BASELINE_VERSION, appliedMarkers: applied });
  const drift: SchemaDriftState | "unreadable" = verdict?.state ?? "unreadable";
  const exitCode = drift === "database-ahead" ? 2 : applied === null ? 1 : 0;

  const cliVersion = readOwnCliVersion();
  const report: DbSchemaReport = {
    backend: backend.mode,
    backendDetail,
    binaryVersion: SCHEMA_BASELINE_VERSION,
    databaseVersion: verdict?.databaseMarker ?? null,
    drift,
    markersUnknownToBinary: verdict?.unknownToBinary ?? [],
    installMethod,
    repairCommand: plan.primaryCommand,
    repairSteps: plan.steps,
    prohibitions: plan.prohibitions,
    embeddedPid: embedded?.pid ?? null,
    embeddedPort: embedded?.port ?? null,
    readError,
    exitCode,
  };

  if (json) {
    // `result()` bypasses the quiet gate: a machine consumer must always receive the payload.
    result(JSON.stringify(report, null, 2) + "\n");
    process.exitCode = exitCode;
    return;
  }

  emit("fn db schema (read-only: nothing here is applied, written, or executed)");
  emit("");
  emit(`  backend:      ${report.backendDetail}`);
  emit(
    `  binary:       ${cliVersion ? `v${cliVersion}, ` : ""}schema ceiling ${report.binaryVersion}`,
  );
  if (applied === null) {
    emit(`  database at:  unknown — ${readError}`);
  } else {
    emit(`  database at:  ${report.databaseVersion ?? "no migration markers recorded"}`);
  }

  if (applied === null) {
    // The plan still prints. "Cannot measure" is a reason to report the repair path, never a reason to
    // withhold it — the operator's next action is the same either way.
    emit("  drift:        unknown (the database could not be read; the verdict is withheld, not assumed)");
  } else {
    const gap = verdict && verdict.databaseVersion !== null && verdict.binaryVersion !== null
      ? verdict.databaseVersion - verdict.binaryVersion
      : null;
    const direction = describeSchemaDriftState(verdict!.state);
    emit(`  drift:        ${gap !== null && gap > 0 ? `${gap} migration slot${gap === 1 ? "" : "s"} ahead — ` : ""}${direction}`);
    if (report.markersUnknownToBinary.length > 0) {
      emit(`  markers this build has never seen: ${report.markersUnknownToBinary.join(", ")}`);
    }
  }

  emit("");
  emit(`  install method: ${report.installMethod}`);
  if (report.repairCommand) {
    emit(`  repair:         ${report.repairCommand}`);
    for (const step of report.repairSteps) {
      if (step.command && step.command !== report.repairCommand) emit(`                    ${step.command}`);
      if (step.why) emit(`                    ${step.why}`);
    }
  } else {
    for (const step of report.repairSteps) emit(`  repair:         ${step.why}`);
  }

  emit("");
  emit("  Never a repair:");
  for (const prohibition of report.prohibitions) emit(`    - ${prohibition}`);
  emit("");
  emit("  Restart Fusion after the repair so the running process is the upgraded artifact.");

  process.exitCode = exitCode;
}

/**
 * FNXC:PostgresMigration 2026-06-26-17:00 (fix migration-review P1 #27):
 * `fn db migrate` — the first-class cutover entry point that migrates legacy
 * SQLite data into the configured PostgreSQL backend (embedded or external).
 *
 * Without this command, the first boot on the new embedded-PG default produces
 * an EMPTY database; existing SQLite data is invisible until a hand-written
 * script runs migrateSqliteToPostgres. This is the silent data-loss trap the
 * migration review flagged (#27).
 *
 * What the command does, end to end:
 *   1. Resolve the target PostgreSQL backend (DATABASE_URL set → external;
 *      unset → embedded). Refuses to run if no backend is resolved.
 *   2. Locate the legacy SQLite files (fusion.db, archive.db in the project
 *      .fusion dir; fusion-central.db in the global ~/.fusion dir).
 *   3. Create a pre-migration backup by COPYING the SQLite files into a
 *      timestamped sibling directory. This is the operator safety net: if the
 *      migration corrupts anything, the original SQLite files are intact.
 *      (pg_dump of the PG side is not useful pre-migration because the PG side
 *      is typically empty; the SQLite files ARE the source of truth.)
 *   4. Open a migration Drizzle connection to the target PostgreSQL cluster.
 *   5. Run migrateSqliteToPostgres (idempotent: ON CONFLICT DO NOTHING;
 *      applies the schema baseline if needed; bumps identity sequences).
 *   6. Print a per-table report (source rows, inserted rows, target rows,
 *      verified flag) and a summary. Exits non-zero if ANY table failed
 *      verification so CI/scripts can detect a partial migration.
 *
 * Usage:
 *   fn db migrate [--dry-run] [--project <name>]
 *
 * --dry-run reports the planned copy (which tables, how many rows) WITHOUT
 * modifying the PostgreSQL target. No backup is created in dry-run mode.
 */
export async function runDbMigrate(
  projectName?: string,
  opts: { dryRun?: boolean } = {},
): Promise<void> {
  const dryRun = opts.dryRun === true;

  // 1. Resolve the target backend.
  const backend = resolveBackend(process.env);

  // FNXC:PostgresMigration 2026-06-26-17:10:
  // `fn db migrate` targets an EXTERNAL PostgreSQL backend (DATABASE_URL set).
  // In embedded mode (DATABASE_URL unset), the auto-migrate path runs at
  // startup via the startup factory (createTaskStoreForBackend), which starts
  // the embedded cluster and applies the schema baseline. For an explicit
  // cutover against a managed/remote PostgreSQL, set DATABASE_URL and run this
  // command. This mirrors how `fn db vacuum` branches on external mode.
  if (backend.mode !== "external" || !backend.runtimeUrl) {
    console.error(
      "fn db migrate: requires DATABASE_URL (external PostgreSQL mode). In embedded mode, " +
        "the auto-migrate path runs at `fn serve` startup. Set DATABASE_URL to target an " +
        "external PostgreSQL server for an explicit cutover migration.",
    );
    process.exit(1);
    return;
  }
  const runtimeUrl: string = backend.runtimeUrl;

  // 2. Locate the legacy SQLite files.
  let projectRoot: string;
  try {
    const ctx = await resolveProject(projectName);
    projectRoot = ctx.projectPath;
  } catch {
    projectRoot = process.cwd();
  }
  const fusionDir = join(projectRoot, ".fusion");
  const globalDir = resolveGlobalDir();
  const sources = defaultMigrationSources(fusionDir, globalDir);

  // Filter to sources that actually exist (an operator may run this before all
  // three SQLite files are present, e.g. a project with no archive.db yet).
  const presentSources = sources.filter((s) => existsSync(s.sqlitePath));
  if (presentSources.length === 0) {
    console.error(
      `fn db migrate: no legacy SQLite files found under ${fusionDir} (or ${globalDir}). Nothing to migrate.`,
    );
    process.exit(1);
    return;
  }

  console.log(
    `fn db migrate: target backend ${backend.mode} (${describeBackendSafe(backend)}).`,
  );
  console.log(
    `fn db migrate: ${presentSources.length}/${sources.length} SQLite sources present:`,
  );
  for (const s of presentSources) {
    console.log(`  - ${s.sqlitePath} -> schema "${s.pgSchema}"`);
  }

  // 3. Pre-migration backup (skip in dry-run).
  if (!dryRun) {
    const backupDir = await createPreMigrationBackup(fusionDir, globalDir, sources);
    console.log(`fn db migrate: pre-migration SQLite backup at ${backupDir}`);
  }

  if (dryRun) {
    console.log("fn db migrate: --dry-run set; reporting plan only, no writes.");
  }

  // 4. Open a migration connection to the target cluster.
  // Use a small pool (1) and the migration URL (direct connection) so DDL and
  // the session_replication_role toggle work even under a transaction pooler.
  // Construct a backend descriptor with the resolved runtimeUrl (which may
  // differ from the original when we started an embedded cluster above).
  const resolvedBackend = { ...backend, runtimeUrl: runtimeUrl! };
  let connections;
  try {
    connections = await createConnectionSetFromUrl(resolvedBackend, {
      poolMax: 1,
      connectTimeoutSeconds: 30,
    });
  } catch (error) {
    console.error(
      `fn db migrate: PostgreSQL connection failed: ${(error as Error).message}`,
    );
    process.exit(1);
    return;
  }

  // 5. Run the migrator.
  /*
   * FNXC:PostgresMigration 2026-07-14-00:05:
   * Manual cutover must know the central project identity before copying any
   * project-owned table. Resolve it from the target registry or the legacy
   * central source and fail closed when ownership is ambiguous; post-copy
   * stamping cannot repair plugin and automation rows that were imported
   * without their required project partition.
   */
  let registeredProjectId: string | undefined;
  try {
    registeredProjectId = await lookupRegisteredProjectIdByPath(connections.migration, projectRoot);
  } catch {
    // A fresh target has no schema until the migrator applies the baseline.
  }
  if (!registeredProjectId) {
    const centralSource = presentSources.find((source) => source.pgSchema === "central");
    if (centralSource) {
      // FNXC:LegacySqliteBoundary 2026-07-14-18:42: project ownership discovery reads the operator-selected migration source without modifying it.
      const legacyCentral = new DatabaseSync(centralSource.sqlitePath, { readOnly: true });
      try {
        registeredProjectId = (legacyCentral
          .prepare("SELECT id FROM projects WHERE path = ? LIMIT 1")
          .get(projectRoot) as { id?: string } | undefined)?.id;
      } catch {
        registeredProjectId = undefined;
      } finally {
        legacyCentral.close();
      }
    }
  }
  if (!registeredProjectId) {
    console.error(
      `fn db migrate: cannot resolve project ownership for "${projectRoot}". ` +
        "Register exactly this project in the legacy or PostgreSQL central registry before migrating.",
    );
    await connections.close().catch(() => undefined);
    process.exit(1);
    return;
  }

  let report: MigrationReport;
  try {
    report = await migrateSqliteToPostgres(connections.migration, presentSources, {
      dryRun,
      projectId: registeredProjectId,
      projectPath: projectRoot,
      migrationKey: `project:${registeredProjectId}`,
      deferCompletion: true,
      onProgress: (event) => {
        console.log(`fn db migrate: ${formatMigrationProgress(event)}`);
      },
    });
  } catch (error) {
    console.error(`fn db migrate: migration failed: ${(error as Error).message}`);
    await connections.close().catch(() => undefined);
    process.exit(1);
    return;
  }

  /*
   * FNXC:CentralProjectIdentity 2026-07-13-23:10:
   * The migrator now receives project identity before copying so every
   * project-owned table, including plugins and automations, is partitioned at
   * insert time. This final stamp remains necessary for legacy key shapes
   * (NULL task/archive ids, empty config key, and rootDir-keyed workflow
   * settings) and is a hard failure rather than an invisible partial cutover.
   */
  if (!dryRun) {
    try {
      await stampMigratedProjectRows(connections.migration, {
        projectId: registeredProjectId,
        rootDir: projectRoot,
      });
      if (report.tables.every((table) => table.skipped || table.verified)) {
        await completeSqliteMigration(connections.migration, `project:${registeredProjectId}`);
      }
      console.log(
        `fn db migrate: stamped migrated rows with central-registry project id "${registeredProjectId}" (tasks, archived tasks, config, workflow settings).`,
      );
    } catch (error) {
      console.error(`fn db migrate: post-migration project stamping failed: ${(error as Error).message}`);
      await connections.close().catch(() => undefined);
      process.exit(1);
      return;
    }
  }

  await connections.close().catch(() => undefined);

  // 6. Report.
  printMigrationReport(report);

  const failed = report.tables.filter((t) => !t.verified && !t.skipped);
  if (failed.length > 0) {
    console.error(
      `fn db migrate: ${failed.length}/${report.tables.length} tables FAILED verification.`,
    );
    process.exit(1);
    return;
  }
  console.log(
    `fn db migrate: complete. ${report.tables.length} tables processed${
      dryRun ? " (dry-run, no writes)" : ""
    }.`,
  );
  process.exit(0);
}

/** Render a backend descriptor for operator display without leaking credentials. */
function describeBackendSafe(
  backend: ReturnType<typeof resolveBackend>,
): string {
  // backend.runtimeUrl may contain a password; only show mode + a redacted hint.
  if (backend.mode === "external") {
    return "external (DATABASE_URL)";
  }
  return "embedded PostgreSQL";
}

/**
 * FNXC:PostgresMigration 2026-06-26-17:05:
 * Copy every present SQLite source file into a timestamped backup directory
 * under <globalDir>/migration-backups/<timestamp>/. Returns the backup dir
 * path for display. This is the operator safety net: the migration never
 * deletes or modifies the SQLite source files, and a verbatim copy is kept
 * in case a rollback to the SQLite backend is needed.
 */
async function createPreMigrationBackup(
  fusionDir: string,
  globalDir: string,
  sources: readonly { sqlitePath: string }[],
): Promise<string> {
  const ts = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .slice(0, 19);
  const backupDir = join(globalDir, "migration-backups", `pre-migrate-${ts}`);
  await mkdir(backupDir, { recursive: true });
  for (const s of sources) {
    if (existsSync(s.sqlitePath)) {
      const dest = join(backupDir, s.sqlitePath.split("/").pop() ?? "source.db");
      await copyFile(s.sqlitePath, dest);
    }
  }
  // Also snapshot the fusion dir + global dir locations for operator reference.
  void fusionDir;
  void globalDir;
  return backupDir;
}

/** Print a human-readable per-table migration report. */
function printMigrationReport(report: MigrationReport): void {
  console.log("");
  console.log("Migration report:");
  console.log(
    `  baseline ${report.appliedBaseline ? "applied" : "already present"} | ` +
      `${report.tables.length} tables | ${report.sequenceBumps.length} sequences bumped`,
  );
  console.log("");
  console.log(
    "  schema.table                        source  inserted  target  verified",
  );
  console.log("  " + "-".repeat(72));
  for (const t of report.tables) {
    const qualified = `${t.schema}.${t.table}`.slice(0, 34).padEnd(34);
    const status = t.skipped ? `SKIP (${t.skipReason ?? "unknown"})` : t.verified ? "ok" : "FAIL";
    console.log(
      `  ${qualified}  ${String(t.sourceRows).padStart(6)}  ${String(
        t.insertedRows,
      ).padStart(8)}  ${String(t.targetRows).padStart(6)}  ${status}`,
    );
  }
  console.log("");
}

/*
FNXC:RunAuditRunIdOperatorDoor 2026-12-20-05:51 (RUFU-1239):
The open-window arm of neutralizeOverlongRunAuditRunIds has exactly one production owner: this command.
No cadence and no startup recovery path may register it; the windowed self-healing probe remains the only scheduled caller.
Output is counts-only: no run_id value, row payload, or connection string is printed.
The seam signature is untouched. retryOnLock may re-run the idempotent, count-only pass on PostgreSQL contention
within FUSION_CLI_LOCK_RETRY_MS (default 15 s), because each attempt is safe and reports only counts.
*/
export async function runDbNeutralizeRunIds(
  projectName: string | undefined,
  opts: { yes?: boolean; json?: boolean; maxRows?: string | true },
): Promise<void> {
  const prefix = "fn db neutralize-run-ids:";
  const deadTupleNote = `${prefix} the rewrite leaves dead tuples; the table does not shrink until VACUUM, which this command never runs.`;

  // The confirmation gate deliberately precedes project resolution: a refusal must not boot a store.
  if (!opts.yes) {
    console.log(
      `${prefix} this rewrites run_audit_events.run_id values longer than 1024 chars, project-scoped, one bounded pass per invocation (at most 5000 rows unless --max-rows says otherwise). Re-run with --yes to confirm.`,
    );
    console.log(deadTupleNote);
    process.exit(2);
    return;
  }

  let maxRows: number | undefined;
  if (opts.maxRows !== undefined) {
    const raw = opts.maxRows;
    const parsed = typeof raw === "string" && /^[0-9]+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isFinite(parsed) || parsed <= 0) {
      console.log(`${prefix} --max-rows expects a positive integer, e.g. --max-rows=500`);
      process.exit(2);
      return;
    }
    maxRows = parsed;
  }

  let context: Awaited<ReturnType<typeof resolveProject>>;
  try {
    context = await resolveProject(projectName, process.cwd(), undefined, "light");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`${prefix} failed: ${message}`);
    process.exit(1);
    return;
  }

  const store = context.store;
  if (store.asyncLayer === null) {
    console.log(
      `${prefix} this project has no PostgreSQL layer bound; the run-id cap applies to PostgreSQL-backed projects only.`,
    );
    await closeProjectStore(context);
    process.exit(1);
    return;
  }

  let pass: {
    neutralizedCount: number;
    windowMs: number | null;
    hitRowBudget: boolean;
  };
  try {
    pass = await retryOnLock(
      () =>
        store.neutralizeOverlongRunAuditRunIds({
          windowMs: null,
          ...(maxRows !== undefined ? { maxRows } : {}),
        }),
      { id: context.projectId, action: "db neutralize-run-ids" },
    );
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      console.log(
        `${prefix} could not run db neutralize-run-ids because another Fusion process held the write lock; retry the command.`,
      );
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`${prefix} failed: ${message}`);
    }
    await closeProjectStore(context);
    process.exit(1);
    return;
  }

  // Close explicitly before every exit: a pending finally does not run after process.exit().
  await closeProjectStore(context);
  const { neutralizedCount, hitRowBudget } = pass;
  if (opts.json) {
    result(JSON.stringify({ neutralizedCount, windowMs: null, hitRowBudget }));
  } else if (hitRowBudget) {
    console.log(
      `${prefix} rewrote ${neutralizedCount} over-cap run_id values; the pass row budget was reached, so another pass is owed: run \`fn db neutralize-run-ids --yes\` again`,
    );
    console.log(deadTupleNote);
  } else if (neutralizedCount > 0) {
    console.log(
      `${prefix} rewrote ${neutralizedCount} over-cap run_id values; no further pass is owed for this project`,
    );
  } else {
    console.log(`${prefix} the over-cap run_id population is drained for this project`);
  }
  process.exit(0);
}
