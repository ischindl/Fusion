/**
 * The durable record of a vitest kill that went out while process attribution was NOT in force.
 *
 * FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
 * RUFU-760 made the vitest probe attribute every candidate by its working directory and kept the
 * fail-open direction on purpose: an unreadable cwd is not evidence of foreign ownership, so the
 * candidate stays killable — the alternative would disable the kill path on every host without a
 * proc table. Where the proc table cannot be read AT ALL (macOS, a restricted container, Windows'
 * early return) that fail-open direction means the set a SIGKILL covered is the whole machine again,
 * exactly the pre-attribution shape.
 *
 * The operator sees that state on the surface they are looking at (RUFU-1136's notice). This module
 * is the second half: the question "how often did we kill machine-wide?" has to be answerable after
 * the fact, and no surface shows a history. It is written from the inventory the kill itself used,
 * so the row and the signal can never disagree about which scan they describe.
 *
 * Contract of this module, deliberately small:
 * - an `attributed` kill writes NOTHING — the row exists only to mark an absent guarantee;
 * - a pass that signalled NOTHING writes NOTHING and claims no window — a degraded scan over an empty
 *   process table is not a kill, and spending a window on it would mute the row for the real kill that
 *   follows (the N1 finding this rule closes);
 * - metadata is ids/counts/fixed enums only. No pids, no cwds, no paths, no error text: the cwd of a
 *   spared process is another project's directory, and the audit store is readable by anything with
 *   query access to it;
 * - emission goes through the FN-9177 bounded CORE seam, never the engine's, because this row has
 *   dashboard and CLI callers and `@fusion/core` cannot import `@fusion/engine`;
 * - the bound is per process. The TUI and the dashboard each hold their own window, exactly as
 *   RUFU-462's per-pid heap-ceiling writer does, because each is a separate observer of the same
 *   host capability.
 */
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";
import type { VitestAttributionState } from "./vitest-processes.js";

/** The mutation type this module is the only writer of. Declared in core's closed run-audit union. */
export const VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE = "process:vitest-attribution-unavailable";

/**
 * One row per `(source, state)` per window. 15 minutes matches the other operator-facing stall and
 * ceiling records (`WIP_ADMISSION_STALL_REFRESH_FLOOR_MS`) rather than inventing a fifth number, and
 * it is a cadence bound, not a gate: nothing here suppresses the operator-visible notice, which is
 * rendered from the payload on every refresh regardless of this window.
 */
export const VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS = 15 * 60_000;

/**
 * The counts describe a pass that ACTUALLY SIGNALED something: both call sites run the probe on every
 * press and on every memory-pressure sample, so `killedCount === 0` is the ordinary shape of an idle
 * host, not a fact about attribution. That is why `recordVitestKillAttribution` drops it (see the
 * `no-impact` arm) rather than recording the attempt.
 *
 * Which surface performed the kill. `tui-auto-kill` is its own value rather than a flag on
 * `tui-kill` because the memory-pressure guard fires with NO operator at the keyboard, so a row
 * naming it answers a different question ("the board killed these on its own, how often?") than a
 * row naming a pressed button.
 */
export type VitestKillAuditSource = "dashboard-kill" | "tui-kill" | "tui-auto-kill";

/** What a caller states about the kill it just performed. Counts, never identifiers. */
export interface VitestAttributionAuditRecord {
  /** Which surface performed the kill. */
  source: VitestKillAuditSource;
  /** The attribution state of the exact set that was signalled. */
  state: VitestAttributionState;
  /** Processes actually signalled. */
  killedCount: number;
  /** Processes the inventory considered killable, i.e. the blast radius the set covered. */
  candidateCount: number;
  /** Candidates whose cwd could not be read and which therefore stayed killable by design. */
  unattributedCount: number;
}

/**
 * Why an emit was or was not attempted — returned for tests and callers, never persisted.
 *
 * FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
 * `attempted` deliberately does NOT claim a row landed. A best-effort sink may be absent, throwing,
 * or hanging, and a name that asserted "emitted" in those cases would make the telemetry layer lie
 * about its own health — the failure direction this seam exists to prevent. Whether a row survived
 * is a question for the audit store, not for a fire-and-forget caller.
 *
 * `no-impact` is the pass that degraded-scanned an empty process table: nothing was signalled, so
 * there is no kill to record and — the point of the branch — no window to consume.
 */
export type VitestAttributionAuditOutcome =
  | "attempted"
  | "attribution-in-force"
  | "no-impact"
  | "window-deduplicated";

