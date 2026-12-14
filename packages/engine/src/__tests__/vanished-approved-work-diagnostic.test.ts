/*
FNXC:VanishedWorkDiagnostic 2026-10-16-03:45 (RUFU-436):
RUFU-282 vanished from every board read and the `reconcile-vanished-task-dirs` sweep produced no
actionable outcome for it, so RUFU-436 asked what the detector ACTUALLY reports for that card's shape.
This file is that measurement, pinned as an executable diagnostic rather than prose: it feeds the real
`task.json` evidence RUFU-282 left on disk (column `todo`, one authored `plan-review` verdict of
APPROVE_WITH_NOTES, no `code-review` row) through the real sweep against a real throwaway git
repository, and it asserts four things the surrounding suites do not cover:

1. A PLAN-review verdict satisfies the salvage-priority predicate. `hasApprovedReviewGate` delegates to
   `requiresAuthoredReviewVerdict`, which is true for ANY authored review kind, not only content review.
   RUFU-282 therefore reports `gateApproved: true` — the opposite of the assumption carried in the
   task's original premise.
2. A card that never executed has no `fusion/<id>` ref, so the branch probe legitimately answers
   `null` and the finding lands in `state-unresolved`. The salvage block still names
   `fusion/rufu-282` as `salvageTarget` and `git log main..fusion/rufu-282 --oneline` as the command —
   both are phantoms, asserted below by running `git rev-parse --verify` against the target.
3. Silence is a property of row evidence, not of the sweep being dead: the same mirror with a live row
   or an archive-owned row produces no finding at all, and a soft-delete tombstone produces the audit
   row WITHOUT an operator notice (RUFU-690's gate). That third shape is the class RUFU-282 most
   plausibly belongs to, and it is exactly why "no notice arrived" and "nothing was wrong" can both be
   true at once.
4. The operator's mailbox is the ONLY consumer. Nothing in the sweep creates a task, assigns an agent,
   or records an owner; an unaddressed finding escalates only by re-announcing to the same dashboard
   user on the cooldown clock.

The taxonomy itself and the sweep's generic glue stay covered by
`packages/core/src/__tests__/vanished-task-detection.test.ts` and
`packages/engine/src/__tests__/vanished-task-detection-sweep.test.ts`; nothing here re-pins them.
*/

import { execSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../logger.js", () => ({
  schedulerLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  VANISHED_WORK_ALERT_COOLDOWN_MS,
  createUnmergedCommitProbe,
  detectVanishedTaskDirs,
  vanishedAlertKey,
} from "../notification/vanished-task-detection.js";
import { DASHBOARD_USER_ID, type RunAuditEventInput, type TaskIdPresence, type TaskStore } from "@fusion/core";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

/** RUFU-282's last real mirror write was 2026-09-23T19:52:32.384Z; the age bound is minutes, so any older stamp qualifies. */
const NOW = Date.parse("2026-10-16T00:00:00.000Z");
const STALE_MS = NOW - 22 * 24 * 60 * 60_000;

const auditRows: RunAuditEventInput[] = [];
const sendMessageOnce = vi.fn();
/** Models `sendMessageOnce`'s conflict-ignored insert: the dedupe lives in the key, not in the sweep. */
const insertedKeys = new Set<string>();
let presenceCalls = 0;
let tasksDir = "";
let repo = "";

function git(command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

function writeTaskDir(id: string, mirror: Record<string, unknown>): void {
  const dir = join(tasksDir, id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "task.json");
  writeFileSync(file, JSON.stringify(mirror));
  const stamp = new Date(STALE_MS);
  utimesSync(file, stamp, stamp);
}

/** The reduced on-disk evidence `.fusion/tasks/RUFU-282/task.json` still carries. */
function planApprovedMirror(): Record<string, unknown> {
  return {
    id: "RUFU-282",
    column: "todo",
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        reviewKind: "plan",
      },
    ],
  };
}

