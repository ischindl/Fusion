/**
 * Shared wiring from the four `fn` launch shapes to the core bounded-shutdown orchestrator.
 *
 * FNXC:BoundedShutdown 2026-11-23-08:10 (RUFU-928):
 * One module owns the wiring so `dashboard`, `dashboard-ui-only`, `serve`, and `daemon` cannot each
 * re-implement the ceiling slightly differently — which is how the dashboard ended up with a local 3 s
 * watchdog while `serve` had no timeout wrapper at all. This is the only place that knows how to build an
 * orchestrator: it resolves the budget knobs, opens the durable journal, injects the census probes, and
 * turns a ceiling into the operator's one line plus the best-effort run-audit row.
 *
 * Two boundaries are deliberate:
 * - `@fusion/core` must not import `@fusion/dashboard`, so the heap-ceiling descriptor is injected here
 *   rather than read inside the orchestrator. Core's own fallback is `v8.getHeapStatistics()`, which is
 *   correct but cannot say which launch site chose the ceiling.
 * - Every probe is a synchronous counter. The async, DB-backed `getLiveRunningAgentCounts()` is the trap
 *   this rule exists for: the ceiling is the last synchronous moment a process has, so awaiting a query
 *   there is unreachable by construction.
 */
import {
  createShutdownJournal,
  createShutdownOrchestrator,
  emitBoundedRunAudit,
  getActiveEmbeddedRuntimeUrl,
  resolveShutdownBudget,
  SHUTDOWN_JOURNAL_FILENAME,
  type RunAuditSinkHost,
  type ShutdownCeilingReason,
  type ShutdownCeilingRecord,
  type ShutdownJournal,
  type ShutdownLaunchShape,
  type ShutdownOrchestrator,
  type ShutdownProbes,
} from "@fusion/core";
import { getBootHeapCeiling } from "@fusion/dashboard";

export type ShutdownCeilingWiring = {
  orchestrator: ShutdownOrchestrator;
  journal: ShutdownJournal;
  budgetMs: number;
  stepBudgetMs: number;
  killGraceMs: number;
  ceilingSource: "default" | "env";
  /** The resolved journal path, for the operator line and for a supervisor to read the tail. */
  journalPath: string;
};
/**
 * The census the operator needs at the ceiling, assembled from synchronous counters only.
 *
 * `sessions` is injected because what "a live session" means differs per launch shape (engines with
 * running agents for `dashboard`, connected browser clients for `dashboard-ui-only`), and a wrong number
 * here is worse than a null one.
 */
export function shutdownCensusProbes(inject: {
  sessions?: () => number | null;
  extra?: Partial<ShutdownProbes>;
}): ShutdownProbes {
  const heap = getBootHeapCeiling();
  return {
    // A census that must never throw: the handle list and the heap snapshot are the two reads that could
    // plausibly fail on a process that is already failing, and a census is worthless if it can abort the
    // exit. The orchestrator also wraps each probe, so this is belt-and-braces at the source.
    handleCount: () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return ((process as any)._getActiveHandles?.() ?? []).length;
      } catch {
        return null;
      }
    },
    heapUsedBytes: () => {
      try {
        return process.memoryUsage().heapUsed;
      } catch {
        return null;
      }
    },
    // The boot-time memo, so the ceiling agrees byte-for-byte with the boot log line it will be quoted
    // beside instead of re-probing and disagreeing.
    heapLimitBytes: () => heap.heapLimitBytes,
    sessions: inject.sessions ?? (() => null),
    ...inject.extra,
  };
}

/**
 * Build the one authority a process gets for ending itself.
 *
 * @param auditHost a store-like object able to record run-audit rows; absent in a shape with no audit
 *   layer, which is a legitimate configuration — the journal is the authoritative record either way.
 */
