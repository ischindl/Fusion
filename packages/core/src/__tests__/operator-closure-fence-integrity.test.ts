/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
The fence-integrity rule as a truth table, with no database behind it, so it runs in every lane
including the merge gate's static chain. The companion `operator-closure-store-fence-integrity.test.ts`
proves the same rule is WIRED into the store's write path; this file proves the rule is the right one.

Why the rule exists, in one sentence: `pauseTaskImpl` clears the pause mirror on unpause and additionally
wipes `status` in the WIP and review lanes without ever consulting `externalBlock`, so an unpause against
a card parked terminal-until-human erased both the operator badge and all thirty-six
`isTaskExternallyBlocked` admission guards while the fence JSON survived. A half-cleared row is still
dispositioned and looks entirely dispatchable — the failure is silent and asymmetric, which is why the
decision is extracted to a predicate with a truth table rather than left as a clause in a 130-line
transaction.

The distinction the truth table protects is ORIGIN, not the presence of a fence. FN-209's vehicle is
shared with network / credential / billing freezes whose cause SELF-CLEARS and whose documented recovery
is unpause; a blanket "never lift an external block" would strand every one of those cards. Only
`operator-closure` — a human-only disposition with nothing to wait out — refuses.
*/
import { describe, it, expect } from "vitest";
import {
  buildOperatorClosurePatch,
  buildTaskExternalBlockPatch,
  isOperatorClosureDisposition,
  isTaskExternallyBlocked,
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  OPERATOR_CLOSURE_MESSAGE,
  unpauseRefusedByOperatorClosure,
  type TaskExternalBlock,
} from "../tasks/task-external-block.js";
import {
  buildAutoPauseClearPatch,
  buildManualRetryResetPatchIfCurrent,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
} from "../tasks/manual-retry-reset.js";
import type { Task } from "../types.js";

const AT = "2026-11-20T16:38:00.000Z";

/** The closed origin set, spelled once. A new origin has to appear here or this file's loop stops covering them all. */
const FN_209_ORIGINS: Array<Exclude<TaskExternalBlock["origin"], "operator-closure">> = [
  "host-environment",
  "model-provider",
  "credentials",
  "network",
  "third-party-service",
  "project-configuration",
];

/*
FNXC:OperatorClosurePark 2026-11-23-13:40 (RUFU-648):
A RUNTIME validity guard, because the `: TaskExternalBlock` annotation on `fence()` is decorative here.
`packages/core/tsconfig.json` excludes the package's own test files and Vitest strips types, so an incomplete block
satisfies nobody and fails nowhere: the first version of this helper wrote `at:` instead of the required
`blockedAt:`, omitted the required `source` union field and `resume.currentStep`, and the "every other
origin" loop below passed six strings that are not in `TaskExternalBlockOrigin` at all. Every one of those
rows therefore ran with `blockedAt === undefined` — the defensive unparseable-stamp data state, reached by
accident rather than by intent, while the ordinary rows silently were not what the type says they are.
These four assertions are the same requirements stated where a lane can actually fail on them.
*/
function assertValidFence(block: TaskExternalBlock): TaskExternalBlock {
  expect(typeof block.blockedAt).toBe("string");
  expect(Number.isFinite(Date.parse(block.blockedAt))).toBe(true);
  expect(["agent-declaration", "session-failure", "dependency-readiness"]).toContain(block.source);
  expect(typeof block.resume.currentStep).toBe("number");
  return block;
}

function fence(origin: TaskExternalBlock["origin"], over: Partial<TaskExternalBlock> = {}): TaskExternalBlock {
  return assertValidFence({
    origin,
    code: origin === "operator-closure" ? OPERATOR_CLOSE_REQUIRED : "HOST_RESOURCE_EXHAUSTED",
    message: origin === "operator-closure" ? OPERATOR_CLOSURE_MESSAGE : "External obstacle requires operator action",
    source: origin === "operator-closure" ? "agent-declaration" : "session-failure",
    blockedAt: AT,
    resume: { column: "todo", currentStep: 0 },
    ...over,
  });
}

