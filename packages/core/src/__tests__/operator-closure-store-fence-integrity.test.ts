/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
The fence-integrity invariant this card exists to establish, stated once and asserted everywhere:

  A card whose `externalBlock.origin === "operator-closure"` may have its disposition ended by TWO
  doors and only two — the operator's Retry on the Blocked panel, and a human lane move. Every other
  lever that can write `paused`/`userPaused`/`status` must leave the fence standing.

Why the fence field and not the badge: `paused`, `userPaused` and `status === "blocked"` are MIRRORS
written by the same patch. The pre-existing admission guard was the conjunction
`status === "blocked" && externalBlock !== undefined`, so a lever that cleared the mirrors and left the
JSON behind produced a card that was still dispositioned and looked entirely dispatchable — no badge, no
guard, thirty-six `isTaskExternallyBlocked` call sites all answering false. That half-cleared row is the
failure this file hunts, and it was reachable from eleven in-tree `pauseTask(id, false)` call sites.

Surface enumeration (the canonical checklist, applied to a behavior that has no UI of its own beyond
the Blocked badge): the store seam `pauseTaskImpl` that all eleven share; the three human-facing
unpause transports whose contract CHANGES (agent tool, CLI command, dashboard route — each asserts here
or in its package); the two Retry transports that refuse at entry; the reassignment pause lift;
`buildAutoPauseClearPatch`'s allowlist; `buildManualRetryResetPatchIfCurrent`'s composition of it; and
the human move as the one clearing door besides operator Retry.
*/
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../__test-utils__/pg-test-harness.js";
import {
  buildOperatorClosurePatch,
  isOperatorClosureDisposition,
  isTaskExternallyBlocked,
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_MESSAGE,
} from "../tasks/task-external-block.js";
import {
  buildAutoPauseClearPatch,
  buildManualRetryResetPatchIfCurrent,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
} from "../tasks/manual-retry-reset.js";
import type { Task } from "../types.js";

const harness: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
  prefix: "fusion_operator_closure_fence",
});

/** A card parked terminal-until-human, exactly as the park tool writes it. */
async function seedClosureParkedTask(store: ReturnType<SharedPgTaskStoreHarness["store"]>, title: string) {
  const created = await store.createTask({ description: title });
  /*
  FNXC:OperatorClosurePark 2026-11-23-13:40 (RUFU-648):
  `source` is the closed union the domain declares and `resume.currentStep` is required, so the park this
  file seeds is shaped exactly like the one `fn_task_park_for_operator` writes. Test files are outside
  `packages/core/tsconfig.json`, so an out-of-union value here is checked by nobody and this file skips
  wherever PostgreSQL is unreachable — which is precisely how a fixture drifts into describing a row no
  producer can write.
  */
  return store.updateTask(created.id, buildOperatorClosurePatch({
    source: "agent-declaration",
    resume: { column: "todo", currentStep: 0 },
    message: `${OPERATOR_CLOSE_REQUIRED}: ${title}`,
  }));
}

