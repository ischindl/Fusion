/*
 * FNXC:Workspace 2026-08-15-07:05:
 * Completion, review, and merge inspect only acquired workspace worktrees. Probe every configured
 * main checkout so direct edits cannot bypass those surfaces. Classification uses execution time,
 * not File Scope: unenumerated and unscoped paths must not become an escape hatch.
 *
 * FNXC:WorkspaceFinalization 2026-08-27-08:42:
 * Only COMMITS in a main checkout are a completion violation. Uncommitted status entries warn.
 * Two measured reasons. (1) The very next pipeline stage absorbs a dirty main checkout: workspace
 * lands call the same `landOneRepo`/`landSquash` mechanic as single-repo with `projectRootDir` set
 * to the sub-repo main checkout, so a dirty tree there is stashed (untracked included) -> ff ->
 * restored under `merger.allowDirtyLocalCheckoutSync`, or the landing refuses with the ref unmoved
 * when the stash is impossible (STAS-292: a ref is never advanced past a checkout that cannot
 * follow it). Refusing completion for a state the merger is built to handle stops the board for
 * nothing. (2) Attribution had no evidence: a File Scope match was
 * treated as task work with NO timing test, so an operator editing the same feature in the shared
 * checkout was indistinguishable from an agent that skipped its pre-created task worktree — and the
 * refusal named an operator-only remedy, so the card could only loop.
 * The dangerous cases keep hard refusals elsewhere: a task-attributed commit still returns
 * `main_checkout_edit` (it would reach the shared branch unreviewed), and work that exists ONLY in
 * the main checkout now falls through to the acquired-worktree `no_commits` invariant, which
 * refuses because the acquired worktree carries no commits.
 *
 * FNXC:WorkspaceFinalization 2026-11-18-13:57:
 * "Task-attributed" now means a STRUCTURAL marker (attribution trailer or task-ID subject prefix),
 * never a bare mention of the task ID in the message. Production refused a card over a commit whose
 * subject named a *different* card and whose prose merely cross-referenced this one, and the
 * published-to-remote delivery proof is what lets an already-shipped commit out of the refusal.
 * See `commitMessageAttributesTask` and the decision site in the commit loop below.
 *
 * FNXC:WorkspaceFinalization 2026-12-04-04:20 (RUFU-653):
 * A structurally attributed main-checkout commit now has FOUR ways out of the refusal, tried cheapest
 * first: a recorded landing (`landedSha` / `workspaceLandedShas` / `mergeDetails.commitSha`), ancestry of
 * the recorded acquisition baseline, containment in a remote-tracking ref, and - new here - containment in
 * BOTH the acquired `fusion/<id>` tip and this checkout's HEAD. The fourth is what SANE-400 needed: a
 * local merge commit in a repository that was never pushed anywhere, where the refusal's remedy was
 * already satisfied and partly operator-only.
 *
 * Two rules hold the narrowing shut, and both are asserted in
 * `__tests__/workspace-main-checkout-landed.test.ts`:
 * - a commit on `main` that is NOT on the task branch is a real bypass and still produces the
 *   byte-identical `main_checkout_edit` violation (that guard's whole purpose, AGENTS.md § FN-9058);
 * - any probe that cannot answer is `unproven` and still refuses. Landed is a measurement, never a
 *   default.
 * The main checkout whose HEAD is measured is RESOLVED through
 * `worktree/workspace-main-checkout-resolution.ts` rather than joined, so proving a landing does not
 * depend on where the checkout physically lives.
 */
import { exec } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Settings, Task } from "@fusion/core";
import { createLogger } from "../logger.js";
import { normalizeRepoRelPath, resolveRepoDeclaredScope } from "../worktree/workspace-paths.js";
import { resolveWorktreesDir } from "../worktree/worktree-paths.js";
import { resolveWorkspaceMainCheckout, type MainCheckoutResolutionSource } from "../worktree/workspace-main-checkout-resolution.js";
import { isAlwaysAllowedScopeLeakPath, workflowPathMatchesDeclaredScope } from "./workflow-feedback-paths.js";