export function wireShutdownCeiling(deps: {
  launchShape: ShutdownLaunchShape;
  rootDir: string;
  /** Where the operator's one line goes. stderr, because `tui.stop()` has already restored the shell. */
  writeOperatorLine?: (line: string) => void;
  auditHost?: RunAuditSinkHost | null;
  probes?: ShutdownProbes;
  /** Read lazily so a restart request can still change the code the ceiling exits with. */
  exitCode: () => number;
  /**
   * Injectable so a test asserts the ceiling's exit instead of ending the runner. Defaults to the real
   * `process.exit` - the orchestrator's own default - because in production the exit IS the deliverable.
   */
  exitProcess?: (code: number) => void;
  /** Declared teardown sequence, so a mid-sequence ceiling can name what it skipped. */
  plan?: readonly string[];
  /**
   * Which database backend this process is standing on, from `resolveBackend(env).mode`. Fixed enum, and
   * it is what separates the embedded-cluster outage class (a dying process signalling a postmaster a
   * live board has already reconnected to) from an external-database stall, so the row has to carry it.
   */
  backendMode?: "embedded" | "external";
  /**
   * Set by a caller whose ceiling IS the escalation. A child that reaches its own ceiling cannot know it
   * will later be killed, so it leaves this false; the surviving supervisor is the one that writes the
   * journal's `escalated` row about its killed child.
   */
  escalated?: boolean;
  env?: NodeJS.ProcessEnv;
  reason?: ShutdownCeilingReason;
  /** Per-step stderr trace, keeping the narrowed `FUSION_DEBUG_SHUTDOWN` behaviour the CLI already had. */
  stepTrace?: (line: string) => void;
}): ShutdownCeilingWiring {
  const env = deps.env ?? process.env;
  const budget = resolveShutdownBudget(env);
  const journal = createShutdownJournal({ rootDir: deps.rootDir, env });
  const probes = deps.probes ?? shutdownCensusProbes({});

  const orchestrator = createShutdownOrchestrator({
    budgetMs: budget.budgetMs,
    stepBudgetMs: budget.stepBudgetMs,
    launchShape: deps.launchShape,
    journal,
    probes,
    exitCode: deps.exitCode,
    ...(deps.exitProcess ? { exitProcess: deps.exitProcess } : {}),
    reason: deps.reason,
    stepTrace: env.FUSION_DEBUG_SHUTDOWN ? deps.stepTrace : undefined,
    onCeiling: (record: ShutdownCeilingRecord) => {
      /*
      Unconditional from here on. The pending list used to be reachable only under FUSION_DEBUG_SHUTDOWN,
      which is a flag that must be set before the hang it would diagnose; on a hang, that is never, and the
      three measured production hangs each produced only "Shutdown timeout, forcing exit". stderr rather
      than the log sink because the TUI has already restored the user's shell by this point.
      */
      deps.writeOperatorLine?.(formatShutdownCeilingLine(deps.launchShape, record, journal.path));
      /*
      Fire-and-forget, deliberately not awaited. An accepted emit may still be sitting in the sink drain's
      25 ms coalescing window (RUFU-453) and a process that exits cannot collect it, which is exactly why
      the journal write that preceded this call is the record and this row is telemetry. Awaiting here
      would make the ceiling's own exit conditional on an audit sink.
      */
      const host = deps.auditHost;
      if (host && typeof host.recordRunAuditEvent === "function") {
        /*
        FNXC:RunAuditRequiredColumns 2026-12-18-13:04 (RUFU-765):
        The diagnostic keys used to sit at the TOP level of the event, where the loose seam arm waived
        them - and where no insert path ever read them: both the sink shaping and the data-layer insert
        project a fixed column set, so every one of these figures was silently dropped at write time.
        They now live in `metadata`, which is where docs/run-audit.md has always documented them, and the
        event carries the full required identity. `launchShape` doubles as the agent identity: the ceiling
        fires in whichever host shape the process is running.
        */
        void emitBoundedRunAudit(host, {
          agentId: deps.launchShape,
          runId: `shutdown-ceiling:${process.pid}`,
          domain: "database",
          mutationType: "runtime:shutdown-ceiling-engaged",
          target: "shutdown",
          metadata: {
            launchShape: deps.launchShape,
            budgetMs: record.budgetMs,
            stepBudgetMs: budget.stepBudgetMs,
            elapsedMs: record.elapsedMs,
            reason: record.reason,
            ceilingSource: budget.ceilingSource,
            /*
            `backendMode` separates the two outage classes and `escalated` records that the process which
            wrote this row was already standing in a supervisor escalation. Both are fixed enum / boolean, so
            neither can grow. `backendMode` is null rather than guessed when the shape never supplied one.
            */
            backendMode: deps.backendMode ?? null,
            escalated: deps.escalated === true,
            // Counts only, never the step labels: run-audit metadata has no byte cap.
            pendingStepCount: record.pendingSteps.length,
            abandonedStepCount: record.abandonedSteps.length,
            completedStepCount: record.completedSteps.length,
            handleCount: record.census.handleCount,
            sessions: record.census.sessions,
            auditSinkQueueDepth: record.census.auditSinkQueueDepth,
            // Two fixed-width numbers, the opposite of the unbounded name lists this row deliberately omits.
            heapUsedBytes: record.census.heapUsedBytes,
            heapLimitBytes: record.census.heapLimitBytes,
          },
        }).catch(() => undefined);
      }
    },
  });
  if (deps.plan) orchestrator.plan(deps.plan);

  return {
    orchestrator,
    journal,
    budgetMs: budget.budgetMs,
    stepBudgetMs: budget.stepBudgetMs,
    killGraceMs: budget.killGraceMs,
    ceilingSource: budget.ceilingSource,
    journalPath: journal.path ?? `${deps.rootDir}/.fusion/logs/${SHUTDOWN_JOURNAL_FILENAME}`,
  };
}

