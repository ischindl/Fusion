import { afterEach, describe, expect, it, vi } from "vitest";
import { exec } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { PlanPremise, Task, TaskStore, WorkflowIr } from "@fusion/core";
import { admitTaskToWip, TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION } from "../execution/hold-release.js";
import { falsifyingCommitForPremise, resolveCardGitIdentity } from "../execution/plan-premise-tree.js";
import { checkPlanPremises } from "../execution/plan-premise-check.js";
import {
  TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION,
  TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION,
} from "../execution/plan-premise-ladder.js";

/*
FNXC:PlanPremiseCardTree 2026-09-27 (STAS-282):
Measured production defect: release evaluated a card's premises against `TaskStore.getRootDir()`'s
working tree. That checkout is whatever the machine happens to hold — verified on disk for STAS-264:
a detached HEAD at another open card's tip, so premises read a stranger's tree. Two consequences: a
card whose work had already landed could not be released, and — worse — the engine could not tell
"my plan is false" from "my plan came true", so it could re-plan and re-implement finished work.

These tests are the wallclock reproduction of both directions, in throwaway real repositories:
  • the fact must come from the CARD's own committed identity, never the shared checkout or any
    uncommitted or unrelated directory (a premise source that an operator's `git checkout` can move
    is not a fact source);
  • falsification by the card's OWN commit set is `premise-invalidated-by-delivery` — promotable,
    logged once, no episode, no replan, because a replan of delivered work duplicates the delivery;
  • falsification by an UPSTREAM commit stays loudly `stale` and names the commit, because that plan
    really is false and the ladder's hold → replan → park rungs exist for it.
The two verdicts must not look alike: a self-refuting premise is the only kind no executor retry can
fix, and a genuinely stale plan must never be laundered into a release.
*/

const execAsync = promisify(exec);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const git = async (args: string, cwd: string): Promise<string> =>
  (await execAsync(`git ${args}`, { cwd, encoding: "utf-8" })).stdout.trim();

async function write(root: string, relative: string, text: string): Promise<void> {
  const target = path.join(root, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text, "utf-8");
}

async function commit(root: string, message: string): Promise<string> {
  await git("add -A", root);
  await git(`commit -qm ${JSON.stringify(message)}`, root);
  return await git("log -1 --format=%s", root);
}

/** A commit carrying the engine's own attribution trailer, which is how a real card's delivery is recorded. */
async function commitFor(root: string, message: string, taskId: string): Promise<string> {
  await git("add -A", root);
  await git(`commit -qm ${JSON.stringify(message)} -m ${JSON.stringify(`Fusion-Task-Id: ${taskId}`)}`, root);
  return await git("log -1 --format=%s", root);
}

/** A real repository on `main` carrying `files`, so the shared checkout has a committed baseline. */
async function createRepo(files: Record<string, string>, message = "chore: base"): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "stas282-card-tree-"));
  tempDirs.push(root);
  await git("init -q -b main .", root);
  await git("config user.email test@example.com", root);
  await git("config user.name Test User", root);
  for (const [relative, text] of Object.entries(files)) await write(root, relative, text);
  await commit(root, message);
  return root;
}

const ALPHA_PRESENT = '{"kind":"text-present","path":"src/App.tsx","literal":"alphaUpdatesEnabled"}';
const BETA_PRESENT = '{"kind":"text-present","path":"src/Beta.tsx","literal":"betaUpdatesEnabled"}';
const ALERT_ABSENT = '{"kind":"text-absent","path":".env.example","literal":"ALERT_SLACK_TEAM_ID"}';
const FLAG_ON = "export const alphaUpdatesEnabled = true;\n";
const FLAG_OFF = "export const footer = true;\n";
const BETA_ON = "export const betaUpdatesEnabled = true;\n";
const BETA_OFF = "export const betaRetired = true;\n";

function premiseTask(bullets: string[], fields: Partial<Task> = {}): Task {
  const now = new Date("2026-09-27T00:00:00.000Z").toISOString();
  return {
    id: "FN-282-T",
    title: "planned card",
    description: "planned card",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: now,
    updatedAt: now,
    prompt: `# Task\n\n## Plan Premises\n\n${bullets.map((bullet) => `- ${bullet}`).join("\n")}\n\n## Steps\n\n1. do the thing\n`,
    ...fields,
  } as Task;
}

/* The release door reads column traits, so the target column must really count toward WIP — a
   premise-less ir would make every door below release vacuously. */
const ir = {
  version: "v2", id: "test", name: "test",
  columns: [
    { id: "todo", name: "Planning", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "doing", name: "Doing", traits: [{ trait: "wip" }] },
  ],
  nodes: [], edges: [],
} as unknown as WorkflowIr;

