/*
FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
Per-creator open-card intake budget — the pure classifier pieces plus the enforcement wiring at
the create seam.

The operator's acceptance pair (a) lives here: three distinct creates at budget 2 leave exactly 2
open cards, and the third adds a dated evidence entry to an existing open card instead of minting a
row. These are BEHAVIOUR tests: they drive `maybeFoldIntakeBudgetSurplus` (the exact function the
create seam calls) and assert the returned card, the key-level evidence patch, the History line, and
the audit row — not the module's internal call order.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";

const { countLiveTasksMock } = vi.hoisted(() => ({
  countLiveTasksMock: vi.fn(async () => 0),
}));

vi.mock("../task-store/async/async-persistence.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../task-store/async/async-persistence.js")>()),
  countLiveTasks: countLiveTasksMock,
}));

import {
  OPEN_INTAKE_SOURCE_TYPES,
  EXEMPT_INTAKE_SOURCE_TYPES,
  INTAKE_EVIDENCE_MAX_ENTRIES,
  INTAKE_EVIDENCE_METADATA_KEY,
  appendIntakeEvidenceEntry,
  buildIntakeEvidenceEntry,
  isBudgetedIntakeSourceType,
  isIntakeFoldEligibleTarget,
  resolveIntakeOpenCardBudget,
  resolveIntakeSourceType,
  selectIntakeFoldTarget,
} from "../tasks/intake-budget.js";
import { maybeFoldIntakeBudgetSurplus } from "../task-store/task-creation.js";
import type { Task, TaskCreateInput } from "../types.js";

const NOW = "2026-12-07T12:00:00.000Z";

const task = (id: string, overrides: Record<string, unknown> = {}): Task => ({
  id,
  title: `Card ${id}`,
  description: `Description of ${id}`,
  column: "todo" as Task["column"],
  createdAt: NOW,
  sourceType: "api",
  sourceMetadata: {},
  ...overrides,
} as Task);

const createInput = (overrides: Partial<TaskCreateInput> = {}): TaskCreateInput => ({
  description: "Add the intake budget guard to the create seam (`maybeFoldIntakeBudgetSurplus`)",
  ...overrides,
} as TaskCreateInput);

function createStore(overrides: Record<string, unknown> = {}) {
  const recordRunAuditEvent = vi.fn(async () => undefined);
  return {
    asyncLayer: { db: {} },
    getTask: vi.fn(async () => null),
    listTasks: vi.fn(async () => [] as Task[]),
    listWorkflowDefinitions: vi.fn(async () => []),
    updateTask: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    recordRunAuditEvent,
    ...overrides,
  } as never as Record<string, unknown> & {
    recordRunAuditEvent: ReturnType<typeof vi.fn>;
    updateTask: ReturnType<typeof vi.fn>;
    logEntryOnce: ReturnType<typeof vi.fn>;
    listTasks: ReturnType<typeof vi.fn>;
    getTask: ReturnType<typeof vi.fn>;
  };
}

describe("resolveIntakeOpenCardBudget", () => {
  it("treats unset, zero, negative, fractional and non-numeric values as disabled", () => {
    expect(resolveIntakeOpenCardBudget({})).toBeUndefined();
    expect(resolveIntakeOpenCardBudget(undefined)).toBeUndefined();
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: 0 })).toBeUndefined();
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: -1 })).toBeUndefined();
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: 1.5 })).toBeUndefined();
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: "3" })).toBeUndefined();
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: Number.NaN })).toBeUndefined();
  });

  it("accepts a positive integer unchanged", () => {
    expect(resolveIntakeOpenCardBudget({ autonomousIntakeOpenCardBudget: 3 })).toBe(3);
  });
});

describe("creator bucket classification", () => {
  it("budgets every autonomous creator and `unknown`, so omitting source cannot bypass the cap", () => {
    for (const sourceType of OPEN_INTAKE_SOURCE_TYPES) {
      expect(isBudgetedIntakeSourceType(sourceType), sourceType).toBe(true);
    }
    expect(isBudgetedIntakeSourceType(undefined)).toBe(true);
    expect(isBudgetedIntakeSourceType(null)).toBe(true);
  });

  it("exempts human, follow-up and replay creators — including recovery, refine and duplicate on purpose", () => {
    for (const sourceType of EXEMPT_INTAKE_SOURCE_TYPES) {
      expect(isBudgetedIntakeSourceType(sourceType), sourceType).toBe(false);
    }
  });

  it("classifies a create with no source as `unknown`", () => {
    expect(resolveIntakeSourceType(createInput())).toBe("unknown");
    expect(resolveIntakeSourceType(createInput({ source: { sourceType: "cli" } }))).toBe("cli");
  });
});

describe("fold evidence record", () => {
  it("truncates the excerpt to 240 characters and carries the honest note", () => {
    const entry = buildIntakeEvidenceEntry({
      at: NOW,
      sourceType: "api",
      excerpt: "x".repeat(400),
      budget: 2,
      openCount: 2,
    });
    expect(entry.excerpt).toHaveLength(240);
    expect(entry.note).toContain("no new card was created");
    expect(entry.budget).toBe(2);
    expect(entry.openCount).toBe(2);
  });

  it("caps the evidence array at the newest 20 entries and replaces malformed existing values", () => {
    const prior = Array.from({ length: 25 }, (_, index) => ({
      at: new Date(Date.parse(NOW) + index).toISOString(),
      sourceType: "api" as const,
      excerpt: `entry ${index}`,
      budget: 2,
      openCount: 2,
      note: "prior",
    }));
    const appended = appendIntakeEvidenceEntry(prior, buildIntakeEvidenceEntry({
      at: NOW, sourceType: "api", excerpt: "newest", budget: 2, openCount: 2,
    }));
    expect(appended).toHaveLength(INTAKE_EVIDENCE_MAX_ENTRIES);
    expect(appended.at(-1)?.excerpt).toBe("newest");
    expect(appended[0]?.excerpt).toBe("entry 6");

    const replaced = appendIntakeEvidenceEntry("not-an-array", buildIntakeEvidenceEntry({
      at: NOW, sourceType: "api", excerpt: "only", budget: 2, openCount: 2,
    }));
    expect(replaced).toHaveLength(1);
  });
});

describe("fold-target eligibility and selection", () => {
  it("a paused, user-paused, or externally blocked card counts but is never chosen as a target", () => {
    expect(isIntakeFoldEligibleTarget(task("A"))).toBe(true);
    expect(isIntakeFoldEligibleTarget(task("B", { userPaused: true }))).toBe(false);
    expect(isIntakeFoldEligibleTarget(task("C", { paused: true }))).toBe(false);
    expect(isIntakeFoldEligibleTarget(task("D", {
      status: "blocked",
      externalBlock: { origin: "network", code: "X", message: "m", blockedAt: NOW },
    }))).toBe(false);
  });

  it("prefers the intent-matching card and falls back to the oldest by createdAt, tie-broken by id", () => {
    const incoming = {
      title: undefined,
      description: "Fix the lockfile drift in packages/core/src/config/settings-schema.ts (`DEFAULT_PROJECT_SETTINGS`)",
    };
    const oldest = task("OLD", { createdAt: "2026-11-01T00:00:00.000Z", description: "Unrelated plumbing work" });
    const newer = task("NEW", {
      createdAt: "2026-12-01T00:00:00.000Z",
      description: "Fix the lockfile drift in packages/core/src/config/settings-schema.ts (`DEFAULT_PROJECT_SETTINGS`)",
    });
    expect(selectIntakeFoldTarget([oldest, newer], incoming)?.id).toBe("NEW");
    /* Without an intent match the oldest card wins. */
    expect(selectIntakeFoldTarget([newer, oldest], { title: undefined, description: "Something else entirely" })?.id).toBe("OLD");
  });

  it("returns undefined when nothing eligible exists, so the caller creates rather than drops a finding", () => {
    expect(selectIntakeFoldTarget([], { title: undefined, description: "x" })).toBeUndefined();
    expect(selectIntakeFoldTarget(
      [task("P", { userPaused: true }), task("Q", { paused: true })],
      { title: undefined, description: "x" },
    )).toBeUndefined();
  });
});

