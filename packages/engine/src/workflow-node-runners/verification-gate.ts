import type { Settings, Task, TaskStore, WorkflowIrNode } from "@fusion/core";
import { runExecutorDeterministicVerification } from "../executor/deterministic-verification.js";
import { truncateWithEllipsis } from "../execution/verification-utils.js";
import type { EngineRunContext } from "../util/run-audit.js";
import { laneLegRefusalSentence } from "../worktree/lane-leg-refusal.js";
import { verificationLegRefusalSentence } from "../verification/verification-leg-refusal.js";

export type DeterministicVerificationGateDeps = {
  store: TaskStore;
  getRunContextFor?: (taskId: string) => EngineRunContext | undefined;
  runVerification?: typeof runExecutorDeterministicVerification;
};

export type DeterministicVerificationGateResult = {
  outcome: "success" | "failure";
  value: "passed" | "failed" | "not-configured" | "verification-infrastructure-failure";
  contextPatch: Record<string, unknown>;
};

/**
 * FNXC:ReviewGatedVerification 2026-08-25-08:15:
 * Review-gated Verification is a measurement, never an agent claim: the verdict comes only from
 * command exit codes.
 *
 * It DELEGATES to `runExecutorDeterministicVerification`, the same primitive the in-progress
 * executor gate (FN-3345, run-implementation.ts) has always used. The previous revision re-derived
 * the command list and re-ran the loop itself — a second implementation of one rule, which is how
 * the two drifted: this copy treated "no command configured" as a hard failure while the executor
 * path treats it as not-applicable. Reusing the primitive means the timeout handling, per-command
 * logging, and settings precedence can only be fixed in one place.
 *
 * FNXC:WorkflowStepNotRun 2026-08-28-14:13:
 * FN-226 closes the false-green gap for an unconfigured gate. The success edge still advances the
 * graph, while the context patch records `not-configured`; graph recorders persist it as `skipped`
 * plus `notRunReason`. Pre-merge approval admits only non-code, non-plan not-run gates, preserving
 * the non-blocking default without presenting missing verification as a pass.
 */
export async function runDeterministicVerificationGate(
  deps: DeterministicVerificationGateDeps,
  _node: WorkflowIrNode,
  task: Task,
  settings: Settings,
  worktreePath: string,
): Promise<DeterministicVerificationGateResult> {
  if (!settings.testCommand?.trim() && !settings.buildCommand?.trim()) {
    return {
      outcome: "success",
      value: "not-configured",
      contextPatch: {
        notRunReason: "not-configured",
        output: "No test or build command is configured for this project — NOTHING WAS VERIFIED.",
      },
    };
  }

  const runVerification = deps.runVerification ?? runExecutorDeterministicVerification;
  const result = await runVerification(
    { store: deps.store, getRunContextFor: deps.getRunContextFor ?? (() => undefined) },
    task,
    worktreePath,
    settings,
  );

  if (result.allPassed) {
    return { outcome: "success", value: "passed", contextPatch: { output: "Verification passed." } };
  }

  /*
   * FNXC:LaneLegGate 2026-11-11-23:05 (RUFU-425, W2):
   * A lane-leg refusal must be branched BEFORE the failed-command arithmetic below, or it collapses
   * into `failed` and remediation is handed a red test that never ran. It joins the infrastructure
   * class for the same reason a timeout does: the measurement is absent, so there is nothing to fix
   * and no evidence to merge on. The card's History line and audit row are already written by the
   * shared primitive, so this branch adds no second sentence.
   */
  if (result.laneLegRefusal) {
    return {
      outcome: "failure",
      value: "verification-infrastructure-failure",
      contextPatch: {
        output: laneLegRefusalSentence(result.laneLegRefusal, "deterministic-verification"),
        verificationFailure: { commandLabel: "lane-legs", reason: "lane-legs-not-materialized" },
      },
    };
  }

  /*
  FNXC:VerificationLeg 2026-12-18-19:44 (RUFU-1048):
  A refused verification leg joins the same infrastructure class as the lane-leg refusal above: the
  measurement is absent (another live leg of the card holds the claim, or the record is unreadable),
  so there is nothing to fix and no evidence to merge on. Branching here — BEFORE the failed-command
  arithmetic — is what keeps the refusal from collapsing into a red test that remediation would
  "fix". The shared seam already wrote the card's History line and the audit row.
  */
  if (result.verificationLegRefusal) {
    return {
      outcome: "failure",
      value: "verification-infrastructure-failure",
      contextPatch: {
        output: verificationLegRefusalSentence(result.verificationLegRefusal),
        verificationFailure: { commandLabel: "verification-leg", reason: "verification-leg-refused" },
      },
    };
  }

  const failed = result.failedCommand === "testCommand" ? result.testResult : result.buildResult;
  const label = result.failedCommand ?? "verification";
  /*
   * An infrastructure fault (timeout, abort, spawn failure) is NOT a failing test: it is the
   * absence of a measurement, and it routes separately so remediation is not asked to "fix" a
   * verification that never produced a verdict.
   */
  const infrastructureReason = failed?.timedOut
    ? "timed-out"
    : failed?.aborted
      ? "aborted"
      : failed?.executionError
        ? "execution-error"
        : undefined;
  const output = truncateWithEllipsis([failed?.stdout, failed?.stderr].filter(Boolean).join("\n"), 20_000);

  return {
    outcome: "failure",
    value: infrastructureReason ? "verification-infrastructure-failure" : "failed",
    contextPatch: {
      output: `${label}: ${infrastructureReason ?? `non-zero-exit${failed?.exitCode !== undefined ? ` (${failed.exitCode})` : ""}`}${output ? `\n${output}` : ""}`,
      verificationFailure: { commandLabel: label, ...(infrastructureReason ? { reason: infrastructureReason } : {}) },
    },
  };
}
