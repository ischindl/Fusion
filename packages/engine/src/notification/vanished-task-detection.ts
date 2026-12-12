/*
FNXC:VanishedTaskDetection 2026-09-24-00:40:
RUFU-225 is the shape this module exists for: a card that kept its on-disk mirror, its
`in-review` column and an APPROVE_WITH_NOTES code-review verdict, and kept its branch with 3
commits on no other ref, while resolving on no board read at all — and it stayed invisible because
`detectTaskIdIntegrityAnomalies` is row-only (duplicates, collisions, sequence gaps), FN-6783's
orphan re-import needs a FULLY absent row plus a 7-day age window the mirror never reached, and a
tombstone keeps the id reserved so no create can collide into it and reveal it. The board's silence
was the only report, so the operator found the card by hand.

This sweep is the inverse read: enumerate what the DISK says existed, ask the store for row
presence, ask git for unmerged commits, and report every mismatch. It repairs nothing — the row
cannot be reconstructed here without inventing lane state — it makes the loss visible and names the
salvage. The taxonomy lives in core (`classifyVanishedTaskDir`) so the classifier and the presence
authority cannot drift; this file is scan + probe + alert glue with injectable I/O.
*/

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { exec as execCallback } from "node:child_process";

import {
  buildVanishedTaskNotice,
  classifyVanishedTaskDir,
  DASHBOARD_USER_ID,
  hasApprovedReviewGate,
  taskBranchRefFor,
  vanishedFindingRequiresOperatorNotice,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type MessageStore,
  type TaskIdPresence,
  type TaskStore,
  type VanishedTaskFinding,
  type VanishedTaskGateRow,
} from "@fusion/core";

import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId, type DatabaseMutationType } from "../util/run-audit.js";
import { schedulerLog } from "../logger.js";
import { shouldRecordVanishedWorkAudit, vanishedWorkAuditSignature } from "./vanished-work-audit-notice.js";

const execAsync = promisify(execCallback);

/** Sweep name, used for synthetic run ids and cited by the notice footer. */
export const VANISHED_WORK_SWEEP_NAME = "reconcile-vanished-task-dirs";

/**
 * Re-notify cadence for an unresolved finding. Reuses the wedge cooldown constant rather than
 * minting a second one: same meaning (an operator-actionable notice re-announces on this clock),
 * one knob to reason about. The idempotency key carries a cooldown-sized time bucket, so the
 * cadence holds across engine restarts with no new state table.
 */
export const VANISHED_WORK_ALERT_COOLDOWN_MS = WEDGE_RENOTIFY_COOLDOWN_MS;

/**
 * A mirror younger than this is not reported. A create writes its directory before the row is
 * durable, so a freshly-written directory with no row is usually an in-flight write, not vanished
 * work. The floor is minutes, not days: RUFU-225 sat unread for 6 days, and the 7-day re-import
 * window is exactly why nobody noticed it.
 */
export const VANISHED_WORK_MIN_MIRROR_AGE_MS = 15 * 60_000;

/** Git probes are bounded per sweep; a large orphan inventory must not become an unbounded scan. */
export const VANISHED_WORK_MAX_BRANCH_PROBES = 50;

/*
FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
How many commits the integration branch's own history is scanned for a landed copy of a branch's
content, per candidate. Tier 4's base-side scan walks `git log -p` over the commits added since the
fork point, and a branch left against a long-lived trunk must not turn one report-only sweep into an
unbounded history walk (the same cost discipline `VANISHED_WORK_MAX_BRANCH_PROBES` applies to the
number of probes and `merger.ts`'s `collectPatchIds` applies to its window).

Failure direction, stated because it is the whole reason a bound is legal here: over the bound the
tier is SKIPPED and the tier-3 count stands, so a delivered branch may keep reading positive. That is
a missed mute, never a false `0` — the bound can only make the alarm louder, never softer. The notice
re-announces per `WEDGE_RENOTIFY_COOLDOWN_MS` window, so a residual positive stays visible.
*/
export const VANISHED_WORK_MAX_LANDED_SCAN = 200;

