/*
FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
Whether a `pgDescribe` suite may skip is a LANE property, not a server property.

One boolean used to answer both questions. `pgDescribe` chose `describe.skip` from
`PG_AVAILABLE === false` alone, which is right for an ordinary unit or full-suite run — a machine with
no authenticable PostgreSQL must not turn a broad suite red over a server it was never given — and
wrong for `test:pg-gate`, the sole merge-blocking carrier of the transactional-handoff and
task-lifecycle invariants: there the same false printed `Test Files 3 skipped (3) / Tests 13 skipped
(13)` and exited 0, so the gate reported green over invariants it had never executed. A skip is free
only where the same coverage exists in another lane; these canaries exist in no other.

The decision matrix, in precedence order. `usable` is the probe's verdict, `marker` is
`FUSION_PG_GATE_REQUIRE_EXECUTION=1` (written only by `scripts/assert-pg-gate-executed.mjs`), and
`opt-out` is `FUSION_PG_TEST_SKIP=1`:

| probe / url state          | marker | opt-out | disposition | why                                                                       |
| -------------------------- | ------ | ------- | ----------- | ------------------------------------------------------------------------- |
| usable                     | any    | no      | `run`       | this process can connect; nothing else is consulted                        |
| any                        | any    | yes     | `skip`      | the opt-out refuses to touch databases at all, so no body may run DDL      |
| url unset                  | no     | no      | `skip`      | the pre-probe gate that has always disabled the lane                       |
| url unset                  | yes    | no      | `refuse`    | a carrier lane with no target executed nothing: name it, do not green it   |
| probe refused (auth)       | no     | no      | `skip`      | unit / full-suite contract, unchanged since RUFU-517                       |
| probe refused (auth)       | yes    | no      | `refuse`    | `Tests 13 skipped (13)` at exit 0 is the artifact this card removes        |
| probe unreachable          | no     | no      | `skip`      | same as above                                                             |
| probe unreachable          | yes    | no      | `refuse`    | same as above                                                             |

`refuse` means "do not skip": the suites are registered normally and fail on their own first real
connection, so the lane is red at source with no fabricated test and no DDL attempted against a server
this process cannot authenticate to. The opt-out keeps `skip` on purpose — running DDL anyway would
disobey the flag — and stays countable because the wrapper turns the resulting all-skipped report into
a refusal naming the flag.

`available` deliberately keeps the old exported meaning: "this process can connect". The rule is never
widened into that flag, because `vitest-teardown.ts`'s golden-template preflight, `__pgTestDdlAdmission`
and a dozen `PG_AVAILABLE ? describe : describe.skip` call sites read it, and truthiness for an
unusable target would have them provision against a server this process cannot reach.

Pure and synchronous with the probe passed IN, for the same reason `pg-startup-probe.ts` was split out
in RUFU-517: the harness evaluates this at MODULE LOAD, where `describe` is synchronous and nothing can
inject a server. A rule that no test can pin is how the TCP-only probe shipped an un-caught defect.
*/

import type { PgProbeTarget } from "./pg-startup-probe.js";

/** The marker `scripts/assert-pg-gate-executed.mjs` sets: this lane is the sole blocking carrier. */
export const PG_GATE_REQUIRE_EXECUTION_ENV = "FUSION_PG_GATE_REQUIRE_EXECUTION";
/** The documented opt-out. Honored by the harness, refused by the blocking lane's wrapper. */
export const PG_TEST_SKIP_ENV = "FUSION_PG_TEST_SKIP";

export type PgLaneDisposition = "run" | "skip" | "refuse";

/** Closed reason set. Every value names the input that decided it, so a lane log says which one. */
export type PgLaneReasonCode =
  /** The handshake proved this process can connect. */
  | "usable"
  /** `FUSION_PG_TEST_SKIP=1`: a deliberate refusal to touch databases, the only skip in a carrier lane. */
  | "explicit-skip"
  /** `FUSION_PG_TEST_URL_BASE` was set to an empty value, which has always disabled the lane. */
  | "url-unset"
  /** The server answered the startup handshake with proof it will not accept this identity. */
  | "probe-refused"
  /** The handshake could not be completed at all (no TCP, timeout, malformed target). */
  | "probe-unreachable";

export interface PgLaneDecision {
  /** "this process can connect" — the unchanged meaning of the harness's exported `PG_AVAILABLE`. */
  available: boolean;
  disposition: PgLaneDisposition;
  reasonCode: PgLaneReasonCode;
  /** Whether this lane declared itself the sole blocking carrier. */
  requireExecution: boolean;
  /** The probed target, echoed for the refusal sentence; absent when nothing was parsed. */
  target?: PgProbeTarget;
}