/** The release door's store surface: atomic move + the two History writers the ladder uses. */
function releaseDoor(task: Task, root: string) {
  const storeMirror = { _value: task };
  // Real revision semantics for the evidence document: every accepted write bumps the revision, so a
  // door pass that re-wrote identical evidence would be visible as a growing revision count.
  const documents = new Map<string, { content: string; revision: number }>();
  const reserve = vi.fn(() => ({ release: vi.fn() }));
  const allocate = vi.fn(() => path.join(root, ".worktrees", "fn-282"));
  const moveTaskIf = vi.fn(async (_id: string, target: string, predicate: (candidate: Task) => Promise<boolean> | boolean, options?: { allocateWorktree?: (names: Set<string>) => string }) => {
    if (!(await predicate(storeMirror._value))) return { task: storeMirror._value, moved: false };
    options?.allocateWorktree?.(new Set());
    storeMirror._value.column = target;
    return { task: storeMirror._value, moved: true };
  });
  const store = {
    getRootDir: () => root,
    getSettings: async () => ({ maxConcurrent: 3 }),
    updateTaskAtomic: async (id: string, updater: (candidate: Task) => Partial<Task> | null | undefined | Promise<Partial<Task> | null | undefined>) => {
      if (storeMirror._value.id !== id) return null;
      const patch = await updater(storeMirror._value);
      if (!patch) return null;
      const metadata = patch.sourceMetadataPatch;
      if (metadata) {
        const merged = { ...(storeMirror._value.sourceMetadata ?? {}) };
        for (const [key, value] of Object.entries(metadata)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        storeMirror._value.sourceMetadata = merged;
      }
      const { sourceMetadataPatch: _patch, ...fields } = patch;
      Object.assign(storeMirror._value, fields);
      return storeMirror._value;
    },
    logEntry: vi.fn(async (_id: string, message: string) => {
      task.log.push({ timestamp: new Date().toISOString(), message } as never);
    }),
    // Mirrors the real store's once-seam: the same dedupeKey within windowMs appends nothing.
    logEntryOnce: vi.fn(async (_id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
      const cutoff = Date.now() - input.windowMs;
      const duplicate = task.log.some((entry: { dedupeKey?: string; timestamp?: string }) =>
        entry.dedupeKey === input.dedupeKey && Date.parse(entry.timestamp ?? "") >= cutoff);
      if (duplicate) return;
      task.log.push({ timestamp: new Date().toISOString(), action: input.action, outcome: input.outcome, dedupeKey: input.dedupeKey } as never);
    }),
    moveTaskIf,
    getTaskDocument: async (_id: string, key: string) => {
      const stored = documents.get(key);
      return stored ? { key, content: stored.content, revision: stored.revision } : null;
    },
    upsertTaskDocument: vi.fn(async (_id: string, input: { key: string; content: string }) => {
      const next = { key: input.key, content: input.content, revision: (documents.get(input.key)?.revision ?? 0) + 1 };
      documents.set(input.key, next);
      return next;
    }),
  } as unknown as TaskStore;
  const deps = { now: Date.now, reserveSlot: reserve, allocateWorktree: allocate };
  const logActions = (action: string) => task.log.filter((entry: { action?: string }) => entry.action === action).length;
  return { store, deps, moveTaskIf, logActions, documents };
}

describe("premise truth is the card's committed identity, never the shared checkout", () => {
  it("verifies a premise that is true at the card's branch tip while the project checkout disagrees", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_ON);
    await commit(root, "feat: alpha flag");
    await git("checkout -q main", root);

    const card = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const door = releaseDoor(card, root);
    expect(await checkPlanPremises(door.store, card)).toMatchObject({ outcome: "satisfied", premiseViolations: [] });
    expect(await admitTaskToWip(door.store, door.deps, card, "doing", ir)).toMatchObject({ released: true, task: { column: "doing" } });

    // The same premise on the tree the old code read: the shared checkout really does disagree, so
    // this release can only come from the card's own identity — and a card with no commits of its
    // own still legitimately evaluates against its declared base.
    const baseCard = premiseTask([ALPHA_PRESENT]);
    const baseDoor = releaseDoor(baseCard, root);
    const baseVerdict = await checkPlanPremises(baseDoor.store, baseCard);
    expect(baseVerdict).toMatchObject({ outcome: "stale" });
    expect(baseVerdict.detail).toContain("literal not found in file");
  }, 30_000);

  it("reads the card's own worktree HEAD when the card owns that worktree", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_ON);
    await commit(root, "feat: alpha flag");
    const worktree = `${root}-wt`;
    tempDirs.push(worktree);
    // The card's checkout frozen at the commit it is actually running (a detached linked worktree is
    // exactly what the engine provisions), then the branch pointer moves past it.
    await git(`worktree add -q --detach ${JSON.stringify(worktree)} fusion/fn-282`, root);
    await git("checkout -q main", root);
    await write(root, "src/flag.ts", "export const alphaFlagRemoved = true;\n");
    await commit(root, "feat: retire the alpha flag");
    await git("branch -f fusion/fn-282 main", root);

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282", worktree });
    const door = releaseDoor(task, root);
    // Worktree HEAD carries the fact; the moved branch pointer does not. Only the worktree answer is
    // "satisfied", so this pins WHICH commit was read, not just that a read happened.
    expect(await checkPlanPremises(door.store, task)).toMatchObject({ outcome: "satisfied" });

    const withoutCheckout = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const branchVerdict = await checkPlanPremises(releaseDoor(withoutCheckout, root).store, withoutCheckout);
    expect(branchVerdict).toMatchObject({ outcome: "stale" });
    expect(branchVerdict.detail).toContain("card branch fusion/fn-282");
  }, 30_000);

  it("treats an uncommitted working-tree edit as no evidence at all", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });
    // The exact production accident: somebody edits the shared checkout (or forgets a dirty file)
    // and a filesystem read would call that a verified fact.
    await write(root, "src/App.tsx", FLAG_ON);

    const task = premiseTask([ALPHA_PRESENT]);
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict).toMatchObject({ outcome: "stale" });
    expect(verdict.detail).toContain("literal not found in file");
  }, 30_000);

  it("answers an absence premise from the tree, both for a missing file and a missing literal", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    const check = async (bullet: string) => {
      const task = premiseTask([bullet]);
      return await checkPlanPremises(releaseDoor(task, root).store, task);
    };

    // A literal the committed file never carried is absent, and so is a file the commit never contained.
    await expect(check('{"kind":"text-absent","path":"src/App.tsx","literal":"removedSetting"}')).resolves.toMatchObject({
      outcome: "satisfied",
      premiseViolations: [],
    });
    await expect(check('{"kind":"text-absent","path":"src/Deleted.tsx","literal":"anything"}')).resolves.toMatchObject({
      outcome: "satisfied",
      premiseViolations: [],
    });
    // The same kind refuses when the committed bytes do carry the literal — the reason names the finding,
    // not the path, so an operator can tell "wrong file" from "wrong plan".
    await expect(check('{"kind":"text-absent","path":"src/App.tsx","literal":"alphaUpdatesEnabled"}')).resolves.toMatchObject({
      outcome: "stale",
      premiseViolations: [{ premise: { kind: "text-absent", path: "src/App.tsx", literal: "alphaUpdatesEnabled" }, reason: "literal found in file" }],
    });
  }, 30_000);

  it("writes nothing anywhere while evaluating — the repair is the plan, never the tree", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    // The temptation this verdict exists to refuse: a premise whose only apparent "fix" is deleting
    // delivered content. Evaluation has to report it false while leaving no trace of itself.
    await write(root, "src/App.tsx", FLAG_OFF);
    await commit(root, "feat: retire the alpha flag");
    await write(root, "src/App.tsx", FLAG_ON);

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const statusBefore = await git("status --porcelain", root);
    const refsBefore = await git("show-ref", root);
    const headBefore = await git("rev-parse HEAD", root);
    // There really is an uncommitted edit here for a writing evaluator to "clean up".
    expect(statusBefore).not.toBe("");

    expect(await checkPlanPremises(releaseDoor(task, root).store, task)).toMatchObject({
      outcome: "premise-invalidated-by-delivery",
    });

    expect(await git("status --porcelain", root)).toBe(statusBefore);
    expect(await git("show-ref", root)).toBe(refsBefore);
    expect(await git("rev-parse HEAD", root)).toBe(headBefore);
  }, 30_000);

  it("refuses a worktree path that is not a linked worktree of the project repository", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });
    const unrelated = await createRepo({ "src/App.tsx": FLAG_ON }, "chore: somebody else's repository");

    const task = premiseTask([ALPHA_PRESENT], { worktree: unrelated });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict).toMatchObject({ outcome: "stale" });
    expect(verdict.detail).toContain("literal not found in file");
  }, 30_000);
});

