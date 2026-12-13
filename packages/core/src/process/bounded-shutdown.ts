/**
 * The bounded shutdown orchestrator — one ceiling, one owner per step label.
 *
 * FNXC:BoundedShutdown 2026-11-23-05:52 (RUFU-928):
 * Measured three times on 2026-11-10 on the production host: SIGTERM at 06:12:58 with the process still
 * alive 22 minutes later; two controlled SIGTERMs bounded at 150 s and 90 s, both needing SIGKILL. The
 * cause was structural rather than a slow step: the graceful path was a chain of unbounded awaits, so it
 * had no reachable end, and the only ceiling in the product was a 3 s unref'd `setTimeout` in
 * `packages/cli/src/commands/dashboard.ts` whose stall line was gated on `FUSION_DEBUG_SHUTDOWN`. That
 * timer is a promise with three holes: it cannot fire on a starved event loop, it recorded nothing
 * durable, and nothing outside the process escalated to SIGKILL, so SIGKILL from outside was the only
 * reliable exit. This module replaces the promise with a budget:
 *
 * 1. One global ceiling (`budgetMs`). No step may START once it has elapsed, and reaching it force-exits
 *    without awaiting any pending promise, so total wall clock is at most `budgetMs` plus one turn.
 * 2. One bound per step (`stepBudgetMs`), via the bounded-wait-with-abandonment pattern copied from
 *    `run-audit/audit-sink-writer.ts`'s module-local `withinWindow`. An over-budget step is ABANDONED,
 *    never awaited again, and named in the pending list with its elapsed time.
 * 3. One owner per label. `runStep` is idempotent per label, which is how the dashboard's duplicated
 *    teardown (the same `hybridExecutor.shutdown` / `engineManager.stopAll` / `closeCentralCore` reachable
 *    both from a dispose callback and from the shutdown closure, doubling the worst-case wall clock)
 *    collapses to one execution without deleting or reordering either call site.
 * 4. A pending list assembled from SYNCHRONOUS probes only. Nothing on the ceiling path awaits, because a
 *    ceiling that awaits its own diagnosis is not a ceiling. A DB-backed read such as
 *    `CentralCore.getLiveRunningAgentCounts()` is therefore excluded by shape, not by convention.
 * 5. The orchestrator never throws out of `runStep` or `finish`, and `exitProcess` is injectable so a
 *    test observes the ceiling instead of killing the runner.
 *
 * The graceful path stays the preferred outcome: a step that finishes early costs nothing, and the
 * ceiling only speaks when something refused to finish.
 */
import v8 from "node:v8";
import type { ShutdownJournal, ShutdownCeilingReason, ShutdownLaunchShape } from "./shutdown-journal.js";

/*
FNXC:BoundedShutdown 2026-11-23-09:40 (RUFU-928):
The heap census the ceiling records has two sources and the ORDER is the point. A CLI call site injects
the descriptors from `packages/dashboard/src/lib/heap-ceiling.ts`, because that module is the single
published definition of which ceiling a launch site chose (`--max-old-space-size` vs `NODE_OPTIONS` vs
the V8 default, RUFU-462) and `@fusion/core` must not import `@fusion/dashboard` to read it. When no
injection arrives - a shape that never wired the CLI helper, or a test - this fallback still answers the
question from `v8.getHeapStatistics()`: the real heap and the real limit, saying nothing about who chose
them. Both reads are synchronous and in-memory, which is what admits them to the ceiling path at all; the
async DB-backed `CentralCore.getLiveRunningAgentCounts()` is excluded by that rule, not by taste.
*/
function fallbackHeapUsedBytes(): number | null {
  try {
    // `total_heap_size` is what V8 owns, the figure a ceiling on a dying heap should quote.
    return v8.getHeapStatistics().total_heap_size;
  } catch {
    return null;
  }
}

function fallbackHeapLimitBytes(): number | null {
  try {
    return v8.getHeapStatistics().heap_size_limit;
  } catch {
    return null;
  }
}