describe("operator-closure fence rule (RUFU-648)", () => {
  describe("isOperatorClosureDisposition reads the fence field alone", () => {
    it("is true with every mirror wiped — the half-cleared shape", () => {
      /*
      This is the row the old conjunction could not see: status and paused erased by an unpause, the
      fence still standing. Presence-only is what keeps admission, capacity and self-healing honest
      across a mirror drift instead of quietly re-admitting the card.
      */
      expect(isOperatorClosureDisposition({
        externalBlock: fence("operator-closure"),
      })).toBe(true);
    });

    it("is false for every other FN-209 origin", () => {
      for (const origin of FN_209_ORIGINS) {
        expect(isOperatorClosureDisposition({ externalBlock: fence(origin) })).toBe(false);
      }
    });

    it("is true for a park whose `blockedAt` cannot be read — the stamp is never part of the disposition", () => {
      /*
      Stated deliberately rather than left as an accident of a malformed fixture (see `assertValidFence`):
      an operator-recoverable freeze is written by several lanes, and a row carrying an unparseable or absent
      stamp must still be excluded from admission. If the predicate ever read the timestamp, a card with a
      broken clock would be re-dispatched precisely when its freeze looks least trustworthy.
      */
      for (const blockedAt of ["not-a-date", "", undefined]) {
        // Deliberately past `assertValidFence`: an unreadable stamp is the one shape that fixture must take on purpose.
        const block = { ...fence("operator-closure"), blockedAt };
        expect(isOperatorClosureDisposition({ externalBlock: block }), String(blockedAt)).toBe(true);
      }
    });

    it("is false with no fence at all", () => {
      expect(isOperatorClosureDisposition({})).toBe(false);
    });

    it("does not depend on status, so the legacy conjunction is not the source of truth", () => {
      const parked = { status: "blocked" as const, externalBlock: fence("operator-closure") };
      expect(isTaskExternallyBlocked(parked)).toBe(true);
      expect(isTaskExternallyBlocked({ externalBlock: fence("operator-closure") })).toBe(false);
      expect(isOperatorClosureDisposition({ externalBlock: fence("operator-closure") })).toBe(true);
    });
  });

  describe("buildOperatorClosurePatch writes the fence and its mirrors as one pair", () => {
    it("produces a row that is both dispositioned and visibly Blocked", () => {
      const patch = buildOperatorClosurePatch({ source: "agent-declaration", resume: { column: "todo", currentStep: 0 } });

      expect(patch.externalBlock?.origin).toBe("operator-closure");
      expect(patch.externalBlock?.code).toBe(OPERATOR_CLOSE_REQUIRED);
      expect(patch.status).toBe("blocked");
      expect(patch.paused).toBe(true);
      expect(patch.pausedReason).toBe("external-block");
      expect(patch.error).toContain(OPERATOR_CLOSE_REQUIRED);
      // Both predicates must hold on the row it writes, or the badge and the guards disagree.
      expect(isOperatorClosureDisposition({ externalBlock: patch.externalBlock })).toBe(true);
      expect(isTaskExternallyBlocked({ status: patch.status, externalBlock: patch.externalBlock })).toBe(true);
    });

    it("mirrors userPaused WITHOUT writing it, so no agent path owns that operator-only field", () => {
      const patch = buildOperatorClosurePatch({ source: "agent-declaration", resume: { column: "todo", currentStep: 0 } });

      // The Blocked badge renders from userPaused || pausedReason==="external-block"; the reason is
      // enough, and `userPaused` must stay unwritable from here or Retry would no longer distinguish
      // an operator hold from a park every surface is obliged to leave alone.
      expect(patch).not.toHaveProperty("userPaused");
      expect(patch.pausedReason).toBe("external-block");
    });

    it("routes an agent declaration through the SAME patch as the operator path", () => {
      /*
      The operator tool path, fn_task_done's honest exit and `fn_task_park_for_operator` must not author
      three shapes for one disposition — a shape per producer is how the mirrors drift out of sync with
      the fence, which is the defect this card removes.
      */
      const viaTool = buildOperatorClosurePatch({ source: "agent-declaration", resume: { column: "todo", currentStep: 0 } });
      const viaShared = buildTaskExternalBlockPatch(fence("operator-closure"));

      expect(Object.keys(viaTool).sort()).toEqual(Object.keys(viaShared).sort());
      expect(viaTool.status).toBe(viaShared.status);
      expect(viaTool.paused).toBe(viaShared.paused);
      expect(viaTool.pausedReason).toBe(viaShared.pausedReason);
    });
  });

  describe("unpauseRefusedByOperatorClosure truth table", () => {
    /*
    FNXC:OperatorClosurePark 2026-11-20-23:58 (RUFU-648 step 7):
    Every case states BOTH facts: the row it was called with, and the transition the lever is asking
    for. The first version read the transition off the row and its only consumer overwrote it with the
    requested value, so the guard never fired anywhere while this truth table stayed green — see the
    predicate's own comment. `REFUSE = unpauseRefusedByOperatorClosure(row, false)` is what every one of
    the eleven census sites actually asks.
    */
    const closureRow = { externalBlock: fence("operator-closure") };

    it("refuses the unpause of a closure park", () => {
      expect(unpauseRefusedByOperatorClosure({ ...closureRow, paused: true } as never, false)).toBe(true);
    });

    it("refuses it even when an operator also paused it by hand — the hold is not the lever's business", () => {
      expect(unpauseRefusedByOperatorClosure({
        paused: true,
        userPaused: true,
        externalBlock: fence("operator-closure"),
      } as never, false)).toBe(true);
    });

    it("refuses it when the pause mirror is already gone, because `status` is the second mirror", () => {
      /*
      The orphan shape: `paused` unset, fence standing. Answering false here would let the unpause
      through to the WIP/review branch of `pauseTaskImpl`, which additionally wipes `status` — so the
      refusal is about the FENCE, and a row that has already lost one mirror has not lost the other.
      */
      expect(unpauseRefusedByOperatorClosure({ ...closureRow, paused: undefined } as never, false)).toBe(true);
    });

    it("allows an FN-209 network freeze, whose cause self-clears", () => {
      expect(unpauseRefusedByOperatorClosure({ paused: true, externalBlock: fence("network") } as never, false)).toBe(false);
    });

    it("allows an ordinary pause with no fence", () => {
      expect(unpauseRefusedByOperatorClosure({ paused: true } as never, false)).toBe(false);
    });

    it("has nothing to refuse for a pause request, fenced row or not", () => {
      // An approval-gate pause on a parked card changes nothing about the disposition and grows no line.
      expect(unpauseRefusedByOperatorClosure(closureRow as never, true)).toBe(false);
    });

    it("refuses the unpause of a closure park whose fence arrived while it was open", () => {
      /*
      The restart-stage compensation shape: the lane paused the card under its own reason, and the row
      picked up a closure park in between. Whether the lever is allowed to lift the pause is decided by
      the FENCE, so a stale `pausedReason` on the caller's side cannot make the answer change.
      */
      expect(unpauseRefusedByOperatorClosure({
        paused: true,
        pausedReason: "restart-stage-fence",
        externalBlock: fence("operator-closure"),
      } as never, false)).toBe(true);
    });

    it("refuses whichever caller spells the unpause, all eleven census sites included", () => {
      /*
      The census measured eleven in-tree unpause call sites across the CLI extension, the CLI task
      command, the usage-limit detector, agent-heartbeat, agent-tools, the approval routes, the restart
      stage, the dashboard unpause route and the agent-runtime routes. They differ in arguments and in
      intent and agree on one thing: all of them reach `pauseTaskImpl`. This assertion names the shapes
      the guard must answer to — the row's own fields, with the transition supplied separately — because
      a per-transport list would be the same "enumerated call sites instead of measuring state" mistake
      this card calls out.
      */
      const parkedRow = { externalBlock: fence("operator-closure") };
      for (const withOptions of [
        parkedRow,
        { ...parkedRow, paused: true },
        { ...parkedRow, paused: false },
        { ...parkedRow, userPaused: false },
        { ...parkedRow, pausedReason: "external-block" },
      ] as const) {
        expect(unpauseRefusedByOperatorClosure(withOptions as never, false)).toBe(true);
      }
    });

    it("answers from the fence alone, so a caller cannot talk its way past it by what it spreads", () => {
      /*
      The regression this whole block was written to catch, stated as an invariant: the row the store
      holds and the object a caller assembles for the guard must produce the SAME answer. The original
      defect was one line — `{ ...task, paused }` — and no amount of asserting on hand-built rows would
      have caught it, because both halves were internally consistent about different facts.
      */
      const storeRow = { paused: true, pausedReason: "external-block", status: "blocked", externalBlock: fence("operator-closure") };
      for (const spread of [
        storeRow,
        { ...storeRow, paused: false },
        { ...storeRow, paused: undefined },
        { ...storeRow, status: "failed" },
      ] as const) {
        expect(unpauseRefusedByOperatorClosure(spread as never, false))
          .toBe(unpauseRefusedByOperatorClosure(storeRow as never, false));
      }
    });
  });

  describe("the pause-clearing patch builders refuse the fence", () => {
    it("buildAutoPauseClearPatch refuses a closure park WEARING an allowlisted reason", () => {
      /*
      A closure park's `pausedReason` is "external-block", which no allowlist entry names — but omission
      is not an invariant, because that reason string is shared with the self-clearing FN-209 family and
      the day an entry widens to cover it would hand every Retry surface the power to lift a human-only
      disposition. The fence outranks the list, so this fixture deliberately wears an allowlisted reason.
      */
      expect(buildAutoPauseClearPatch({
        paused: true,
        userPaused: false,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
        externalBlock: fence("operator-closure"),
      })).toEqual({});
    });

    it("buildAutoPauseClearPatch still clears the allowlisted deadlock park (control)", () => {
      expect(buildAutoPauseClearPatch({
        paused: true,
        userPaused: false,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      })).toEqual({ paused: false, pausedReason: null });
    });

    it("buildManualRetryResetPatchIfCurrent composes no fence clear into a Retry", () => {
      const live = {
        paused: true,
        userPaused: false,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
        externalBlock: fence("operator-closure"),
      } as Task;

      const patch = buildManualRetryResetPatchIfCurrent(live, live, { status: null, error: null });

      expect(patch).not.toHaveProperty("externalBlock");
      expect(patch.paused).not.toBe(false);
    });
  });

  describe("the clearing action is one sentence everywhere", () => {
    it("names Retry on the Blocked panel as the door", () => {
      // The park sentence, the refusal sentence and the tool result all interpolate this constant;
      // an operator who reads any one of them learns the same action.
      expect(OPERATOR_CLOSURE_CLEAR_ACTION).toMatch(/Retry/);
      expect(OPERATOR_CLOSURE_CLEAR_ACTION).toMatch(/Blocked/);
    });
  });
});