const execAsync = promisify(exec);
const probeOptions = { encoding: "utf-8" as const, timeout: 10_000, maxBuffer: 1024 * 1024 };
const guardLog = createLogger("workspace-main-checkout-guard");
export type MainCheckoutEvidence = "task-era-change" | "declared-scope-change" | "task-attributed-commit" | "post-anchor-commit";
/**
 * `uncommitted-only`: task-era or in-scope status entries with no commit behind them (2026-08-27).
 * `published-to-remote`: a structurally task-attributed main-checkout commit already reachable from
 * a remote-tracking ref — refusing cannot recover it, so it warns (2026-11-18).
 */
export type MainCheckoutWarningReason = "pre-existing-dirt" | "anchor-unresolved" | "commit-scan-unavailable" | "uncommitted-only" | "published-to-remote";
export type MainCheckoutFinding = {
  repo: string;
  files: string[];
  commits: string[];
  evidence: MainCheckoutEvidence;
  /*
  FNXC:WorkspaceFinalization 2026-12-04-04:20 (RUFU-653):
  The three fields below are populated ONLY on a `landed` finding, and they are what make that finding
  self-attesting: the two tips the containment was proven against and how the checkout was located. They
  ride the card's History line ("contained in fusion/<id> at abc1234 and main at def5678"), never an
  audit row - `worktree:workspace-main-checkout-edit` metadata carries counts and fixed enums only.
  */
  /** Acquired-branch tip the commit was proven an ancestor of (`git merge-base --is-ancestor`). */
  branchTip?: string;
  /** Member main-checkout HEAD the commit was proven an ancestor of. */
  mainHead?: string;
  /** How this member's main checkout was located: the configured join, or git's own registration. */
  checkoutSource?: MainCheckoutResolutionSource;
  /** Absolute path that was measured, so the History line can say where the checkout was found. */
  checkoutPath?: string;
};
/** `evidence` is retained on downgraded findings so telemetry keeps the classification it had. */
export type MainCheckoutWarning = { repo: string; files: string[]; commits: string[]; reason: MainCheckoutWarningReason; evidence?: MainCheckoutEvidence };
/**
 * `landed` is the fourth delivery proof and is ADDITIVE: `violations`, `warnings` and `skipped` are
 * byte-identical in meaning, and a commit appears in `landed` only when it would otherwise have been
 * pushed into `violations` (FNXC above, RUFU-653).
 */
export type MainCheckoutGuardResult = {
  violations: MainCheckoutFinding[];
  warnings: MainCheckoutWarning[];
  skipped: string[];
  landed: MainCheckoutFinding[];
};

/** Earliest durable attempt timestamp, with a small filesystem clock tolerance. */
export function workspaceExecutionAnchor(task: Task): number | null {
  const executionValues = [task.firstExecutionAt, task.executionStartedAt]
    .map((value) => typeof value === "string" ? Date.parse(value) : Number.NaN)
    .filter(Number.isFinite);
  const values = executionValues.length
    ? executionValues
    : [typeof task.createdAt === "string" ? Date.parse(task.createdAt) : Number.NaN].filter(Number.isFinite);
  return values.length ? Math.min(...values) - 5_000 : null;
}

function isWithin(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== "..");
}

async function nearestMtime(filePath: string): Promise<number | null> {
  let candidate = filePath;
  while (true) {
    try { return (await fs.stat(candidate)).mtimeMs; } catch { /* climb for deletions */ }
    const parent = path.dirname(candidate);
    if (parent === candidate) return null;
    candidate = parent;
  }
}

function parseStatus(stdout: string): string[] {
  return stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3)).filter(Boolean);
}

/**
 * Subject and body arrive as SEPARATE fields (`%s`/`%b`), deliberately not as one `%B` blob:
 * `%B` contains the subject line, so a subject-prefix rule run over it would misfire on a
 * multi-line message that merely starts with an ID-like line.
 *
 * FNXC:WorkspaceFinalization 2026-11-18-13:57:
 * `git log --format` appends a NEWLINE after every record, so every record after the first arrives
 * prefixed with `\n` and the leading newline lands in the FIRST field — the sha. Left in place it
 * made `entry.landedSha === commit.sha` unmatchable for any but the newest commit in the window and
 * fed a `\n`-prefixed sha to the remote-containment probe, which honestly rejects a malformed object
 * name — i.e. an already-published older commit would have been refused again. RUFU-594's
 * cross-reference regression is what exposed it (only the second commit in the window carried it).
 */