describe("delivery-invalidated premises are a distinct verdict and never a replan", () => {
  it("reports premise-invalidated-by-delivery when the card's own commit removes the assumed fact", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const culprit = await commit(root, "feat: retire the alpha flag");

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    // Names the invalidating commit so the operator can see WHY the plan and the delivery disagree.
    expect(verdict.detail).toContain(culprit);
    expect(verdict.detail).toMatch(/[0-9a-f]{7,40}/);
    expect(verdict.premiseViolations).toHaveLength(1);
    // The fingerprint is the prompt hash: the episode identity must not churn across evaluations.
    expect(verdict.promptFingerprint).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it("releases and logs once: no episode, no needs-replan, no refusal History entry", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const culprit = await commit(root, "feat: retire the alpha flag");

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: true, task: { column: "doing" } });
    // The card is promotable and was never bounced back for re-implementation.
    expect(task.column).toBe("doing");
    expect(task.status).toBeNull();
    expect(task.error ?? null).toBeNull();
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(0);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(1);
    expect(task.log.some((entry: { outcome?: string }) => (entry.outcome ?? "").includes(culprit))).toBe(true);
    expect(door.deps.reserveSlot).toHaveBeenCalledOnce();
    expect(door.deps.allocateWorktree).toHaveBeenCalledOnce();
    // Requirement 3's premium: the same evidence as a readable card document, naming the premise it
    // says to amend and the commit that consumed it.
    const evidence = door.documents.get("premise-invalidated");
    expect(evidence?.content).toContain("text-present");
    expect(evidence?.content).toContain("literal not found in file");
    expect(evidence?.content).toContain(culprit);
    expect(evidence?.content).toMatch(/[0-9a-f]{7,40}/);
    expect(evidence?.revision).toBe(1);
  }, 30_000);

  /*
  STAS-264's premise P4, reproduced exactly: the card's deliverable is a documented config line in
  `.env.example`, and its plan asserts that literal is absent. Such a premise can never hold on any tree
  that carries the delivery, so the only honest verdict is the delivery-invalidated one — and the only
  honest remedy is amending the plan. A "fix" that deletes the delivered documentation would re-do the
  card, which is why this test asserts the delivered line survives untouched.
  */
  it("releases the incident shape: the delivery is the very config text a text-absent premise forbids", async () => {
    const root = await createRepo({ ".env.example": "SLACK_WEBHOOK=https://example.com/hook\n" });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, ".env.example", "SLACK_WEBHOOK=https://example.com/hook\n# ALERT_SLACK_TEAM_ID=T_000000000000000000000000\n");
    const culprit = await commit(root, "feat: make unconfigured alerting an inspectable startup mode");

    const task = premiseTask(['{"kind":"text-absent","path":".env.example","literal":"ALERT_SLACK_TEAM_ID"}'], { branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);

    expect(result).toMatchObject({ released: true, task: { column: "doing" } });
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(1);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(0);
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    const evidence = door.documents.get("premise-invalidated");
    expect(evidence?.content).toContain("text-absent");
    expect(evidence?.content).toContain("literal found in file");
    // The plan is what gets amended: the delivered documentation block stands, uncommitted and unedited.
    expect(await git("show HEAD:.env.example", root)).toContain("ALERT_SLACK_TEAM_ID");
    expect(await git("status --porcelain", root)).toBe("");
    expect(evidence?.content).toContain(culprit);
  }, 30_000);

  it("keeps the evidence at one History entry and the episode absent across repeated door passes", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    await commit(root, "feat: retire the alpha flag");

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    // A lost move race keeps the card in `todo`, so the door evaluates the same verdict again; the
    // evidence must not stack and the ladder must never see this card.
    door.moveTaskIf.mockImplementation(async (_id: string, _target: string, predicate: (candidate: Task) => Promise<boolean> | boolean) =>
      (await predicate(task)) ? { task, moved: false } : { task, moved: false });
    await expect(admitTaskToWip(door.store, door.deps, task, "doing", ir)).resolves.toMatchObject({ released: false });
    await expect(admitTaskToWip(door.store, door.deps, task, "doing", ir)).resolves.toMatchObject({ released: false });
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(1);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(0);
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    // Identical evidence must not grow document history either — one revision, one write.
    expect(door.documents.get("premise-invalidated")?.revision).toBe(1);
    expect(door.store.upsertTaskDocument).toHaveBeenCalledOnce();
  }, 30_000);
});

describe("upstream falsification stays loudly plan-stale", () => {
  it("reports stale for a premise a foreign upstream commit destroyed, naming that commit, and keeps the ladder", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/other.ts", "export const other = 1;\n");
    await commit(root, "feat: unrelated card work");
    await git("checkout -q main", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const upstream = await commit(root, "chore: upstream retires the alpha flag");
    await git("checkout -q fusion/fn-282", root);
    await git("merge -q main --no-edit -m 'Merge main'", root);

    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // The tip the card is evaluated at DOES lack the fact, but the destroying commit sits below the
    // merge-base: the card never claimed that change, so its plan is genuinely false.
    expect(verdict.outcome).toBe("stale");
    expect(verdict.detail).toContain(upstream);
    expect(verdict.premiseViolations).toEqual([
      { premise: { kind: "text-present", path: "src/App.tsx", literal: "alphaUpdatesEnabled" }, reason: expect.stringContaining("literal not found") },
    ]);

    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
    expect(task.column).toBe("todo");
    expect(task.sourceMetadata?.planPremiseRejection).toMatchObject({ refusalCount: 1, escalation: "hold" });
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(1);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(0);
  }, 30_000);
});

