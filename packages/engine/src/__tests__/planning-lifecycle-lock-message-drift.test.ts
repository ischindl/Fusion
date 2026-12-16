/*
FNXC:PlanningLifecycleLockMessageDrift 2026-12-11-20:06 (RUFU-014):
The invariant this file pins: EVERY phase literal the planning-lifecycle-lock producer
(packages/core/src/postgres/advisory-locks.ts) can emit is classified by the engine
consumer (packages/engine/src/planning-handoff-recovery.ts) — not just the
`session setup timed out` case that motivated the fix. Messages are built through the
producer's OWN exported builders, so the test fails if the producer's vocabulary and
the consumer's patterns diverge in either direction. The producer no longer writes
`cleanup timed out`/`cleanup failed`, but those legacy phrases stay in the vocabulary
because persisted task/fence error text from pre-RUFU-600 builds still carries them.
*/
import { describe, expect, it } from "vitest";
import {
  PLANNING_LIFECYCLE_LOCK_MILLISECOND_PHRASES,
  PLANNING_LIFECYCLE_LOCK_REFUSAL_PHRASES,
  PLANNING_LIFECYCLE_LOCK_TAILED_REFUSAL_PHRASE,
  PLANNING_LIFECYCLE_LOCK_TIMEOUT_PHASE_PHRASES,
  PlanningLifecycleLockTransportError,
  planningLifecycleLockMillisecondMessage,
  planningLifecycleLockRefusalMessage,
  planningLifecycleLockTimeoutMessage,
} from "@fusion/core";
import {
  classifyWorkflowPrincipalFenceFailure,
  isPlanningLifecycleLockTransportFailure,
} from "../planning-handoff-recovery.js";

/** Every refusal message the producer can write, built through the producer's own builders. */
function producerRefusalMessages(): string[] {
  return [
    ...PLANNING_LIFECYCLE_LOCK_TIMEOUT_PHASE_PHRASES.map((phrase) => planningLifecycleLockTimeoutMessage(phrase, 5000)),
    ...PLANNING_LIFECYCLE_LOCK_MILLISECOND_PHRASES.map((phrase) => planningLifecycleLockMillisecondMessage(phrase, 1200)),
    ...PLANNING_LIFECYCLE_LOCK_REFUSAL_PHRASES.map((phrase) => planningLifecycleLockRefusalMessage(phrase)),
    `${planningLifecycleLockRefusalMessage(PLANNING_LIFECYCLE_LOCK_TAILED_REFUSAL_PHRASE)}connection reset`,
  ];
}

describe("planning-lifecycle-lock message drift invariant (RUFU-014)", () => {
  it("classifies every refusal message the producer can emit (anchored whole-message form)", () => {
    for (const message of producerRefusalMessages()) {
      expect(isPlanningLifecycleLockTransportFailure(null, message), message).toBe(true);
    }
  });

  it("classifies every refusal the producer can emit inside a fence-carried detail (contained form)", () => {
    for (const message of producerRefusalMessages()) {
      const fence = classifyWorkflowPrincipalFenceFailure(null, `workflow-principal-fence-unavailable:triage (${message})`);
      expect(fence?.requirement, message).toBe("lock-transport");
    }
  });

  it("classifies the motivating session-setup refusal carried as a typed transport error", () => {
    const error = new PlanningLifecycleLockTransportError(
      planningLifecycleLockTimeoutMessage("session setup", 5000),
      { phase: "session setup" },
    );
    expect(isPlanningLifecycleLockTransportFailure(error, error.message)).toBe(true);
    // And as flattened text, the shape graph boundaries produce.
    expect(isPlanningLifecycleLockTransportFailure(undefined, error.message)).toBe(true);
  });

  it("classifies the legacy pre-RUFU-600 cleanup messages persisted in old error text", () => {
    expect(isPlanningLifecycleLockTransportFailure(null, "Planning lifecycle lock cleanup timed out after 5000ms")).toBe(true);
    expect(isPlanningLifecycleLockTransportFailure(null, "Planning lifecycle lock cleanup failed")).toBe(true);
  });

  /*
  FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
  A contention refusal that survives the grace quotes the EXTENDED stated total (base + granted
  grace), e.g. 35000 ms instead of 5000. The RUFU-014 drift contract must survive the budget change:
  the anchored classifier matches ANY total, so the extended message stays classified.
  */
  it("classifies the extended-total acquisition refusal RUFU-1444's contention grace produces", () => {
    const extended = planningLifecycleLockTimeoutMessage("acquisition", 35_000);
    expect(extended).toBe("Planning lifecycle lock acquisition timed out after 35000ms");
    expect(isPlanningLifecycleLockTransportFailure(null, extended)).toBe(true);
    const fence = classifyWorkflowPrincipalFenceFailure(null, `workflow-principal-fence-unavailable:triage (${extended})`);
    expect(fence?.requirement).toBe("lock-transport");
  });

  it("does not classify a message the producer never writes", () => {
    expect(isPlanningLifecycleLockTransportFailure(null, "Planning lifecycle lock something the producer never writes")).toBe(false);
    expect(isPlanningLifecycleLockTransportFailure(null, "acquisition timed out")).toBe(false);
  });
});