/** Returns commits on `branchRef` not proven delivered on the integration base, or `null` when the verdict could not be measured. */
export type UnmergedCommitProbe = (branchRef: string) => Promise<number | null>;

export interface VanishedTaskDetectionOptions {
  store: TaskStore;
  /** Optional — a finding without a mailbox still emits run-audit and logs. */
  messageStore?: MessageStore;
  /** Repo root the branch probe runs in (the main checkout, not a task worktree). */
  rootDir: string;
  /** Override for tests; defaults to the branch-level delivery probe (`createUnmergedCommitProbe`). */
  probe?: UnmergedCommitProbe;
  /**
   * Probe budget override for tests (defaults to `VANISHED_WORK_MAX_BRANCH_PROBES`). The budget is
   * what converts "the branch could not be measured" into `state-unresolved` for ids no board surface
   * holds; candidate ordering (RUFU-555) puts that class first so a tombstone backlog cannot starve it.
   */
  maxBranchProbes?: number;
  now?: number;
}

export interface VanishedTaskDetectionSummary {
  /** Directories under `tasksDir` that carry a `task.json`. */
  scanned: number;
  /** Candidates whose row evidence made a branch probe necessary. */
  candidates: number;
  /** Branch probes actually run (bounded by `VANISHED_WORK_MAX_BRANCH_PROBES`). */
  probed: number;
  findings: VanishedTaskFinding[];
  /** Findings whose notice was newly inserted this sweep. */
  alerted: number;
  /** Findings already announced in the current cooldown window, undeliverable, or class-gated to audit-only. */
  suppressed: number;
}

