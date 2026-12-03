/**
 * FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
 * One refusal sentence, shared by every surface that can ACCEPT an isolation mode, so the wording cannot
 * drift between copies.
 *
 * The defect this module removes is silence, not the gate decision. `central.projects.isolation_mode`
 * accepts `"child-process"` on every surface, but only `ProjectManager.addRuntime()` ever builds a
 * `ChildProcessRuntime`, and it runs exclusively under `HybridExecutor` — which
 * `hybrid-executor-gate.ts` refuses on a local-only single-node install with
 * `{ enabled: false, reason: "single-node-local-only" }`. On that host the path that actually serves
 * projects is `ProjectEngineManager`, which carries `isolationMode` into `buildRuntimeConfig` and never
 * consults it. Measured in production: switching a project to `child-process` and restarting produced no
 * worker process, no log line, and no error, so the setting read as "it worked". The CLI was strictly
 * worse — it validated `--isolation`, dropped the value before registration, and printed the default back.
 *
 * The invariant encoded here: **a mode this process cannot honor is reported, never dropped.** The gate's
 * decision stays untouched (duplicating `InProcessRuntime` per project and adding ~7 s of cold start is a
 * real cost); what was wrong is that four surfaces accepted the value without saying so.
 *
 * This module is deliberately PURE: no store, logger, manager, or `process.env` read. The engine manager,
 * the dashboard route, and the CLI each import the same builder, and each decides on its own authority
 * whether the host can honor the mode. A pure module is also what lets the CLI state only what it can
 * observe — it must never invent a verdict about a dashboard that re-derives the gate from its own
 * environment at start.
 *
 * FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595) — placement: this file lives in `@fusion/core`, beside the
 * `central.projects` field it describes, and not behind the `@fusion/engine` barrel. Every accepting surface
 * quotes these symbols — including `fn project add`, a short-lived process that must not load the whole engine
 * graph to print one warning line — and core is a package each of them already imports. The verdict itself
 * stays in the engine, because only the engine's gate knows whether the executor will run.
 */

/** The stored mode that needs a runtime a non-HybridExecutor process cannot build. */
export const CHILD_PROCESS_ISOLATION_MODE = "child-process";

/** The mode every host honors, and the effective mode of every refusal this module describes. */
export const IN_PROCESS_ISOLATION_MODE = "in-process";

/**
 * Fixed reason code for the refusal. A constant, not prose: the run-audit row, the HTTP refusal body,
 * and the CLI note all carry this one token so one query answers "which projects asked for a mode this
 * host cannot run".
 */
export const ISOLATION_REFUSAL_REASON = "host-cannot-honor-child-process";

/** The single remedy the refusal names, quoted exactly as the gate's own comment states it. */
export const HYBRID_EXECUTOR_ENV_REMEDY = "FUSION_HYBRID_EXECUTOR=1";

/**
 * The variable alone, for sentences that must talk about the setting being UNSET — where quoting the whole
 * assignment (`FUSION_HYBRID_EXECUTOR=1 unset`) would read as a contradiction.
 */
export const HYBRID_EXECUTOR_ENV_VAR = "FUSION_HYBRID_EXECUTOR";

/**
 * True when the mode can only be honored by a runtime this process may not build — the one question every
 * accepting surface has to ask before storing or reporting a mode.
 *
 * Unknown, `null`, `undefined`, and absent are NOT refusals: they are coerced to `in-process` by the
 * manager (`buildRuntimeConfig`) and by the route's enum check, and noise about a value nobody asked for
 * would put a log line and an audit row on all 24 production projects that legitimately run in-process.
 */
export function needsHonorBoundIsolationRuntime(mode: unknown): boolean {
  return mode === CHILD_PROCESS_ISOLATION_MODE;
}