/**
 * The bounded-wait helper, copied from `run-audit/audit-sink-writer.ts:132` rather than imported: it is
 * module-local there, and a shutdown primitive must not acquire a dependency on the audit sink in order
 * to bound itself. Same contract — settle-or-timeout, never reject, timer unref'd so the wait itself
 * cannot be the reason the process lives.
 */
function withinWindow(ms: number, work: Promise<unknown>): Promise<{ settled: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) resolve({ settled: false });
    }, ms);
    timer.unref?.();
    void work.then(
      () => {
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
      () => {
        // A rejection settles the WINDOW; the caller decides what a throwing step means.
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
    );
  });
}

/** Synchronous, in-memory census reads. Each may return null for "could not measure"; none may await. */
export type ShutdownProbes = {
  /** Total live handle count, `process._getActiveHandles()` shaped. */
  handleCount?: () => number | null;
  /** Live agent/session count from a synchronously-maintained registry, never a DB read. */
  sessions?: () => number | null;
  /** `RunAuditSinkWriter.stats().queueDepth`, synchronous by construction. */
  auditSinkQueueDepth?: () => number | null;
  /** Heap actually in use. */
  heapUsedBytes?: () => number | null;
  /** Heap ceiling the process was launched with, from the same descriptors RUFU-462 exposes. */
  heapLimitBytes?: () => number | null;
};

/** The census shape after every probe has been made safe: a throwing probe reads null, never propagates. */
export type ShutdownCensus = {
  handleCount: number | null;
  sessions: number | null;
  auditSinkQueueDepth: number | null;
  heapUsedBytes: number | null;
  heapLimitBytes: number | null;
};

export type ShutdownStepResult = {
  label: string;
  outcome: "settled" | "timed-out" | "threw" | "not-started";
  elapsedMs: number;
};

export type ShutdownCeilingRecord = {
  budgetMs: number;
  /**
   * Measured against `budgetMs` at the moment the ceiling engaged. Both the journal row and the audit row
   * carry it so a record can be checked against the bound it claims to have honoured, rather than having
   * to trust that the timer fired when it said it did.
   */
  elapsedMs: number;
  reason: ShutdownCeilingReason;
  inFlightStep: string | null;
  pendingSteps: string[];
  abandonedSteps: string[];
  completedSteps: string[];
  census: ShutdownCensus;
};

export type ShutdownOrchestrator = {
  /**
   * Run one named teardown step inside the remaining budget. Idempotent per label: a label already run
   * or already in flight resolves immediately without re-invoking the work. Never throws.
   */
  runStep(label: string, fn: () => unknown): Promise<ShutdownStepResult>;
  /**
   * Reach the end of the sequence. With nothing pending this records `requested` only if no step ran and
   * then exits; with anything pending it engages the ceiling, which writes the durable record and exits.
   * Returns only when `exitProcess` does not terminate the process (i.e. under test).
   */
  finish(reason: ShutdownCeilingReason): Promise<void>;
  /** What is in flight right now, for a caller that wants to report it without assembling a census. */
  currentStep(): string | null;
  /** Record why the teardown began, so a mid-sequence ceiling names the signal rather than a default. */
  noteRequest(reason: ShutdownCeilingReason): void;
  /** True once the ceiling has been engaged, so a caller can stop queueing work. */
  ceilingReached(): boolean;
  /**
   * Declare the intended sequence so a ceiling can name what it skipped. Without this, `abandonedSteps`
   * could only ever list steps a caller went on to offer after the ceiling, and the common shape is a
   * ceiling that engages mid-sequence while the rest of the teardown is never offered at all - which is
   * exactly the fact the operator needs and the one a pull-only API cannot observe.
   */
  plan(steps: readonly string[]): void;
  /** The step results recorded so far, in order, for tests and for the supervisor's summary line. */
  steps(): readonly ShutdownStepResult[];
};