/*
FNXC:VanishedTaskDetection 2026-09-24-00:40:
Existence is verified before anything is counted, because `rev-list` answers 0 for an unknown ref,
which would silently read as "no unmerged work" for the worst case, a lost branch. That guard is
unchanged and it is what keeps the tri-state honest after the measurement below: `null` means a read
could not run, and a `0` can only come from a ref that EXISTS and was provably delivered.

FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170):
The count used to be `git rev-list --count <branch> --not <base>`, which answers how FAR AHEAD a ref
sits, not whether its CONTENT is missing. Measured 2026-11-22T23:31Z against the production checkout:
of six `task:vanished-approved-work` findings in one sweep pass, `fusion/rufu-1028` and
`fusion/rufu-1040` each read "1 ahead" while `git cherry main <ref>` reported their patch already on
`main` — FALSE findings, 2 of 6 — and 34 positive rows across all projects in 6 h were untrustworthy
by the same mechanism. That is not an edge case here: this project lands by squash
(`directMergeCommitStrategy="always-squash"`, AGENTS.md Git Conventions), which leaves every delivered
branch permanently one revision behind-and-ahead of a base that already holds its content. An alarm
that is a third false trains the operator to ignore it, and the real loss (RUFU-1169: 9 commits on
three tombstoned cards) drowns in the noise.

WHY THE VERDICT IS ABOUT THE BRANCH, NOT ITS COMMITS. Two per-commit forms exist and neither works:
- Per-commit ANCESTRY (`rev-list --not <base>`) is the shipped defect above.
- Per-commit POST-IMAGE / patch identity — the decider in `default-branch-landing-proof-probe.ts`, and
  `git cherry`'s own test — marks the commits of a MULTI-commit squash `absent`/`+`, because an N-commit
  squash delivers one combined landing patch and N-1 of its commits can therefore never be matched
  individually. Measured on git 2.56.1 against a three-commit branch landed by `git merge --squash`:
  `git cherry` answered `+` for ALL THREE. A per-commit rule would report that card with a count of 2
  instead of 3 and leave it in `row-missing-branch-unmerged` — the same finding shape, one digit
  shorter, on the majority of cards. That is the review finding that shaped this design.

So the measurement short-circuits to `0` when the BRANCH as a whole is provably delivered and only
then reports a magnitude. Ordered tiers, each a read-only command (no ref, commit, index or object is
ever created by this sweep — no `merge-tree --write-tree`, no `cherry-pick`, no `stash`):

1. Existence guard (unchanged) -> `null` for an absent ref.
2. Ancestry containment: `git merge-base --is-ancestor <branch> <base>` exit 0 -> `0`. Measured exit
   codes 0/1/128; only 1 continues, 128 means the ref or base is unreadable -> `null`. Settles a
   `--no-ff` merge or fast-forward/rebase landing at one subprocess.
3. `git cherry <base> <branch> <merge-base>`: every commit whose patch-id matches a base commit prints
   `-`. No `-` remaining (no `+` line) -> `0`. This is the cheap first pass that catches a rebase,
   an amend, and the SINGLE-commit squash — the `rufu-1028` shape. The `+` set is retained as the
   magnitude of a positive answer. Command failure -> `null`.
4. Branch-level aggregate delivery proof, the tier a MULTI-commit squash is only visible to: compare
   the branch's NET delta patch-id (`git diff <merge-base> <branch> | git patch-id --stable`) against
   the patch-ids of every non-merge commit added to the base since the fork point. A match means the
   whole net content arrived as one landed commit -> `0`. An empty net delta (a branch that changes no
   bytes) -> `0` by the landing-proof probe's own "adds nothing" rule, but only after `git diff --quiet`
   proves the trees are identical, because `patch-id` printing nothing is otherwise ambiguous between
   "no bytes" and "unparseable". Skipped over `VANISHED_WORK_MAX_LANDED_SCAN`; a failed command leaves
   the tier unmeasured and the tier-3 count standing.

WHY THESE PRIMITIVES. `git cherry` is the intake's suggested primitive and the house already parses it
(`execution/branch-conflicts.ts`); the aggregate net-delta patch-id is what a multi-commit squash is
only visible to (`default-branch-landing-proof-probe.ts`'s RUFU-450 erratum, `docs/testing.md`'s
landing-proof checklist row), and matching the BASE side by patch-id is already this repo's own answer
to "this content landed via squash, cherry-pick, or manual replay" (`merger.ts`'s Layer-2 pre-merge
recovery, which drops branch commits "whose patch-id already exists in main"). The scan is one
subprocess (`git log --format='From %H' -p --no-merges <mb>..<base> | git patch-id --stable`), measured
on git 2.56.1 to emit `<patch-id> <sha>` lines for the branch's net-delta id; the per-commit
`commitPatchId` loop of `merger.ts:5712` was therefore NOT adopted — one subprocess per base commit is
the cost this bound exists to avoid.

TRI-STATE, unchanged in meaning and load-bearing since RUFU-690: `null` = a read the verdict needed
could not run; `0` = the reads ran and the branch is PROVABLY delivered — never the fallback for
"could not tell"; a positive = commits not proven delivered, which is exactly what the field's name
now means.

SECOND CONSUMER, and the reason this is one seam and not two: `classifyPlanningAdmissionStall` builds
the same probe (`self-healing.ts`) and names the `recoverable-work` stall code when its count is
positive. Under the old ancestry count, an aged planning card whose stale branch had been squash-
delivered claimed recoverable work forever; with the verdict above, that claim is content-based and a
delivered branch falls through to the residual code. See `planning-admission-stall.ts`'s own note on
`uniqueCommitCount`.
*/
export function createUnmergedCommitProbe(rootDir: string, base = "main"): UnmergedCommitProbe {
  return async (branchRef: string): Promise<number | null> => {
    // Tier 1: existence. A ref that is not there has no verdict to measure, and counting it as 0
    // would launder the worst case (a deleted branch) into "nothing at risk".
    const exists = await gitRead(rootDir, `git rev-parse --verify ${quoteShellArg(branchRef)}`, 5_000);
    if (!exists.ok) return null;

    // Tier 2: ancestry containment. Exit 0 is a delivered branch by reachability (merge or ff/rebase
    // landing); exit 1 means "not contained, keep asking"; any other exit means git could not read one
    // of the refs, which is `null`, not zero.
    const contained = await gitRead(
      rootDir,
      `git merge-base --is-ancestor ${quoteShellArg(branchRef)} ${quoteShellArg(base)}`,
    );
    if (contained.ok) return 0;
    if (contained.code !== 1) return null;

    const mergeBase = (await gitRead(rootDir, `git merge-base ${quoteShellArg(base)} ${quoteShellArg(branchRef)}`)).stdout.trim();
    if (!mergeBase) return null;

    // Tier 3: per-commit patch equivalence against the base. `+` lines are the commits git could not
    // match, and their count is the magnitude reported when no tier proves the branch delivered.
    const cherry = await gitRead(
      rootDir,
      `git cherry ${quoteShellArg(base)} ${quoteShellArg(branchRef)} ${quoteShellArg(mergeBase)}`,
    );
    if (!cherry.ok) return null;
    const notDelivered = countCherryMarkers(cherry.stdout);
    if (notDelivered === 0) return 0;

    // Tier 4: the branch's whole net delta as one patch, matched against the base's landed patches.
    // False answers here leave the positive count standing; only a PROVEN match may produce `0`.
    if (await netDeltaAlreadyLanded(rootDir, base, branchRef, mergeBase)) return 0;
    return notDelivered;
  };
}

