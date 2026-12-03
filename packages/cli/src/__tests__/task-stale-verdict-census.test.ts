/*
FNXC:MergeLandedRefVerdict 2026-11-28-06:35 (RUFU-1112):
`fn task stale-verdict-census` must report EXACTLY the rows the shared evaluator calls false — not a
second opinion about them. The census and the merge pump's writer consult one verdict
(`evaluateLandedRefVanished`, @fusion/engine); if the census relabelled rows by its own rule, an
operator following its output would clear cards the next merge pass disagrees with.

The identity is proven in TWO links, and this file carries the first:
1. HERE — every outcome the shared verdict can return maps to exactly one census label through
   `STALE_VERDICT_LABEL_BY_OUTCOME`, a `Record<LandedRefVanishedOutcome, …>` the compiler forces to be
   exhaustive, so the census can neither invent a label nor drop an outcome.
2. In `packages/engine/src/__tests__/landed-ref-vanished-verdict.test.ts` — which outcome the ladder
   returns for which facts, per fact set, under the SAME case names as below.
A census that re-derived the verdict would break link 1; a ladder change that the census did not follow
would break the shared case-name table in link 2.

Everything here runs WITHOUT a repository: the builder receives its facts through injected readers, so
what is under test is the census's own decision, not git's. `@fusion/engine` is mocked the way the
other CLI suites mock it — the builder never calls into it, only the injected evaluator does.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
/* Type-only: erased at build time, so the mocked engine barrel is never loaded for evaluation. */
import type { LandedRefVerdictRead } from "@fusion/engine";
import {
  buildStaleVerdictCensusRows,
  formatStaleVerdictCensusRows,
  isStaleVerdictActionable,
  selectStaleVerdictCandidates,
  STALE_VERDICT_LABEL_BY_OUTCOME,
  type StaleVerdictCensusDeps,
} from "../commands/task.js";

vi.mock("@fusion/engine", () => ({
  // FNXC:ForkedProductLine 2026-11-22-05:10 (RUFU-564): `commands/task.ts` imports the archive worktree-disposer
  // installer again; check-mock-completeness requires every engine import of a mocked module to be named. Uncalled
  // on this path - the stub exists to keep the barrel mock complete, not to stand in for behavior.
  installBaselineArchiveWorktreeDisposer: vi.fn(),
  runAiMerge: vi.fn(),
  landWorkspaceTask: vi.fn(),
  withWorkspaceMergeDispatchLease: vi.fn(),
  clearOwnedMergeStamp: vi.fn(),
  reconcileUnownedStaleMergeStamp: vi.fn(),
  SelfHealingManager: vi.fn(),
  /*
  FNXC:MergeLandedRefVerdict 2026-11-28-07:40 (RUFU-1112): `commands/task.ts` now imports the landed-ref
  verdict and the two branch-resolution helpers it measures with, and `check-mock-completeness.mjs`
  requires every engine import of a mocked module to be named. None of them is CALLED here — the census
  builder takes its evaluator as an injected argument — so the stubs exist to keep the barrel mock
  complete, not to stand in for behavior.
  */
  isFailedNoVerdictPreMergeReviewResult: vi.fn(() => false),
  admitTaskToWip: vi.fn(),
  isFirstPlanningToWipAdmission: vi.fn(() => false),
  isInReviewMissingWorktreeSessionStartFailure: vi.fn(() => false),
  planTaskWorktreePath: vi.fn(),
  createFnAgent: vi.fn(),
  resolveIntegrationBranch: vi.fn(async () => "main"),
  resolveProjectNamespace: vi.fn(() => null),
  readLandedRefVanishedVerdict: vi.fn(),
}));
/*
The census builder touches neither dashboard nor engine at runtime, and loading their real barrels into
a unit test is exactly the transform cost the CLI suite's own quarantine history documents. Mock both
barrels the way `bin.test.ts` does, so this file stays a pure-function test of the census.
*/
vi.mock("@fusion/dashboard", () => ({}));
vi.mock("@fusion/dashboard/planning", () => ({
  createSession: vi.fn(),
  createTaskFromPlanSession: vi.fn(),
  ensureDurablePlanningSessionStore: vi.fn(),
  getSession: vi.fn(),
  submitResponse: vi.fn(),
  validateSession: vi.fn(),
  RateLimitError: class extends Error {},
  SessionNotFoundError: class extends Error {},
  InvalidSessionStateError: class extends Error {},
}));

type Outcome = keyof typeof STALE_VERDICT_LABEL_BY_OUTCOME;
/** The same fact shape the shared evaluator measures and reports. */
type Facts = LandedRefVerdictRead["facts"];

const COMPLETE = "done";

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1112",
    title: "Delivered card",
    description: "d",
    column: COMPLETE,
    status: "failed",
    error: "Command failed: git rev-parse --verify fusion/rufu-1112\nfatal: Needed a single revision\n",
    branch: "fusion/rufu-1112",
    baseBranch: "main",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    comments: [],
    steeringComments: [],
    enabledWorkflowSteps: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as unknown as Task;
}