/**
 * Build the one sentence that names both truths: the mode was NOT applied, and the project runs
 * `in-process` here. It names the project, the requested mode, the effective mode, and the remedy.
 *
 * @param projectLabel    How the operator identifies the project (name when known, id otherwise).
 * @param requestedMode   The mode that was asked for, echoed verbatim so the refusal is about THEIR value.
 * @param notPersisted    Append that the stored value was left untouched. A PATCH refusal and a POST
 *                        refusal differ on exactly this axis, and the difference is operator-actionable:
 *                        a persisted-but-unhonored mode means a later restart might apply it, which is the
 *                        false promise this card removes.
 */
export function buildIsolationRefusalMessage(input: {
  projectLabel: string;
  requestedMode: string;
  notPersisted?: boolean;
}): string {
  const label = input.projectLabel.trim() || "this project";
  const base =
    `Isolation mode "${input.requestedMode}" was not applied for project "${label}": ` +
    `this host cannot run a child-process runtime, so the project runs "${IN_PROCESS_ISOLATION_MODE}" instead. ` +
    `Only a HybridExecutor-capable host can honor it (register a remote node, or set ${HYBRID_EXECUTOR_ENV_REMEDY}).`;
  return input.notPersisted
    ? `${base} The requested mode was not persisted.`
    : base;
}

/**
 * The non-verdict sibling of {@link buildIsolationRefusalMessage}, for a surface that can only observe.
 *
 * A CLI registration writes a row and exits; the process that will actually run the project re-derives the
 * HybridExecutor gate from ITS environment at start (the daemon's unit file can carry
 * `FUSION_HYBRID_EXECUTOR=1` that the invoking shell does not). So the CLI must state the requirement and the
 * inputs it measured, and must not claim a verdict it cannot see — the same discipline that keeps run-audit
 * rows from asserting what they did not measure. The verdict itself is emitted at start by the engine manager,
 * which is why this sentence points at it instead of pre-empting it.
 *
 * @param remoteNodeCount Registered remote nodes this process could read, or `null` when the registry was
 *                        unreadable — `null` must never collapse into `0`, which would report "no remote
 *                        nodes" as an observation when the real observation was "unreadable".
 * @param envOverride     The raw `FUSION_HYBRID_EXECUTOR` value this process sees, echoed rather than
 *                        reduced to a boolean: an explicit `0` is the operator forcing the executor off, and
 *                        saying "unset" about a value that IS set would be a false statement about their shell.
 */
export function buildIsolationModeRequirementNotice(input: {
  projectLabel: string;
  requestedMode: string;
  remoteNodeCount: number | null;
  envOverride: string | undefined;
}): string {
  const label = input.projectLabel.trim() || "this project";
  const envState =
    input.envOverride === "0"
      ? `${HYBRID_EXECUTOR_ENV_VAR}=0 forces it off`
      : `${HYBRID_EXECUTOR_ENV_VAR} unset`;
  const observed =
    input.remoteNodeCount === null
      ? "no readable node registry"
      : `${input.remoteNodeCount} registered remote node${input.remoteNodeCount === 1 ? "" : "s"} and ${envState}`;
  return (
    `Isolation mode "${input.requestedMode}" was stored for project "${label}". ` +
    `Only a HybridExecutor-capable host runs it, and this process saw ${observed}. ` +
    `Without one, the engine logs the refusal and records a ${ISOLATION_REFUSAL_REASON} row at every start `
    + `of this project instead of starting a child-process worker.`
  );
}

/**
 * True when the only two inputs an invoking process can see both say no child-process runtime will run.
 *
 * This is a MIRROR of the gate's rule, not the gate: `hybrid-executor-gate.ts` remains the one authority that
 * decides whether `HybridExecutor` starts, and it is off-limits to this card. The mirror lives here, beside the
 * sentence that quotes its inputs, so that if the gate's rule ever changes, the two disagree in one file that
 * a reader can see, instead of a CLI note drifting silently in another package. It is exported so the CLI makes
 * the same statement the shared sentence does rather than inventing its own condition.
 */
export function isolationModeLooksUnhonoredLocally(input: {
  remoteNodeCount: number | null;
  envOverride: string | undefined;
}): boolean {
  if (input.envOverride === "1") return false;
  if (input.envOverride === "0") return true;
  return input.remoteNodeCount === null || input.remoteNodeCount === 0;
}
