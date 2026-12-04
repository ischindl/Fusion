import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task } from "@fusion/core";
import {
  WIP_ADMISSION_STALL_METADATA_KEY,
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
} from "@fusion/core";

import { NotificationService, withheldAdmissionVetoesResolution } from "../notification-service.js";
import {
  WITHHELD_ADMISSION_WEDGE_REASON_PREFIX,
  describeTaskWedgeWithStall,
  describeWithheldAdmissionWedge,
  isWithheldAdmissionWedgeReasonKey,
} from "../task-wedge-notification.js";

/*
FNXC:WithheldAdmissionVeto 2026-12-03-10:40 (RUFU-1203 Step 3); incident named 2026-12-03-12:10:
RUFU-408 proved that a wedge classifier returning a descriptor is not an alert: FOUR independent
expressions inside this service answer "this card has already progressed", and any one of them resolves the
episode or drops the descriptor before an operator sees anything. The incident card sat in `todo` with a
live `wipAdmissionStall` episode the admission lane kept re-stamping, and three of those legs fired at once - it stands in
a hold-role lane, its status is a non-failed string, and `isTaskProgressing` counts its live `queued` stamp
as movement. (An earlier revision of this comment attributed the incident to RUFU-1187 and dated the episode
"68 seconds" before the scan; RUFU-1187 is the deploy-window engine freeze block, and this episode family's
re-announce floor is 15 minutes, so no landed sweep can produce that age. The fixture below therefore carries a
plain sub-floor age - what is being pinned is "the admission lane refreshed it recently", not a duration.)

So this file drives the PRODUCTION settle window (300 000 ms, the schema default) exactly as
`notification-service-planning-stranded-wedge.test.ts` does for RUFU-575, because every suite that passes
`0` exercises the immediate branch and leaves the branch that actually decides untested. Each vetoed leg is
asserted from the OUTCOME an operator can see (a message that arrives, an episode that stays open), never
from an internal boolean, and each is paired with its must-stay-green contrast: the same card with no
episode behaves byte-for-byte as it did before.

The contrasts are the load-bearing half. RUFU-393 forbids this veto from changing any unrelated wedge's
behavior, and `notification-service-stall-wedge.test.ts > "clears a held stall hold without delivering when
the operator resets the card to todo"` is the named contract that stays true - a `queued` card in `todo`
with no live episode still clears. Requirement 5's non-alertability is asserted here too, at the sweep's own
entry point: a LIVE withheld wait must still deliver nothing.
*/