export function createShutdownOrchestrator(deps: {
  budgetMs: number;
  stepBudgetMs: number;
  launchShape: ShutdownLaunchShape;
  journal: ShutdownJournal;
  probes?: ShutdownProbes;
  /** Called once when the ceiling is engaged, before `exitProcess`. Must not throw and must not await. */
  onCeiling?: (record: ShutdownCeilingRecord) => void;
  /** Injectable so a test asserts the ceiling instead of killing the test runner. Defaults to Node's. */
  exitProcess?: (code: number) => void;
  /** Exit code to use at the ceiling, read lazily so a restart request can still change it. */
  exitCode?: () => number;
  now?: () => number;
  /** Per-step stderr hook, used for the `FUSION_DEBUG_SHUTDOWN` timing the CLI keeps. */
  stepTrace?: (line: string) => void;
  /** Injected single-turn yield, used on the clean path only. */
  sleep?: (ms: number) => Promise<void>;
  /** Why the teardown began. A signal handler sharpens it with `noteRequest`. */
  reason?: ShutdownCeilingReason;
}): ShutdownOrchestrator {
  const now = deps.now ?? (() => Date.now());
  const exitProcess = deps.exitProcess ?? ((code: number) => { process.exit(code); });
  const exitCode = deps.exitCode ?? (() => 0);
  const probes = deps.probes ?? {};
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  /** Mutable: a signal handler names the real cause so mid-sequence rows do not all read `sigterm`. */
  let requestedReason: ShutdownCeilingReason = deps.reason ?? "sigterm";
  const startedAt = now();

  const recorded: ShutdownStepResult[] = [];
  /** Per-label state. `in-flight` and `not-started` carry no timing, a settled step carries its result. */
  type LabelState = ShutdownStepResult | "in-flight" | "not-started";
  const labels = new Map<string, LabelState>();
  const completed: string[] = [];
  /** Steps that started and were given up on past their budget: they are still RUNNING out there. */
  const timedOut: string[] = [];
  /** Steps that never began because the global ceiling was already spent: nothing is running for them. */
  const notStarted: string[] = [];
  /** The intended sequence, declared by the caller. Empty means the caller never declared one. */
  let planned: readonly string[] = [];
  let inFlight: string | null = null;
  let ceilingEngaged = false;
  let finished = false;

  /** Elapsed ms since the teardown began, never negative when an injected clock runs backwards. */
  function elapsedMs(): number {
    return Math.max(0, now() - startedAt);
  }

  /** What is left of the global ceiling. Zero or less means no further step may start. */
  function remainingMs(): number {
    return deps.budgetMs - elapsedMs();
  }

  /** Runs one probe, converting a throwing or non-numeric probe into the honest null. */
  function readProbe(read: (() => number | null) | undefined): number | null {
    if (!read) return null;
    try {
      const value = read();
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }

  function census(): ShutdownCensus {
    return {
      handleCount: readProbe(probes.handleCount),
      sessions: readProbe(probes.sessions),
      auditSinkQueueDepth: readProbe(probes.auditSinkQueueDepth),
      // An injected descriptor wins; the V8 fallback keeps the census non-null without the import.
      heapUsedBytes: readProbe(probes.heapUsedBytes) ?? fallbackHeapUsedBytes(),
      heapLimitBytes: readProbe(probes.heapLimitBytes) ?? fallbackHeapLimitBytes(),
    };
  }

  /**
   * Journal write, made total. The journal's own contract is that it never throws, and a shutdown
   * primitive still may not let a recording failure become an escaped error from the teardown, because
   * the exit is the thing still owed to the operator at this point.
   */
  function appendRow(row: Parameters<ShutdownJournal["append"]>[0]): void {
    try {
      deps.journal.append(row);
    } catch {
      // Counted nowhere: an unwritable journal is already accounted by the journal itself.
    }
  }

  /**
   * Engage the ceiling: name what is outstanding, write it durably, hand the operator line to the
   * caller, then exit. Synchronous by contract — the whole point is that this path cannot be held open
   * by the thing that is holding everything else open.
   */
  function engageCeiling(reason: ShutdownCeilingReason): void {
    if (ceilingEngaged) return;
    ceilingEngaged = true;
    const record: ShutdownCeilingRecord = {
      budgetMs: deps.budgetMs,
      elapsedMs: elapsedMs(),
      reason,
      inFlightStep: inFlight,
      // `pendingSteps` are the steps that were never seen to finish, which includes the one still in
      // flight; `abandonedSteps` are the ones that never got a turn at all. The two sets answer different
      // operator questions ("what is still running" vs "what did we skip") and are never merged.
      pendingSteps: inFlight ? [...new Set([...timedOut.filter((step) => step !== inFlight), inFlight])] : [...timedOut],
      // Steps the caller declared but never got to offer, unioned with any the orchestrator itself
      // refused. Declaring the sequence is what makes "what did we skip" answerable when the ceiling
      // engages mid-sequence and the remaining steps are never offered at all.
      abandonedSteps: [
        ...new Set([
          ...notStarted,
          ...planned.filter((step) => !labels.has(step) && !completed.includes(step) && !timedOut.includes(step)),
        ]),
      ],
      completedSteps: [...completed],
      census: census(),
    };
    appendRow({
      phase: "ceiling",
      launchShape: deps.launchShape,
      budgetMs: deps.budgetMs,
      stepBudgetMs: deps.stepBudgetMs,
      reason,
      inFlightStep: record.inFlightStep,
      pendingSteps: record.pendingSteps,
      abandonedSteps: record.abandonedSteps,
      completedSteps: record.completedSteps,
      handleCount: record.census.handleCount,
      sessions: record.census.sessions,
      auditSinkQueueDepth: record.census.auditSinkQueueDepth,
      heapUsedBytes: record.census.heapUsedBytes,
      heapLimitBytes: record.census.heapLimitBytes,
    });
    try {
      // The audit row is best-effort telemetry and is never awaited: RUFU-453 buffers an accepted row
      // below the seam, so the journal write above is the record and this call may legitimately lose.
      deps.onCeiling?.(record);
    } catch {
      // A hostile reporter cannot be allowed to change the exit it is reporting.
    }
    try {
      exitProcess(exitCode());
    } catch {
      // An injected exit that throws still must not surface as an escaped error from a teardown path.
    }
  }

  return {
    currentStep: () => inFlight,
    ceilingReached: () => ceilingEngaged,
    plan: (steps: readonly string[]) => { planned = [...steps]; },
    steps: () => recorded,
    noteRequest: (reason: ShutdownCeilingReason) => { requestedReason = reason; },

    async runStep(label: string, fn: () => unknown): Promise<ShutdownStepResult> {
      // Ceiling first: a step queued after the ceiling is abandoned, not started, and stays named.
      if (ceilingEngaged || remainingMs() <= 0) {
        if (!labels.has(label)) {
          labels.set(label, "not-started");
          notStarted.push(label);
        }
        // A refusal to start is the ceiling having been reached, so it engages here rather than waiting
        // for a `finish()` that a caller walking its own list may never call.
        engageCeiling(requestedReason);
        return { label, outcome: "not-started", elapsedMs: 0 };
      }

      // Idempotency per label. This is what collapses the dashboard's dispose-callback copy of
      // `hybridExecutor.shutdown` and the shutdown closure's copy into one execution.
      const existing: LabelState | undefined = labels.get(label);
      if (existing !== undefined) {
        const prior = typeof existing === "string" ? null : existing;
        return prior ?? { label, outcome: "not-started", elapsedMs: 0 };
      }
      labels.set(label, "in-flight");

      const stepStartedAt = now();
      deps.stepTrace?.(`shutdown step: ${label}`);
      inFlight = label;
      let outcome: ShutdownStepResult["outcome"] = "settled";
      let errorName: string | undefined;
      // Bound the step by its own budget AND by what the global ceiling has left, so the two bounds can
      // never add up past the ceiling.
      const remainingAtStart = remainingMs();
      const window = Math.max(1, Math.min(deps.stepBudgetMs, remainingAtStart));
      /*
      FNXC:BoundedShutdown 2026-11-23-11:50 (RUFU-928):
      Whether this window was the GLOBAL clamp rather than the step's own bound. It decides the ceiling below
      without consulting the clock again, because "the smaller bound wins" must not depend on sub-millisecond
      scheduling: when `stepBudgetMs` and `budgetMs` are equal (a normal configuration, and the shape several
      tests drive), a re-read of `remainingMs()` at the moment the window closes answers 0 or +0.3 ms purely
      by how the event loop settled, and the very step that consumed the whole ceiling then engages nothing.
      A window that WAS the remaining budget is the ceiling elapsing, by construction.
      */
      const windowWasGlobalCeiling = window >= remainingAtStart;

      /*
      The step's outcome is normalised into a variable BEFORE the race rather than awaited through it.
      `withinWindow` resolves `settled: true` for a rejection as well as a fulfilment (that is its
      contract in `audit-sink-writer.ts`), so an error that travelled through the race would be recorded
      as a clean step. The write-after-abandon is harmless: once this function returns, nothing reads
      `stepOutcome` again, which is what makes "abandoned, never awaited again" true rather than aspirational.
      */
      let stepOutcomeValue: { ok: true } | { ok: false; error: unknown } | undefined;
      const work = (async () => { await fn(); return { ok: true } as const; })().then(
        (value) => { stepOutcomeValue = value; return value; },
        (error: unknown) => { const failure = { ok: false, error } as const; stepOutcomeValue = failure; return failure; },
      );
      const { settled } = await withinWindow(window, work);
      if (!settled) {
        // Abandoned, never awaited again.
        outcome = "timed-out";
        timedOut.push(label);
      } else if (stepOutcomeValue && !stepOutcomeValue.ok) {
        // Error CLASS only, and only in the journal: a message can carry a connection string.
        outcome = "threw";
        errorName = stepOutcomeValue.error instanceof Error ? stepOutcomeValue.error.name : "error";
      }

      const took = Math.max(0, now() - stepStartedAt);
      // Only a step that finished clears the slot. An ABANDONED step is still running out there - the
      // orchestrator merely stopped waiting for it - so naming it as what the ceiling walked away from is
      // the truth the operator needs, and clearing it here would leave the record claiming nothing was
      // outstanding while the actual hang continued.
      if (outcome === "settled") inFlight = null;
      if (outcome === "settled") completed.push(label);
      const result: ShutdownStepResult = { label, outcome, elapsedMs: took };
      labels.set(label, result);
      recorded.push(result);
      appendRow({
        phase: "step",
        launchShape: deps.launchShape,
        step: label,
        stepOutcome: outcome,
        elapsedMs: took,
        ...(errorName ? { errorName } : {}),
      });
      deps.stepTrace?.(`shutdown step: ${label} ${outcome} in ${took}ms${errorName ? ` (${errorName})` : ""}`);
      // A step that used up the ceiling engages it here rather than letting the next step start. A step
      // that merely exceeded its OWN budget does not: the remaining steps still get their turn inside
      // what the global ceiling has left, so one slow step cannot skip the rest of the teardown. A step that
      // SETTLED inside a clamped window never engages it either way - the budget still has room whenever a
      // step finished inside it, so only an abandoned step on a global-clamped window (or a clock that has
      // genuinely run out) ends the teardown here.
      if ((outcome === "timed-out" && windowWasGlobalCeiling) || remainingMs() <= 0) {
        engageCeiling(requestedReason);
      }
      return result;
    },

    async finish(reason: ShutdownCeilingReason): Promise<void> {
      if (ceilingEngaged || finished) return;
      finished = true;
      requestedReason = reason;
      if (timedOut.length > 0 || notStarted.length > 0 || inFlight !== null) {
        engageCeiling(reason);
        return;
      }
      appendRow({
        phase: "requested",
        launchShape: deps.launchShape,
        budgetMs: deps.budgetMs,
        stepBudgetMs: deps.stepBudgetMs,
        reason,
        completedSteps: [...completed],
      });
      // One event-loop turn, on the clean path only: it lets an already-queued write flush before the
      // exit and it is the single turn the total-wall-clock bound permits. A ceiling never takes this
      // turn, because a ceiling that yields is a ceiling the hung step can outrun.
      try {
        await sleep(0);
      } catch {
        // A failing clock cannot prevent the exit.
      }
      try {
        exitProcess(exitCode());
      } catch {
        // Same contract as the ceiling path: an injected exit that throws stays contained.
      }
    },
  };
}