/**
 * Which backend this process stands on, for a shape that never held its own boot result.
 *
 * FNXC:BoundedShutdown 2026-11-23-11:20 (RUFU-928):
 * `fn dashboard` and `fn serve` read `backendMode` off the backend boot they awaited, which is the precise
 * answer. `fn daemon` builds its `CentralCore` with no injected layer, so that boot lives inside Core and the
 * command never sees a resolved backend. The process-owned embedded runtime registry is what it CAN answer
 * synchronously: a live registered URL means this process owns an embedded cluster, and its absence means the
 * store is talking to a backend this process did not start. Weaker than the boot result and labelled as such
 * at the call site, because naming a mode a process cannot prove is the guess the card forbids.
 */
export function inferBackendModeFromRegistry(): "embedded" | "external" {
  return getActiveEmbeddedRuntimeUrl() ? "embedded" : "external";
}

/**
 * The per-handle-type breakdown a teardown logs when it begins.
 *
 * FNXC:BoundedShutdown 2026-11-23-10:15 (RUFU-928):
 * This block used to be copy-pasted at the top of all three long teardowns (`dashboard` engine mode,
 * `dashboard` UI-only, `serve`), each with its own try/catch and its own sink call. The census itself is
 * worth keeping - a type breakdown says something the single `handleCount` in the ceiling record cannot - so
 * it is deduplicated rather than deleted, and it stays a synchronous in-memory read of
 * `process._getActiveHandles()` so it remains admissible on the ceiling path.
 */
export function describeActiveHandleCensus(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const handles = ((process as any)._getActiveHandles?.() ?? []) as Array<{ constructor?: { name?: string } }>;
    const counts: Record<string, number> = {};
    for (const handle of handles) {
      const type = handle?.constructor?.name ?? "unknown";
      counts[type] = (counts[type] ?? 0) + 1;
    }
    const summary = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => `${type}:${count}`)
      .join(", ");
    return summary.length > 0 ? summary : null;
  } catch {
    // A census that cannot be taken is reported as nothing, never as a failure of the shutdown.
    return null;
  }
}

/**
 * The operator's one line: which step was in flight, what else was outstanding, how long the ceiling was.
 *
 * Kept to one line and to ids/counts, and it names the journal rather than repeating it, because after
 * `tui.stop()` every character is painted onto the user's recovered shell.
 */
export function formatShutdownCeilingLine(
  launchShape: ShutdownLaunchShape,
  record: ShutdownCeilingRecord,
  journalPath: string,
): string {
  const pending = record.pendingSteps.length;
  const abandoned = record.abandonedSteps.length;
  const inFlight = record.inFlightStep ? record.inFlightStep : record.pendingSteps[0] ?? "unknown";
  return (
    `fusion: shutdown ceiling (${launchShape}, ${record.budgetMs}ms, ${record.reason}) reached while `
    + `"${inFlight}" was in flight — ${pending} pending, ${abandoned} abandoned, `
    + `${record.completedSteps.length} completed; census handles=${record.census.handleCount ?? "null"} `
    + `sessions=${record.census.sessions ?? "null"} heap=${record.census.heapUsedBytes ?? "null"}/`
    + `${record.census.heapLimitBytes ?? "null"}; detail: ${journalPath}`
  );
}