describe("an unresolvable card identity fails closed", () => {
  it("reports unavailable when neither a worktree, a branch, nor the declared base resolves", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    const task = premiseTask([ALPHA_PRESENT], { branch: "fusion/ghost-card", baseBranch: "ghost/base" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("unavailable");
    expect(verdict.detail).toContain("git identity");

    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-unavailable" });
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(task.column).toBe("todo");
  }, 30_000);
});

/*
FNXC:PlanPremiseLandedLineage 2026-09-27 (STAS-282):
The shape a card is left in once its work has LANDED — merged into the base and its branch deleted —
has no unique commit set left at all: the identity ladder falls through a dead worktree path and a
dead branch ref to the declared base, so a range-only attribution finds nothing of its own and calls
the delivery's own commit "upstream". That is the loudest possible failure of this fix: the finished
card is re-planned and re-implemented, which is consequence #2 of the original defect. The card's
commit still names the card — `Fusion-Task-Id:` is the engine's own attribution convention — so the
landed lineage is provable, and the verdict must say "the plan is what is false here".
*/
describe("a premise the card invalidated stays delivery-invalidated after the delivery lands", () => {
  it("classifies the landed shape (delivery merged into the base, branch deleted) as delivery-invalidated, never plan-stale", async () => {
    const root = await createRepo({ ".env.example": "SLACK_WEBHOOK=https://example.com/hook\n" });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, ".env.example", "SLACK_WEBHOOK=https://example.com/hook\n# ALERT_SLACK_TEAM_ID=T_000000000000000000000000\n");
    const delivered = await commitFor(root, "feat: make unconfigured alerting an inspectable startup mode", "FN-282");
    // The delivery lands and the branch goes away: the card keeps a branch pointer that no longer
    // resolves and no worktree, so the evaluated identity IS the base that now carries the delivery.
    await git("checkout -q main", root);
    await git("merge -q fusion/fn-282 --no-edit -m 'Merge fusion/fn-282'", root);
    await git("branch -d fusion/fn-282", root);

    const task = premiseTask([ALERT_ABSENT], { id: "FN-282", branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(delivered);
    expect(verdict.detail).toMatch(/[0-9a-f]{7,40}/);

    // The consequence this exists to prevent: the landed card is promotable, never re-planned.
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: true, task: { column: "doing" } });
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(1);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(0);
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    const evidence = door.documents.get("premise-invalidated");
    expect(evidence?.content).toContain(delivered);
    // The landed delivery is not re-doable: the documentation block the card shipped still stands.
    expect(await git("show main:.env.example", root)).toContain("ALERT_SLACK_TEAM_ID");
  }, 30_000);

  it("names the foreign card that consumed the fact instead of charging this card's ladder", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/other-card", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const foreign = await commitFor(root, "feat: retire the alpha flag", "FN-999");
    await git("checkout -q main", root);
    await git("merge -q fusion/other-card --no-edit -m 'Merge fusion/other-card'", root);

    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    Same landed position, different owner: this card never delivered that change. It used to fall into
    the drift arm and burn the plan ladder over a fact it did not cause; the proven foreign attribution
    now routes it to the foreign class, which refuses WITHOUT a ladder charge and names the consuming
    card. The own-delivery disposition is untouched - this is the case that gate provably cannot reach.
    */
    const task = premiseTask([ALPHA_PRESENT], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("premise-invalidated-by-foreign-delivery");
    expect(verdict.detail).toContain(foreign);
    expect(verdict.detail).toContain("FN-999");
    expect(verdict.premiseViolations).toHaveLength(1);

    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-foreign-delivery" });
    // The refusal charges nothing: no episode, no status, no error, one announcing History sentence.
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(task.status).toBeNull();
    expect(task.error ?? null).toBeNull();
    expect(door.logActions(TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION)).toBe(1);
    expect(door.logActions(TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION)).toBe(0);
  }, 30_000);

  it("names both classes when one premise set contains a delivered and an upstream falsification, and stays on the loud route", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON, "src/Beta.tsx": BETA_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const ownDelivery = await commitFor(root, "feat: retire the alpha flag", "FN-282");
    await git("checkout -q main", root);
    await write(root, "src/Beta.tsx", BETA_OFF);
    const upstream = await commit(root, "chore: upstream retires the beta flag");
    await git("checkout -q fusion/fn-282", root);
    await git("merge -q main --no-edit -m 'Merge main'", root);

    const task = premiseTask([ALPHA_PRESENT, BETA_PRESENT], { id: "FN-282", branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // Loud wins: one genuinely false premise is enough to refuse, and the card's own delivered part
    // must be named too — otherwise the re-plan it is handed re-implements work that already exists.
    expect(verdict.outcome).toBe("stale");
    expect(verdict.premiseViolations).toHaveLength(2);
    expect(verdict.detail).toContain(upstream);
    expect(verdict.detail).toContain(ownDelivery);

    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
    expect(task.sourceMetadata?.planPremiseRejection).toMatchObject({ refusalCount: 1 });
  }, 30_000);
});

/*
FNXC:PlanPremiseWorkspaceIdentity 2026-10-05-18:57 (RUFU-570):
Measured on project saneca: a workspace project's root (`/home/schindler/saneca-ws`) is a CONTAINER of
sibling repositories and answers `rev-parse` with "fatal: not a git repository", so the declared-base
rung of the identity ladder — the last rung, and the only one a card with no worktree and no branch
reaches — raised for every premise-bearing card in such a workspace. Because the same helper backs the
scheduler sweep, automatic admission, operator promote, and event release, the card was unadmittable by
every documented verb, and `fn task retry` could not re-dispatch it either.
These four cases are the whole contract: a single-repo checkout resolves from the root EXACTLY as it
always has (that path must not regress), a container resolves from the member that carries the base,
and a container in which no member carries the base still refuses — naming the base, saying the root is
not a git repository, and listing the members searched, so the refusal is actionable. A member the card
names that is not on disk is called out separately: reading some other sibling instead would be a
silent wrong answer, which is worse than the bug being fixed.
*/
describe("a workspace container root resolves identity from its member repositories", () => {
  /** A real repository at an exact path, so a container can hold several members. */
  async function createRepoAt(root: string, relative: string, files: Record<string, string>): Promise<string> {
    const repo = path.join(root, relative);
    await mkdir(repo, { recursive: true });
    await git("init -q -b main .", repo);
    await git("config user.email test@example.com", repo);
    await git("config user.name Test User", repo);
    for (const [file, text] of Object.entries(files)) await write(repo, file, text);
    await commit(repo, "chore: base");
    return repo;
  }

  /** A container directory that is NOT a git repository, holding `members`. */
  async function createContainer(members: Record<string, Record<string, string>>): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), "rufu570-container-"));
    tempDirs.push(root);
    for (const [member, files] of Object.entries(members)) await createRepoAt(root, member, files);
    return root;
  }

  /** The identity ladder's own seam: the release door, scheduler, promote, and release all call it. */
  const identityOf = async (root: string, fields: Partial<Task> = {}) =>
    await resolveCardGitIdentity(
      { getRootDir: () => root, getSettings: async () => ({}) } as unknown as TaskStore,
      premiseTask([ALPHA_PRESENT], fields),
    );

  it("resolves a single-repo card from the project root, exactly as before", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });
    const result = await identityOf(root, { baseBranch: "main" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.identity.source).toBe("declared-base");
    expect(result.identity.repo).toBe(root);
    expect(result.identity.ref).toBe("main");
  }, 30_000);

  it("resolves the declared base from the member repository when the root is only a container", async () => {
    const root = await createContainer({
      "lager-manager": { "src/App.tsx": FLAG_OFF },
      saneca: { "src/App.tsx": FLAG_OFF },
    });
    // The premise of the whole card: the root itself answers no git probe at all.
    await expect(git("rev-parse --is-inside-work-tree", root)).rejects.toThrow();

    const result = await identityOf(root, { baseBranch: "main" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Every git read now runs in a real repository, never in the container.
    expect(result.identity.source).toBe("declared-base");
    expect(result.identity.repo).not.toBe(root);
    expect([path.join(root, "lager-manager"), path.join(root, "saneca")]).toContain(result.identity.repo);
    // The caller can read the committed tree out of the repository it was handed.
    expect(await git(`ls-tree -r --name-only ${result.identity.commit}`, result.identity.repo)).toContain("src/App.tsx");
  }, 30_000);

  it("fails closed naming the base and the members tried when no member carries the base", async () => {
    const root = await createContainer({
      "lager-2026": { "src/App.tsx": FLAG_OFF },
      "lager-manager": { "src/App.tsx": FLAG_OFF },
    });

    const result = await identityOf(root, { baseBranch: "ghost/base" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toContain("git identity");
    expect(result.detail).toContain("ghost/base");
    expect(result.detail).toContain("not a git repository");
    expect(result.detail).toContain("lager-2026");
    expect(result.detail).toContain("lager-manager");
  }, 30_000);

  it("refuses a card naming a member the workspace does not have instead of silently reading another", async () => {
    const root = await createContainer({ saneca: { "src/App.tsx": FLAG_OFF } });

    const result = await identityOf(root, {
      baseBranch: "ghost/base",
      workspaceWorktrees: { "lager-x": { worktreePath: path.join(root, "lager-x"), branch: "fusion/fn-282-t" } },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toContain("git identity");
    expect(result.detail).toContain("not a git repository");
    expect(result.detail).toContain("lager-x");
  }, 30_000);

  /*
  FNXC:PlanPremiseWorkspaceReRoot 2026-10-05-19:14 (RUFU-570):
  Resolving identity in a member is only half the fix: the premise PATH is written from the project
  root, so `lager-manager/src/main/java/X.java` and the member's own `src/main/java/X.java` are the
  same file. Measuring the written path inside the member would call a true fact false for every
  member-prefixed premise in a workspace — which is the `stale` route into the episode-hold-park
  ladder, i.e. a wedge for a card whose only defect is that its plan was written from the other end of
  the path. These cases pin the strip, the refusal to guess, the KIND an unresolvable re-rooted path
  produces, and that a single-repo card pays nothing at all.
  */
  /** The release-gate verdict, which is what the scheduler, promote, and event release all branch on. */
  const verdictOf = async (root: string, bullet: string, fields: Partial<Task> = {}) =>
    await checkPlanPremises(
      { getRootDir: () => root, getSettings: async () => ({}) } as unknown as TaskStore,
      premiseTask([bullet], fields),
    );

  it("measures a member-prefixed premise inside that member after stripping the member name", async () => {
    const root = await createContainer({
      "lager-manager": { "src/main/java/X.java": FLAG_ON },
    });

    const prefixed = '{"kind":"text-present","path":"lager-manager/src/main/java/X.java","literal":"alphaUpdatesEnabled"}';
    const verdict = await verdictOf(root, prefixed);
    // Same file, two spellings: the member's committed tree really does carry the fact.
    expect(verdict).toMatchObject({ outcome: "satisfied", premiseViolations: [] });

    // And the spelling that is false in that member stays refutable — the strip did not make premises
    // unfalsifiable, it only moved the read to the repository the path named.
    const missing = '{"kind":"text-present","path":"lager-manager/src/main/java/X.java","literal":"noSuchFlag"}';
    expect(await verdictOf(root, missing)).toMatchObject({ outcome: "stale" });
  }, 30_000);

  it("evaluates an unprefixed or other-member path exactly as written instead of guessing a sibling", async () => {
    const root = await createContainer({
      "aaa-shell": { "README.md": "shell only\n" },
      "lager-manager": { "src/App.tsx": FLAG_ON },
    });

    // No member prefix: read literally, out of whichever repository the identity resolved in.
    const bare = await verdictOf(root, ALPHA_PRESENT);
    expect(bare.outcome).toBe("stale");
    expect(JSON.stringify(bare.premiseViolations)).not.toContain("resolved inside workspace member");

    // Names a member that is not the one the identity resolved in: NOT re-rooted into it. Reading the
    // named sibling anyway would be a silent guess about which repository the card meant.
    const otherMember = await verdictOf(root, '{"kind":"file-exists","path":"lager-manager/src/App.tsx"}');
    expect(otherMember.outcome).toBe("stale");
    expect(JSON.stringify(otherMember.premiseViolations)).not.toContain("resolved inside workspace member");
  }, 30_000);

  it("reports a re-rooted path that is absent as stale, naming the written and the resolved path", async () => {
    const root = await createContainer({ "lager-manager": { "src/App.tsx": FLAG_OFF } });

    const verdict = await verdictOf(root, '{"kind":"file-exists","path":"lager-manager/src/Gone.java"}');
    /*
    `stale`, asserted on purpose. The engine DID look, inside the right repository at the right commit,
    and got a definitive "not there" — the same fact that has always been `stale` for a single-repo
    card. `unavailable` would claim it could not look, which releases the refusal with no episode and no
    replan, so the card would be retried forever on a plan nobody is ever asked to correct.
    */
    expect(verdict.outcome).toBe("stale");
    expect(verdict.detail).toContain("lager-manager/src/Gone.java");
    expect(verdict.detail).toContain("resolved inside workspace member \"lager-manager\" as \"src/Gone.java\"");
    // The episode signature stays keyed to the path the plan actually states.
    expect(verdict.premiseViolations[0]?.premise.path).toBe("lager-manager/src/Gone.java");
  }, 30_000);

  it("leaves a single-repo card on the untouched path and reason", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_OFF });

    const verdict = await verdictOf(root, ALPHA_PRESENT, { baseBranch: "main" });
    expect(verdict.outcome).toBe("stale");
    // Byte-identical reason and identity clause: no member, no re-root, no extra wording.
    expect(verdict.premiseViolations[0]?.reason).toBe("literal not found in file");
    expect(verdict.detail).toMatch(/Evaluated at declared base main at [0-9a-f]{8}/);
    expect(verdict.detail).not.toContain("resolved inside workspace member");
  }, 30_000);
});

/*
FNXC:PlanPremiseFalsifier 2026-10-19-08:59 (RUFU-727):
Live instance, measured on board 4040 against main 7342c6e705: RUFU-698's own commit b7bfb9243a
deleted the `getFinalClaimSnapshot` block and the assumed `enrichedTopLevelAgentTasksFromStore(...)`
signature its plan stated, and ADDED the `rotated-deferred` marker its own `text-absent` premise
forbade. Every one of those facts was destroyed by that single commit — and every one of them was
attributed to RUFU-718, because attribution read `git log -1 -- <path>`: the most recent commit that
touched the FILE. All three violations landed in the upstream arm, the verdict degraded from
`premise-invalidated-by-delivery` (which releases with evidence, STAS-282) to `stale`, and the ladder
began burning a shipped, production-running card toward a terminal park whose only exits were
"rewrite the plan" or "delete the card".

The invariant these cases pin is that attribution follows the PREMISE, not the file's edit history —
across both premise directions (a fact removed, a forbidden marker added, a file deleted), across both
verdict arms (the card's own falsifier releases, a stranger's stays loud and is named exactly), and in
the mixed set where one class must not launder the other. The last case is the anti-fabrication wall:
when git cannot prove a falsifier, the card must not be released.
*/
describe("falsification is attributed to the commit that turned the premise false, not the last file editor", () => {
  const verdictOf = async (root: string, bullets: string[], fields: Partial<Task> = {}) => {
    const task = premiseTask(bullets, fields);
    return await checkPlanPremises(releaseDoor(task, root).store, task);
  };

  /** Land a card's branch on `main` and delete the branch: the delivered position RUFU-698 sits in. */
  async function land(root: string, branch: string): Promise<void> {
    await git("checkout -q main", root);
    await git(`merge -q ${branch} --no-edit -m 'Merge ${branch}'`, root);
    await git(`branch -d ${branch}`, root);
  }

  it("attributes a landed delivery whose file an unrelated commit later edited (RUFU-698's shape)", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const ownDelivery = await commitFor(root, "perf: derive capacity facts once per pass", "FN-282");
    await land(root, "fusion/fn-282");
    // The mask: a DIFFERENT card edits the same file afterwards without touching the assumed literal.
    await write(root, "src/App.tsx", `${FLAG_OFF}// explained by a later fix\n`);
    const mask = await commitFor(root, "fix: name the admission reason", "FN-718");

    const task = premiseTask([ALPHA_PRESENT], { id: "FN-282", branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // The last file editor names another card, so recency alone could only say "upstream".
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(ownDelivery);
    expect(verdict.detail).not.toContain(mask);

    // And the consequence the mis-attribution caused: the finished card is releasable, never re-planned.
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: true, task: { column: "doing" } });
    expect(door.logActions(TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION)).toBe(1);
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
  }, 30_000);

  it("attributes the delivered marker a text-absent premise forbids, behind the same mask", async () => {
    // The opposite direction: the card ADDS the thing its plan asserted absent, then somebody else
    // edits the same file. RUFU-698's `rotated-deferred` premise is exactly this shape.
    const root = await createRepo({ ".env.example": "SLACK_WEBHOOK=https://example.com/hook\n" });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, ".env.example", "SLACK_WEBHOOK=https://example.com/hook\n# ALERT_SLACK_TEAM_ID=T_000000000000000000000000\n");
    const ownDelivery = await commitFor(root, "feat: make unconfigured alerting inspectable", "FN-282");
    await land(root, "fusion/fn-282");
    await write(root, ".env.example", "SLACK_WEBHOOK=https://example.com/hook\n# ALERT_SLACK_TEAM_ID=T_000000000000000000000000\nTZ=UTC\n");
    const mask = await commitFor(root, "fix: pin the deployment timezone", "FN-718");

    const verdict = await verdictOf(root, [ALERT_ABSENT], { id: "FN-282", branch: "fusion/fn-282" });
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(ownDelivery);
    expect(verdict.detail).not.toContain(mask);
  }, 30_000);

  it("names the stranger that destroyed the fact, not the stranger that edited the file last", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    // An upstream card falsifies the plan, then a third card touches the file for an unrelated reason.
    await write(root, "src/App.tsx", FLAG_OFF);
    const destroyer = await commit(root, "chore: upstream retires the alpha flag");
    await write(root, "src/App.tsx", `${FLAG_OFF}// unrelated later edit\n`);
    const lastEditor = await commit(root, "chore: upstream comments the retired flag");

    const task = premiseTask([ALPHA_PRESENT], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // This plan really is false, so it keeps its replan — but it is refused in the name of the commit
    // that actually made it false, which is what makes the refusal actionable.
    expect(verdict.outcome).toBe("stale");
    expect(verdict.detail).toContain(destroyer);
    expect(verdict.detail).not.toContain(lastEditor);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
  }, 30_000);

  it("keeps a masked delivery and a genuine upstream drift in one premise set on the loud route, naming both", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON, "src/Beta.tsx": BETA_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const ownDelivery = await commitFor(root, "feat: retire the alpha flag", "FN-282");
    await land(root, "fusion/fn-282");
    // Upstream drift on the second premise, and the mask on the card's own file.
    await write(root, "src/Beta.tsx", BETA_OFF);
    const upstream = await commit(root, "chore: upstream retires the beta flag");
    await write(root, "src/App.tsx", `${FLAG_OFF}// unrelated later edit\n`);
    const mask = await commitFor(root, "fix: name the admission reason", "FN-718");

    const task = premiseTask([ALPHA_PRESENT, BETA_PRESENT], { id: "FN-282", branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // Precise attribution must not turn a mixed set into a release: one genuinely false premise still
    // refuses, and the card's own delivered half still has to be named so the replan cannot redo it.
    expect(verdict.outcome).toBe("stale");
    expect(verdict.premiseViolations).toHaveLength(2);
    expect(verdict.detail).toContain(upstream);
    expect(verdict.detail).toContain(ownDelivery);
    expect(verdict.detail).toContain("Part of it is this card's own delivery");
    expect(verdict.detail).not.toContain(mask);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
  }, 30_000);

  it("attributes a file the card deleted, proved at the deletion commit", async () => {
    /*
    An ABSENCE cannot be masked by a later edit — nothing can touch a path that is not there — so this
    case does not retry the mask. It pins the other half of the new evidence: a file premise is
    attributed by proving the flip (`--diff-filter=AD` plus the parent tree), not by noticing that the
    card's name happens to sit on the most recent commit that touched the path.
    */
    const configExists = '{"kind":"file-exists","path":"src/Config.ts"}';
    const root = await createRepo({ "src/Config.ts": "export const cfg = 1;\n" });
    await git("checkout -qb fusion/fn-282", root);
    await rm(path.join(root, "src", "Config.ts"));
    const ownDeletion = await commitFor(root, "refactor: drop the legacy config module", "FN-282");
    // A second card edits the file on main, so landing the deletion is a git modify/delete merge and the
    // merge is what the history arrives through.
    await git("checkout -q main", root);
    await write(root, "src/Config.ts", "export const cfg = 2;\n");
    await commitFor(root, "fix: tune the legacy config", "FN-718");
    expect(await execAsync("git merge -m 'Merge fusion/fn-282' fusion/fn-282", { cwd: root, encoding: "utf-8" }).then(() => "clean").catch(() => "conflict")).toBe("conflict");
    await git("rm -f src/Config.ts", root);
    await git("commit --no-edit", root);

    const verdict = await verdictOf(root, [configExists], { id: "FN-282", branch: "fusion/fn-282" });
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(ownDeletion);
  }, 30_000);

  /*
  FNXC:PlanPremiseFalsifier 2026-11-18-05:42 (RUFU-727 Step 2):
  The fourth kind x direction pair had no attribution case at all: `file-absent` violated because the
  path APPEARED. It is the shape this card's own authoring gate (Step 5) exists to refuse at writing
  time — a plan that asserts a file will stay missing while its own File Scope promises to create it —
  and it is the only kind whose falsifier is an `A` (addition) rather than a `D` (deletion) or a literal
  count change, so it exercises the other half of `--diff-filter=AD`. Without these two cases the
  attribution audit this step performed had no witness for 1 of the 4 kinds, and a future change to the
  file-kind filter could silently turn a card's own new file into "upstream drift".
  */
  it("attributes a file the card itself created, behind a later foreign touch, as delivery", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/Generated.ts", "export const generated = 1;\n");
    const ownCreation = await commitFor(root, "feat: emit the generated adapter", "FN-282");
    await land(root, "fusion/fn-282");
    // The mask: a different card edits the NEW file afterwards, so the last toucher names another card.
    await write(root, "src/Generated.ts", "export const generated = 1;\n// tuned by another card\n");
    const mask = await commitFor(root, "fix: tune the generated adapter", "FN-718");

    const verdict = await verdictOf(root, ['{"kind":"file-absent","path":"src/Generated.ts"}'], { id: "FN-282", branch: "fusion/fn-282" });
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(ownCreation);
    expect(verdict.detail).not.toContain(mask);
  }, 30_000);

  it("names the foreign card that created a file this plan assumed absent, without charging this card's ladder", async () => {
    // The control: the same violated shape, falsified by a stranger. The file premise must be attributed
    // to the ADD, not to the later unrelated edit, and must never arrive as delivery evidence.
    //
    // FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    // The classification this card used to receive (loud plan-stale, ladder charged) is exactly the
    // defect RUFU-975 removes: a premise falsified by a commit PROVEN to belong to another card is the
    // foreign class. It refuses at the door with its own code, charges nothing, and still never arrives
    // as delivery evidence - the attribution and the evidence-free refusal are both unchanged.
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/Generated.ts", "export const generated = 1;\n");
    const creator = await commitFor(root, "feat: upstream adds the adapter", "FN-700");
    await write(root, "src/Generated.ts", "export const generated = 1;\n// upstream polish\n");
    const lastEditor = await commitFor(root, "chore: upstream polishes the adapter", "FN-718");

    const task = premiseTask(['{"kind":"file-absent","path":"src/Generated.ts"}'], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("premise-invalidated-by-foreign-delivery");
    expect(verdict.detail).toContain(creator);
    expect(verdict.detail).toContain("FN-700");
    expect(verdict.detail).not.toContain(lastEditor);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-foreign-delivery" });
    expect(task.sourceMetadata?.planPremiseRejection).toBeUndefined();
    expect(task.status).toBeNull();
  }, 30_000);

  it("attributes a violated premise by its OWN path when an earlier premise in the set is satisfied", async () => {
    /*
    The attribution loop indexes the evaluated premises by the position of the violation. With a
    satisfied premise ahead of a violated one, those indexes differ, and the falsifier of the second
    fact was being looked for in the first fact's file — where git confidently reports somebody else.
    This is the shape that made a delivered card look upstream-stale even with no mask anywhere.
    */
    const root = await createRepo({ "src/App.tsx": FLAG_ON, "src/Beta.tsx": BETA_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/Beta.tsx", BETA_OFF);
    const ownDelivery = await commitFor(root, "feat: retire the beta flag", "FN-282");
    await land(root, "fusion/fn-282");

    const verdict = await verdictOf(root, [ALPHA_PRESENT, BETA_PRESENT], { id: "FN-282", branch: "fusion/fn-282" });
    expect(verdict.premiseViolations).toHaveLength(1);
    expect(verdict.outcome).toBe("premise-invalidated-by-delivery");
    expect(verdict.detail).toContain(ownDelivery);
  }, 30_000);

  it("invents nothing: a premise the repository never carried stays loud with the historical naming", async () => {
    // The plan states a literal this file never held, so no commit can be proven to have falsified it.
    // The new probe must answer "unprovable" and leave the verdict exactly where it was: stale, refused.
    const neverStated = '{"kind":"text-present","path":"src/App.tsx","literal":"alphaWasNeverImplemented"}';
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", `${FLAG_ON}// a comment\n`);
    const lastTouch = await commitFor(root, "chore: comment the flag", "FN-718");

    const task = premiseTask([neverStated], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("stale");
    expect(verdict.detail).toContain(lastTouch);
    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
  }, 30_000);
});

// FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
// Step 1's contract at the probe itself. The falsifier now NAMES the proven owner of the flipping
// commit: another card's trailer/subject-anchored commit is foreign WITH that card's id, the card's own
// removal is card-owned, and a commit naming no card is neither — so an unattributed flip can never
// become the foreign outcome.
describe("the falsifier names the proven owner of the flipping commit", () => {
  const identityOf = async (root: string, fields: Partial<Task> = {}) => {
    const result = await resolveCardGitIdentity(
      { getRootDir: () => root, getSettings: async () => ({}) } as unknown as TaskStore,
      premiseTask([ALPHA_PRESENT], fields),
    );
    if (!result.ok) throw new Error(result.detail);
    return result.identity;
  };

  it("reports a flip by another card's commit as foreign with that card's id", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", FLAG_OFF);
    await commitFor(root, "chore: retire the alpha flag", "FN-999");

    const identity = await identityOf(root, { baseBranch: "main" });
    const falsifier = await falsifyingCommitForPremise(identity, JSON.parse(ALPHA_PRESENT) as PlanPremise);
    expect(falsifier.ok).toBe(true);
    if (!falsifier.ok) return;
    expect(falsifier.value?.cardOwned).toBe(false);
    expect(falsifier.value?.ownerTaskId).toBe("FN-999");
  }, 30_000);

  it("reports the card's own removal as card-owned", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    await commitFor(root, "feat: retire the alpha flag", "FN-282-T");

    const identity = await identityOf(root, { branch: "fusion/fn-282" });
    const falsifier = await falsifyingCommitForPremise(identity, JSON.parse(ALPHA_PRESENT) as PlanPremise);
    expect(falsifier.ok).toBe(true);
    if (!falsifier.ok) return;
    expect(falsifier.value?.cardOwned).toBe(true);
    expect(falsifier.value?.ownerTaskId).toBe("FN-282-T");
  }, 30_000);

  it("reports a flip by an unattributed commit as neither, so it can never become the foreign outcome", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", FLAG_OFF);
    await commit(root, "chore: retire the alpha flag");

    const identity = await identityOf(root, { baseBranch: "main" });
    const falsifier = await falsifyingCommitForPremise(identity, JSON.parse(ALPHA_PRESENT) as PlanPremise);
    expect(falsifier.ok).toBe(true);
    if (!falsifier.ok) return;
    expect(falsifier.value?.cardOwned).toBe(false);
    expect(falsifier.value?.ownerTaskId).toBeNull();
  }, 30_000);

  it("reports a subject-only foreign claim only when the shipped ownership rules confirm it", async () => {
    // No trailer: the conventional-subject scope names the foreign card. The probe accepts it only
    // because getCommitTaskOwnership confirms the commit against that claimed id.
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", FLAG_OFF);
    await commit(root, "fix(RUFU-999): retire the alpha flag");

    const identity = await identityOf(root, { baseBranch: "main" });
    const falsifier = await falsifyingCommitForPremise(identity, JSON.parse(ALPHA_PRESENT) as PlanPremise);
    expect(falsifier.ok).toBe(true);
    if (!falsifier.ok) return;
    expect(falsifier.value?.cardOwned).toBe(false);
    expect(falsifier.value?.ownerTaskId).toBe("RUFU-999");
  }, 30_000);
});

// FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
// Step 2's contract at the checker. Both sides of the boundary in one place: an own flip and a foreign
// flip, each premise explained under the right arm; a mixed set that also carries genuine drift stays on
// the loud stale route; and the foreign arm's detail names the consuming card and says the plan is not at
// fault. The conservative directions are pinned here too — a violation with no provable flip stays drift.
describe("a premise consumed by another card's delivery is the foreign class, not drift", () => {
  it("reports the foreign outcome when a foreign commit proved the flip and nothing else is unexplained", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", FLAG_OFF);
    const foreign = await commitFor(root, "chore: retire the alpha flag", "FN-999");

    const task = premiseTask([ALPHA_PRESENT], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("premise-invalidated-by-foreign-delivery");
    expect(verdict.detail).toContain("FN-999");
    expect(verdict.detail).toContain(foreign);
    expect(verdict.detail).toContain("not at fault");
    // The violated premise stays LISTED - the fact is explained, not hidden.
    expect(verdict.premiseViolations).toHaveLength(1);
    expect(verdict.promptFingerprint).toMatch(/^[0-9a-f]{64}$/);
  }, 30_000);

  it("resolves a mixed own-and-foreign set to the foreign disposition, naming both classes", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON, "src/Beta.tsx": BETA_ON });
    await git("checkout -qb fusion/fn-282", root);
    await write(root, "src/App.tsx", FLAG_OFF);
    const ownDelivery = await commitFor(root, "feat: retire the alpha flag", "FN-282");
    await git("checkout -q main", root);
    await write(root, "src/Beta.tsx", BETA_OFF);
    const foreign = await commitFor(root, "chore: retire the beta flag", "FN-999");
    await git("checkout -q fusion/fn-282", root);
    await git("merge -q main --no-edit -m 'Merge main'", root);

    const task = premiseTask([ALPHA_PRESENT, BETA_PRESENT], { id: "FN-282", branch: "fusion/fn-282" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // One STATED disposition, not evaluation order: the foreign arm wins because the card can restore
    // neither kind of fact, and foreign is the arm that must never charge the ladder. The own delivery
    // is still named so the explanation stays complete.
    expect(verdict.outcome).toBe("premise-invalidated-by-foreign-delivery");
    expect(verdict.premiseViolations).toHaveLength(2);
    expect(verdict.detail).toContain("FN-999");
    expect(verdict.detail).toContain(foreign);
    expect(verdict.detail).toContain(ownDelivery);
    expect(verdict.detail).toContain("this card's own delivery");
  }, 30_000);

  it("keeps foreign delivery plus genuine drift on the stale route that still charges the ladder", async () => {
    const root = await createRepo({ "src/App.tsx": FLAG_ON, "src/Beta.tsx": BETA_ON });
    await write(root, "src/App.tsx", FLAG_OFF);
    await commitFor(root, "chore: retire the alpha flag", "FN-999");
    await write(root, "src/Beta.tsx", BETA_OFF);
    await commit(root, "chore: upstream retires the beta flag");

    const task = premiseTask([ALPHA_PRESENT, BETA_PRESENT], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    // Symptom Verification's opposite case: a mixed set (foreign delivery AND real drift) still refuses
    // loudly and the drift half still earns its ladder charge. No release, no foreign exemption.
    expect(verdict.outcome).toBe("stale");
    expect(verdict.premiseViolations).toHaveLength(2);

    const result = await admitTaskToWip(door.store, door.deps, task, "doing", ir);
    expect(result).toMatchObject({ released: false, rejection: "plan-premise-stale" });
    expect(task.sourceMetadata?.planPremiseRejection).toMatchObject({ refusalCount: 1 });
  }, 30_000);

  it("keeps an unprovable flip on the stale route even when a foreign commit edited the file", async () => {
    // The plan states a literal this file never held: no commit can be proven to have falsified it, so
    // the foreign arm must not reach in — the conservative direction stays drift.
    const neverStated = '{"kind":"text-present","path":"src/App.tsx","literal":"alphaWasNeverImplemented"}';
    const root = await createRepo({ "src/App.tsx": FLAG_ON });
    await write(root, "src/App.tsx", `${FLAG_ON}// touched by another card\n`);
    await commitFor(root, "fix: touch the file", "FN-999");

    const task = premiseTask([neverStated], { id: "FN-282", baseBranch: "main" });
    const door = releaseDoor(task, root);
    const verdict = await checkPlanPremises(door.store, task);
    expect(verdict.outcome).toBe("stale");
    expect(verdict.detail).toContain("fix: touch the file"); // the historical naming still carries the last toucher
  }, 30_000);
});