/*
The rule itself (`unpauseRefusedByOperatorClosure`, the patch builders' refusal) is asserted with a
truth table in `task-external-block-fence-integrity.test.ts`, which needs no database and so runs in
every lane. THIS file covers what only a real store can prove: that the refusal is wired into the write
path, that the row's mirrors are untouched, and that the clearing doors behave as documented. It runs
on the shared PostgreSQL harness and skips when PostgreSQL is unreachable.
*/
pgDescribe("operator-closure store fence integrity (RUFU-648)", () => {
  /*
  FNXC:OperatorClosurePark 2026-11-20-23:45 (RUFU-648):
  `harness.beforeAll` is what CREATES the database and the store; `beforeEach` only wipes data and
  `store()` throws until the first has run. Registering the pair without `beforeAll` therefore fails
  every case in the file with "SharedPgTaskStoreHarness: beforeAll not called yet" — which is what this
  file did from the moment it was written, and why the guard it exists to prove was never actually
  observed. The shared-harness consumers in this package (`task-recommendations-list.test.ts`, the
  `postgres/*.pg.test.ts` family) all register the three hooks; this file now matches them.
  */
  beforeAll(async () => {
    await harness.beforeAll();
  }, 180_000);
  beforeEach(harness.beforeEach);
  afterEach(harness.afterEach);
  afterAll(harness.afterAll);

  describe("pauseTask(id, false) — the half-clear seam of the census", () => {
    it("refuses to lift a closure park and leaves every mirror in the pair", async () => {
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "fence survives unpause");

      const after = await store.pauseTask(parked.id, false);

      // The fence itself is untouched — this is the field admission reads.
      expect(after.externalBlock?.code).toBe(OPERATOR_CLOSE_REQUIRED);
      expect(after.externalBlock?.origin).toBe("operator-closure");
      // The mirrors that pair with it are untouched too, so the row cannot read as dispatchable.
      expect(after.paused).toBe(true);
      expect(after.pausedReason).toBe("external-block");
      expect(after.status).toBe("blocked");
      expect(after.error).toContain(OPERATOR_CLOSE_REQUIRED);
      // And both predicates — the new presence one and the legacy conjunction every guard uses — still hold.
      expect(isOperatorClosureDisposition(after)).toBe(true);
      expect(isTaskExternallyBlocked(after)).toBe(true);
    });

    it("records a History line naming the operator action that does clear it", async () => {
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "refusal is narrated");

      const after = await store.pauseTask(parked.id, false);

      const refusal = (after.log ?? []).find((entry) => entry.action.includes("Unpause refused"));
      expect(refusal?.action).toContain(OPERATOR_CLOSE_REQUIRED);
      // The sentence must name the door, not just the denial, or the operator is left hunting for it.
      expect(refusal?.action).toMatch(/Retry/);
    });

    it("keeps the badge's reason when a foreign pause lands on a parked card", async () => {
      /*
      The other half of the pair. `pausedReason === "external-block"` is what the Blocked badge renders
      from, so a lane that pauses this card under its OWN reason (an approval gate, the restart-stage
      fence) would leave the fence standing and the card face silent — the invisible-disposition defect
      arriving from the pause direction instead of the unpause direction. The pause writes; the reason
      does not overwrite.
      */
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "foreign pause must not dim the badge");

      const after = await store.pauseTask(parked.id, true, undefined, { pausedReason: "restart-stage-fence" });

      expect(after.pausedReason).toBe("external-block");
      expect(after.paused).toBe(true);
      expect(after.externalBlock?.origin).toBe("operator-closure");

      // Control: the same call on an unfenced card stamps whatever reason the caller supplied.
      const plain = await store.createTask({ description: "ordinary pause stamps its reason" });
      const stamped = await store.pauseTask(plain.id, true, undefined, { pausedReason: "restart-stage-fence" });
      expect(stamped.pausedReason).toBe("restart-stage-fence");
    });

    it("still lifts an ordinary agent pause (control — the guard is fence-scoped, not pause-scoped)", async () => {
      const store = harness.store();
      const created = await store.createTask({ description: "ordinary pause is liftable" });
      const paused = await store.pauseTask(created.id, true, undefined, { pausedByAgentId: "agent-1" });
      expect(paused.paused).toBe(true);

      const after = await store.pauseTask(created.id, false);

      /*
      FNXC:TaskPauseMirror 2026-11-20-23:58 (RUFU-648 step 7):
      The store normalises the pause mirror to UNSET rather than `false` (`task.paused = updates.paused
      || undefined` in `task-store/task-update.ts`), so "the pause was lifted" reads back as a falsy
      field, not as the literal `false` the caller wrote. Asserted falsy because that is the row fact
      every consumer actually tests; the closure-park cases above assert `toBe(true)`, which is the
      direction this control exists to contrast against.
      */
      expect(after.paused).toBeFalsy();
      expect(after.externalBlock).toBeUndefined();
    });

    it("lifts an FN-209 network freeze via unpause (control — only operator-closure is refused)", async () => {
      /*
      FN-209's origin set freezes for reasons that SELF-CLEAR (a network outage ends), and unpause is
      that family's documented recovery. A blanket "never lift an external block" would strand every
      one of those cards, so the guard is keyed on the ORIGIN, not on the presence of a fence.
      */
      const store = harness.store();
      const created = await store.createTask({ description: "network freeze is liftable" });
      await store.updateTask(created.id, {
        status: "blocked",
        error: "Blocked: network outage",
        paused: true,
        pausedReason: "external-block",
        externalBlock: {
          origin: "network" as const,
          code: "NETWORK_UNREACHABLE",
          message: "Blocked: network outage",
          source: "session-failure" as const,
          blockedAt: new Date().toISOString(),
          resume: { column: "todo" as const, currentStep: 0 },
        },
      });

      const after = await store.pauseTask(created.id, false);

      // Falsy, not `false`: see the pause-mirror normalisation note in the control above.
      expect(after.paused).toBeFalsy();
      expect(isOperatorClosureDisposition(after)).toBe(false);
    });
  });

  describe("pause-clearing patch builders", () => {
    it("buildAutoPauseClearPatch refuses a closure park wearing an allowlisted deadlock reason", async () => {
      /*
      The allowlist names engine-authored pause reasons, and a closure park's reason is
      "external-block" — which no entry matches. That omission is not the invariant: the same reason
      string is shared with the FN-209 family, so the guard must be the FENCE, not the list. This
      fixture deliberately wears an allowlisted reason to prove the fence outranks the list.
      */
      const parked = {
        paused: true,
        userPaused: false,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
        externalBlock: {
          origin: "operator-closure" as const,
          code: OPERATOR_CLOSE_REQUIRED,
          message: OPERATOR_CLOSURE_MESSAGE,
          source: "agent-declaration" as const,
          blockedAt: new Date().toISOString(),
          resume: { column: "todo" as const, currentStep: 0 },
        },
      } satisfies Pick<Task, "paused" | "userPaused" | "pausedReason" | "externalBlock">;

      expect(buildAutoPauseClearPatch(parked)).toEqual({});
    });

    it("buildAutoPauseClearPatch still clears the allowlisted deadlock park (control)", () => {
      expect(buildAutoPauseClearPatch({
        paused: true,
        userPaused: false,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      })).toEqual({ paused: false, pausedReason: null });
    });

    it("buildManualRetryResetPatchIfCurrent does not turn a Retry into a fence clear", async () => {
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "retry patch must not clear");

      const patch = buildManualRetryResetPatchIfCurrent(parked, parked, { status: null, error: null });

      // The reset patch may zero counters; it may not touch the fence or its pause mirror.
      expect(patch).not.toHaveProperty("externalBlock");
      expect(patch.paused).not.toBe(false);
    });
  });

  describe("reassignment pause lift", () => {
    it("does not lift a closure park when the owning agent goes away", async () => {
      /*
      The lift exists because a pause caused by an AGENT loses its reason when that agent is reassigned.
      A terminal-until-human park is tied to no agent, so ownership churn must not end it. The fixture
      carries pausedByAgentId because that is the only shape in which the lift branch is reachable.
      */
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "reassignment must not clear");
      await store.updateTask(parked.id, { assignedAgentId: "agent-old", pausedByAgentId: "agent-old" });

      const after = await store.updateTask(parked.id, { assignedAgentId: "agent-new" });

      expect(after.paused).toBe(true);
      expect(after.externalBlock?.code).toBe(OPERATOR_CLOSE_REQUIRED);
      expect(isTaskExternallyBlocked(after)).toBe(true);
    });

    it("still lifts an agent-owned pause on reassignment (control)", async () => {
      const store = harness.store();
      /*
      The assignee is applied by `updateTask`, not by `createTask`: the async backend resolves an
      explicit intake assignee and rejects one that is not an eligible agent (`explicit-assignee-
      ineligible`), and this control needs an ownership CHANGE on a card that was never assigned
      through intake. Same for the refusal fixture above.
      */
      const created = await store.createTask({ description: "agent pause lifts" });
      await store.updateTask(created.id, { assignedAgentId: "agent-old" });
      const paused = await store.pauseTask(created.id, true, undefined, { pausedByAgentId: "agent-old" });

      const after = await store.updateTask(paused.id, { assignedAgentId: "agent-new" });

      // Falsy, not `false`: the store unsets the pause mirror rather than writing `false`.
      expect(after.paused).toBeFalsy();
    });
  });

  describe("the human move — one of the two legitimate clearing doors", () => {
    it("clears the fence WHOLLY, mirrors and all, so no orphan is left behind", async () => {
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "operator move clears wholly");

      const moved = await store.moveTask(parked.id, "in-progress", { moveSource: "user" });

      expect(moved.externalBlock).toBeUndefined();
      expect(moved.paused).toBeFalsy();
      expect(moved.pausedReason).toBeFalsy();
      expect(moved.status).not.toBe("blocked");
      expect(isOperatorClosureDisposition(moved)).toBe(false);
      // The clearing is narrated, so the card explains why it stopped being Blocked.
      expect((moved.log ?? []).some((entry) => entry.action.includes("closure park cleared"))).toBe(true);
    });

    it("leaves the park standing across an engine move (control — only a human act clears)", async () => {
      const store = harness.store();
      const parked = await seedClosureParkedTask(store, "engine move does not clear");

      const moved = await store.moveTask(parked.id, "in-progress", { moveSource: "engine" });

      expect(moved.externalBlock?.code).toBe(OPERATOR_CLOSE_REQUIRED);
      expect(isTaskExternallyBlocked(moved)).toBe(true);
    });
  });
});