/**
 * One read-only git command, with its exit code preserved.
 *
 * `promisify(exec)` rejects on any non-zero exit, and this probe must tell exit 1 ("not an ancestor",
 * a real answer) from exit 128 ("unknown rev", which is `null`), so the code is carried out of the
 * rejection instead of being flattened into a boolean. A timeout or a signal surfaces as a non-numeric
 * code and reads as -1, i.e. a read that did not run.
 */
interface GitReadResult { ok: boolean; stdout: string; code: number }

async function gitRead(rootDir: string, command: string, timeoutMs = 10_000): Promise<GitReadResult> {
  try {
    const { stdout } = await execAsync(command, {
      cwd: rootDir,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return { ok: true, stdout: String(stdout ?? ""), code: 0 };
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown };
    return {
      ok: false,
      stdout: typeof failure.stdout === "string" ? failure.stdout : "",
      code: typeof failure.code === "number" ? failure.code : -1,
    };
  }
}

/** POSIX single-quote escaping, the same helper `execution/branch-conflicts.ts` keeps module-local. */
function quoteShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Bounds the pipeline's FINAL stdout (patch-id prints ids, not diffs); the diff text stays in the pipe. */
const GIT_MAX_BUFFER = 1024 * 1024;

/**
 * Count `git cherry`'s `+` lines — the commits whose patch the base does not already carry.
 *
 * Parsing follows the house pattern in `execution/branch-conflicts.ts` (`[marker, token] =
 * line.split(/\s+/)`, keep `+`/`-` only when a token follows), so a stray blank or malformed line
 * cannot be read as a commit. `git cherry` enumerates `<branch> ^<upstream>` only, so a commit already
 * reachable from the base never appears here at all.
 */
function countCherryMarkers(cherryOutput: string): number {
  let plus = 0;
  for (const rawLine of cherryOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const [marker, token] = line.split(/\s+/, 2);
    if (!token) continue;
    if (marker === "+") plus += 1;
  }
  return plus;
}

/**
 * Is the branch's ENTIRE net delta already sitting on the integration base as one landed commit?
 *
 * `true` is only ever claimed from a positive match: either the branch's net patch-id equals the
 * net patch-id of a non-merge base commit added since the fork point, or `git diff --quiet` proves the
 * branch changes no bytes at all. Every other outcome — an over-bound scan, a failed command, a scan
 * that found no match — answers `false`, which leaves the caller's positive count standing. The
 * asymmetry is deliberate: `false` costs an operator one more window of a loud notice, while a wrong
 * `true` silences a real loss.
 */
async function netDeltaAlreadyLanded(
  rootDir: string,
  base: string,
  branchRef: string,
  mergeBase: string,
): Promise<boolean> {
  const range = `${quoteShellArg(mergeBase)}..${quoteShellArg(base)}`;
  const baseCommitCount = await gitRead(rootDir, `git rev-list --count ${range}`);
  if (!baseCommitCount.ok) return false;
  const landedScanCount = Number.parseInt(baseCommitCount.stdout.trim(), 10);
  if (!Number.isFinite(landedScanCount)) return false;
  if (landedScanCount > VANISHED_WORK_MAX_LANDED_SCAN) {
    schedulerLog.debug(
      `${VANISHED_WORK_SWEEP_NAME}: landed-content scan skipped for ${branchRef}; ${landedScanCount} commits on ${base} since the fork point exceed ${VANISHED_WORK_MAX_LANDED_SCAN}. The branch keeps its unmerged count, which is a possible missed mute, never a false zero.`,
    );
    return false;
  }

  const branchDelta = await gitRead(
    rootDir,
    `git diff --no-color ${quoteShellArg(mergeBase)} ${quoteShellArg(branchRef)} | git patch-id --stable`,
  );
  if (!branchDelta.ok) return false;
  const [branchPatchId] = branchDelta.stdout.trim().split(/\s+/, 1);
  if (!branchPatchId) {
    // patch-id printed nothing: either the branch changes no bytes, or the diff was not parseable as a
    // patch. Only the first may become `0`, and it needs its own read to be claimed (`--quiet` exits 0
    // exactly when the two trees are identical).
    return (await gitRead(rootDir, `git diff --quiet ${quoteShellArg(mergeBase)} ${quoteShellArg(branchRef)}`)).ok;
  }

  const landed = await gitRead(
    rootDir,
    `git log --no-color --format='From %H' -p --no-merges ${range} | git patch-id --stable`,
  );
  if (!landed.ok) return false;
  return landed.stdout
    .split("\n")
    .some((line) => line.trim().length > 0 && line.trim().split(/\s+/, 1)[0] === branchPatchId);
}

/**
 * Row evidence that makes a directory a candidate: no live row, and it is not archive history.
 *
 * FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
 * The `inArchive` exclusion stays, and the Step 1 presence fix is what makes it reachable for the
 * archived-then-deleted exemplars (AIWO-129, BANKS-076…079): a tombstone no longer shadows the archive
 * snapshot, so those ids are excluded HERE and never reach the probe budget at all. An unmeasured
 * tombstone/archive id is now silent by classification (the classifier returns `null`), while an
 * unmeasured id absent from every board surface stays `state-unresolved` — the RUFU-225 unknown.
 */
function isVanishedCandidate(presence: TaskIdPresence | undefined): boolean {
  if (!presence) return true;
  if (presence.liveRowExists) return false;
  // Archive-only ids are normal archived history whose mirror and branch survive by design.
  return !presence.inArchive;
}

/** Mirror fields the classifier needs. A malformed mirror is still classified on branch evidence. */
async function readMirrorEvidence(
  taskJsonPath: string,
): Promise<{ column: string | null; status: string | null; workflowStepResults: VanishedTaskGateRow[] | null }> {
  try {
    const parsed = JSON.parse(await readFile(taskJsonPath, "utf-8")) as Record<string, unknown>;
    return {
      column: typeof parsed.column === "string" ? parsed.column : null,
      status: typeof parsed.status === "string" ? parsed.status : null,
      workflowStepResults: Array.isArray(parsed.workflowStepResults)
        ? (parsed.workflowStepResults as VanishedTaskGateRow[])
        : null,
    };
  } catch {
    return { column: null, status: null, workflowStepResults: null };
  }
}

/*
FNXC:VanishedTaskDetection 2026-09-24-00:40:
The mailbox write is `sendMessageOnce`, the same idempotent upsert the wedge and approval notices
use: the key hashes to a deterministic message id and the insert is conflict-ignored, so concurrent
engine starts and repeated sweeps collapse to one row per bucket. Carrying the cooldown bucket in
the key is what turns "exactly once forever" into "once per window" without any state table, and an
unaddressed finding keeps re-announcing on the next window.
*/
export function vanishedAlertKey(taskId: string, reason: string, now: number): string {
  const bucket = Math.floor(now / VANISHED_WORK_ALERT_COOLDOWN_MS);
  return `system:vanished-work:${taskId}:${reason}:${bucket}`;
}

/**
 * Scan the task-directory inventory for work that is off every board read, emit one bounded
 * run-audit row per DISTINCT finding signature per cooldown window, and upsert one operator notice per
 * (task, reason, cooldown bucket). The per-pass summary is disk truth; the durable row and the notice
 * are both bounded so a finding that cannot change stops multiplying with uptime (RUFU-523).
 */
export async function detectVanishedTaskDirs(
  options: VanishedTaskDetectionOptions,
): Promise<VanishedTaskDetectionSummary> {
  const { store, messageStore, rootDir } = options;
  const now = options.now ?? Date.now();
  const probe = options.probe ?? createUnmergedCommitProbe(rootDir);
  const maxBranchProbes = options.maxBranchProbes ?? VANISHED_WORK_MAX_BRANCH_PROBES;
  const summary: VanishedTaskDetectionSummary = {
    scanned: 0,
    candidates: 0,
    probed: 0,
    findings: [],
    alerted: 0,
    suppressed: 0,
  };

  const tasksDir = store.tasksDir;
  if (!existsSync(tasksDir)) return summary;

  let entries: string[];
  try {
    entries = await readdir(tasksDir);
  } catch (error) {
    schedulerLog.warn(
      `${VANISHED_WORK_SWEEP_NAME}: scan skipped, tasksDir unreadable (${error instanceof Error ? error.message : String(error)})`,
    );
    return summary;
  }

  // A directory counts only when it carries a task.json; sidecar siblings
  // (`<ID>.branch-group`, `.attachments`, `.documents`) and leftovers never do.
  const dirs: Array<{ taskId: string; taskJsonPath: string }> = [];
  for (const name of entries) {
    if (name.includes(".")) continue;
    const taskJsonPath = join(tasksDir, name, "task.json");
    if (!existsSync(taskJsonPath)) continue;
    dirs.push({ taskId: name, taskJsonPath });
  }
  summary.scanned = dirs.length;
  if (dirs.length === 0) return summary;

  const presenceById = await store.resolveTaskIdPresenceForIds(dirs.map((dir) => dir.taskId));
  const candidates: Array<{ taskId: string; mirror: Awaited<ReturnType<typeof readMirrorEvidence>>; presence: TaskIdPresence | undefined; mtimeMs: number }> = [];
  for (const dir of dirs) {
    if (!isVanishedCandidate(presenceById.get(dir.taskId))) continue;
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(dir.taskJsonPath)).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs < VANISHED_WORK_MIN_MIRROR_AGE_MS) continue;
    candidates.push({
      taskId: dir.taskId,
      mtimeMs,
      presence: presenceById.get(dir.taskId),
      mirror: await readMirrorEvidence(dir.taskJsonPath),
    });
  }
  summary.candidates = candidates.length;

  /*
  FNXC:VanishedWorkAuditDedupe 2026-11-20-11:40 (RUFU-523):
  The candidate list arrives in `readdir` order, which the filesystem does not promise to keep stable.
  `unmergedCommitCount` — a field of the audit dedupe signature — is `null` for every candidate past
  the probe budget, and production measured 125 findings against a budget of 50, so a
  shifting inventory could move the boundary and make the SAME card alternate between `null` and a real
  count between passes. RUFU-442's first cut failed on exactly this class of bug (a signature field that
  churns by construction). The task-id tiebreak makes the budget assignment a function of the inventory
  rather than of directory order, so a stable inventory produces a stable signature. Crossing the budget
  is still a legitimate signature change: `null` and a count are different observations about the branch
  and the row must be written again when the observation changes.

  FNXC:VanishedWorkAccounting 2026-12-11-00:55 (RUFU-555, consolidated with RUFU-437):
  Before this the sort was task-id only, so a large tombstone backlog could consume the whole probe
  budget and starve the always-report class past it. The comparator now orders by probe priority first:
  (0) ids that resolve on NO board surface — the RUFU-225 shape and the only class an unmeasured branch
  turns into a `state-unresolved` alarm; (1) ids whose mirror shows an approved review gate — review
  already happened, so a lost delivery is salvage-critical; (2) everything else (tombstones and any
  residual backlog, which the classifier now silences without a positive branch count anyway). Both
  keys are deterministic and contain no clock read, and the task-id tiebreak preserves RUFU-523's
  stable-signature property. `summary.scanned`/`candidates` semantics are unchanged: ordering happens
  after candidate selection.
  */
  function probePriority(candidate: {
    presence: TaskIdPresence | undefined;
    mirror: Awaited<ReturnType<typeof readMirrorEvidence>>;
  }): number {
    if (!candidate.presence || !candidate.presence.rowExistsAnywhere) return 0;
    if (hasApprovedReviewGate(candidate.mirror.workflowStepResults)) return 1;
    return 2;
  }
  candidates.sort(
    (a, b) => probePriority(a) - probePriority(b) || a.taskId.localeCompare(b.taskId),
  );

  for (const candidate of candidates) {
    // Past the probe budget the id is still classified with an un-probeable branch: for an id absent
    // from every board surface that stays the `state-unresolved` alarm (and it is sorted FIRST, so a
    // tombstone backlog cannot starve it), while tombstone/archive shapes return `null` from the
    // classifier on an unmeasured branch — RUFU-437's requirement that `null` never reads as loss.
    const overBudget = summary.probed >= maxBranchProbes;
    const branchRef = taskBranchRefFor(candidate.taskId);
    const unmergedCommitCount = overBudget ? null : await probe(branchRef);
    if (!overBudget) summary.probed += 1;

    const finding = classifyVanishedTaskDir({
      taskId: candidate.taskId,
      mirrorMtimeMs: candidate.mtimeMs,
      row: candidate.presence ?? null,
      unmergedCommitCount,
      mirror: candidate.mirror,
    });
    if (!finding) continue;
    summary.findings.push(finding);

    /*
    FNXC:VanishedWorkAuditDedupe 2026-11-20-11:40 (RUFU-523):
    The finding loop runs on every maintenance pass, and a vanished finding's subject cannot change — the
    row is a report about a card this sweep will never repair. Before this guard the sweep re-emitted one
    full row per finding per pass: measured 2026-10-03, 939 rows over 125 distinct tasks in 7.5 h, 64 rows
    in one 15-minute window, so `count(*)` over the mutation type reported sweep cadence instead of
    findings (RUFU-283 had already bounded the MAILBOX notice the same way and left the row unconditional).

    Only the audit call is gated. The summary stays per-pass disk truth (`findings` was appended above,
    before this decision), and the operator notice below keeps its own bucket-keyed idempotency, its
    RUFU-690 class gating, and its log lines byte-identical: a bound on the durable row may never change
    what the operator is told. The first report of any finding is unconditional — fresh state answers
    `true` — and a changed signature (new reason, different commit count, a gate verdict that appeared)
    or an expired window reports again immediately.
    */
    if (shouldRecordVanishedWorkAudit(store, candidate.taskId, vanishedWorkAuditSignature(finding), now)) {
      await emitBoundedRunAudit(store, {
        taskId: candidate.taskId,
        agentId: "self-healing",
        runId: generateSyntheticRunId(VANISHED_WORK_SWEEP_NAME, candidate.taskId),
        domain: "database",
        mutationType: "task:vanished-approved-work" as DatabaseMutationType,
        target: `task:${candidate.taskId}`,
        metadata: {
          taskId: candidate.taskId,
          reason: finding.reason,
          branchRef: finding.branchRef,
          unmergedCommitCount: finding.unmergedCommitCount,
          gateApproved: finding.gateApproved,
          salvageTarget: finding.salvage.salvageTarget,
        },
      });
    }

    /*
    FNXC:VanishedWorkNoticeGating 2026-10-15-21:50 (RUFU-690):
    Only the mailbox write is gated by the class rule below. A soft-delete tombstone whose branch is gone
    or unresolvable is a card a recorded delete already accounts for, so it stays countable in the audit
    store without paging anyone — measured at ~700 notices a day (15,101 system messages since 2026-09-24)
    against 11 cards that genuinely held unmerged commits and 18 that have no row anywhere. See
    vanishedFindingRequiresOperatorNotice for the rule and what stays alarming.

    FNXC:VanishedWorkAuditDedupe 2026-11-20-11:40 (RUFU-523) corrects one sentence of the note above: the
    run-audit row is no longer unconditional — it is bounded by signature + the same 6 h window this
    notice key carries — while the class rule below, the key shape, and every log line stay exactly as
    RUFU-690 shipped them. "Nobody was paged" and "nothing was recorded" remain distinguishable: the
    first report of a class-gated finding still writes its row.

    FNXC:VanishedWorkDeliveryVerdict 2026-11-24-11:19 (RUFU-1170): the gate now reads the tri-state too,
    because a probe result of `0` is a POSITIVE delivery proof and the reason list cannot express it — a
    card with no row anywhere and a delivered branch moves to `row-missing-branch-missing`, a class the
    reason list has never suppressed. The debug line below is re-worded for the same reason: it used to
    assert a reserved tombstone, which is false for that shape.
    */
    if (!vanishedFindingRequiresOperatorNotice(finding.reason, finding.unmergedCommitCount)) {
      summary.suppressed += 1;
      // Debug, not warn: this is an expected class at ~700 findings a day, and the durable record of
      // it is the run-audit row emitted above — a warn line here would just move the spam to the log.
      schedulerLog.debug(
        `${VANISHED_WORK_SWEEP_NAME}: ${candidate.taskId} ${finding.reason} — recorded in run-audit without an operator notice; no commit was proven undelivered${finding.unmergedCommitCount === 0 ? " (the branch's content is on the integration branch)" : " and the row's disappearance is already accounted for"}.`,
      );
      continue;
    }

    if (!messageStore?.sendMessageOnce) {
      summary.suppressed += 1;
      schedulerLog.warn(`${VANISHED_WORK_SWEEP_NAME}: ${buildVanishedTaskNotice(finding)}`);
      continue;
    }

    try {
      const { inserted } = await messageStore.sendMessageOnce(
        {
          fromId: "system",
          fromType: "system",
          toId: DASHBOARD_USER_ID,
          toType: "user",
          type: "system",
          content: `${buildVanishedTaskNotice(finding)}\n\nSweep: \`${VANISHED_WORK_SWEEP_NAME}\` · detected ${new Date(now).toISOString()}`,
          metadata: {
            kind: "vanished-work-detected",
            taskId: candidate.taskId,
            reason: finding.reason,
            branchRef: finding.branchRef,
            unmergedCommitCount: finding.unmergedCommitCount,
            gateApproved: finding.gateApproved,
            salvageTarget: finding.salvage.salvageTarget,
            salvageCommand: finding.salvage.salvageCommand,
          },
        },
        vanishedAlertKey(candidate.taskId, finding.reason, now),
      );
      if (inserted) summary.alerted += 1;
      else summary.suppressed += 1;
    } catch (error) {
      summary.suppressed += 1;
      schedulerLog.warn(
        `${VANISHED_WORK_SWEEP_NAME}: ${candidate.taskId} mailbox write failed (${error instanceof Error ? error.message : String(error)}); run-audit row still recorded. ${finding.salvage.hint}`,
      );
    }
  }

  return summary;
}
