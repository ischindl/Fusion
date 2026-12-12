import {
  createMemoryBackupManager,
  runMemoryBackupCommand,
  type ProjectSettings,
} from "@fusion/core";
// FNXC:MemoryBackupShape 2026-12-12-07:05 (RUFU-1162, AC10):
// The health readout is a LIST-path-only surface, and @fusion/engine's barrel is a heavy source graph
// in a CLI test/source checkout. A static import would charge every `fn memory-backup create/restore`
// invocation (and every CLI test that loads this module) the engine barrel's load cost for a block the
// create/restore paths never print. The type-only import stays static (erased at compile time, zero
// runtime cost); the value is loaded lazily inside printMemoryHealthBlock, whose try/catch already
// degrades the block to an "unavailable" sentence when the load or the measurement fails.
import type { MemoryStorageHealth } from "@fusion/engine";
import { dirname } from "node:path";
import { resolveProject, createLocalStore, closeProjectStore, asLocalProjectContext, type ProjectContext } from "../project-context.js";
import { retryOnLock, LockRetryExhaustedError } from "../lock-retry.js";

type MemoryBackupScope = "project" | "agents" | "all";

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00:
 * FN-7739 audit finding: same shape as `backup.ts` — `resolveBackupContext`
 * resolves a `TaskStore` (cached via `resolveProject`, OR an UNCACHED
 * `new TaskStore(process.cwd())` CWD-fallback) that no `runMemoryBackup*`
 * handler ever closed, leaking a SQLite/WAL handle that keeps the CLI
 * process's event loop alive. The only board interaction is the
 * `getSettings()` read; it did not retry through a momentary `database is
 * locked`. Fix reuses the FN-7731/FN-7738 `retryOnLock`/`closeProjectStore`
 * helpers — no forked implementation. Store closed on every exit path
 * (success return, restore-failure `process.exit(1)`, and both
 * `runMemoryBackupCreate` `process.exit()` paths, closed BEFORE the exit
 * call per project memory), including the uncached CWD-fallback branch via
 * `asLocalProjectContext`.
 */
async function resolveBackupContext(projectName?: string): Promise<ProjectContext> {
  try {
    return await resolveProject(projectName);
  } catch {
    // FNXC:PostgresCutover 2026-07-05-12:00: the cwd fallback must boot through
    // the PostgreSQL startup factory (createLocalStore); a bare `new TaskStore`
    // resolves to the removed SQLite runtime, which throws on first DB access.
    const store = await createLocalStore(process.cwd());
    return asLocalProjectContext(store);
  }
}

async function getMemoryBackupContext(projectName?: string): Promise<{
  context: ProjectContext;
  fusionDir: string;
  settings: ProjectSettings;
}> {
  const context = await resolveBackupContext(projectName);
  try {
    const fusionDir = (context.store as unknown as { fusionDir: string }).fusionDir;
    const settings = await retryOnLock(async () => context.store.getSettings(), { id: "memory-backup-settings", action: "read settings" });
    return { context, fusionDir, settings };
  } catch (error) {
    // Settings-read exhaustion must not strand the resolved store unclosed —
    // close it here since the caller never receives `context` on throw.
    await closeProjectStore(context);
    throw error;
  }
}

async function failMemoryBackupCommand(error: unknown, context?: ProjectContext): Promise<never> {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  if (context) {
    await closeProjectStore(context);
  }
  return process.exit(1);
}

export async function runMemoryBackupCreate(options?: { projectName?: string; scope?: MemoryBackupScope }): Promise<void> {
  let context: ProjectContext | undefined;
  try {
    const resolved = await getMemoryBackupContext(options?.projectName);
    context = resolved.context;
    const { fusionDir, settings } = resolved;
    const effectiveSettings = options?.scope ? { ...settings, memoryBackupScope: options.scope } : settings;

    console.log("Creating memory backup...");
    const result = await runMemoryBackupCommand(fusionDir, effectiveSettings);
    await closeProjectStore(context);
    if (result.success) {
      console.log(result.output);
      process.exit(0);
    }
    console.error(result.output);
    process.exit(1);
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      await failMemoryBackupCommand(error, context);
    } else if (context) {
      // FNXC:CliBoardMutation 2026-07-09-00:10:
      // A non-lock exception thrown after `getMemoryBackupContext` resolved
      // (e.g. `runMemoryBackupCommand` itself throwing rather than
      // returning `{success:false}`) previously fell through to `throw
      // error` WITHOUT closing the resolved store — the only close call on
      // this path was gated behind `LockRetryExhaustedError`. Close it here
      // too so every exit path releases the store.
      await closeProjectStore(context);
    }
    throw error;
  }
}