function parseCommits(stdout: string): Array<{ sha: string; committedAt: number; subject: string; body: string }> {
  return stdout.split("\x1e").filter(Boolean).flatMap((record) => {
    const [sha, timestamp, subject = "", body = ""] = record.replace(/^\s+/, "").split("\x1f");
    const committedAt = Number(timestamp) * 1000;
    return sha && Number.isFinite(committedAt) ? [{ sha, committedAt, subject, body }] : [];
  });
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FALLBACK_ATTRIBUTION_TRAILER_NAMES = ["Fusion-Task-Id"];

/**
 * Structural commit attribution — the ONLY evidence that a main-checkout commit is this task's work.
 *
 * FNXC:WorkspaceFinalization 2026-11-18-13:57:
 * RULING: a bare occurrence of the task ID anywhere in the message is NOT attribution. Measured in
 * production on 2026-10-06 (SANE-453): a human-written commit whose subject was
 * `SANE-452: document the TaskStore cold-boot lottery …` mentioned `SANE-453` in its prose, and the
 * old `task.id|Fusion-Task-Id:\s*<id>` body regex read that cross-reference as authorship, refusing
 * `fn_task_done` for a card that had never touched the checkout. The remedy the refusal named
 * ("move it onto the acquired fusion/<id> worktree branch") was un-actionable because the commit was
 * already published. The codebase already treats two shapes as authorship — a line-anchored
 * attribution trailer and a task-ID subject anchor (`getCommitTaskOwnership` in
 * `merge/already-merged-detector.ts`, `commitOwnedByTask` in `merge/merger-owned-landed.ts`,
 * `branch-conflicts.ts`) — so this predicate mirrors them instead of inventing a third definition.
 *
 * Accepted forms:
 * - a configured attribution trailer: a whole body line `<trailerName>: <taskId>`, for every name in
 *   `taskAttributionTrailerNames` (user-configured strings, so they are escaped, never interpolated raw);
 * - a conventional-commit subject with the ID in the scope or subject-head position:
 *   `fix(<id>): …`, `feat(<id>)!: …`, `chore(<scope> <id>): …`;
 * - a bare subject prefix `<id>: …` — the shape the SANE-452 commit uses for *its own* ID.
 *
 * Every pattern enforces an ID boundary (`\b`), so `FN-1001` never matches `FN-10011` or `FN-1001A`.
 * Case-insensitive, matching the guard's previous regex. A prose mention, URL, or `See FN-1001`
 * reference returns false by construction: nothing here scans free text.
 */
export function commitMessageAttributesTask(
  message: { subject: string; body: string },
  taskId: string,
  trailerNames?: readonly string[],
): boolean {
  const id = escapeForRegex(taskId);
  // Blank configured entries are not usable trailer keys; an unusable list falls back to the
  // product default rather than silently disabling trailer attribution.
  const names = (trailerNames ?? []).map((name) => name.trim()).filter(Boolean);
  for (const name of names.length ? names : FALLBACK_ATTRIBUTION_TRAILER_NAMES) {
    const trailer = new RegExp(`^[ \\t]*${escapeForRegex(name)}:[ \\t]*${id}[ \\t]*$`, "im");
    if (trailer.test(message.body)) return true;
  }
  // The conventional scope group is required to hold the ID: a bare `feat: …` subject is not
  // ownership evidence, exactly as `getCommitTaskOwnership` rules (incident bug #2 — prose mentions).
  const subjectAnchor = new RegExp(`^(?:[a-z]+\\((?:[^)]*)\\b${id}\\b[^)]*\\)!?:|${id}\\b[ \\t]*:)`, "i");
  return subjectAnchor.test(message.subject);
}

/**
 * Third delivery proof: the commit is already contained in a REMOTE-tracking ref.
 *
 * FNXC:WorkspaceFinalization 2026-11-18-13:57:
 * RULING: a commit reachable from a remote-tracking ref cannot be recovered by refusing completion,
 * so it warns. Measured 2026-10-06 (SANE-453): the commit was a `merge-base --is-ancestor` yes
 * against `origin/main` nine days before the card tried to finish, and the only escape hatch the
 * guard offered (`entry.baseCommitSha` ancestry) needs a `workspaceWorktrees[repo]` record the card
 * did not have — so a published, human-written commit read as a fresh bypass. Refusing it asks the
 * operator to rewrite pushed history. Mirrors the in-repo ref-containment idiom in
 * `execution/branch-autocorrect.ts` (`git for-each-ref --contains <sha> refs/heads/`), narrowed to
 * `refs/remotes/`: the scan is rooted at the main checkout's own HEAD, so LOCAL ancestry is trivially
 * true and would neutralise the guard entirely — only remote containment proves delivery.
 *
 * Unknown is NOT proven: a non-zero exit, a timeout, or any other error returns false (never throws,
 * never accepts), so a repository with no remote keeps refusing.
 *
 * Exported so the probe's own error contract (unreadable repository, unknown object, empty ref
 * listing) is testable directly — the guard's call site cannot otherwise reach a failing git without
 * corrupting a fixture repository.
 */
export async function commitPublishedToRemote(sha: string, cwd: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha)) return false;
  try {
    const { stdout } = await execAsync(`git for-each-ref --format='%(refname:short)' --contains ${sha} refs/remotes/`, { ...probeOptions, cwd });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** Tri-state answer of "is `sha` an ancestor of `ref`", with the third state kept separate on purpose. */
export type ContainmentAnswer = "ancestor" | "no" | "unproven";

/**
 * Ref names are passed to git as arguments, so only a conservative branch/ref shape is ever sent.
 * Anything with a leading dash, whitespace, a control character, a `..` or a git-forbidden character is
 * refused as `unproven` rather than interpolated.
 *
 * FNXC:WorkspaceFinalization 2026-12-05-02:45 (RUFU-653 review F5):
 * Git's own refname rules are conservative about REFS, not about the SHELL, and both callers of this
 * helper (`commitContainedInRef`, `gitRevParse`) interpolate `${ref}` into a single-quoted argument
 * string handed to `promisify(exec)`. A ref that git happily accepts - git permits an apostrophe, a
 * comma and `#` in a ref name - would therefore close the quote and the rest of the name would be
 * parsed by the shell. So the shell's quoting/control metacharacters are refused here too, on top of
 * git's set, and the refusal lands in the same `unproven` channel as any other unreadable ref: a
 * board-generated `fusion/<id>` branch name never trips either set, so this costs nothing in practice
 * and removes the one shape where a stored value could reach the shell as syntax. The stricter
 * alternative (execFile with an argv array) was not taken because this module's other probes all share
 * the single `execAsync`+`probeOptions` idiom and a mixed invocation style is its own drift risk.
 */
function isProbeableRef(ref: string): boolean {
  return ref.length > 0
    && ref.length <= 255
    && !ref.startsWith("-")
    && !/[\s~^:?*[\\\x00-\x1f\x7f]/.test(ref)
    // Shell metacharacters: single-quote escape plus command/background/pipe/subshell/redirection
    // forms. Whitespace needs no entry here - the git-rule line above already refuses it via `\s`.
    && !/['"`;$&|()<>#]/.test(ref)
    && !ref.includes("..")
    && !ref.includes("//")
    && !ref.endsWith("/")
    && !ref.endsWith(".lock");
}

/**
 * Fourth delivery proof (RUFU-653): the commit is an ancestor of a ref measured IN THIS CHECKOUT.
 *
 * FNXC:WorkspaceFinalization 2026-12-04-04:20 (RUFU-653):
 * `commitPublishedToRemote` deliberately cannot answer this: it scans `refs/remotes/` ONLY, because for
 * a scan rooted at the main checkout's own HEAD local ancestry is trivially true. That is right for a
 * published-work proof and fatal for a local landing, which is the case SANE-400 was - a repository
 * with no remote at all whose member main checkout held an attributed merge commit already contained in
 * the acquired branch. So this probe is the local complement, and it is tri-state because the two
 * negatives are not the same fact: exit 1 is git answering "no" (a real bypass, which must still
 * refuse), while exit 128 / a timeout / a spawn failure is git unable to be asked, which is `unproven`
 * and must still refuse. Keying the distinction on `signal` would fail OPEN on every negative answer
 * (RUFU-484 measured exactly that one lane over), so the numeric exit `code` decides.
 *
 * Exported so the error contract is testable directly against a fixture git cannot answer for.
 */
export async function commitContainedInRef(cwd: string, sha: string, ref: string): Promise<ContainmentAnswer> {
  if (!/^[0-9a-f]{7,64}$/i.test(sha) || !isProbeableRef(ref)) return "unproven";
  try {
    await execAsync(`git merge-base --is-ancestor '${sha}' '${ref}'`, { ...probeOptions, cwd });
    return "ancestor";
  } catch (err: unknown) {
    const code = (err as { code?: unknown } | null)?.code;
    return code === 1 ? "no" : "unproven";
  }
}

/**
 * Already-landed verdict: a commit is landed for this card only when it is contained in BOTH the
 * acquired task branch tip AND the member main checkout's HEAD. Either answer short-circuits; an
 * `unproven` on either side is `unproven`, never landed.
 *
 * Both probes are run even though the second is implied by the scan window (`git log … HEAD`): the
 * finding must attest containment measured at decision time, not "the commit appeared in a log", and a
 * branch that has since moved off the merge commit must be caught here rather than by the scan.
 */
export async function proveMainCheckoutLanded(
  cwd: string,
  sha: string,
  branchRef: string | null,
): Promise<{ answer: "landed" | "no" | "unproven"; branchTip?: string; mainHead?: string }> {
  if (!branchRef) return { answer: "unproven" };
  const mainHead = await gitRevParse(cwd, "HEAD");
  const branchTip = await gitRevParse(cwd, branchRef);
  if (!mainHead || !branchTip) return { answer: "unproven" };
  const inBranch = await commitContainedInRef(cwd, sha, branchRef);
  if (inBranch !== "ancestor") return { answer: inBranch };
  const inMain = await commitContainedInRef(cwd, sha, "HEAD");
  if (inMain !== "ancestor") return { answer: inMain };
  return { answer: "landed", branchTip, mainHead };
}

/** Resolve one rev to a commit sha, or null when it cannot be resolved in this checkout. */
async function gitRevParse(cwd: string, ref: string): Promise<string | null> {
  if (!isProbeableRef(ref)) return null;
  try {
    const { stdout } = await execAsync(`git rev-parse --verify '${ref}^{commit}'`, { ...probeOptions, cwd });
    const sha = stdout.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Read-only evidence collector for task-era writes in configured workspace main checkouts.
 * It intentionally scans status with untracked files and a bounded HEAD window rather than a
 * diff-base range: a main checkout's branch advances with the bypass commit, making base..HEAD empty.
 */
export async function detectWorkspaceMainCheckoutWork(
  deps: { rootDir: string; settings: Settings },
  task: Task,
  repos: readonly string[],
  declaredScope: readonly string[],
): Promise<MainCheckoutGuardResult> {
  const violations: MainCheckoutFinding[] = [];
  const warnings: MainCheckoutWarning[] = [];
  const skipped: string[] = [];
  const landed: MainCheckoutFinding[] = [];
  const anchor = workspaceExecutionAnchor(task);
  const workspaceWorktrees = task.workspaceWorktrees ?? {};
  const repoKeys = [...new Set([...repos, ...Object.keys(workspaceWorktrees)])].map(normalizeRepoRelPath).filter(Boolean).sort();
  const recordedPaths = Object.values(workspaceWorktrees).map((entry) => path.resolve(entry.worktreePath));
  for (const repo of repoKeys) {
    const configured = path.resolve(deps.rootDir, repo);
    // A configured path that IS one of the card's own acquired worktrees is never inspected as a main
    // checkout, whether or not registration agrees. RUFU-390's root-member reuse repoints a member at
    // the registered worktree already holding `fusion/<id>`, so this equality is the card's own lane.
    if (recordedPaths.some((candidate) => candidate === configured)) { skipped.push(repo); continue; }
    /*
    FNXC:WorkspaceFinalization 2026-12-04-04:20 (RUFU-653):
    The checkout is RESOLVED, never assumed from `<rootDir>/<repo>`, because proving a landing must not
    depend on where a main checkout physically lives: RUFU-390 legitimately repoints a member at a
    registered worktree, and AGENTS.md (RUFU-425) records a folder under `task.workspaceWorktrees` that
    owns no repository at all. The join is still what is measured when the member is its own repository;
    only a member that resolves to an enclosing repository consults git's registration. A resolution
    that cannot prove anything falls back to the join WITH a warning - never to "this member has no main
    checkout", which would skip the inspection and hide a real bypass.
    */
    const resolution = await resolveWorkspaceMainCheckout({
      rootDir: deps.rootDir,
      repo,
      entry: workspaceWorktrees[repo] ? { worktreePath: workspaceWorktrees[repo]!.worktreePath } : null,
      settings: deps.settings,
      excludedPaths: recordedPaths,
    });
    const checkout = resolution.checkout;
    if (resolution.inventoryUnreadable) {
      // Recorded as a warning rather than a refusal: an unreadable registration changes what can be
      // PROVEN about a landing, never what is safe to refuse, so the guard keeps its old verdicts.
      guardLog.warn(`[${task.id}] workspace member "${repo}": registered main checkout could not be read; measuring the configured join ${checkout} unproven`);
    }
    if (!existsSync(checkout) || recordedPaths.some((candidate) => candidate === checkout)) { skipped.push(repo); continue; }
    try {
      const { stdout: insideWorkTree } = await execAsync("git rev-parse --is-inside-work-tree", { ...probeOptions, cwd: checkout });
      const { stdout: topLevel } = await execAsync("git rev-parse --show-toplevel", { ...probeOptions, cwd: checkout });
      // FNXC:Workspace 2026-08-15-07:27:
      // A configured path can sit inside an enclosing Git checkout without being a repository itself.
      // Require its canonical top-level to be itself so an invalid repo entry cannot inspect unrelated
      // operator work or consume fn_task_done's bounded refusal budget.
      if (insideWorkTree.trim() !== "true" || await fs.realpath(topLevel.trim()) !== await fs.realpath(checkout)) {
        skipped.push(repo);
        continue;
      }
    } catch { skipped.push(repo); continue; }
    const repoScope = resolveRepoDeclaredScope(declaredScope, repo, repoKeys).scope;
    const worktreesDir = path.resolve(resolveWorktreesDir(checkout, deps.settings, { workspaceRootDir: deps.rootDir, repoRelPath: repo }));
    const excluded = (file: string) => {
      const absolute = path.resolve(checkout, file);
      return file === ".fusion" || file.startsWith(".fusion/") || isWithin(absolute, worktreesDir) || recordedPaths.some((candidate) => isWithin(absolute, candidate));
    };
    let statusFiles: string[] = [];
    try {
      const { stdout } = await execAsync("git status --porcelain=v1 -uall --no-renames -z", { ...probeOptions, cwd: checkout });
      statusFiles = parseStatus(stdout).filter((file) => !excluded(file));
    } catch { skipped.push(repo); continue; }
    const taskFiles: string[] = [];
    const oldFiles: string[] = [];
    for (const file of statusFiles) {
      const mtime = await nearestMtime(path.resolve(checkout, file));
      const inScope = !isAlwaysAllowedScopeLeakPath(file) && workflowPathMatchesDeclaredScope(file, repoScope);
      if (inScope) taskFiles.push(file);
      else if (anchor !== null && mtime !== null && mtime >= anchor) taskFiles.push(file);
      else oldFiles.push(file);
    }
    // FNXC:WorkspaceFinalization 2026-08-27-08:42: status-only evidence is reported, never refused (see header).
    if (taskFiles.length) {
      warnings.push({
        repo,
        files: taskFiles,
        commits: [],
        reason: "uncommitted-only",
        evidence: repoScope.length && taskFiles.some((file) => workflowPathMatchesDeclaredScope(file, repoScope)) ? "declared-scope-change" : "task-era-change",
      });
    }
    if (oldFiles.length) warnings.push({ repo, files: oldFiles, commits: [], reason: anchor === null ? "anchor-unresolved" : "pre-existing-dirt" });
    if (anchor === null && statusFiles.length && !oldFiles.length) warnings.push({ repo, files: statusFiles, commits: [], reason: "anchor-unresolved" });
    try {
      // FNXC:WorkspaceFinalization 2026-11-18-13:57: `%s` and `%b` are separate fields so attribution can
      // tell a subject-prefix claim from a body cross-reference; `%B` would blur the two (see parseCommits).
      const { stdout } = await execAsync("git log -n 200 --format=%H%x1f%ct%x1f%s%x1f%b%x1e HEAD", { ...probeOptions, cwd: checkout });
      const entry = workspaceWorktrees[repo];
      const trailerNames = deps.settings.taskAttributionTrailerNames;
      for (const commit of parseCommits(stdout)) {
        const recordedLanding = entry?.landedSha === commit.sha
          || task.mergeDetails?.workspaceLandedShas?.[repo] === commit.sha
          || task.mergeDetails?.commitSha === commit.sha;
        let reachableFromBaseline = false;
        if (entry?.baseCommitSha) {
          try {
            await execAsync(`git merge-base --is-ancestor ${commit.sha} ${entry.baseCommitSha}`, { ...probeOptions, cwd: checkout });
            reachableFromBaseline = true;
          } catch {
            // A missing/unreadable base is handled by the timestamp fallback below.
          }
        }
        const undelivered = !recordedLanding && !reachableFromBaseline;
        const postAnchor = anchor !== null && commit.committedAt >= anchor;
        // Pre-baseline or pre-execution commits are historical task prose, never a direct edit:
        // attribution alone must not permanently block workspace completion (2026-08-21).
        if (!undelivered || !postAnchor) continue;
        /*
        FNXC:WorkspaceFinalization 2026-11-18-13:57:
        Two narrowing rules decide this verdict, and both were production-measured on 2026-10-06:
        (a) attribution requires a STRUCTURAL marker — a configured attribution trailer or a task-ID
            subject prefix — never a bare ID mention in the body (`commitMessageAttributesTask`), so a
            cross-reference in another card's commit message can no longer be read as authorship; and
        (b) a commit already reachable from a remote-tracking ref is reported as `published-to-remote`
            rather than refused, because refusing completion cannot recover published work and the
            named remedy would demand rewriting pushed history.
        A structurally attributed, genuinely undelivered commit (no recorded landing, no recorded base
        ancestry, no remote containment — e.g. any repository with no remote at all) still refuses
        exactly as before, which is what keeps the zero-acquire bypass protection intact.
        */
        if (!commitMessageAttributesTask({ subject: commit.subject, body: commit.body }, task.id, trailerNames)) {
          // Foreign post-anchor commits stay warnings (2026-08-21).
          warnings.push({ repo, files: [], commits: [commit.sha], reason: "pre-existing-dirt" });
          continue;
        }
        // The remote probe is reached only for an attributed, otherwise-undelivered, post-anchor
        // commit, so the other ~200 commits in the window cost no extra git process.
        if (await commitPublishedToRemote(commit.sha, checkout)) {
          warnings.push({ repo, files: [], commits: [commit.sha], reason: "published-to-remote", evidence: "task-attributed-commit" });
          continue;
        }
        /*
        FNXC:WorkspaceFinalization 2026-12-04-04:20 (RUFU-653):
        Fourth delivery proof, reached at the LAST position a refusal could occupy: an attributed,
        post-anchor, otherwise-undelivered commit that git proves is an ancestor of BOTH the acquired
        `fusion/<id>` tip and this checkout's HEAD is already landed, and the refusal offered below
        demands a remedy that is already satisfied ("move it onto the acquired branch") plus one the
        agent cannot perform ("restore the main checkout"). AGENTS.md forbids a refusal whose only
        remedy is an operator action addressed to the agent, which is why `uncommitted-only` refusals
        were removed; this arm removes the remaining instance of that shape.

        It sits STRICTLY between the published-to-remote warning and the violation for two reasons.
        The cheaper remote proof wins when both are true, so a pushed commit keeps producing exactly one
        `published-to-remote` warning and never a second finding from here; and a commit that is NOT
        contained in the branch - a genuine bypass that never reached the reviewable branch - falls
        straight through to the byte-identical violation. An `unproven` containment (branch ref gone,
        git unconsultable) also falls through: absence of proof is never proof of landing.
        */
        const landing = await proveMainCheckoutLanded(
          checkout,
          commit.sha,
          workspaceWorktrees[repo]?.branch ?? task.branch ?? null,
        );
        if (landing.answer === "landed") {
          landed.push({
            repo,
            files: [],
            commits: [commit.sha],
            evidence: "task-attributed-commit",
            branchTip: landing.branchTip,
            mainHead: landing.mainHead,
            checkoutSource: resolution.source,
            checkoutPath: checkout,
          });
          continue;
        }
        violations.push({ repo, files: [], commits: [commit.sha], evidence: "task-attributed-commit" });
      }
    } catch { warnings.push({ repo, files: [], commits: [], reason: "commit-scan-unavailable" }); }
  }
  return { violations, warnings, skipped, landed };
}