/** RUFU-225's shape, used as the positive control that the branch probe really measures in this repo. */
function codeApprovedMirror(): Record<string, unknown> {
  return {
    id: "RUFU-225",
    column: "in-review",
    workflowStepResults: [
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "passed",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        reviewKind: "code",
      },
    ],
  };
}

function storeWith(presence: Record<string, TaskIdPresence> = {}): TaskStore {
  return {
    tasksDir,
    resolveTaskIdPresenceForIds: vi.fn(async (ids: string[]) => {
      presenceCalls += 1;
      const map = new Map<string, TaskIdPresence>();
      for (const id of ids) {
        if (presence[id]) map.set(id, presence[id]);
      }
      return map;
    }),
    recordRunAuditEvent: vi.fn(async (input: RunAuditEventInput) => {
      auditRows.push(input);
    }),
  } as unknown as TaskStore;
}

const LIVE: TaskIdPresence = {
  rowExistsAnywhere: true, liveRowExists: true, tombstoned: false, tombstonedAt: null, inArchive: false,
};
const TOMBSTONE: TaskIdPresence = {
  rowExistsAnywhere: true, liveRowExists: false, tombstoned: true, tombstonedAt: "2026-09-23T19:52:32.384Z", inArchive: false,
};
const ARCHIVE_OWNED: TaskIdPresence = {
  rowExistsAnywhere: true, liveRowExists: false, tombstoned: false, tombstonedAt: null, inArchive: true,
};

/**
 * The default probe runs `git` against `rootDir`, so the sweep's root must be a real repository.
 *
 * FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
 * Every branch commit here is CONTENT-BEARING (one real file write per commit), which is the shape
 * the real RUFU-225 branch had and the shape the task-worktree hook enforces. The fixture used to
 * build them with `git commit --allow-empty`; measured on git 2.56.1, a branch of empty commits
 * changes no bytes at all, so under the branch-level delivery semantics it correctly reads 0 and
 * leaves the unmerged class. Keeping the empty-commit fixture would have made the RUFU-225 positive
 * control assert a shape that genuinely carries nothing at risk. No assertion is weakened by this:
 * the control still proves the probe measures work in this repository, at the same value.
 *
 * Each branch below carries the landing strategy its fixture exists to measure, named in its own
 * comment so the four shapes stay tellable apart: four of the six refs in the operator's measured
 * pass (2026-11-22T23:31Z) were already on `main`, and the shipped `rev-list` count reported every
 * one of them as unmerged.
 */
function setupRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "rufu-436-vanished-"));
  execSync("git init -b main", { cwd: dir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  const run = (command: string) => execSync(command, { cwd: dir, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
  const commitFile = (name: string, body: string, message: string) => {
    writeFileSync(join(dir, name), body);
    run("git add -A");
    run(`git commit -qm '${message}'`);
  };
  run('git config user.email "test@example.com"');
  run('git config user.name "Test"');
  run("git commit --allow-empty -m 'init'");

  // UNMERGED (the positive control): RUFU-225's real surviving shape, one commit on no other ref.
  run("git checkout -qb fusion/rufu-225");
  commitFile("rufu-225.test.ts", "// pin review-verdict advance\n", "test(RUFU-225): pin review-verdict advance");
  run("git checkout -q main");

  // UNMERGED, two commits — the operator's `fusion/rufu-195` reading (rev-list 2, cherry 2, real).
  run("git checkout -qb fusion/rufu-195");
  commitFile("rufu-195-a.ts", "// rufu-195 part a\n", "feat(RUFU-195): first half");
  commitFile("rufu-195-b.ts", "// rufu-195 part b\n", "feat(RUFU-195): second half");
  run("git checkout -q main");

  // SQUASH-LANDED, one commit — the `fusion/rufu-1028` shape that reported 1 and was a FALSE finding.
  // Landed the way this project lands by default: the branch's patch arrives as ONE commit on main.
  run("git checkout -qb fusion/rufu-1028");
  commitFile("rufu-1028.ts", "// rufu-1028 landed content\n", "feat(RUFU-1028): delivered content");
  run("git checkout -q main");
  run("git cherry-pick -n fusion/rufu-1028");
  run("git commit -qm 'feat(RUFU-1028): squash-landed on main'");

  // SQUASH-LANDED, THREE commits — the RUFU-450 shape. One landing commit carries all three patches,
  // so no individual branch commit's patch-id matches anything on main; measured on git 2.56.1,
  // `git cherry` reports '+' for all three. This is why the verdict must be about the BRANCH.
  run("git checkout -qb fusion/rufu-450 main");
  commitFile("rufu-450-1.ts", "// rufu-450 step 1\n", "feat(RUFU-450): step 1");
  commitFile("rufu-450-2.ts", "// rufu-450 step 2\n", "feat(RUFU-450): step 2");
  commitFile("rufu-450-3.ts", "// rufu-450 step 3\n", "feat(RUFU-450): step 3");
  run("git checkout -q main");
  run("git merge --squash fusion/rufu-450");
  run("git commit -qm 'feat(RUFU-450): squash-landed three commits on main'");

  // PART DELIVERED / PART NEW — the delivered half arrived as a squash landing, then new work was
  // committed on top of the (untouched) branch tip, so real undelivered content remains. The id is
  // arbitrary; only the shape matters.
  run("git checkout -qb fusion/rufu-1041 main");
  commitFile("rufu-1041-shipped.ts", "// rufu-1041 delivered half\n", "feat(RUFU-1041): delivered half");
  run("git checkout -q main");
  run("git cherry-pick -n fusion/rufu-1041");
  run("git commit -qm 'feat(RUFU-1041): squash-landed the first half on main'");
  run("git checkout -q fusion/rufu-1041");
  commitFile("rufu-1041-undelivered.ts", "// rufu-1041 never landed\n", "feat(RUFU-1041): never-landed half");
  run("git checkout -q main");

  // fusion/rufu-282 is deliberately never created — the card never executed, so no ref was ever made.
  // It is the UNPROBED control: the probe must answer `null` for it, never `0`.
  return dir;
}

function refExists(ref: string): boolean {
  try {
    execSync(`git rev-parse --verify "${ref}"`, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}

function findRef<T extends { taskId: string }>(rows: T[], taskId: string): T {
  const found = rows.find((row) => row.taskId === taskId);
  if (!found) throw new Error(`no finding for ${taskId}: ${JSON.stringify(rows.map((row) => row.taskId))}`);
  return found;
}

beforeEach(() => {
  tasksDir = mkdtempSync(join(tmpdir(), "rufu-436-tasks-"));
  repo = setupRepo();
  auditRows.length = 0;
  presenceCalls = 0;
  insertedKeys.clear();
  sendMessageOnce.mockReset();
  sendMessageOnce.mockImplementation(async (_message: unknown, key: string) => {
    if (insertedKeys.has(key)) return { inserted: false, id: "msg-1" };
    insertedKeys.add(key);
    return { inserted: true, id: `msg-${insertedKeys.size}` };
  });
});

afterEach(() => {
  rmSync(tasksDir, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

describeIfGit("vanished-approved-work diagnostic — what RUFU-282's shape reports today", () => {
  it("reports an unresolvable card as state-unresolved with an approved gate, and names a salvage ref that does not exist", async () => {
    writeTaskDir("RUFU-282", planApprovedMirror());
    writeTaskDir("RUFU-225", codeApprovedMirror());

    // No `probe` override: the sweep's real branch-delivery probe runs against the temp repo.
    const summary = await detectVanishedTaskDirs({
      store: storeWith(),
      messageStore: { sendMessageOnce } as never,
      rootDir: repo,
      now: NOW,
    });

    expect(summary.scanned).toBe(2);
    const rufu282 = findRef(summary.findings, "RUFU-282");
    const rufu225 = findRef(summary.findings, "RUFU-225");

    // Non-vacuity: the control card proves the probe measures work in this repository, so the
    // `null` below is "this ref does not exist", not "the probe never ran".
    expect(rufu225.reason).toBe("row-missing-branch-unmerged");
    expect(rufu225.unmergedCommitCount).toBe(1);

    expect(rufu282.reason).toBe("state-unresolved");
    expect(rufu282.unmergedCommitCount).toBeNull();
    expect(rufu282.mirrorColumn).toBe("todo");
    // The corrected premise: an authored PLAN-review verdict counts as an approved gate, so this card
    // is reported with salvage priority even though no code was ever reviewed.
    expect(rufu282.gateApproved).toBe(true);

    // The gap this diagnostic exists to record: the salvage block points at a ref that was never made.
    expect(rufu282.salvage.salvageTarget).toBe("fusion/rufu-282");
    expect(rufu282.salvage.salvageCommand).toBe("git log main..fusion/rufu-282 --oneline");
    expect(refExists(rufu282.salvage.salvageTarget)).toBe(false);
    expect(refExists(rufu225.salvage.salvageTarget)).toBe(true);

    // `readdir` order is not part of the contract, so compare as sets.
    expect(auditRows.map((row) => row.target).sort()).toEqual(["task:RUFU-225", "task:RUFU-282"]);
    expect(new Set(auditRows.map((row) => row.mutationType))).toEqual(new Set(["task:vanished-approved-work"]));

    // Every alarming class pages, and it pages exactly one party: the operator's dashboard mailbox.
    expect(sendMessageOnce).toHaveBeenCalledTimes(2);
    for (const call of sendMessageOnce.mock.calls) {
      expect((call[0] as { toId: string }).toId).toBe(DASHBOARD_USER_ID);
    }
    // The sweep's entire write surface is one presence read + these audit rows. It creates no task,
    // assigns no agent, and records no owner, which is why an alarming finding can sit unowned.
    expect(presenceCalls).toBe(1);
    expect(auditRows).toHaveLength(2);
  });

  it("is quiet for RUFU-282's mirror whenever a table accounts for the row, and tombstones with nothing proven are withheld", async () => {
    writeTaskDir("RUFU-282", planApprovedMirror());

    const runOnce = (presence: Record<string, TaskIdPresence>) => detectVanishedTaskDirs({
      store: storeWith(presence),
      messageStore: { sendMessageOnce } as never,
      rootDir: repo,
      now: NOW,
    });

    const live = await runOnce({ "RUFU-282": LIVE });
    expect(live.findings).toEqual([]);
    expect(live.candidates).toBe(0);

    const archived = await runOnce({ "RUFU-282": ARCHIVE_OWNED });
    expect(archived.findings).toEqual([]);
    expect(archived.candidates).toBe(0);

    /*
    FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
    The most plausible shape for RUFU-282 — a soft-delete tombstone with no branch — was recorded under
    `row-tombstoned-branch-unprobed` (RUFU-690). Under the positive-evidence invariant the recorded
    delete IS the explanation and an unmeasured branch proves nothing, so the finding is withheld
    entirely: no finding, no audit row, no notice. The directory is still scanned and the verdict is
    the classifier's, not a skip — `candidates` proves the sweep examined it.
    */
    const tombstoned = await runOnce({ "RUFU-282": TOMBSTONE });
    expect(tombstoned.findings).toEqual([]);
    expect(tombstoned.candidates).toBe(1);
    expect(tombstoned.alerted).toBe(0);
    expect(tombstoned.suppressed).toBe(0);
    expect(auditRows).toHaveLength(0);
    expect(sendMessageOnce).not.toHaveBeenCalled();
  });

  it("escalates an unaddressed finding only by re-announcing to the same mailbox on the cooldown clock", async () => {
    writeTaskDir("RUFU-282", planApprovedMirror());
    const run = (now: number) => detectVanishedTaskDirs({
      store: storeWith(),
      messageStore: { sendMessageOnce } as never,
      rootDir: repo,
      now,
    });

    const first = await run(NOW);
    expect(first.alerted).toBe(1);

    // Same cooldown bucket: the sweep asks for the notice again but the key is unchanged, so the store
    // dedupes it. The operator sees one message, and the finding gains nothing — no owner, no task, no
    // escalation path beyond the next window.
    const sameBucket = await run(NOW + 1_000);
    expect(sameBucket.alerted).toBe(0);
    expect(sameBucket.suppressed).toBe(1);
    expect(insertedKeys.size).toBe(1);

    const nextBucket = (Math.floor(NOW / VANISHED_WORK_ALERT_COOLDOWN_MS) + 1) * VANISHED_WORK_ALERT_COOLDOWN_MS;
    const reannounced = await run(nextBucket);
    expect(reannounced.alerted).toBe(1);
    expect(insertedKeys.size).toBe(2);

    const keys = sendMessageOnce.mock.calls.map((call) => call[1] as string);
    expect(keys).toEqual([
      vanishedAlertKey("RUFU-282", "state-unresolved", NOW),
      vanishedAlertKey("RUFU-282", "state-unresolved", NOW + 1_000),
      vanishedAlertKey("RUFU-282", "state-unresolved", nextBucket),
    ]);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
    /*
    FNXC:BoundedRefusalWriterProof 2026-12-14-01:45 (RUFU-1128):
    Three passes, three audit rows, one presence read per pass - and still no consumer but the mailbox.
    The three rows are a property of THIS fixture, not of production cadence: the `run()` helper above
    calls `storeWith()` per pass, so each pass gets a FRESH store instance, and RUFU-523's bound
    (`shouldRecordVanishedWorkAudit` in `vanished-work-audit-notice.ts`) is a per-store WeakMap keyed on
    (taskId, signature) whose cooldown window only collapses repeats WITHIN one store. Production holds one
    store per project, so there an unchanged finding inside the same window suppresses the repeat, while a
    changed signature or an elapsed window records again. Do not read `toHaveLength(3)` as the production
    row count for a stuck card; the window behavior itself is pinned in `vanished-work-audit-notice.test.ts`.
    */
    expect(auditRows).toHaveLength(3);
    expect(presenceCalls).toBe(3);
  });
});

/*
FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
This block is the symptom verification for the alarm that was wrong on a third of its own findings.
Measured 2026-11-22T23:31Z against the production checkout: six `task:vanished-approved-work`
findings carried a positive `unmergedCommitCount`, and for `fusion/rufu-1028` and `fusion/rufu-1040`
`git cherry main <ref>` reports the patch already on `main`, so those two asserted unmerged work that
does not exist; 34 positive rows across all projects in 6 h were untrustworthy by the same mechanism.
The cause is the instrument, not the work: `git rev-list --count <branch> --not <base>` answers how
FAR AHEAD a ref sits, and this project lands by squash (`directMergeCommitStrategy="always-squash"`),
which leaves every delivered branch permanently one revision ahead of a base that already holds its
content.

Every case below runs the sweep with NO `probe` override against a real repository, so no fake can be
what makes it pass, and each names the landing strategy its branch carries:

- `RUFU-1028`: one commit, landed on `main` as one squash commit. Reports 1 today (AC1).
- `RUFU-450`: THREE commits landed as ONE squash commit. Reports 3 today (AC1b). Measured on git
  2.56.1, `git cherry` marks every one of the three `+`, because an N-commit squash has exactly one
  landing patch and N-1 of its commits can never be matched individually — which is why a per-commit
  rule does not fix this card and the assertion is about the BRANCH leaving the unmerged class, not
  about the digit shrinking.
- `RUFU-195` / `RUFU-1041`: genuinely undelivered content, which must stay positive AND stay loud, so
  this block cannot be satisfied by muting the alarm.
- `RUFU-282`: the ref was never created, so the probe must keep answering `null` (AC3).
*/

/** Mirror with no authored verdict: the row-evidence half of these fixtures is deliberately plain. */
function plainMirror(id: string): Record<string, unknown> {
  return { id, column: "in-review", workflowStepResults: [] };
}

describeIfGit("vanished-work delivery verdict (RUFU-1170) — the branch, not its commit tally", () => {
  /** One card, one mirror, the default probe, the real mailbox seam. */
  async function sweepOne(id: string, now = NOW) {
    writeTaskDir(id, plainMirror(id));
    const summary = await detectVanishedTaskDirs({
      store: storeWith(),
      messageStore: { sendMessageOnce } as never,
      rootDir: repo,
      now,
    });
    return { summary, finding: findRef(summary.findings, id) };
  }

  it("AC1: scores a one-commit squash-landed branch as delivered and pages nobody", async () => {
    const { summary, finding } = await sweepOne("RUFU-1028");

    // The content is provably on main, so nothing is at risk: 0, not the ancestry distance of 1.
    expect(finding.unmergedCommitCount).toBe(0);
    // The shape changes, not just the digit: the card leaves the unmerged class entirely.
    expect(finding.reason).not.toContain("branch-unmerged");
    expect(finding.reason).toBe("row-missing-branch-missing");

    // Recorded exactly as before (the finding stays countable), and not announced.
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0].mutationType).toBe("task:vanished-approved-work");
    expect(auditRows[0].metadata).toMatchObject({ unmergedCommitCount: 0, reason: "row-missing-branch-missing" });
    expect(summary.alerted).toBe(0);
    expect(summary.suppressed).toBe(1);
    expect(sendMessageOnce).not.toHaveBeenCalled();
  });

  it("AC1b: scores a THREE-commit squash landing as delivered, proving the verdict is about the branch", async () => {
    const { summary, finding } = await sweepOne("RUFU-450");

    // Three commits, one landing patch: a per-commit rule reports 2 here and calls the card at risk.
    expect(finding.unmergedCommitCount).toBe(0);
    expect(finding.reason).not.toContain("branch-unmerged");
    expect(finding.reason).toBe("row-missing-branch-missing");

    expect(auditRows).toHaveLength(1);
    expect(summary.alerted).toBe(0);
    expect(summary.suppressed).toBe(1);
    expect(sendMessageOnce).not.toHaveBeenCalled();
  });

  it("AC2: keeps a genuinely unmerged branch positive and still pages for it", async () => {
    const { summary, finding } = await sweepOne("RUFU-195");

    // Matches the operator's own hand reading for this shape (rev-list 2, cherry 2 — both real).
    expect(finding.unmergedCommitCount).toBe(2);
    expect(finding.reason).toBe("row-missing-branch-unmerged");
    expect(auditRows).toHaveLength(1);
    expect(summary.alerted).toBe(1);
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
  });

  it("AC2: keeps a part-delivered / part-new branch positive, because half a landing is not a landing", async () => {
    const { summary, finding } = await sweepOne("RUFU-1041");

    // One of the two commits landed (cherry marks it '-'); the other is new, so the count is 1 and
    // the finding keeps its unmerged shape. Proving the delivered half is not muting the card.
    expect(finding.unmergedCommitCount).toBe(1);
    expect(finding.reason).toBe("row-missing-branch-unmerged");
    expect(auditRows).toHaveLength(1);
    expect(summary.alerted).toBe(1);
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
  });

  it("AC3: answers null for a ref that was never made and for a base that cannot be resolved", async () => {
    // A measurement that could not run must never reach 0. Two distinct ways for it to fail to run.
    const probe = createUnmergedCommitProbe(repo);
    expect(await probe("fusion/rufu-282")).toBeNull();
    expect(await probe("fusion/definitely-not-a-real-branch-rufu-1170")).toBeNull();

    // The branch exists and carries content; the BASE is unreadable, so the verdict cannot be formed.
    const probeAgainstUnreadableBase = createUnmergedCommitProbe(repo, "refs/heads/no-such-integration-branch");
    expect(await probeAgainstUnreadableBase("fusion/rufu-195")).toBeNull();

    // Non-vacuity: the same probe over the same branch with a readable base answers a number, so the
    // nulls above are "could not measure" and not "this harness measures nothing".
    expect(await probe("fusion/rufu-195")).toBe(2);

    // And through the sweep, an un-probeable branch keeps its alarming label rather than reading 0.
    const { finding } = await sweepOne("RUFU-282");
    expect(finding.unmergedCommitCount).toBeNull();
    expect(finding.reason).toBe("state-unresolved");
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
  });
});