describe("maybeFoldIntakeBudgetSurplus (create-seam enforcement)", () => {
  beforeEach(() => vi.clearAllMocks());

  it("is unreachable with the setting unset: today's behaviour, byte-identical", async () => {
    const store = createStore();
    const folded = await maybeFoldIntakeBudgetSurplus(store as never, createInput({ source: { sourceType: "api" } }), {});
    expect(folded).toBeNull();
    expect(countLiveTasksMock).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("falls through under budget", async () => {
    countLiveTasksMock.mockResolvedValue(1);
    const store = createStore();
    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(folded).toBeNull();
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("THE OPERATOR'S ACCEPTANCE PAIR: at budget the surplus create folds onto an existing card and creates nothing", async () => {
    countLiveTasksMock.mockResolvedValue(2);
    const target = task("RUFU-900", {
      createdAt: "2026-12-01T00:00:00.000Z",
      description: "Add the intake budget guard to the create seam (`maybeFoldIntakeBudgetSurplus`)",
      sourceMetadata: { unrelatedKey: "kept" },
    });
    const store = createStore({ listTasks: vi.fn(async () => [target]) });

    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );

    expect(folded?.id).toBe("RUFU-900");
    /* The evidence entry lands key-level; a sibling sourceMetadata key survives. */
    expect(store.updateTask).toHaveBeenCalledWith("RUFU-900", {
      sourceMetadataPatch: expect.objectContaining({
        [INTAKE_EVIDENCE_METADATA_KEY]: expect.arrayContaining([
          expect.objectContaining({ excerpt: expect.stringContaining("intake budget guard"), budget: 2, openCount: 2 }),
        ]),
      }),
    });
    /* One History line, deduped per creator bucket per UTC day. */
    expect(store.logEntryOnce).toHaveBeenCalledWith("RUFU-900", expect.objectContaining({
      dedupeKey: expect.stringMatching(/^intake-budget-fold:api:\d{4}-\d{2}-\d{2}$/),
    }));
    /* Exactly one audit row, ids/counts only. */
    expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    const auditInput = store.recordRunAuditEvent.mock.calls[0]?.[0] as { mutationType: string; metadata: Record<string, unknown> };
    expect(auditInput.mutationType).toBe("task:intake-budget-folded");
    expect(auditInput.metadata).toEqual({
      taskId: "RUFU-900", creatorSourceType: "api", openCount: 2, budget: 2, outcome: "folded",
    });
  });

  it("never folds a dashboard_ui create, and never folds task_refine or task_duplicate", async () => {
    countLiveTasksMock.mockResolvedValue(99);
    const target = task("RUFU-901");
    const store = createStore({ listTasks: vi.fn(async () => [target]) });
    for (const sourceType of ["dashboard_ui", "task_refine", "task_duplicate", "quick_chat", "chat_session", "recovery"] as const) {
      const folded = await maybeFoldIntakeBudgetSurplus(
        store as never,
        createInput({ source: { sourceType } }),
        { autonomousIntakeOpenCardBudget: 2 },
      );
      expect(folded, sourceType).toBeNull();
    }
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("exempts a create whose lineage or source parent resolves to a live card", async () => {
    countLiveTasksMock.mockResolvedValue(99);
    const store = createStore({ getTask: vi.fn(async (id: string) => task(id)) });
    const byLineage = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ lineageId: "RUFU-800", source: { sourceType: "api" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(byLineage).toBeNull();
    const byParent = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "cli", sourceParentTaskId: "RUFU-801" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(byParent).toBeNull();
    expect(countLiveTasksMock).not.toHaveBeenCalled();
  });

  it("skips a paused or externally blocked candidate as the fold target", async () => {
    countLiveTasksMock.mockResolvedValue(2);
    const blocked = task("BLOCKED", {
      createdAt: "2026-11-01T00:00:00.000Z",
      status: "blocked",
      externalBlock: { origin: "network", code: "X", message: "m", blockedAt: NOW },
    });
    const usable = task("USABLE", { createdAt: "2026-11-15T00:00:00.000Z" });
    const store = createStore({ listTasks: vi.fn(async () => [blocked, usable]) });
    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" }, description: "Something else entirely" }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(folded?.id).toBe("USABLE");
  });

  it("creates proceeds when the budget is reached but no eligible target exists (a finding is never dropped)", async () => {
    countLiveTasksMock.mockResolvedValue(2);
    const store = createStore({ listTasks: vi.fn(async () => [task("P", { userPaused: true })]) });
    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(folded).toBeNull();
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("fails open: a broken count read degrades to today's behaviour instead of failing the create", async () => {
    countLiveTasksMock.mockRejectedValue(new Error("store unavailable"));
    const store = createStore();
    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" } }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(folded).toBeNull();
  });

  it("repeated folds inside the dedupe window write one History line but every evidence entry", async () => {
    countLiveTasksMock.mockResolvedValue(2);
    const target = task("RUFU-902", { sourceType: "agent_heartbeat", sourceMetadata: {} });
    const store = createStore({ listTasks: vi.fn(async () => [target]) });
    const settings = { autonomousIntakeOpenCardBudget: 2 };
    const input = createInput({ source: { sourceType: "agent_heartbeat" } });

    await maybeFoldIntakeBudgetSurplus(store as never, input, settings);
    const firstPatch = store.updateTask.mock.calls[0]?.[1] as { sourceMetadataPatch: Record<string, unknown> };
    const grown = (firstPatch.sourceMetadataPatch[INTAKE_EVIDENCE_METADATA_KEY] as unknown[]);
    expect(grown).toHaveLength(1);

    /* Second fold reads back the grown evidence from the target row. */
    target.sourceMetadata = { [INTAKE_EVIDENCE_METADATA_KEY]: grown };
    const updated = task("RUFU-902", { sourceType: "agent_heartbeat", sourceMetadata: target.sourceMetadata });
    const store2 = createStore({ listTasks: vi.fn(async () => [updated]) });
    await maybeFoldIntakeBudgetSurplus(store2 as never, input, settings);
    const secondPatch = store2.updateTask.mock.calls[0]?.[1] as { sourceMetadataPatch: Record<string, unknown> };
    expect(secondPatch.sourceMetadataPatch[INTAKE_EVIDENCE_METADATA_KEY]).toHaveLength(2);
    /* Both folds asked for the SAME dedupe key — the History seam suppresses the second line. */
    expect(store.logEntryOnce.mock.calls[0]?.[1]).toMatchObject({ dedupeKey: expect.stringMatching(/^intake-budget-fold:agent_heartbeat:/) });
    expect(store2.logEntryOnce.mock.calls[0]?.[1]).toMatchObject({ dedupeKey: store.logEntryOnce.mock.calls[0]?.[1].dedupeKey });
  });

  it("counts through the lane-trait resolver with a PER-CREATOR source filter, never a hard-coded lane list", async () => {
    countLiveTasksMock.mockResolvedValue(0);
    const store = createStore();
    await maybeFoldIntakeBudgetSurplus(store as never, createInput({ source: { sourceType: "api" } }), { autonomousIntakeOpenCardBudget: 2 });
    /*
    FNXC:IntakeHygiene 2026-12-08-19:10 (RUFU-313 code review):
    The filter is the resolved creator ALONE. Counting the whole OPEN_INTAKE_SOURCE_TYPES bucket
    together was the aggregate defect: one creator crossing the budget froze every other creator.
    */
    expect(countLiveTasksMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      sourceTypes: ["api"],
    }));
  });

  /*
  FNXC:IntakeHygiene 2026-12-08-19:10 (RUFU-313 code review):
  The negative control the aggregate implementation could not pass: creator A sits AT the budget
  while creator B sits under it, and the SUM of the two is over the budget. The aggregate count
  froze both; the per-creator count folds A's surplus and lets B through. The count mock answers
  per creator exactly as the fixed SQL predicate does, so the pair is behavioural, not a mock
  artifact of a constant return value.
  */
  it("NEGATIVE CONTROL: one creator at budget never freezes a different creator under its own count", async () => {
    const openByCreator: Record<string, number> = { api: 2, cli: 0 };
    countLiveTasksMock.mockImplementation(async (_layer: unknown, options?: { sourceTypes?: readonly string[] }) => {
      const types = options?.sourceTypes ?? [];
      return types.reduce((sum: number, type: string) => sum + (openByCreator[type] ?? 0), 0);
    });
    const settings = { autonomousIntakeOpenCardBudget: 2 };

    /* A is over budget: its own create folds onto its own oldest card. */
    const apiTarget = task("API-CARD", { sourceType: "api", createdAt: "2026-12-01T00:00:00.000Z" });
    const storeA = createStore({ listTasks: vi.fn(async () => [apiTarget]) });
    const foldedA = await maybeFoldIntakeBudgetSurplus(
      storeA as never,
      createInput({ source: { sourceType: "api" }, description: "Something else entirely" }),
      settings,
    );
    expect(foldedA?.id).toBe("API-CARD");

    /* B is under budget: the create proceeds even though the SUM of budgeted creators is at budget. */
    const storeB = createStore();
    const foldedB = await maybeFoldIntakeBudgetSurplus(
      storeB as never,
      createInput({ source: { sourceType: "cli" } }),
      settings,
    );
    expect(foldedB).toBeNull();
    expect(storeB.updateTask).not.toHaveBeenCalled();
    expect(storeB.logEntryOnce).not.toHaveBeenCalled();
  });

  it("folds onto the same creator's card only, never onto an older card of another creator", async () => {
    countLiveTasksMock.mockResolvedValue(2);
    /* The CLI card is OLDER, so an unfiltered candidate list would misreport the fold's creator. */
    const cliCard = task("CLI-CARD", { sourceType: "cli", createdAt: "2026-11-01T00:00:00.000Z" });
    const apiCard = task("API-CARD", { sourceType: "api", createdAt: "2026-11-15T00:00:00.000Z" });
    const store = createStore({ listTasks: vi.fn(async () => [cliCard, apiCard]) });
    const folded = await maybeFoldIntakeBudgetSurplus(
      store as never,
      createInput({ source: { sourceType: "api" }, description: "Something else entirely" }),
      { autonomousIntakeOpenCardBudget: 2 },
    );
    expect(folded?.id).toBe("API-CARD");
    expect(store.updateTask).toHaveBeenCalledTimes(1);
    expect(store.updateTask).toHaveBeenCalledWith("API-CARD", expect.objectContaining({
      sourceMetadataPatch: expect.objectContaining({
        [INTAKE_EVIDENCE_METADATA_KEY]: expect.arrayContaining([
          expect.objectContaining({ sourceType: "api" }),
        ]),
      }),
    }));
  });
});