/** What the probe can report. The harness owns calling it; this module never does. */
export interface PgLaneProbeResult {
  usable: boolean;
  refused: boolean;
}

/** The value to hand as `probe` when the lane short-circuited before touching the network. */
export const PG_LANE_NOT_PROBED: PgLaneProbeResult = { usable: false, refused: false };

/**
 * Only the literal `"1"` sets either marker. An empty string is what a shell `${VAR:-}` expansion
 * leaves in the child environment, and treating that as a marker would have turned every ordinary run
 * into a refusing carrier lane.
 */
export function readPgLaneEnv(env: NodeJS.ProcessEnv = process.env): {
  requireExecution: boolean;
  skipRequested: boolean;
} {
  return {
    requireExecution: env[PG_GATE_REQUIRE_EXECUTION_ENV] === "1",
    skipRequested: env[PG_TEST_SKIP_ENV] === "1",
  };
}

/** Decide whether a `pgDescribe` suite runs, refuses, or skips. See the matrix in the module header. */
export function resolvePgLaneDisposition({
  env = process.env,
  urlBase,
  probe,
  target,
}: {
  env?: NodeJS.ProcessEnv;
  urlBase: string;
  probe: PgLaneProbeResult;
  target?: PgProbeTarget;
}): PgLaneDecision {
  const { requireExecution, skipRequested } = readPgLaneEnv(env);
  const base = { requireExecution, target };

  // The opt-out is first: it is a refusal to touch databases, so no disposition may override it into
  // running a body that issues DDL. It stays countable one layer up, in the wrapper.
  if (skipRequested) return { ...base, available: false, disposition: "skip", reasonCode: "explicit-skip" };
  if (probe.usable) return { ...base, available: true, disposition: "run", reasonCode: "usable" };
  if (!urlBase) return { ...base, available: false, disposition: requireExecution ? "refuse" : "skip", reasonCode: "url-unset" };

  const reasonCode: PgLaneReasonCode = probe.refused ? "probe-refused" : "probe-unreachable";
  return { ...base, available: false, disposition: requireExecution ? "refuse" : "skip", reasonCode };
}

/** Why the target could not be used, in the words the measured refusal actually supports. */
function describeTarget(target: PgProbeTarget | undefined, reasonCode: PgLaneReasonCode): string {
  if (!target) return "the PostgreSQL test target could not be resolved";
  const at = `PostgreSQL at ${target.host}:${target.port} for role "${target.user}"`;
  if (reasonCode === "probe-refused") {
    return target.hasPassword
      ? `${at} refused the startup handshake`
      : `${at} refused the startup handshake and the target URL carries no password`;
  }
  if (reasonCode === "url-unset") return `FUSION_PG_TEST_URL_BASE is unset, so ${at} was never reachable`;
  return `${at} never completed a startup handshake`;
}

/** The sentence for a refused carrier lane: what happened, why skipping was not an option, what to run. */
export function formatPgLaneRefusal(decision: PgLaneDecision): string {
  return (
    `[pg-test-harness] PG_GATE_LANE_REFUSED reason=${decision.reasonCode}: ` +
    `${describeTarget(decision.target, decision.reasonCode)}, and this lane was told it may not skip ` +
    `(${PG_GATE_REQUIRE_EXECUTION_ENV}=1), so its suites run and fail at their first real connection ` +
    "instead of reporting a green gate that executed nothing. Run `pnpm pg:test:up`, or point " +
    "FUSION_PG_TEST_URL_BASE at a server this process can authenticate to (see docs/testing.md)."
  );
}

/**
 * The notice for the one skip a carrier lane is still allowed to take: the explicit opt-out. Printed so
 * the reason the wrapper is about to fail the lane is visible on the card that carries it, and never
 * worded as a refusal the harness itself did not make.
 */
export function formatPgLaneSkipNotice(decision: PgLaneDecision): string {
  return (
    `[pg-test-harness] PG_GATE_LANE_SKIP_REQUESTED_IN_BLOCKING_LANE reason=${decision.reasonCode}: ` +
    `${PG_TEST_SKIP_ENV}=1 was set inside a lane marked ${PG_GATE_REQUIRE_EXECUTION_ENV}=1, so no test ` +
    "body runs. The opt-out is honored here and refused by the lane wrapper, which will exit non-zero " +
    "over the resulting all-skipped report."
  );
}