export async function runMemoryBackupList(projectName?: string): Promise<void> {
  let context: ProjectContext | undefined;
  try {
    const resolved = await getMemoryBackupContext(projectName);
    context = resolved.context;
    const { fusionDir, settings } = resolved;
    const manager = createMemoryBackupManager(fusionDir, settings);
    const backups = await manager.listBackups();

    if (backups.length === 0) {
      console.log("No memory backups found.");
      /*
      FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
      The health block prints on the EMPTY path too. Appending it after the listing would print nothing
      exactly when the managed set is empty while an unmanaged 1.6 GB copy exists - the precise case the
      three-question readout exists to catch. Best-effort: a health failure never hides the listing.
      */
      await printMemoryHealthBlock(fusionDir, settings);
      return;
    }

    console.log(`Found ${backups.length} memory backup(s):\n`);
    console.log("Date                      Scope    Entries  Size      Filename");
    console.log("-".repeat(80));

    let totalSize = 0;
    for (const backup of backups) {
      totalSize += backup.size;
      const date = new Date(backup.createdAt).toLocaleString();
      const scope = backup.scope.padEnd(7);
      const entries = String(backup.entryCount).padEnd(7);
      const size = formatBytes(backup.size).padEnd(9);
      console.log(`${date}  ${scope}  ${entries}  ${size} ${backup.filename}`);
    }

    console.log("-".repeat(80));
    console.log(`Total: ${formatBytes(totalSize)}`);
    await printMemoryHealthBlock(fusionDir, settings);
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      await failMemoryBackupCommand(error, context);
    }
    throw error;
  } finally {
    if (context) {
      await closeProjectStore(context);
    }
  }
}

export async function runMemoryBackupRestore(filename: string, projectName?: string): Promise<void> {
  let context: ProjectContext | undefined;
  try {
    const resolved = await getMemoryBackupContext(projectName);
    context = resolved.context;
    const { fusionDir, settings } = resolved;
    const manager = createMemoryBackupManager(fusionDir, settings);

    console.log(`Restoring memory backup: ${filename}`);
    console.log("This may overwrite project and/or agent memory files.\n");

    try {
      await manager.restoreBackup(filename, { overwrite: true });
      console.log(`Successfully restored memory from ${filename}`);
    } catch (err) {
      console.error(`Memory restore failed: ${(err as Error).message}`);
      await closeProjectStore(context);
      process.exit(1);
    }
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      await failMemoryBackupCommand(error, context);
    }
    throw error;
  } finally {
    if (context) {
      await closeProjectStore(context);
    }
  }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/*
FNXC:MemoryBackupShape 2026-12-12-06:40 (RUFU-1162, AC10):
One readout answering the three memory-health questions at once, because a single file size cannot:
working size versus budget, distance to the write ceiling that makes a file unwritable for appends, and
per-set volume including the copies retention does not manage. The engine module derives every number
from the production predicates; this function only prints, reusing the file's private formatBytes().
No new CLI flags are added here - the `--prune`/`--json` surface belongs to RUFU-988.
*/
async function printMemoryHealthBlock(fusionDir: string, settings: ProjectSettings): Promise<void> {
  let health: MemoryStorageHealth;
  try {
    /*
    FNXC:MemoryBackupShape 2026-12-12-07:12 (RUFU-1162, AC10):
    The engine barrel is loaded lazily with a LITERAL specifier: this is a list-path-only surface (create/
    restore never print the block, yet a static import charges them the engine barrel's load cost), and
    the CLI test lane resolves @fusion/engine to its SOURCE graph, so a statically imported barrel is
    dragged into every fresh instance of this module (the bin.test.ts rescue documents the same
    signature: ~6s of transform cost against a 5s test budget). A literal dynamic import stays statically
    analyzable - the AGENTS.md anti-pattern is the identifier-joined `engineModule` trick, not this - and
    the catch below already degrades the block to an "unavailable" sentence when the load fails.
    */
    const { measureMemoryStorageHealth } = await import("@fusion/engine");
    // The manager address is `<root>/.fusion`; the health module takes the project root and rebuilds it.
    health = await measureMemoryStorageHealth({ rootDir: dirname(fusionDir), settings });
  } catch (error) {
    console.log(`\nMemory health: unavailable (${(error as Error).message})`);
    return;
  }
  console.log("\nMemory health (working size vs budget, write-ceiling distance, per-set volume):");
  console.log("1) Long-term memory files:");
  if (health.files.length === 0) {
    console.log("   (no long-term memory files found)");
  }
  for (const file of health.files) {
    const owner = file.scope === "agent" ? `agent ${file.agentId ?? "?"}` : "project";
    const ceilingNote = file.writeRefusable
      ? `UNWRITABLE for appends - past the ${formatBytes(file.writeDecision.ceilingBytes)} write ceiling`
      : `${formatBytes(Math.max(0, file.headroomBytes))} headroom to the ${formatBytes(file.writeDecision.ceilingBytes)} write ceiling`;
    console.log(
      `   ${owner}: ${formatBytes(file.bytes)} (${file.budgetPercent}% of the ${formatBytes(file.budgetBytes)} budget); ${ceilingNote}`,
    );
  }
  console.log("2) Retention sets (managed snapshots and unmanaged copies):");
  if (health.retentionSets.length === 0) {
    console.log("   (none)");
  }
  for (const set of health.retentionSets) {
    const label = set.managed ? "snapshot" : "UNMANAGED";
    console.log(`   ${label} ${set.name}: ${set.entryCount} entries, ${formatBytes(set.bytes)}`);
  }
  if (health.unmanagedScanTruncated) {
    console.log("   (census truncated at the entry cap - the unmanaged list may be incomplete)");
  }
  const ceilingNote = health.overByteCeiling
    ? ` OVER the ${formatBytes(health.retentionMaxBytes)} byte ceiling`
    : "";
  console.log(
    `   Retained: ${health.retainedCount} snapshot(s), ${formatBytes(health.retainedBytes)}${ceilingNote}; ` +
      `free space on the volume: ${health.freeBytes === null ? "unmeasurable" : formatBytes(health.freeBytes)}`,
  );
}
