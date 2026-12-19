import { emitBoundedRunAudit, FUSION_NON_RETRYABLE_EXIT_CODE, type TaskStore } from "@fusion/core";
import {
  claimDatabaseEngineExecution,
  describeDatabaseEngineIdentity,
  formatDatabaseEngineClaimRefusalMessage,
  type DatabaseEngineClaimRole,
  type DatabaseEngineClaimRuntimeLoss,
  type DatabaseEngineClaimLossOutcome,
} from "@fusion/engine";

/*
FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
One guard for all three engine-owning launch surfaces (`fn dashboard`, `fn serve`, `fn daemon`), because
the three copies of "start the lanes" each had the same blind spot: they asked nothing about who already
owned the database. A single call site also keeps the waiver honest — the flag, the env var, and the
`engine:database-claim-waived` row are decided in one place, so a surface cannot start lanes while silently
skipping the row that makes the overlap visible.

Placement is deliberate: the caller runs this AFTER its store is open (the claim is a row in that store) and
BEFORE any lane is constructed, so a refused process writes no lane telemetry, claims no scheduler slot, and
exits `FUSION_NON_RETRYABLE_EXIT_CODE` — retrying the same command against a database another process owns
produces the same refusal, which is why it is not the retryable class.
*/

export const FUSION_ALLOW_MULTIPLE_ENGINES_ENV = "FUSION_ALLOW_MULTIPLE_ENGINES";

const CLAIM_LOST_LANES_STOPPED: Record<DatabaseEngineClaimLossOutcome, boolean> = {
  "lost-to-foreign-owner": true,
  "lapsed-reacquired": false,
  "lease-unaskable": false,
};

/** True only for the literal opt-in values; an empty or junk env value does not waive anything. */
export function allowMultipleEnginesFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[FUSION_ALLOW_MULTIPLE_ENGINES_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export interface GuardOutcome {
  /** True when engine lanes may start in this process. */
  readonly lanesAllowed: boolean;
  readonly disposition: GuardDisposition;
  /** Releases the claim at shutdown. Always safe to call, even when nothing was claimed. */
  release(): Promise<void>;
}

/*
FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
"not-required" is the disposition for a process that starts no engine lanes at all
(`fn dashboard --no-engine`): it contends for nothing, so it claims nothing and must never be refused.
That exemption used to be an `if` written at the call site, which left the one shape that keeps every
HTTP-only companion bootable with no test anywhere — a one-line regression there is an outage for a
topology running today. It is now a row of this table, asserted in engine-claim-guard.test.ts, and the
call site only answers the question {@link engineClaimRequired} asks.
*/
export type GuardDisposition =
  | "claimed"
  | "refused"
  | "waived"
  | "unavailable"
  | "not-required";

/*
Whether this launch has to hold the claim: only a process that starts engine lanes can contend for one, so
an engine-less companion is exempt by construction (decision D4). Named and exported so the exemption is a
tested rule rather than a condition each of the three call sites has to remember.
*/
export function engineClaimRequired(opts: { noEngine?: boolean } = {}): boolean {
  return opts.noEngine !== true;
}

/*
FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
A taken claim is a lease with a 90-second TTL, and the ONLY way to shorten it is the handle the guard
returns. So every path on which a process that holds the lease leaves — graceful shutdown, or a later fatal
boot failure such as a promised port vanishing between the probe and the bind — has to release before it
exits. Hand-writing that try/catch at five call sites is how one of them gets forgotten (which is precisely
the defect this closes), so the release is one named best-effort call: a failure is reported and tolerated,
because a lease the process could not hand back expires by itself, and lease bookkeeping must never be able
to abort a shutdown the operator asked for or to mask the fatal error that is already being reported.

FNXC:DatabaseEngineClaim 2026-11-24-15:13:
Which surface routes through here, so a reader asking "does this launch hand the lease back?" gets the answer
from the code and not from a guess: `fn dashboard` and `fn daemon` call this helper at every exit they take
after the claim (graceful shutdown, fatal boot failure, hard `process.exit`), and the daemon's ordering is
pinned by `daemon.test.ts` asserting the release lands BEFORE `engineManager.stopAll()` closes the store the
lease lives in. `fn serve` releases through the same `GuardOutcome.release()` handle at its four exits —
inline rather than through this wrapper, and `daemon.test.ts`'s ordering assertion is the only ordering pin.
*/
export async function releaseEngineClaimForExit(
  guard: GuardOutcome | null | undefined,
  deps: { note?: string; warn?: (message: string) => void } = {},
): Promise<void> {
  if (!guard) return;
  try {
    await guard.release();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deps.warn?.(`${deps.note ?? "database engine claim release failed"}: ${message}`);
  }
}

/**
 * The restart-respawn child may briefly find the lease still held by the process that is exiting in its
 * favour, so it retries for a short bounded window instead of refusing. Mirrors RUFU-513's bind ladder.
 * Every other launch — `fn daemon` under a process manager included — gets a zero window: a refusal there
 * is a real collision, not a predecessor still letting go, and waiting out a 90 s lease inside a
 * `Restart=always` loop is an outage, not a retry.
 */
export function engineClaimRetryWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  return env.FUSION_RESTART_RESPAWN_CHILD === "1" ? 10_000 : 0;
}