const AUDIT_AGENT_ID = "vitest-attribution";
const AUDIT_TARGET = "vitest-kill";

/*
Window register. Keyed by `(source, state)` — a kill that degraded in a NEW way is a new fact and
earns its row immediately, while the same degradation repeating stays one row per window. Values are
window bucket numbers, not timestamps: the bucket is what the `runId` carries, so the row's own
identity and the dedupe decision are computed from the same arithmetic and cannot disagree.
*/
const lastEmittedBucketByKey = new Map<string, number>();
/** Bounds the register itself; the key space is 3 sources x 3 degraded states, so this is headroom, not policy. */
const LAST_BUCKETS_MAX = 64;

/** Exposed for tests: forgets every open window so cases cannot leak a bound into each other. */
export function resetVitestAttributionAuditWindows(): void {
  lastEmittedBucketByKey.clear();
}

function windowBucket(nowMs: number): number {
  return Math.floor(nowMs / VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS);
}

/**
 * Records one degraded-attribution kill, bounded per `(source, state)` per refresh floor.
 *
 * Two passes write nothing and consume no window: an `attributed` kill (the guarantee held) and a
 * degraded pass that signalled no process (no impact to record). The second is what keeps the first
 * honest — see the `no-impact` arm below.
 *
 * Fire-and-forget by design: the returned promise resolves with why nothing was written and NEVER
 * rejects, so a caller may `await` it or ignore it, and a hostile sink cannot turn a completed kill
 * into a failed request.
 */
export function recordVitestKillAttribution(
  host: RunAuditSinkHost,
  record: VitestAttributionAuditRecord,
): Promise<{ outcome: VitestAttributionAuditOutcome }> {
  // The only state that claims the isolation guarantee held. Recording it would make an absence
  // indistinguishable from a guarantee, which is the ambiguity this row exists to remove.
  if (record.state === "attributed") {
    return Promise.resolve({ outcome: "attribution-in-force" });
  }

  /*
  FNXC:VitestKillScopeAttribution 2026-12-05-01:29 (RUFU-1136):
  Code review N1 (blocking): the row answers "how often did we kill machine-wide?", and a scan that
  signalled no process killed nothing. The drop matters more for the WINDOW than for the row: both call
  sites scan on every press and on every memory-pressure sample, and the memory-pressure guard fires on
  memory pressure rather than on vitest count, so an empty degraded scan is routine precisely on hosts
  with no proc table. Claiming the per-`(source, state)` bucket for that empty pass returned
  `window-deduplicated` for the real machine-wide SIGKILL that followed within 15 minutes — the
  systematic undercount landing on exactly the population whose blast radius is the whole machine.

  The guard therefore asks whether any SIGKILL went out, and an empty pass consumes nothing. It sits in
  THIS module rather than at the two call sites so both surfaces share one rule and neither can forget
  it; `!(killedCount > 0)` also covers a NaN count rather than treating it as an impact.
  */
  if (!(record.killedCount > 0)) {
    return Promise.resolve({ outcome: "no-impact" });
  }

  const nowMs = Date.now();
  const bucket = windowBucket(nowMs);
  const key = `${record.source}:${record.state}`;
  if (lastEmittedBucketByKey.get(key) === bucket) {
    return Promise.resolve({ outcome: "window-deduplicated" });
  }

  // Claim the window BEFORE the emit: a sink that hangs or throws must not make the next kill of
  // the same window announce itself again. A dropped row costs one missing row per window; an
  // unbounded retry costs one row per kill, which is the flood this bound exists to prevent.
  if (lastEmittedBucketByKey.size >= LAST_BUCKETS_MAX) lastEmittedBucketByKey.clear();
  lastEmittedBucketByKey.set(key, bucket);

  return emitBoundedRunAudit(
    host,
    {
      agentId: AUDIT_AGENT_ID,
      runId: `${VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE}:${record.source}:${bucket}`,
      domain: "database",
      mutationType: VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE,
      target: AUDIT_TARGET,
      metadata: {
        source: record.source,
        state: record.state,
        killedCount: record.killedCount,
        candidateCount: record.candidateCount,
        unattributedCount: record.unattributedCount,
      },
    },
    { timeoutMs: 2_000 },
  ).then(
    // Both settlements report `attempted`: a rejection here is the sink's health, never the
    // caller's outcome, and must not surface as a rejection the kill path could propagate.
    () => ({ outcome: "attempted" as const }),
    () => ({ outcome: "attempted" as const }),
  );
}