/** Census deps for a card whose three facts and verdict are fixed: no store, no git, no repository. */
function depsFor(facts: Facts, outcome: Outcome, integrationBranch = "main"): StaleVerdictCensusDeps {
  return {
    completeColumnFor: async () => facts.completeColumnId,
    integrationBranchFor: () => integrationBranch,
    evaluate: async (_task, completeColumnId) => {
      const withLane = { ...facts, completeColumnId };
      return { outcome, facts: withLane };
    },
  };
}

/*
The shared case table. `facts` and `outcome` are the pair the engine-side ladder test asserts under
the same `name`; `expected` is the census label this file asserts. The three columns must agree, and
`expected` is never computed here — it is the label the census must land on for that verdict.
*/
const sharedCases: Array<{ name: string; facts: Facts; outcome: Outcome; expected: string }> = [
  {
    name: "delivered card, branch proven gone",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "landed-ref-vanished",
    expected: "false-verdict",
  },
  {
    name: "work not attributed on the integration branch",
    facts: { branchPresence: "absent", landedEvidence: "unproven", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
    expected: "legitimate-failure",
  },
  {
    name: "card not in its complete column",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: "in-review" },
    outcome: "not-landed",
    expected: "legitimate-failure",
  },
  {
    name: "task branch still present",
    facts: { branchPresence: "present", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
    expected: "legitimate-failure",
  },
  {
    name: "a no-changes-finalized row is not a delivery proof",
    facts: { branchPresence: "absent", landedEvidence: "no-changes-finalized", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "not-landed",
    expected: "legitimate-failure",
  },
  {
    name: "branch presence unreadable",
    facts: { branchPresence: "unknown", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "unknown",
    expected: "undecidable",
  },
  {
    name: "delivery attribution unreadable",
    facts: { branchPresence: "absent", landedEvidence: "unreadable", completeColumnId: COMPLETE, taskColumn: COMPLETE },
    outcome: "unknown",
    expected: "undecidable",
  },
  {
    name: "lane vocabulary unreadable",
    facts: { branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: null, taskColumn: COMPLETE },
    outcome: "unknown",
    expected: "undecidable",
  },
];

describe("stale-verdict-census labels rows through the shared verdict, not its own rule", () => {
  for (const testCase of sharedCases) {
    it(`labels "${testCase.name}" as ${testCase.expected}`, async () => {
      const rows = await buildStaleVerdictCensusRows([card()], depsFor(testCase.facts, testCase.outcome));

      expect(rows).toHaveLength(1);
      /*
      LINK 1 OF THE IDENTITY PROOF: the label is whatever the shared mapping says for the verdict the
      evaluator returned — the census never re-derives it from the facts a second time.
      */
      expect(rows[0]!.verdict).toBe(STALE_VERDICT_LABEL_BY_OUTCOME[testCase.outcome]);
      expect(rows[0]!.verdict).toBe(testCase.expected);
      expect(isStaleVerdictActionable(rows[0]!)).toBe(testCase.expected === "false-verdict");
    });
  }

  it("names every fact that could not be read in an undecidable row", async () => {
    const rows = await buildStaleVerdictCensusRows(
      [card()],
      depsFor({ branchPresence: "unknown", landedEvidence: "unreadable", completeColumnId: null, taskColumn: null }, "unknown"),
    );

    expect(rows[0]!.summary).toContain("could not read the complete-role column or the card's column or branch presence or delivery attribution");
    expect(rows[0]!.summary).toContain("The failure write stays.");
    expect(isStaleVerdictActionable(rows[0]!)).toBe(false);
  });

  it("leaves every card it examined byte-identical, because the census is read-only", async () => {
    const cards = [
      card({ id: "RUFU-535" }),
      card({ id: "RUFU-1113", column: "in-review" }),
    ];
    const before = JSON.parse(JSON.stringify(cards));

    const rows = await buildStaleVerdictCensusRows(
      cards,
      depsFor({ branchPresence: "absent", landedEvidence: "owned-commit", completeColumnId: COMPLETE, taskColumn: COMPLETE }, "landed-ref-vanished"),
    );

    expect(rows).toHaveLength(2);
    expect(JSON.parse(JSON.stringify(cards))).toEqual(before);
    const report = formatStaleVerdictCensusRows(rows, cards.length).join("\n");
    expect(report).toContain("2 card(s) carry a failure status with an error.");
    expect(report).toContain("2 false verdict(s) needing an operator; 0 legitimate failure(s); 0 undecidable.");
    expect(report).toContain("RUFU-535");
    expect(report).toContain("RUFU-1113");
  });

  it("says so when no candidate exists, rather than printing an empty table", async () => {
    const report = formatStaleVerdictCensusRows([], 0).join("\n");
    expect(report).toContain("0 card(s) carry a failure status with an error.");
    expect(report).toContain("None of them is the shape this census asks about.");
  });
});

describe("stale-verdict-census candidate selection", () => {
  it("asks only about rows that carry a failure verdict written as a pair", () => {
    const candidates = selectStaleVerdictCandidates([
      card({ id: "A", status: "failed", error: "boom" }),
      card({ id: "B", status: "failed", error: null }),
      card({ id: "C", status: "failed", error: "   " }),
      card({ id: "D", status: null, error: "boom" }),
      card({ id: "E", status: "blocked", error: "boom" }),
    ]);

    expect(candidates.map((task) => task.id)).toEqual(["A"]);
  });
});