/**
 * Refuse to run engine lanes in a process that does not hold this database's single engine claim.
 *
 * `exit` is injectable so the decision table is testable without terminating the runner; production passes
 * a function that exits with the non-retryable code. `emit` is injectable for the same reason, and the real
 * implementation is the FN-9177 bounded seam: telemetry can never change or delay the refusal.
 */
export async function guardEngineDatabaseClaim(input: {
  store: TaskStore;
  role: DatabaseEngineClaimRole;
  /** False for an engine-less companion (`--no-engine`): no lanes run here, therefore nothing to claim. */
  claimRequired?: boolean;
  allowMultipleEnginesFlag?: boolean;
  env?: NodeJS.ProcessEnv;
  log: { error: (message: string) => void; warn?: (message: string) => void };
  exit?: (code: number) => never;
  emit?: typeof emitBoundedRunAudit;
  /** Surface-owned teardown for a proven foreign-owner loss; defaults to the non-retryable exit. */
  claimLostTeardown?: (report: DatabaseEngineClaimRuntimeLoss) => void | Promise<void>;
}): Promise<GuardOutcome> {
  const env = input.env ?? process.env;
  if (input.claimRequired === false) {
    return { lanesAllowed: true, disposition: "not-required", release: async () => {} };
  }
  const waivedByFlag = input.allowMultipleEnginesFlag === true;
  const waivedByEnv = allowMultipleEnginesFromEnv(env);
  const identity = describeDatabaseEngineIdentity({
    databaseUrl: env.DATABASE_URL ?? null,
    embeddedMarker: env.FUSION_PGDATA ?? null,
  });
  const emit = input.emit ?? emitBoundedRunAudit;
  const fail = input.exit ?? ((code: number): never => process.exit(code));
  /*
  FNXC:DatabaseEngineClaim 2026-12-19-08:09 (RUFU-1200):
  The runtime disposition mirrors the boot decision at a later moment. A proven foreign owner means
  two live lane sets are already writing one database, so the surface stops its lanes and exits 87.
  A lapsed lease that re-acquires under the same advisory transaction lock is proven held again and
  keeps running. An unaskable backend is unknown, not a competitor: it keeps running too, deliberately
  accepting the counter-case that a database blip must not become an outage without proof of a second
  owner. A release inside that teardown is an owner-scoped no-op when the row is already foreign.
  */
  const claimLostTeardown = input.claimLostTeardown ?? ((report: DatabaseEngineClaimRuntimeLoss) => {
    if (CLAIM_LOST_LANES_STOPPED[report.outcome]) fail(FUSION_NON_RETRYABLE_EXIT_CODE);
  });

  const outcome = await claimDatabaseEngineExecution({
    store: input.store,
    identity: identity.identity,
    role: input.role,
    allowMultipleEngines: waivedByFlag || waivedByEnv,
    retryWindowMs: engineClaimRetryWindowMs(env),
    log: (message) => input.log.warn?.(message),
    logError: (message) => input.log.error(message),
    onRuntimeLoss: (report) => {
      try {
        const pending = emit(input.store, {
          agentId: "database-engine-claim",
          runId: `database-engine-claim:${input.role}:${process.pid}`,
          domain: "database",
          mutationType: "engine:database-claim-lost",
          target: input.role,
          metadata: {
            symbol: report.symbol,
            role: input.role,
            outcome: report.outcome,
            consecutiveUnrenewedRenewals: report.consecutiveUnrenewed,
            holderOwnerTaskId: report.holderOwnerTaskId,
            leaseMs: report.leaseMs,
            renewMs: report.renewMs,
            lanesStopped: CLAIM_LOST_LANES_STOPPED[report.outcome],
          },
        }, { log: { warn: (message: string) => input.log.warn?.(message) } });
        void Promise.resolve(pending).catch(() => undefined);
      } catch {
        // A hostile audit sink cannot suppress the measured lane disposition.
      }
      return claimLostTeardown(report);
    },
  });

  if (outcome.disposition === "refused") {
    input.log.error(formatDatabaseEngineClaimRefusalMessage({
      identityLabel: identity.label,
      holder: outcome.holder,
    }));
    void emit(input.store, {
      agentId: `${input.role}-boot`,
      runId: `${input.role}-database-claim-${process.pid}`,
      domain: "database",
      mutationType: "engine:database-claim-refused",
      target: input.role,
      metadata: {
        symbol: outcome.symbol,
        role: input.role,
        holderOwnerTaskId: outcome.holder?.ownerTaskId ?? null,
        outcome: "refused",
      },
    }, { log: { warn: (message: string) => input.log.warn?.(message) } });
    fail(FUSION_NON_RETRYABLE_EXIT_CODE);
  }

  if (outcome.disposition === "waived") {
    void emit(input.store, {
      agentId: `${input.role}-boot`,
      runId: `${input.role}-database-claim-${process.pid}`,
      domain: "database",
      mutationType: "engine:database-claim-waived",
      target: input.role,
      metadata: {
        symbol: outcome.symbol,
        role: input.role,
        source: waivedByFlag ? "flag" : "env",
        outcome: "waived",
      },
    }, { log: { warn: (message: string) => input.log.warn?.(message) } });
  }

  return {
    lanesAllowed: outcome.disposition !== "refused",
    disposition: outcome.disposition,
    release: outcome.release,
  };
}