vi.mock("../../logger.js", () => ({
  schedulerLog: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

/** The production default settle window (`wedgeNotificationSettleMs` in the settings schema). */
const PRODUCTION_SETTLE_MS = 300_000;
const MINUTE = 60_000;

function wipEpisode(ageMs: number, columns: { fromColumn?: string; toColumn?: string } = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    code: "scheduler-seam",
    signature: "sweep:hold-wip:hold->in-progress",
    nodeId: "parse",
    fromColumn: columns.fromColumn ?? "hold",
    toColumn: columns.toColumn ?? "in-progress",
    lastAt: new Date(now - ageMs).toISOString(),
    firstAt: new Date(now - ageMs - 2 * 60 * MINUTE).toISOString(),
    stallCount: 4,
  };
}

function planEpisode(ageMs: number): Record<string, unknown> {
  const now = Date.now();
  return {
    code: "plan-admission-throttled",
    signature: "triage:plan-admission:gate",
    lastAt: new Date(now - ageMs).toISOString(),
    firstAt: new Date(now - ageMs - 90 * MINUTE).toISOString(),
    stallCount: 2,
  };
}

/** The incident shape: held in `todo`, a dispatch stamp, and an admission lane that refreshed the episode inside the liveness floor. */
function incidentTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-408",
    label: "Withheld hold to WIP crossing (incident shape)",
    description: "",
    status: "queued",
    column: "todo",
    paused: false,
    userPaused: false,
    priority: "medium",
    scheduled: false,
    sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(90_000, { fromColumn: "todo" }) },
    createdAt: new Date(Date.now() - 6 * 60 * MINUTE).toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

/**
 * Durable wedge state in the REAL shape (`TaskWedgeNotificationState`): `reason`/`action` exist only inside
 * `pending`, status is `active | resolved`, and there is no `startedAt`. A fake that invents fields asserts
 * a store production does not have.
 */
function openEpisode(reasonKey: string, ageMs: number) {
  const at = new Date(Date.now() - ageMs).toISOString();
  return { reasonKey, episodeId: `ep-seeded-${reasonKey}`, status: "active" as const, transitionedAt: at, lastNotifiedAtByReason: {} };
}

function pendingState(descriptor: { reasonKey: string; reason: string; action: string }, source: "auto" | "supplied", ageMs: number) {
  const at = new Date(Date.now() - ageMs).toISOString();
  return {
    reasonKey: descriptor.reasonKey,
    episodeId: `ep-seeded-${descriptor.reasonKey}`,
    // A pending hold has NOT yet claimed its episode. Seeding an `active` episode with the same reasonKey
    // would make the claim report a suppression production never produces.
    status: "resolved" as const,
    transitionedAt: at,
    lastNotifiedAtByReason: {},
    pending: { since: at, reasonKey: descriptor.reasonKey, source, reason: descriptor.reason, action: descriptor.action },
  };
}

type Listener = (...args: any[]) => void | Promise<void>;

/**
 * The store's wedge CAS trio (claim / mark-pending / clear-pending), the shape
 * `notification-service-stall-wedge.test.ts` documents as required: "one message per episode" is a store
 * property, and a fake without it would assert a collapse production does not have.
 */
function createStore() {
  const listeners = new Map<string, Set<Listener>>();
  const tasks = new Map<string, Task>();
  let episodeSeq = 0;

  const bucket = (event: string) => listeners.get(event) ?? new Set<Listener>();
  const store = {
    on(event: string, listener: Listener) {
      const set = bucket(event);
      set.add(listener);
      listeners.set(event, set);
    },
    off(event: string, listener: Listener) {
      bucket(event).delete(listener);
    },
    emit(event: string, payload: unknown) {
      for (const listener of bucket(event)) void listener(payload);
    },
    getSettings: vi.fn(async () => ({ ntfyEnabled: true, ntfyTopic: "topic" } as Settings)),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    setTask(next: Task) {
      tasks.set(next.id, next);
    },
    claimTaskWedgeNotificationEpisode: vi.fn(async (taskId: string, reasonKey: string | null) => {
      const current = tasks.get(taskId);
      if (!current) return { claimed: false };
      const prior = current.wedgeNotification;
      if (reasonKey === null) {
        if (!prior || prior.status === "resolved") return { claimed: false };
        store.setTask({ ...current, wedgeNotification: { ...prior, status: "resolved", transitionedAt: new Date().toISOString() } });
        return { claimed: false };
      }
      if (prior?.status === "active" && prior.reasonKey === reasonKey) return { claimed: false };
      const now = Date.now();
      const lastNotifiedAtByReason = Object.fromEntries(Object.entries(prior?.lastNotifiedAtByReason ?? {}).filter(([, stamp]) => {
        const notifiedAt = Date.parse(stamp as string);
        return Number.isFinite(notifiedAt) && now - notifiedAt < 6 * 60 * 60 * 1000;
      }));
      const episodeId = `ep-${++episodeSeq}`;
      const suppressed = reasonKey in lastNotifiedAtByReason;
      if (!suppressed) lastNotifiedAtByReason[reasonKey] = new Date(now).toISOString();
      store.setTask({
        ...current,
        wedgeNotification: { status: "active", reasonKey, episodeId, transitionedAt: new Date(now).toISOString(), lastNotifiedAtByReason },
      });
      return suppressed ? { claimed: false } : { claimed: true, episodeId };
    }),
    markTaskWedgeNotificationPending: vi.fn(async (taskId: string, descriptor: { reasonKey: string; reason: string; action: string; source?: "auto" | "supplied" }) => {
      const current = tasks.get(taskId);
      if (!current) return { since: new Date().toISOString(), armed: true };
      const prior = current.wedgeNotification?.pending;
      const since = prior && prior.reasonKey === descriptor.reasonKey ? prior.since : new Date().toISOString();
      const rest = current.wedgeNotification ?? {
        // A settle hold has NOT claimed its episode. Pre-seeding an `active` episode here makes the
        // delivery claim report a suppression the real store never returns, so the notice is dropped as
        // "already announced" on its very first attempt.
        status: "resolved" as const,
        reasonKey: descriptor.reasonKey,
        episodeId: `ep-unclaimed-${descriptor.reasonKey}`,
        transitionedAt: new Date().toISOString(),
        lastNotifiedAtByReason: {},
      };
      store.setTask({
        ...current,
        wedgeNotification: {
          ...rest,
          // The service passes the SOURCE inside the descriptor. A fake that invents it makes every
          // supplied-path case run the auto branch instead, silently testing the wrong revalidation.
          pending: { since, reasonKey: descriptor.reasonKey, source: descriptor.source ?? "auto", reason: descriptor.reason, action: descriptor.action },
        },
      });
      return { since, armed: prior?.reasonKey !== descriptor.reasonKey };
    }),
    clearTaskWedgeNotificationPending: vi.fn(async (taskId: string) => {
      const current = tasks.get(taskId);
      if (!current?.wedgeNotification?.pending) return;
      const { pending: _dropped, ...rest } = current.wedgeNotification;
      store.setTask({ ...current, wedgeNotification: { ...rest, status: "resolved", transitionedAt: new Date().toISOString() } });
    }),
  };
  return store;
}

async function setup(settleMs: number) {
  const store = createStore();
  const sendNotification = vi.fn(async () => ({ success: true, providerId: "mock" }));
  const sendMessageOnce = vi.fn(async () => ({ message: {} as any, inserted: true }));
  const service = new NotificationService(store as any, {
    messageStore: { on: () => undefined, sendMessageOnce } as any,
    wedgeNotificationSettleMs: settleMs,
  });
  service.registerProvider({ getProviderId: () => "mock", isEventSupported: () => true, sendNotification });
  await service.start();
  return { store, service, sendNotification, sendMessageOnce };
}

const SUPPLIED = {
  reasonKey: "stall:plan-admission-throttled",
  reason: "No planner slot has been released to this card.",
  action: "Raise planning capacity or free a slot.",
};

/** The mailbox reasonKey of the first delivered wedge notice, or null when nothing was delivered. */
function deliveredReasonKey(sendMessageOnce: ReturnType<typeof vi.fn>): string | null {
  const calls = sendMessageOnce.mock.calls as unknown as Array<[{ metadata?: { wedgeReason?: string } }]>;
  return calls.length > 0 ? calls[0][0].metadata?.wedgeReason ?? null : null;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("withheld-admission veto - the entry points an operator's alert actually travels", () => {
  it("ENTRY POINT 1 (notifyTaskWedge, supplied descriptor, production settle): marks and holds instead of cancelling", async () => {
    const { service, sendMessageOnce, store } = await setup(PRODUCTION_SETTLE_MS);
    const card = incidentTask();
    store.setTask(card);

    expect(await service.notifyTaskWedge(card, SUPPLIED)).toBe("unavailable");
    // Cancelled-on-progress would have resolved the row and deleted the pending evidence here; a live
    // episode instead leaves the armed hold standing for its settle window.
    expect((await store.getTask(card.id))?.wedgeNotification?.pending?.reasonKey).toBe(SUPPLIED.reasonKey);
    expect(sendMessageOnce).not.toHaveBeenCalled();
    await service.stop();
  });

  it("ENTRY POINT 1 contrast: the identical card with NO episode is cancelled and keeps no pending evidence", async () => {
    const { service, store } = await setup(PRODUCTION_SETTLE_MS);
    const noEpisode = incidentTask({ sourceMetadata: {} });
    store.setTask(noEpisode);

    await service.notifyTaskWedge(noEpisode, SUPPLIED);
    expect((await store.getTask(noEpisode.id))?.wedgeNotification?.pending).toBeUndefined();
    await service.stop();
  });

  it("ENTRY POINT 2 (task:updated auto path): does NOT resolve an open episode as progressed while an episode is live", async () => {
    const { service, store } = await setup(PRODUCTION_SETTLE_MS);
    const open = incidentTask({ wedgeNotification: openEpisode(SUPPLIED.reasonKey, MINUTE) });
    store.setTask(open);

    store.emit("task:updated", open);
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await store.getTask(open.id))?.wedgeNotification?.status).toBe("active");
    expect(store.claimTaskWedgeNotificationEpisode).not.toHaveBeenCalledWith(open.id, null);
    await service.stop();
  });

  it("ENTRY POINT 2 contrast: the same card with NO episode IS resolved as progressed (RUFU-393's contract)", async () => {
    const { service, store } = await setup(PRODUCTION_SETTLE_MS);
    const open = incidentTask({
      sourceMetadata: {},
      wedgeNotification: openEpisode(SUPPLIED.reasonKey, MINUTE),
    });
    store.setTask(open);

    store.emit("task:updated", open);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(store.claimTaskWedgeNotificationEpisode).toHaveBeenCalledWith(open.id, null);
    expect((await store.getTask(open.id))?.wedgeNotification?.status).toBe("resolved");
    await service.stop();
  });

  it("ENTRY POINT 3 (completePendingWedgeNotification revalidation): delivers instead of clearing on a live episode", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const armed = incidentTask({ wedgeNotification: pendingState(SUPPLIED, "supplied", PRODUCTION_SETTLE_MS + 1_000) });
    store.setTask(armed);

    const outcome = await service.completePendingWedgeNotification(armed.id);

    // "delivered" is the only outcome that proves the revalidation did not treat the card as progressed:
    // delivery legitimately clears the pending row after its claim, so asserting on `pending` alone would
    // pass for a card that was cleared-as-progressed too.
    expect(outcome).toMatchObject({ outcome: "delivered", reasonKey: SUPPLIED.reasonKey });
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
    await service.stop();
  });

  it("ENTRY POINT 3 contrast: the same armed row with NO episode clears exactly as before", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const armed = incidentTask({
      sourceMetadata: {},
      wedgeNotification: pendingState(SUPPLIED, "supplied", PRODUCTION_SETTLE_MS + 1_000),
    });
    store.setTask(armed);

    expect(await service.completePendingWedgeNotification(armed.id)).toMatchObject({ outcome: "cleared" });
    expect(sendMessageOnce).not.toHaveBeenCalled();
    await service.stop();
  });

  it("ENTRY POINT 4 (notifyTaskStallWedge, the sweep's entry): a LIVE withheld wait stays non-alertable", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    // RUFU-393 required plan-admission-throttled to be non-alertable while it is reported, and this is the
    // case that keeps RUFU-1203 from quietly reversing that at the sweep's own entry point.
    const card = incidentTask({
      status: undefined as unknown as Task["status"],
      sourceMetadata: { [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode(MINUTE) },
      stallReason: { code: "plan-admission-throttled", reason: "No planner slot has been released.", observedAt: new Date().toISOString() },
    } as Partial<Task> as Task);
    store.setTask(card);

    await service.notifyTaskStallWedge(card);
    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);

    expect(sendMessageOnce).not.toHaveBeenCalled();
    await service.stop();
  });

  it("ENTRY POINT 4b: an episode past the freshness valve is no longer this class's alert, and stays silent at the auto path", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    // Past the valve nobody is reporting the wait anymore, so the veto releases and this class produces no
    // descriptor: the shape is owned by the aggregate premise, which proves a frozen board from durable move
    // rows rather than from a stale per-card row. The auto path was silent before this card and stays silent.
    const abandoned = incidentTask({
      status: undefined as unknown as Task["status"],
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(5 * 60 * MINUTE, { fromColumn: "todo" }) },
    } as Partial<Task> as Task);
    store.setTask(abandoned);

    expect(await service.notifyTaskStallWedge(abandoned)).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);

    expect(sendMessageOnce).not.toHaveBeenCalled();
    expect(describeWithheldAdmissionWedge(abandoned, { enabled: true })).toBeNull();
    await service.stop();
  });

  it("the supplied withheld descriptor reaches a Mailbox row once its settle window passes (the veto does not replace one silence with another)", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const card = incidentTask();
    store.setTask(card);
    const descriptor = describeWithheldAdmissionWedge(card, { enabled: true })!;
    expect(descriptor.reasonKey).toBe(`${WITHHELD_ADMISSION_WEDGE_REASON_PREFIX}wip-admission`);

    expect(await service.notifyTaskWedge(card, descriptor)).toBe("unavailable");
    expect((await store.getTask(card.id))?.wedgeNotification?.pending?.reasonKey).toBe(descriptor.reasonKey);

    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);
    // The settle window elapsing is what reaches an operator: the armed hold becomes a Mailbox row, and the
    // withheld episode the veto protects is still standing behind it.
    expect(deliveredReasonKey(sendMessageOnce)).toBe(descriptor.reasonKey);
    expect((await store.getTask(card.id))?.sourceMetadata?.[WIP_ADMISSION_STALL_METADATA_KEY]).toBeTruthy();
    await service.stop();
  });

  it("ENTRY POINT 4 contrast: a withheld card with no stall code stays silent at the auto path (discovery composes nothing)", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const movedOn = incidentTask({
      status: undefined as unknown as Task["status"],
    } as Partial<Task> as Task);
    store.setTask(movedOn);

    await service.notifyTaskStallWedge(movedOn);
    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);

    expect(sendMessageOnce).not.toHaveBeenCalled();
    await service.stop();
  });

  it("an operator hold still cancels: paused with a live episode delivers nothing", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const held = incidentTask({ paused: true });
    store.setTask(held);

    await service.notifyTaskWedge(held, SUPPLIED);
    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);

    expect(sendMessageOnce).not.toHaveBeenCalled();
    await service.stop();
  });

  it("a malformed episode never vetoes (it degrades to no episode, not to a permanent silence)", async () => {
    const { service, store, sendMessageOnce } = await setup(PRODUCTION_SETTLE_MS);
    const broken = incidentTask({
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: { code: "not-a-gate", lastAt: "nope", firstAt: "nope", stallCount: 1 } },
    });
    store.setTask(broken);

    await service.notifyTaskWedge(broken, SUPPLIED);
    await vi.advanceTimersByTimeAsync(PRODUCTION_SETTLE_MS + 1_000);

    expect(sendMessageOnce).not.toHaveBeenCalled();
    expect((await store.getTask(broken.id))?.wedgeNotification?.pending).toBeUndefined();
    await service.stop();
  });

  it("the veto is shared by all three kinds, and a card carrying nothing vetoes nothing", () => {
    expect(withheldAdmissionVetoesResolution({
      sourceMetadata: { [HOLD_RELEASE_STARVATION_METADATA_KEY]: {
        code: "release-sweep-budget-starved",
        lastAt: new Date(Date.now() - MINUTE).toISOString(),
        firstAt: new Date(Date.now() - 3 * 60 * MINUTE).toISOString(),
        stallCount: 9,
        nameAfterRefusals: 3,
      } },
    })).toBe(true);

    expect(withheldAdmissionVetoesResolution({
      sourceMetadata: { [PLAN_ADMISSION_STALL_METADATA_KEY]: planEpisode(MINUTE) },
    })).toBe(true);

    expect(withheldAdmissionVetoesResolution({ sourceMetadata: undefined })).toBe(false);
    // An episode past the freshness valve is no longer a live refusal: the writer stopped reporting, so the
    // veto releases and the wedge resolves on its own terms. Alertability of that shape belongs to the
    // aggregate premise (which reads durable move rows), not to this veto.
    expect(withheldAdmissionVetoesResolution({
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: wipEpisode(5 * 60 * MINUTE) },
    })).toBe(false);
  });
});

