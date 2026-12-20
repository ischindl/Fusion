/*
FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
The omitted-source loophole at the move authority. Measured on RUFU-625 (2026-11-20): a stuck-session
rebound moved a card `in-progress -> todo` with the History line reading
`unattributed automatic move [source=engine]` — the resolved source said "engine" while the in-lock
validator received the RAW option (`undefined`), so `evaluateLifecycleDirectionPostcondition` returned
`null` on its early return and the backward move sailed through fail-open.

This suite pins the database-free halves of the repair:
  1. PURE policy level: with the RESOLVED source, an undeclared automatic caller is answered exactly
     as a declared `engine` mover with no sanctioned reason — backward moves into hold/intake and
     complete-lane exits are refused; forward and lateral moves still pass; a declared
     `moveSource: "user"` backward move still succeeds (the human door the invariant permits).
  2. A construct guard pins the wiring byte-level: `moves.ts` must hand the resolved `moveSource`
     local to `evaluateTransitionInvariants`, never `options?.moveSource` (the raw option is still
     forwarded to the `task:moved` emit as `requestedSource`, which is provenance, not authority).

The store-authority half (a real PostgreSQL move path) lives in the sibling
`move-source-containment.pg.test.ts` so this file keeps no PostgreSQL hook under a plain name
(PgTestNamingContract).
*/
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import type { TraitFlags } from "../workflows/trait-types.js";
import {
  type TransitionColumnFacts,
  evaluateTransitionInvariants,
} from "../workflows/workflow-transition-policy.js";

/* Resolved from THIS file: the core suite runs workers from a sandboxed temp cwd. */
const MOVES_SOURCE = fileURLToPath(new URL("../task-store/moves.ts", import.meta.url));

const facts = (columnId: string, flags: TraitFlags): TransitionColumnFacts => ({ columnId, flags });

const INTAKE: TraitFlags = { intake: true };
const HOLD: TraitFlags = { hold: true };
const WIP: TraitFlags = { countsTowardWip: true };
const REVIEW: TraitFlags = { humanReview: true, mergeBlocker: true };
const COMPLETE: TraitFlags = { complete: true };

describe("move-source containment — pure policy over the resolved source", () => {
  it("refuses an engine-sourced WIP -> hold move with no sanctioned reason", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T1",
      from: facts("in-progress", WIP),
      to: facts("todo", HOLD),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(decision.allow).toBe(false);
    if (!decision.allow) {
      expect(decision.rejection.detail).toContain("F5");
    }
  });

  it("refuses an engine-sourced WIP -> intake move (F1)", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T2",
      from: facts("in-progress", WIP),
      to: facts("triage", INTAKE),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(decision.allow).toBe(false);
    if (!decision.allow) {
      expect(decision.rejection.detail).toContain("F1");
    }
  });

  it("refuses an engine-sourced review -> hold move (F2, more than one rank back)", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T3",
      from: facts("in-review", REVIEW),
      to: facts("todo", HOLD),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(decision.allow).toBe(false);
    if (!decision.allow) {
      expect(decision.rejection.detail).toContain("F2");
    }
  });

  it("refuses an engine-sourced complete-lane exit backward (F4)", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T4",
      from: facts("done", COMPLETE),
      to: facts("todo", HOLD),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(decision.allow).toBe(false);
  });

  it("allows the sanctioned planning-revision WIP -> hold reason", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T5",
      from: facts("in-progress", WIP),
      to: facts("todo", HOLD),
      mergeBlockerReason: null,
      moveSource: "engine",
      lifecycleReason: "plan-review-revise-replan",
    });
    expect(decision.allow).toBe(true);
  });

  it("allows a declared human backward move (moveSource user)", () => {
    const decision = evaluateTransitionInvariants({
      taskId: "T6",
      from: facts("in-progress", WIP),
      to: facts("todo", HOLD),
      mergeBlockerReason: null,
      moveSource: "user",
    });
    expect(decision.allow).toBe(true);
  });

  it("allows forward and lateral engine moves untouched", () => {
    const forward = evaluateTransitionInvariants({
      taskId: "T7",
      from: facts("in-progress", WIP),
      to: facts("in-review", REVIEW),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(forward.allow).toBe(true);
    const lateral = evaluateTransitionInvariants({
      taskId: "T8",
      from: facts("in-progress", WIP),
      to: facts("in-progress", WIP),
      mergeBlockerReason: null,
      moveSource: "engine",
    });
    expect(lateral.allow).toBe(true);
  });
});

describe("move-source containment — moves.ts wiring construct", () => {
  it("passes the RESOLVED moveSource local into the in-lock validator", () => {
    /*
    Structural guard (AGENTS.md: code constructs may be asserted when the invariant is structural).
    The raw option must still reach the `task:moved` emit as `requestedSource`; only the validator
    call site changed.
    */
    const source = readFileSync(MOVES_SOURCE, "utf8");
    const validatorCall = source.indexOf("evaluateTransitionInvariants({");
    expect(validatorCall).toBeGreaterThan(-1);
    const body = source.slice(validatorCall, source.indexOf("});", validatorCall));
    expect(body).toContain("moveSource,");
    expect(body).not.toContain("moveSource: options?.moveSource");
    expect(source).toContain("requestedSource: options?.moveSource");
  });
});