describe("withheld-admission wedge class - alertable only where the caller has board-wide proof", () => {
  it("classifies the incident card when the caller supplies its proof, keyed withheld-admission:<kind>", () => {
    const descriptor = describeWithheldAdmissionWedge(incidentTask(), { enabled: true });
    expect(descriptor).not.toBeNull();
    expect(descriptor!.reasonKey).toBe(`${WITHHELD_ADMISSION_WEDGE_REASON_PREFIX}wip-admission`);
    // The gate is the episode's own code: a gate name, never a sentence.
    expect(descriptor!.gate).toBe("scheduler-seam");
    expect(descriptor!.action).toContain("WIP pool");
    expect(descriptor!.action).toContain("No boost, move, or retry");
    expect(descriptor!.reason).toContain("scheduler-seam");
  });

  it("returns null with the classifier disabled, and discovery composes nothing", () => {
    // The steady discovery path has no board-wide evidence, so it must not classify a single held card as a
    // stalled board - the notice storm the superseded FNXC notes existed to prevent.
    expect(describeWithheldAdmissionWedge(incidentTask(), { enabled: false })).toBeNull();
    expect(describeTaskWedgeWithStall(incidentTask())).toBeNull();
  });

  it("names the kind that matches the episode, so the three lanes do not share one remedy", () => {
    const starved = incidentTask({ sourceMetadata: { [HOLD_RELEASE_STARVATION_METADATA_KEY]: {
      code: "release-sweep-budget-starved",
      signature: "sweep:hold-release:starved",
      lastAt: new Date(Date.now() - 5 * MINUTE).toISOString(),
      firstAt: new Date(Date.now() - 8 * 60 * MINUTE).toISOString(),
      stallCount: 12,
      nameAfterRefusals: 3,
    } } });
    expect(describeWithheldAdmissionWedge(starved, { enabled: true })!.reasonKey).toBe(`${WITHHELD_ADMISSION_WEDGE_REASON_PREFIX}hold-release-starved`);
    expect(describeWithheldAdmissionWedge(starved, { enabled: true })!.action).toContain("release sweep");
  });

  it("returns null for an operator-held card, whose contract outranks the episode (RUFU-393)", () => {
    for (const held of [{ paused: true }, { userPaused: true }, { autoMerge: false }] as Array<Partial<Task>>) {
      expect(describeWithheldAdmissionWedge(incidentTask(held), { enabled: true })).toBeNull();
    }
  });

  it("returns null once the card has left every column the episode named", () => {
    const movedOn = incidentTask({ column: "in-review" });
    expect(describeWithheldAdmissionWedge(movedOn, { enabled: true })).toBeNull();
    // The veto still holds while the writer reports: the two gates are different questions.
    expect(withheldAdmissionVetoesResolution(movedOn)).toBe(true);
  });

  it("can never collide with the stall: family or a legacy reasonKey", () => {
    const key = describeWithheldAdmissionWedge(incidentTask(), { enabled: true })!.reasonKey;
    expect(key.startsWith("stall:")).toBe(false);
    expect(key).not.toBe("terminal-failed");
    expect(key).not.toBe("completion-blocked");
    expect(isWithheldAdmissionWedgeReasonKey(key)).toBe(true);
    expect(isWithheldAdmissionWedgeReasonKey("stall:merge-blocker")).toBe(false);
    expect(isWithheldAdmissionWedgeReasonKey(undefined)).toBe(false);
  });

  it("carries no episode at all: no descriptor, so an ordinary card is untouched", () => {
    expect(describeWithheldAdmissionWedge(incidentTask({ sourceMetadata: undefined }), { enabled: true })).toBeNull();
    expect(describeWithheldAdmissionWedge(incidentTask({ sourceMetadata: {} }), { enabled: true })).toBeNull();
  });

  it("a malformed episode produces no descriptor (it cannot invent an alert either)", () => {
    const broken = incidentTask({ sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: { code: "nope", lastAt: 1, firstAt: 2, stallCount: "x" } } });
    expect(describeWithheldAdmissionWedge(broken, { enabled: true })).toBeNull();
  });
});
