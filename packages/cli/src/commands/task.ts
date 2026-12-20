/*
FNXC:BranchConflictRecoveryFence 2026-10-01-15:28 (upstream FN-9435): the union also carries `buildManualRetryResetPatchIfCurrent`, which `applyRetryReset` below calls, so every `fn task retry` write is fenced against a newer lifecycle generation.
FNXC:MergeRebuild0919 2026-09-19-21:45:
Import union for this line: ours adds `isFollowUpTask`, `resolveWorkflowIrForTaskWithProvenance` and
`workflowHasColumn` (all three are called below), and ours drops the archive-liveness trio
(`evaluateArchiveTaskLiveness`/`describeArchiveLiveness`/`TaskIsLiveError`) plus
`installBaselineArchiveWorktreeDisposer`, whose archive call sites this line retired — canonical still imported them
but the merged body has no call site, so keeping them would be dead references. Engine side keeps ours
(`admitTaskToWip`/`isFirstPlanningToWipAdmission`/`planTaskWorktreePath`) and `SelfHealingManager`, which both lines need.

FNXC:ForkedProductLine 2026-11-22-03:05 (RUFU-564):
The archive call sites exist again — `runTaskArchive`/`runTaskUnarchive` below and the disposer install in
`getBoardCommandContext` — so the four names above are live imports, not dead references. `fn task archive`
is an operator-facing surface; archiving without the liveness guard would let the CLI remove a worktree that
still holds a running session, which is exactly what the trio refuses.
*/
import {ChatStore, readOperatorChatCarry, TaskStore, COLUMNS, COLUMN_LABELS, deriveTaskLabelFromDescription, deriveCreateTaskTitleFloor, deriveTaskOwnership, formatTaskOwnershipLine, describeOperatorCommentAuthor, isOperatorCommentAuthor, describeCreateTaskTitleRejection, describeTaskTitleRejection, isFollowUpTask, MAX_TASK_MESSAGE_LENGTH, normalizeTitleForTaskId, resolveProjectColumnsForRoles, TERMINAL_ROLES, resolveReviewColumns, resolveTaskLifecycleColumns, resolveWorkflowIrForTask, resolvePreMergeGateForTask, resolveWorkflowIrForTaskWithProvenance, workflowHasColumn, columnHasFlag, resolveEffectiveAutoMerge, CentralCore, buildAutoPauseClearPatch, buildManualRetryResetPatch, buildManualRetryResetPatchIfCurrent, buildStrandedGateRetryPatch, classifyStrandedGateRetry, findApprovalDestroyingRetry, recordApprovalDestroyingRetryRefusal, classifyReviewEvidenceRetry, recordReviewEvidenceRetryRefusal, recordRetryRefusalNotice, REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE, buildPlanningStrandedRetryPatch, classifyPlanningStrandedRetry, describePlanningStrandedRetryAdmission, readTaskPlanningContinuations, extractIntentSignature, findNearDuplicates, getTaskDuplicateLineage, isValidRepoSlug, isWorkspaceTask, reconcileDeterministicDuplicate, resolveTaskGithubTracking, runDeterministicDuplicateGuard, deliverTaskCommentFromStore, describeTaskCommentDelivery, formatAgentTimestamp, renderTaskGateEvidenceSection, isOperatorClosureDisposition, describeOutsideWorkflowClosureRefusal, describeDeliveryEvidence, OPERATOR_CLOSE_REQUIRED, OPERATOR_CLOSURE_CLEAR_ACTION, isWorkflowDriftParkError, resolveWorkflowDriftGraph, workflowDriftRetryPinClear, resolveColumnFlags, resolveQueuePresence, buildTaskLogNotPersistedMessage, type Settings, type Column, type ColumnId, type StepStatus, type AgentLogType, type AgentLogEntry, type AgentLogLane, type IntentSignature, type NearDuplicateCandidate, type NearDuplicateMatch, type TaskDependencyMutation, evaluateArchiveTaskLiveness, describeArchiveLiveness, TaskIsLiveError, StoredTextCharsetError} from "@fusion/core";
import { describeBodyRefusalSuffix } from "./task-text-intake.js";
import { resolveCommentAuthor } from "../comment-author.js";
import {isFailedNoVerdictPreMergeReviewResult, admitTaskToWip, isFirstPlanningToWipAdmission, isInReviewMissingWorktreeSessionStartFailure, planTaskWorktreePath, runAiMerge, landWorkspaceTask, withWorkspaceMergeDispatchLease, clearOwnedMergeStamp, reconcileUnownedStaleMergeStamp, SelfHealingManager, resolveIntegrationBranch, resolveProjectNamespace, readLandedRefVanishedVerdict, type LandedRefVanishedOutcome, type LandedRefVerdictRead, type PreMergeGateApprovalDetail, installBaselineArchiveWorktreeDisposer} from "@fusion/engine";
/*
FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535): `fn task lock-census` reads through the SAME three core
seams the approval funnel uses — the probe, the binding derivation, and the spec reader — so a census
row can never disagree with the lock the next approval attempt will hit.
*/
import { probeSpecLockReadiness, readTaskPlanPrompt, specLockBindings, mergeLaneDeclineState, mergeLaneDeclineRemedy, resolveTaskMergeTarget, type SpecLockDisposition, type SpecLockRecoveryOwner, type Task, readTaskLogReadDegradation, type TaskLogReadDegradation } from "@fusion/core";
import { createInterface } from "node:readline/promises";
import type { PlanningQuestion, PlanningSummary } from "@fusion/core";
import { createSession, createTaskFromPlanSession, ensureDurablePlanningSessionStore, getSession as getPlanningSession, submitResponse, validateSession, RateLimitError, SessionNotFoundError, InvalidSessionStateError } from "@fusion/dashboard/planning";
import { watchFile, unwatchFile, statSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as dashboard from "@fusion/dashboard";
import {
  getGhErrorMessage,
  isGhAuthenticated,
  isGhAvailable,
  runGhJsonAsync,
} from "@fusion/core/gh-cli";
import {
  resolveProject,
  createLocalStore,
  closeProjectStore,
  asLocalProjectContext,
  type ProjectContext,
} from "../project-context.js";
/*
FNXC:CliBoardMutation 2026-08-15-06:35:
`--force` on `fn task archive` is scoped to this command's process lifetime: the baseline worktree disposer
reads it through `allowLiveRemoval`, so a forced archive may remove a worktree that still carries live work
while every other CLI archive stays protective by default. It is module state rather than a parameter because
the disposer is registered at store-open time, long before the archive call, and it must not leak past the
command that set it.
*/
let archiveForceOverride = false;
import { promptOutputStream, result as outputResult } from "../output.js";
/*
FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): the card-minting commands must print where a
card actually went. The decision itself lives in the pure `project-routing` module so the whole acceptance
matrix is unit-testable; this file owns only the printing and the prompting.
*/
import {
  cardDirectoryPath,
  evaluateProjectRouting,
  unregisteredCwdProjectWarning,
  describeBoardBackendLine,
  evaluateBoardTreeOwnership,
  describeBoardOwnershipRefusal,
  boardOwnershipConfirmPrompt,
  FOREIGN_BOARD_OVERRIDE_ENV,
  type BoardOwnershipRefusalFacts,
  type SampledMirror,
} from "../project-routing.js";
import { findNodeByNameOrId } from "./node.js";
import { retryOnLock, LockRetryExhaustedError } from "../lock-retry.js";
import { cliMoveCallerOptions, resolveCliCommentOrigin } from "../move-caller.js";

const STEP_STATUSES: StepStatus[] = ["pending", "in-progress", "done", "skipped"];

/*
FNXC:TaskMessageLength 2026-08-29-08:02:
CLI refine, comment, and steer commands must use the same shared upper bound as dashboard routes and
composers, so pasted operator instructions are admitted consistently on every task-text surface.
*/

/** #1403: display a column's label, falling back to the raw id for
 *  workflow-defined custom columns that have no legacy label. */
/**
 * One card label for every CLI listing, echo, and confirmation line.
 *
 * FNXC:TaskTitleDerivation 2026-09-26-02:43:
 * RUFU-295: the CLI used to print `task.title || description.slice(0, 60) + "…"`, so a titleless card
 * whose description begins with a markdown heading or PREMISA line displayed as that junk on
 * `fn task list`/`fn task show`/create echoes. The fallback now goes through the same core derivation
 * the dashboard and the Patchnode ledger use, and the hand-rolled ellipsis is gone — the canonical
 * label is bounded with no suffix.
 *
 * FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
 * Exported for the row-identifiability invariant test (`__tests__/task-listing-label-invariant.test.ts`)
 * rather than re-deriving the rule in the test. Every line that renders this label prints the card ID
 * beside it (`buildTaskListBoardLines`, the create/import echoes, and the `fn task show` header all
 * begin with `task.id`), so identification never depends on the label half. That is the measured
 * contract: the label's own floor for a card with neither title nor body is `FALLBACK_TASK_TITLE`
 * ("Untitled task"), a phrase 82 legacy rows carry verbatim and which therefore identifies nothing —
 * substituting the ID here would duplicate the ID already on the row while leaving the label seam
 * diverging from the core derivation the parity test locks.
 */
export function cliTaskLabel(task: { title?: string | null; description?: string | null }, maxLength = 60): string {
  return task.title?.trim() || deriveTaskLabelFromDescription(task.description ?? "", maxLength);
}

function columnLabel(column: ColumnId): string {
  return (COLUMN_LABELS as Record<string, string>)[column] ?? column;
}

/*
FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
The two header lines `fn task show` prints for a card, extracted for the same reason
`buildTaskListBoardLines` is exported: `runTaskShowWithStore` resolves a real project context, a
`CentralCore` node lookup, and project settings before it prints anything, so covering the header
through that caller would be a mock-the-world shell. This IS the seam — the whole decision about what
the header says. The invariant it exists to hold: the header line is always `  <id>: <non-blank
label>` on ONE line, whatever the card's title and description hold.
*/
export function formatTaskShowHeadlines(task: { id: string; title?: string | null; description?: string | null }): string[] {
  const lines = [`  ${task.id}: ${cliTaskLabel(task)}`];
  if (!task.title?.trim() && task.description?.trim()) {
    lines.push(task.description.replace(/^/gm, "    "));
  }
  return lines;
}

/*
FNXC:CliBoardVocabulary 2026-07-30-23:40:
The lanes `fn task list` prints, derived from the CARDS rather than from the legacy enum.

`runTaskList` iterated the six-id `COLUMNS` constant and filtered `t.column === col`, so a task in a
workflow-defined column matched no iteration and was NOT PRINTED. Not a wrong label — the card is
absent, and the output reads as a shorter, healthy board rather than as a bug. A fully renamed board
prints nothing but the header.

Derived from the tasks, not from a resolved IR, deliberately: a board can span several workflows and
therefore has no single column list, and a card must never depend on a resolution succeeding in order
to be VISIBLE. Legacy ids keep their familiar order; anything else follows alphabetically, so output
is deterministic.

Exported for test: `runTaskList` itself resolves a real project context and ends in `process.exit`,
so covering it end-to-end would need a mock-the-world shell — the shape `docs/testing.md` tells us to
avoid when a narrower seam exists. This IS the seam: it is the whole decision about which lanes appear.
*/
export function boardColumnsForDisplay(tasks: ReadonlyArray<{ column: ColumnId }>): ColumnId[] {
  const legacyOrder = (id: string) => {
    const index = (COLUMNS as readonly string[]).indexOf(id);
    return index === -1 ? COLUMNS.length : index;
  };
  return [...new Set(tasks.map((t) => t.column))].sort((a, b) =>
    legacyOrder(a) === legacyOrder(b) ? String(a).localeCompare(String(b)) : legacyOrder(a) - legacyOrder(b),
  );
}

// Register GitHub tracking hook so CLI task creation paths (add, duplicate,
// refine, import, delegate) trigger tracking issue creation.
try {
  dashboard.registerGithubTrackingHook?.();
} catch {
  // Some tests partially mock @fusion/dashboard and omit the hook export.
}

function getGitHubIssueUrl(sourceMetadata: unknown): string | undefined {
  if (!sourceMetadata || typeof sourceMetadata !== "object") return undefined;
  const issueUrl = (sourceMetadata as { issueUrl?: unknown }).issueUrl;
  return typeof issueUrl === "string" && issueUrl.length > 0 ? issueUrl : undefined;
}

function getResearchSourceContext(sourceMetadata: unknown): string | undefined {
  if (!sourceMetadata || typeof sourceMetadata !== "object") return undefined;

  const findingLabel = (sourceMetadata as { findingLabel?: unknown }).findingLabel;
  if (typeof findingLabel === "string" && findingLabel.length > 0) {
    return findingLabel;
  }

  const runId = (sourceMetadata as { runId?: unknown }).runId;
  return typeof runId === "string" && runId.length > 0 ? runId : undefined;
}

function formatTaskDuplicateLineage(task: Awaited<ReturnType<TaskStore["getTask"]>>): string | null {
  const lineage = getTaskDuplicateLineage(task);
  return lineage.length > 0 ? lineage.join(", ") : null;
}

function formatTaskSource(task: {
  sourceType?: string;
  sourceAgentId?: string;
  sourceParentTaskId?: string;
  sourceMetadata?: unknown;
}): string | null {
  switch (task.sourceType) {
    case "dashboard_ui":
      return "Dashboard";
    case "quick_chat":
      return "Quick Chat";
    case "chat_session":
      return "Chat Session";
    case "agent_heartbeat":
      return task.sourceAgentId ? `Agent (${task.sourceAgentId})` : "Agent";
    case "automation":
      return "Automation";
    case "cron":
      return "Scheduled Task";
    case "workflow_step":
      return "Workflow Step";
    case "github_import": {
      const issueUrl = getGitHubIssueUrl(task.sourceMetadata);
      return issueUrl ? `GitHub Import (${issueUrl})` : "GitHub Import";
    }
    case "gitlab_import":
      return "GitLab Import";
    case "research": {
      const context = getResearchSourceContext(task.sourceMetadata);
      return context ? `Research (${context})` : "Research";
    }
    /*
    FNXC:TaskFollowUp 2026-09-17-18:10:
    FN-513's follow-up is persisted as a `task_refine` sub-type, so the CLI reads it through the same
    shared helper the dashboard uses rather than re-deriving the marker. A malformed or absent marker
    degrades to the historical Refinement wording.
    */
    case "task_refine":
      if (!task.sourceParentTaskId) return "Refinement";
      return isFollowUpTask({
        sourceType: task.sourceType,
        sourceParentTaskId: task.sourceParentTaskId,
        sourceMetadata: (task.sourceMetadata && typeof task.sourceMetadata === "object" && !Array.isArray(task.sourceMetadata))
          ? task.sourceMetadata as Record<string, unknown>
          : undefined,
      })
        ? `Follow-up of ${task.sourceParentTaskId}`
        : `Refinement of ${task.sourceParentTaskId}`;
    case "task_duplicate":
      return task.sourceParentTaskId
        ? `Duplicate of ${task.sourceParentTaskId}`
        : "Duplicate";
    case "cli":
      return "CLI";
    case "api":
      return "API";
    case "recovery":
      return "Recovery";
    case "unknown":
    default:
      return null;
  }
}

// FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): the old bare-`TaskStore`
// `getCommandContext`/`getStore` resolution path (which never closed the
// store it opened) has been fully replaced by `getBoardCommandContext` +
// `withBoardWrite`/`resolveBoardContext` below, which always resolve a full
// `ProjectContext` and close/evict it on every exit path. Removed here
// rather than left as an unused dead path.
//
/*
FNXC:ProjectRoutingVisibility 2026-09-23-00:04 (RUFU-269): this file used to keep a PRIVATE copy of
`asLocalProjectContext` that built the unregistered-cwd fallback context by hand. RUFU-269 added routing
provenance (`resolvedFrom: "cwd-fallback"` + the cwd snapshot) to the shared `project-context.ts`
definition, which every other CLI command file (pr/backup/memory-backup/branch-group/mcp) already uses;
a second copy here would have kept `fn task *` minting fallback contexts that the routing reporter cannot
identify. One definition, in `project-context.ts`.
*/

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00:
 * Resolve the FULL `ProjectContext` (not just a bare `TaskStore`, unlike
 * `getStore`/`getCommandContext` above) for board read/write commands
 * (`runTaskShow`/`runTaskMove`) so they can deterministically close+evict
 * the store they open via `closeProjectStore` on every exit path — mirroring
 * the FN-7704 `fn agent stop/start` teardown fix. Covers all three
 * project-resolution branches `getCommandContext` covers (explicit
 * `--project`, default-project, and CWD-detected/unregistered fallback via
 * `new TaskStore(process.cwd())`), reusing `asLocalProjectContext` for the
 * fallback so `closeProjectStore` always receives a well-formed context.
 */
async function getBoardCommandContext(projectName?: string, writes = false): Promise<ProjectContext> {
  /*
  FNXC:BoardBackendIdentity 2026-12-12-17:40 (RUFU-997):
  The single board-write gate for every `fn task *` command. Resolution is unchanged (the internal
  resolver below); this wrapper adds exactly two things for WRITE intent and nothing for reads:
  the `Board:` line naming the database the store actually booted with (from `context.backend`,
  never a fresh `resolveBackend()` that could disagree with the opened store), and the foreign-tree
  refusal when this checkout's own card mirrors prove the resolved database is not the one that
  owns it. Reads stay silent so `fn task list`/`show` pay nothing; stderr keeps `--quiet`'s stdout
  contract, the same channel the unregistered-cwd warning and RUFU-795's backend lines use.
  */
  const context = await resolveBoardCommandContext(projectName);
  if (writes) {
    await gateBoardWriteIntent(context);
  }
  return context;
}

/*
FNXC:BoardBackendIdentity 2026-12-12-17:40 (RUFU-997):
How many of the tree's NEWEST card mirrors the probe samples, ordered by numeric sequence, highest
first. Sequence, never mtime: a fresh checkout resets every mirror's mtime, so mtime ordering would
sample an arbitrary slice of a healthy tree and read it as disagreement evidence. 8 is generous for
a probe that costs one non-recursive readdir, at most 8 small parses, one `getTaskPresence` round
trip (RUFU-455's lock-free set predicate — tombstones included, so soft-delete/archive stragglers
never read as foreign-board evidence), and at most 8 lock-free `getTaskRow` reads for the
whole-second `createdAt` comparison that catches the repeat-incident shape (the embedded store
knows the id, but its row disagrees with the mirror's row).
*/
const BOARD_TREE_SAMPLE_SIZE = 8;

/*
FNXC:BoardBackendIdentity 2026-12-12-17:40 (RUFU-997):
Local copy of the core allocator's id grammar (`TASK_ID_PATTERN` in
`packages/core/src/tasks/distributed-task-id.ts` is module-private, not exported). A mirror folder
name that does not match is skipped, never counted.
*/
const BOARD_TASK_ID_PATTERN = /^([A-Z][A-Z0-9]*)-(\d+)$/;

interface BoardProbeFacts {
  sampledMirrors: SampledMirror[];
  /** The tree's newest id per prefix, sequence-descending, for the refusal text. */
  newestPerPrefix: Array<{ prefix: string; id: string; sequence: number }>;
  /** True when the store's allocator sits PAST the tree's newest sequence for the top prefix. */
  allocatorAhead?: boolean;
  /** The allocator's own high-water state for the top prefix, when it answered. */
  allocator?: { prefix: string; nextSequence: number };
}

/*
FNXC:BoardBackendIdentity 2026-12-12-17:40 (RUFU-997):
Gather the facts the pure decision needs, from evidence this one-shot process legitimately holds:
this tree's own mirrors and this store's own allocator state. Never a probe against any other
database — a CLI process cannot know which board is "real", and inventing a cross-database probe
would be the false-refusal class this card must not create.

Fail-open contract: every read that can fail (readdir, presence, allocator, row) degrades to
"no gate" (`null` / `undefined`), never to a refusal. A probe whose infrastructure cannot answer
is exactly the "backend unknown" shape and must not block a legitimate write.
*/
async function probeBoardTreeOwnership(store: TaskStore, projectPath: string): Promise<BoardProbeFacts | null> {
  const tasksDir = join(projectPath, ".fusion", "tasks");
  if (!existsSync(tasksDir)) return null; // fresh project: no mirrors to disagree with
  let entries: string[];
  try {
    entries = readdirSync(tasksDir); // NON-recursive: a task tree is one level deep
  } catch {
    return null;
  }
  const parsed: Array<{ id: string; prefix: string; sequence: number; mirror?: { parseable: boolean; createdAt?: string } }> = [];
  for (const entry of entries) {
    const match = entry.match(BOARD_TASK_ID_PATTERN);
    if (!match) continue;
    let mirror: { parseable: boolean; createdAt?: string };
    try {
      const raw = JSON.parse(readFileSync(join(tasksDir, entry, "task.json"), "utf8")) as { createdAt?: unknown };
      mirror = { parseable: true, createdAt: typeof raw?.createdAt === "string" ? raw.createdAt : undefined };
    } catch {
      // An unparseable mirror is SKIPPED, never counted: a corrupt mirror must never lock a legitimate rewrite.
      mirror = { parseable: false };
    }
    parsed.push({ id: match[0], prefix: match[1], sequence: Number(match[2]), mirror });
  }
  parsed.sort((a, b) => b.sequence - a.sequence);
  const newestPerPrefix: BoardProbeFacts["newestPerPrefix"] = [];
  for (const item of parsed) {
    if (!newestPerPrefix.some((row) => row.prefix === item.prefix)) {
      newestPerPrefix.push({ prefix: item.prefix, id: item.id, sequence: item.sequence });
    }
  }
  const kept = parsed.slice(0, BOARD_TREE_SAMPLE_SIZE);
  if (kept.length === 0) {
    return { sampledMirrors: [], newestPerPrefix };
  }
  let presence: Map<string, string | null>;
  try {
    // ONE round trip for every kept id (RUFU-455); tombstones count as PRESENT by design.
    const rows = await store.getTaskPresence(kept.map((item) => item.id));
    presence = new Map(rows.map((row) => [row.id, row.deletedAt]));
  } catch {
    return null; // presence unreadable -> cannot prove disagreement -> fail open
  }
  const sampledMirrors: SampledMirror[] = [];
  for (const item of kept) {
    if (!item.mirror || !item.mirror.parseable) {
      // `present` is deliberately omitted: an unparseable mirror is SKIPPED by the decision,
      // never counted, so its presence fact is unrepresentable rather than false.
      sampledMirrors.push({ id: item.id, parseable: false, present: false });
      continue;
    }
    const present = presence.has(item.id);
    let createdAtMismatch: boolean | undefined;
    if (present && item.mirror.createdAt) {
      try {
        // Lock-free persisted-row read (NOT `getTask`, which hydrates and locks per id); bounded
        // by the sample size. A failed row read leaves the mirror counted only on absence.
        const row = await store.getTaskRow(item.id);
        if (row?.createdAt) {
          createdAtMismatch =
            Math.floor(new Date(row.createdAt).getTime() / 1000) !==
            Math.floor(new Date(item.mirror.createdAt).getTime() / 1000);
        }
      } catch {
        createdAtMismatch = undefined;
      }
    }
    sampledMirrors.push(
      createdAtMismatch === undefined
        ? { id: item.id, parseable: true, present }
        : { id: item.id, parseable: true, present, createdAtMismatch },
    );
  }
  return { sampledMirrors, newestPerPrefix };
}

/*
FNXC:BoardBackendIdentity 2026-12-12-17:40 (RUFU-997):
Print the resolved board, then decide tree-versus-database agreement. The decision is the pure
`evaluateBoardTreeOwnership` (unit-tested without a database); this function owns the IO around it.

Refusal discipline: `--yes` does NOT satisfy this refusal (inert on card minting since RUFU-572);
only `FUSION_ALLOW_FOREIGN_BOARD_TREE=1` or an interactive `y` does. The refusal exits through
`closeBoardContextAndExit` because `process.exit()` skips pending `finally` blocks, and it is never
retried because `retryOnLock` only retries lock errors — the exit fires inside the resolution retry
but leaves no retryable error behind.
*/
async function gateBoardWriteIntent(context: ProjectContext): Promise<void> {
  const backendLine = describeBoardBackendLine(context.backend);
  if (backendLine) {
    console.error(backendLine);
  }
  // Unknown backend (test-injected or hand-built context) and every external backend are never gated.
  if (!context.backend || context.backend.mode !== "embedded") return;
  let facts: BoardProbeFacts | null;
  try {
    facts = await probeBoardTreeOwnership(context.store, context.projectPath);
  } catch {
    return; // fail open: a broken probe must not block a legitimate write
  }
  if (!facts || facts.sampledMirrors.length === 0) return;
  const override = process.env[FOREIGN_BOARD_OVERRIDE_ENV] === "1";
  let decision = evaluateBoardTreeOwnership({
    mode: context.backend.mode,
    sampledMirrors: facts.sampledMirrors,
    override,
  });
  if (decision.verdict === "foreign-tree" && facts.newestPerPrefix.length > 0) {
    // Allocator state is consulted ONLY after the unanimous-unknown precondition holds, once for
    // the tree's top prefix. An absent or unreadable state must never fail the command.
    const top = facts.newestPerPrefix[0];
    try {
      const state = await context.store.getDistributedTaskIdAllocator().getDistributedTaskIdState({ prefix: top.prefix });
      facts.allocator = { prefix: top.prefix, nextSequence: state.nextSequence };
      if (state.nextSequence > top.sequence) {
        // The store has committed sequences PAST the tree's newest: this tree may be a stale
        // snapshot of THIS board, not a foreign one.
        facts.allocatorAhead = true;
        decision = evaluateBoardTreeOwnership({
          mode: context.backend.mode,
          sampledMirrors: facts.sampledMirrors,
          allocatorAhead: true,
          override,
        });
      }
    } catch {
      // Allocator unreadable: keep the pre-allocator verdict, omit the allocator line.
    }
  }
  if (!decision.refuse) {
    if (override && (decision.verdict === "foreign-tree" || decision.verdict === "id-collision")) {
      console.error(
        `⚠ ${FOREIGN_BOARD_OVERRIDE_ENV}=1 is set: proceeding against the resolved board although this checkout's card mirrors disagree (${decision.disagreeingIds.join(", ")}).`,
      );
    }
    return;
  }
  console.error(
    describeBoardOwnershipRefusal({
      backend: context.backend,
      treePath: context.projectPath,
      disagreeingIds: decision.disagreeingIds,
      newestPerPrefix: facts.newestPerPrefix,
      allocator: facts.allocator,
      verdict: decision.verdict === "id-collision" ? "id-collision" : "foreign-tree",
    }),
  );
  if (process.stdin.isTTY && process.stdout.isTTY) {
    const rl = createInterface({ input: process.stdin, /* FNXC:CliQuietMode 2026-07-16-00:00: Readline prompts bypass the quiet stdout gate so interactive questions remain visible. */
      output: promptOutputStream() });
    let answer = "";
    try {
      answer = (await rl.question(boardOwnershipConfirmPrompt())).trim().toLowerCase();
    } finally {
      rl.close();
    }
    if (answer === "y" || answer === "yes") return;
    console.error("Board write cancelled.");
  } else {
    console.error(
      `Refusing to write to a foreign board in non-interactive mode. Set ${FOREIGN_BOARD_OVERRIDE_ENV}=1 to override; --yes does NOT override this refusal.`,
    );
  }
  await closeBoardContextAndExit(context, 1);
  return;
}

/*
FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997):
The card-minting assertion: right after a card is created, its own mirror folder must describe THAT
.card. The measured incident minted RUFU-928/RUFU-929 into the embedded DB while the production
checkout already held different cards at those ids; a freshly minted card has no legitimate reason
to find a foreign body at its own path, so this is exactly the collision the operator asked to be
reported, and the command fails with the shared Step-2 refusal text instead of printing `Created`.

An absent or unparseable mirror is NOT refused here: the mirror's existence and convergence are the
core write seam's responsibility (writeTaskJsonFileImpl, MIRROR-AUTHORITY-* tokens); this assert
only refuses a PARSEABLE mirror whose id or whole-second createdAt disagrees with the row just
committed. The refusal facts (backend, tree, ids, allocator high-water) are built through the same
`describeBoardOwnershipRefusal` the pre-flight uses, so the two sentences cannot disagree; the tree
scan and allocator read are best-effort enrichment that never fail the command on their own.
*/
async function assertMintedMirrorAgreesWithRow(context: ProjectContext, task: Task): Promise<void> {
  const mirrorPath = join(context.projectPath, ".fusion", "tasks", task.id, "task.json");
  let mirror: { id?: unknown; createdAt?: unknown } | null;
  try {
    mirror = JSON.parse(readFileSync(mirrorPath, "utf8"));
  } catch {
    return; // absent/unparseable: the core mirror seam owns that shape, not this assert
  }
  if (!mirror || typeof mirror !== "object") return;
  const idAgrees = mirror.id === task.id;
  const createdAgrees =
    typeof mirror.createdAt !== "string" ||
    typeof task.createdAt !== "string" ||
    Math.floor(new Date(mirror.createdAt).getTime() / 1000) === Math.floor(new Date(task.createdAt).getTime() / 1000);
  if (idAgrees && createdAgrees) return;

  const facts: BoardOwnershipRefusalFacts = {
    backend: context.backend,
    treePath: context.projectPath,
    disagreeingIds: [task.id],
    newestPerPrefix: [],
    mintedId: task.id,
    verdict: "id-collision",
  };
  try {
    const probed = await probeBoardTreeOwnership(context.store, context.projectPath);
    if (probed && probed.newestPerPrefix.length > 0) {
      facts.newestPerPrefix = probed.newestPerPrefix;
      const top = probed.newestPerPrefix[0];
      try {
        const state = await context.store.getDistributedTaskIdAllocator().getDistributedTaskIdState({ prefix: top.prefix });
        facts.allocator = { prefix: top.prefix, nextSequence: state.nextSequence };
      } catch {
        // Allocator unreadable: omit the line; it must never fail the command.
      }
    }
  } catch {
    // Best-effort enrichment only.
  }
  // The refusal must be visible where the operator reads (stderr), not only inside the thrown
  // message: every other refusal on this path (the pre-flight gate) prints before exiting, and
  // `Created` must never print while this sentence exists.
  const refusal = describeBoardOwnershipRefusal(facts);
  console.error(refusal);
  throw new Error(refusal);
}

/**
 * The project-resolution body of `getBoardCommandContext` (unchanged since RUFU-795), split out so
 * the write gate can wrap every resolution branch with one shared pre-flight.
 */
async function resolveBoardCommandContext(projectName?: string): Promise<ProjectContext> {
  /*
  FNXC:TaskStoreLightBoot 2026-09-26-19:31 (RUFU-275):
  One-shot board reads/commands boot LIGHT — the archive-reintegration and forced-patchnode
  backlog passes belong to long-lived hosts (they also run as engine maintenance); a transient
  `fn task` process pays them on every invocation and on saneca calibre that is the multi-second
  open the extension lane had to bound at 30 s. All three resolution branches opt in together.

  FNXC:ForkedProductLine 2026-11-22-03:05 (RUFU-564):
  Light boot and the archive disposer install are different costs and both hold. `installBaselineArchiveWorktreeDisposer`
  registers a closure — it reads no disk and runs no migration — so archiving from a one-shot CLI process still
  gets a worktree disposer while the store keeps booting light. It is registered on EVERY branch because an
  archive can be issued against an explicit project, the default project, or an unregistered folder.
  */
  if (projectName) {
    const context = await resolveProject(projectName, process.cwd(), undefined, "light");
    if (!context) {
      throw new Error(`Project ${projectName} not found`);
    }
    installBaselineArchiveWorktreeDisposer(context.store, {rootDir: context.projectPath, getSettings: () => context.store.getSettings(), allowLiveRemoval: () => archiveForceOverride});
    return context;
  }

  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-22:52 (RUFU-795):
  RUFU-795's silent nil-effect: when a host `.env` hijacked the backend, the primary resolution failed on
  the database connect/auth, but the bare `catch {` below swallowed that cause and printed the
  "no registered Fusion project was found" warning instead — one sentence blaming the cwd while the real
  cause was elsewhere, and a fallback whose success let the command continue with no statement of where
  it was looking. The primary error is now NAMED on stderr before the fallback is attempted, and if the
  fallback also fails the thrown error names BOTH causes, so the top-level `Error:` line can never
  misattribute the failure again. The fallback itself stays usable: `fn task list`/`show`/`create` in an
  unregistered folder still resolve through it.
  */
  let primaryResolutionError: unknown;
  try {
    const context = await resolveProject(undefined, process.cwd(), undefined, "light");
    if (!context) {
      throw new Error("No project context");
    }
    installBaselineArchiveWorktreeDisposer(context.store, {rootDir: context.projectPath, getSettings: () => context.store.getSettings(), allowLiveRemoval: () => archiveForceOverride});
    return context;
  } catch (error) {
    primaryResolutionError = error;
  }

  const cwd = process.cwd();
  console.error(`Board command: project resolution failed (${describeBoardResolutionCause(primaryResolutionError)}); trying the unregistered-cwd fallback for ${cwd}.`);
  // FNXC:PostgresCutover 2026-07-05-12:00: the cwd fallback must boot through
  // the PostgreSQL startup factory (createLocalStore); a bare `new TaskStore`
  // resolves to the removed SQLite runtime, which throws on first DB access.
  try {
    /*
    FNXC:ProjectRoutingVisibility 2026-09-23-00:04 (RUFU-269): the fallback stays usable — turning it into an
    error would break `fn task list`/`show`/`create` in an unregistered folder — but it is no longer silent.
    Before this, a card minted from an unregistered folder was written under `<cwd>/.fusion/` while the output
    named no project at all, indistinguishable from a registered target. The sentence goes to stderr so
    `--quiet`/machine mode keeps its stdout contract, and it is printed HERE rather than left to
    `evaluateProjectRouting` because a fallback context has nothing to compare against: its cwd IS its
    target, so the mismatch classifier can only ever be quiet for it.
    */
    console.error(unregisteredCwdProjectWarning(cwd, cwd));
    const store = await createLocalStore(cwd, undefined, { lightBoot: true });
    const context = asLocalProjectContext(store);
    installBaselineArchiveWorktreeDisposer(store, {rootDir: context.projectPath, getSettings: () => store.getSettings(), allowLiveRemoval: () => archiveForceOverride});
    return context;
  } catch (fallbackError) {
    throw new Error(
      `Board context resolution failed for ${cwd}: the primary project resolution failed (${describeBoardResolutionCause(primaryResolutionError)}) ` +
      `and the unregistered-cwd fallback also failed (${describeBoardResolutionCause(fallbackError)}).`,
    );
  }
}

/**
 * One-line cause for the resolution-failure narration in `getBoardCommandContext`.
 * The primary and fallback failures are concatenated into a single sentence, so a
 * multi-line message would break the sentence shape; flatten to the first line.
 */
function describeBoardResolutionCause(error: unknown): string {
  if (error instanceof Error) {
    return (error.message || error.name).split("\n", 1)[0];
  }
  return String(error).split("\n", 1)[0];
}

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00:
 * Translate a `LockRetryExhaustedError` (or any other error) from a board
 * read/write into the CLI's standard "print + exit(1)" failure shape. A
 * lock-exhaustion error already carries an actionable message (task id,
 * operation, and the `FUSION_CLI_LOCK_RETRY_MS` override), so it is printed
 * as-is rather than re-wrapped.
 */
function failBoardCommand(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`\n  ✗ ${message}\n`);
  process.exit(1);
}

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734):
 * Generalizes the FN-7731 `runTaskShow`/`runTaskMove` retry+teardown shape
 * to every other `fn task` subcommand instead of forking a second copy of
 * the pattern. Two shared shapes cover the ~26 remaining `runTask*`
 * handlers:
 *
 *  - `withBoardWrite` mirrors runTaskShow/runTaskMove exactly: resolve
 *    context + run the ENTIRE board interaction as one retryable unit,
 *    closing the store on every attempt. Used for single-logical-unit
 *    commands (even ones that are technically 2-3 store calls that must all
 *    succeed/fail together, e.g. setNode's getTask+updateTask guard).
 *  - `resolveBoardContext` + `retryBoardCall` + `closeBoardContextAndExit`
 *    split resolution-retry from per-write-retry for MULTI-STEP flows
 *    (create, retry, delete, merge, bulk imports, plan) where retrying the
 *    WHOLE flow after a later step's lock error would redo an
 *    already-committed earlier write (e.g. double-creating a task,
 *    double-logging a retry entry). Only SQLite lock errors
 *    (`isSqliteLockError`, via `retryOnLock`) are retried in either shape;
 *    not-found/invalid-input errors propagate immediately without looping.
 *
 * Per MEMORY.md, `process.exit()` does NOT run pending `finally` blocks, so
 * any exit that occurs AFTER context resolution must close the store
 * explicitly first — `closeBoardContextAndExit` centralizes that.
 */
async function withBoardWrite<T>(
  projectName: string | undefined,
  context: { id: string; action: string; writes?: boolean },
  fn: (ctx: ProjectContext) => Promise<T>,
): Promise<T> {
  try {
    return await retryOnLock(
      async () => {
        const ctx = await getBoardCommandContext(projectName, context.writes !== false);
        try {
          return await fn(ctx);
        } finally {
          await closeProjectStore(ctx);
        }
      },
      context,
    );
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      failBoardCommand(error);
    }
    throw error;
  }
}

/** Resolve project/store context, retrying ONLY the resolution step (which can itself hit `database is locked` inside `TaskStore.init()`). Used by multi-step commands that must not retry already-committed writes. `writes` threads the board-write gate intent: true runs the foreign-board gate and prints the `Board:` line, false is a pure read. */
async function resolveBoardContext(projectName: string | undefined, id: string, writes: boolean, action = "resolve project"): Promise<ProjectContext> {
  try {
    return await retryOnLock(() => getBoardCommandContext(projectName, writes), { id, action });
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      failBoardCommand(error);
    }
    throw error;
  }
}

/** Retry a single discrete board write/read within an already-resolved multi-step flow. On lock-exhaustion, closes the resolved context before failing (mirrors `failBoardCommand`, but store-aware). */
async function retryBoardCall<T>(context: ProjectContext, id: string, action: string, op: () => Promise<T>): Promise<T> {
  try {
    return await retryOnLock(op, { id, action });
  } catch (error) {
    if (error instanceof LockRetryExhaustedError) {
      await closeProjectStore(context).catch(() => {});
      failBoardCommand(error);
    }
    throw error;
  }
}

/*
FNXC:CliTerminalExitNarrowing 2026-12-01-20:26 (RUFU-1270):
Every call site of this helper MUST be followed by an explicit `return` (or `throw`). The `Promise<never>`
annotation does not do that work for it: TypeScript's never-call control-flow analysis only fires on a bare
call *statement*, and `await closeBoardContextAndExit(...)` is an AwaitExpression, so a refusal branch that
exits through here leaves the enclosing union un-narrowed for everything below it. Replacing a bare
`process.exit(1)` (which does narrow) with this call therefore breaks `tsc` wherever the code after the guard
reads a shared branch of a discriminated union — measured as `main` red on
`pnpm --filter @runfusion/fusion typecheck` at `task.ts` 2930/2931 (TS2339 on `toColumn`/`recordOnly`).
The trailing `return` is unreachable at runtime — `process.exit` has already fired — and is required by the
type checker, which is why the file's other exit sites (see `runTaskSetNode`) already carry it.
*/
async function closeBoardContextAndExit(context: ProjectContext, code: number): Promise<never> {
  await closeProjectStore(context).catch(() => {});
  process.exit(code);
}

/*
FNXC:ProjectRoutingVisibility 2026-09-23-00:04 (RUFU-269): routing report for the card-minting commands that
are NOT `fn task create`. `duplicate` and `refine` mint a NEW card in the resolved project from an id the
operator typed, so they announce the target rather than block. The target line is returned for the caller's
success block so all three commands print one `Project:` format from one formatter and cannot drift.

FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): this helper used to print a cross-project warning
as well. That warning only ever fired when the stored default beat the cwd project; the default is no longer
a routing source, so the card-minting target is always either typed or the folder the operator is standing
in and there is nothing left to warn about here.
*/
function reportCardRouting(context: ProjectContext): string {
  const decision = evaluateProjectRouting({
    projectName: context.projectName,
    projectPath: context.projectPath,
    resolvedFrom: context.resolvedFrom,
  });
  return decision.targetLine;
}

async function resolveNodeByNameOrId(nodeNameOrId: string): Promise<{ id: string; name?: string }> {
  const central = new CentralCore();
  await central.init();

  try {
    const looksLikeNodeId = nodeNameOrId.includes("-") && nodeNameOrId.length > 20;
    let node = looksLikeNodeId
      ? await central.getNode(nodeNameOrId)
      : await central.getNodeByName(nodeNameOrId);

    if (!node) {
      node = await findNodeByNameOrId(central, nodeNameOrId);
    }

    if (!node) {
      throw new Error(`Node not found: ${nodeNameOrId}`);
    }

    return { id: node.id, name: node.name };
  } finally {
    await central.close();
  }
}

function truncateNearDuplicateLabel(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return "(untitled)";
  return normalized.length > 60 ? `${normalized.slice(0, 60)}…` : normalized;
}

function formatNearDuplicateMatch(match: NearDuplicateMatch, candidates: Map<string, NearDuplicateCandidate>): string[] {
  const candidate = candidates.get(match.id);
  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
  This line used to fall back to the raw trimmed description, so a duplicate warning naming a
  spec-shaped card read as `## Pôvodný popis…` — the RUFU-295 junk this file's own label seam exists to
  remove, surviving here because this surface re-derived the rule locally.
  */
  const labelSource = cliTaskLabel(candidate ?? {});
  const shared = match.sharedTokens.slice(0, 6).join(", ");
  return [
    `  ${match.id}  (${candidate?.column ?? "unknown"})  ${truncateNearDuplicateLabel(labelSource)}`,
    `           score: ${match.score.toFixed(2)}  shared: ${shared}`,
  ];
}

interface CliNearDuplicateOutcome {
  signature?: IntentSignature;
}

function hasIntentSignal(signature?: IntentSignature): signature is IntentSignature {
  return !!signature && (signature.routePaths.length + signature.filePaths.length + signature.identifiers.length) > 0;
}

async function runCliNearDuplicateCheck(args: {
  store: TaskStore;
  description: string;
  bypass: boolean;
}): Promise<CliNearDuplicateOutcome> {
  let signature: IntentSignature | undefined;
  let matches: NearDuplicateMatch[] = [];
  const candidates = new Map<string, NearDuplicateCandidate>();

  try {
    signature = extractIntentSignature({ description: args.description });
    const signalCount = signature.routePaths.length + signature.filePaths.length + signature.identifiers.length;
    if (signalCount === 0) {
      return { signature };
    }
    if (!args.bypass) {
      const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
      /*
      FNXC:WorkflowLifecycleColumns 2026-08-02-08:15 (fleet: CLI surface):
      Duplicate detection compares against UNFINISHED work, and "finished" is the board's complete column.
      With the literal, a renamed board kept every completed card in the candidate set: the guard then
      reported a new task as a duplicate of work that had already landed, which is the opposite of useful.
      Resolved per candidate through one shared cache, because candidates can span workflows.
      */
      const candidateIrCache = new Map<string, never>();
      const allCandidates = await args.store.listTasks({ slim: false, includeArchived: false });
      const completeByTaskId = new Map<string, string>();
      for (const task of allCandidates) {
        const lifecycle = await resolveTaskLifecycleColumns(args.store, task.id, candidateIrCache as never);
        completeByTaskId.set(task.id, lifecycle?.complete ?? "done");
      }
      const taskCandidates = allCandidates
        .filter((task) => task.column !== completeByTaskId.get(task.id))
        .filter((task) => {
          const createdAtMs = Date.parse(task.createdAt);
          return Number.isFinite(createdAtMs) && createdAtMs >= cutoff;
        })
        .slice(0, 200)
        .map((task) => ({
          id: task.id,
          /*
          FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
          The candidate used to hand the matcher `title: ""` for a blank-titled card. Measured, and
          deliberately NOT enabled by this change: `findNearDuplicates` gates on
          `titleScore >= 0.3` and `jaccard` returns 0 when either token set is empty, so the CLI guard
          cannot match at all today — it builds its SOURCE as `extractIntentSignature({ description })`
          with no title either, so every candidate is skipped before any comparison. Sending the derived
          label here makes the candidate side correct for the day the source side is fixed; flipping the
          source side in the same breath would convert creates that succeed today into a non-interactive
          `exit(1)` refusal, which is a duplicate-policy decision this card does not own.
          */
          title: cliTaskLabel(task),
          description: task.description,
          column: task.column,
          fileScope: Array.isArray(task.sourceMetadata?.fileScope)
            ? task.sourceMetadata.fileScope.filter((entry: unknown): entry is string => typeof entry === "string")
            : undefined,
          createdAt: Date.parse(task.createdAt),
        } satisfies NearDuplicateCandidate));
      for (const candidate of taskCandidates) {
        candidates.set(candidate.id, candidate);
      }
      matches = findNearDuplicates(
        { description: args.description },
        taskCandidates,
        { windowMs: 7 * 24 * 60 * 60 * 1000 },
      );
    }
  } catch (error) {
    console.error(`Warning: near-duplicate check failed (${error instanceof Error ? error.message : String(error)}); proceeding.`);
    return { signature: undefined };
  }

  if (matches.length === 0) {
    return { signature };
  }

  console.error("Possible near-duplicate of existing task(s):");
  for (const match of matches) {
    for (const line of formatNearDuplicateMatch(match, candidates)) {
      console.error(line);
    }
  }
  console.error("Pass --no-dedup to create anyway.");

  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    console.error("Refusing to create near-duplicate task in non-interactive mode. Re-run with --no-dedup to override.");
    process.exit(1);
  }

  const rl = createInterface({ input: process.stdin, /* FNXC:CliQuietMode 2026-07-16-00:00: Readline prompts bypass the quiet stdout gate so interactive questions remain visible. */
    output: promptOutputStream() });
  try {
    const answer = (await rl.question("Create anyway? [y/N]: ")).trim().toLowerCase();
    if (answer === "y" || answer === "yes") {
      return { signature };
    }
  } finally {
    rl.close();
  }

  console.error("Task creation cancelled. Use --no-dedup to bypass.");
  process.exit(0);
}

/*
FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): `confirmOnTerminal`, which asked "Create this card
in project X anyway? [y/N]", is DELETED together with the routing mismatch that prompted it. The other
interactive prompts in this file keep their own `createInterface({ output: promptOutputStream() })` sites, so
the readline import and the shared prompt-stream helper stay.
*/

/*
FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): `yes` is the CLI `--yes` flag, threaded through
from `parseTaskCreateArgs` in `bin.ts`. It used to answer an affirmative cross-project routing confirmation
without asking, which is what let a script target the default project deliberately.

FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): there is no routing prompt left to answer, so
`--yes` no longer changes card minting — it is inert on this path, NOT a switch that re-enables a
default-project target. It still parses and still forwards, because it is a published signature with a tested
parse contract. It never had any effect on precedence: an invalid `--project` still throws.
*/
/*
FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): `titleArg` is `fn task create --title <text>`, threaded
through `parseTaskCreateArgs` in `bin.ts`. It is appended as the last positional because the eight
positional parameters before it are a tested call shape (`commands/__tests__/task.test.ts` calls
`runTaskCreate` positionally ~30 times); inserting the new label anywhere else would have rewired every
one of those calls for no behavioural gain. An explicit title reaches `store.createTask` verbatim, so the
board stores the name the operator chose and the shared derivation never runs for that card.
*/
export async function runTaskCreate(descriptionArg?: string, attachFiles?: string[], depends?: string[], projectName?: string, nodeName?: string, noDedup = false, githubOpts?: { github?: boolean; githubRepo?: string }, _yes = false, titleArg?: string) {
  let description = descriptionArg;
  const explicitTitle = titleArg?.trim() || undefined;

  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-15:45 (RUFU-864):
  `parseTaskCreateArgs` already refuses `--title "   "` on the shell path, but `runTaskCreate` is an
  exported command function — the pi extension and tests reach it directly — so the edge guard lives
  here too, phrased for the flag the operator typed. RULING A: an ABSENT `--title` is not an error
  (the create seam names the card from its description), a BLANK one is the caller reaching for the
  naming flag and sending nothing, which is the only case allowed to refuse. The refusal wording is
  core's shared sentence, so the CLI, the HTTP route, the agent tools and the store's last line of
  defence all say the same thing about a missing name.
  */
  if (titleArg !== undefined && !explicitTitle) {
    const rejection = describeCreateTaskTitleRejection(titleArg);
    console.error(
      `fn task create --title: ${rejection ?? "cannot create this task without a title"}. `
      + "Omit the flag to have the card named from its description.",
    );
    process.exit(1);
  }

  /*
  FNXC:GithubTracking 2026-08-15-03:50:
  `fn task create --github [--github-repo owner/repo]` decides tracking at CREATE time,
  because the tracking lifecycle keys off the persisted `task.githubTracking.enabled === true`
  flag and never re-resolves project/global defaults for existing tasks. Before this flag,
  CLI-created tasks could not opt in at all (only the dashboard and fn_task_create could).
  Explicit `--no-github` persists `enabled:false` so a later default flip cannot re-enable it.
  */
  const githubRepoOverride = githubOpts?.githubRepo?.trim() || undefined;
  if (githubRepoOverride && !isValidRepoSlug(githubRepoOverride)) {
    console.error(`Invalid --github-repo "${githubRepoOverride}" — expected "owner/repo".`);
    process.exit(1);
  }

  if (!description) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    description = await rl.question("Task description: ");
    rl.close();
  }

  if (!description?.trim()) {
    console.error("Description is required");
    process.exit(1);
  }
  const trimmedDescription = description.trim();

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): MULTI-STEP mutation
  // (duplicate guard -> createTask/link -> optional node update -> optional
  // attachments). Resolution is retried once via `resolveBoardContext`; the
  // dedup-guard+create step is naturally self-correcting on retry (a
  // fingerprint match after a partial earlier success surfaces as
  // guard.action==="duplicate", linking rather than re-creating), so it is
  // retried as a unit via `retryBoardCall`. The subsequent node-update and
  // attachment steps are each retried independently — NOT re-wrapped with
  // the create step — so a later step's lock error never re-runs the
  // already-committed create. The store is closed in a `finally` covering
  // every exit path.
  const context = await resolveBoardContext(projectName, "create", true, "resolve project");
  const store = context.store;
  try {
    /*
    FNXC:ProjectRoutingVisibility 2026-09-22-23:26 (RUFU-269): report the routing BEFORE the write. An
    explicit `--project` or a cwd-derived target is what the operator already expects, so beyond the target
    line it stays silent. The check runs after context resolution — an invalid `--project` must still throw
    out of resolution and write nothing rather than be described as a target.

    FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): the mismatch warning and the `[y/N]` gate are
    GONE. RUFU-242's accident (10 cards filed into GEDA) was a stored default beating the cwd project, and
    that routing source no longer exists; confirming now would mean asking the operator to approve a project
    they just named on the command line.
    */
    const routing = evaluateProjectRouting({
      projectName: context.projectName,
      projectPath: context.projectPath,
      resolvedFrom: context.resolvedFrom,
    });
    const task = await retryBoardCall(context, "create", "create task", async () => {
      const guard = await runDeterministicDuplicateGuard(
        store,
        { description: trimmedDescription },
        {
          lockScope: context.projectId,
          bypass: noDedup,
        },
      );

      let createdOrLinked = guard.existing;
      let didLinkExisting = false;

      try {
        if (guard.action === "duplicate" && guard.existing) {
          createdOrLinked = guard.existing;
          didLinkExisting = true;
        } else {
          // FN-5171: create ordering remains deterministic duplicate (FN-4918) -> near-duplicate intent.
          // Mirrors the dashboard FN-5152 guard while keeping CLI create fail-open.
          const nearDuplicate = await runCliNearDuplicateCheck({
            store,
            description: trimmedDescription,
            bypass: noDedup,
          });
          const sourceMetadata = {
            ...(guard.fingerprint ? { contentFingerprint: guard.fingerprint } : {}),
            ...(hasIntentSignal(nearDuplicate.signature) ? { intentSignature: nearDuplicate.signature } : {}),
          };
          /*
          FNXC:OriginWorkflowSelection 2026-07-26-19:40:
          `fn task create` honors the project `taskCreateWorkflowId` setting: a pinned
          workflow, else the operator's mirrored Board lane ("Selected workflow"), else
          `undefined` — which leaves createTask on its existing project-default path, so
          an unconfigured project behaves exactly as before. The resolver validates the
          id, so a stale value can never make CLI create throw.
          */
          const originWorkflowId = await store.resolveOriginWorkflowOverrideId("task-create");
          /*
          FNXC:GithubTracking 2026-08-15-03:50:
          Same create-time resolution as fn_task_create: CLI flag > project default >
          global default. Also fixes CLI creates silently ignoring a project's
          "GitHub tracking enabled by default" setting (the persisted flag is the only
          thing the tracking lifecycle reads).
          */
          const globalSettingsForTracking = await store.getGlobalSettingsStore().getSettings();
          const resolvedTracking = resolveTaskGithubTracking(
            {
              githubTracking:
                githubOpts?.github !== undefined || githubRepoOverride
                  ? {
                      ...(githubOpts?.github !== undefined ? { enabled: githubOpts.github } : {}),
                      ...(githubRepoOverride ? { repoOverride: githubRepoOverride } : {}),
                    }
                  : undefined,
            },
            await store.getSettings(),
            globalSettingsForTracking,
          );
          const githubTracking = resolvedTracking.enabled
            ? {
                enabled: true as const,
                ...(resolvedTracking.repo
                  ? { repoOverride: `${resolvedTracking.repo.owner}/${resolvedTracking.repo.repo}` }
                  : {}),
              }
            : githubOpts?.github === false
              ? { enabled: false as const }
              : undefined;
          /*
          FNXC:GithubTracking 2026-08-15-04:50:
          Suppress the task-created hook here and invoke tracking-issue creation
          DIRECTLY after the create block instead. With autoSummarizeTitles on, a
          long, title-less description routes the hook onto the deferred
          fire-and-forget summarize chain, and the short-lived CLI process closes
          the store and exits before it runs — the task ends up with
          githubTracking.enabled=true but no issue ever created (observed:
          FN-9045..FN-9061). A synchronous post-create call is exactly-once and
          deterministic; maybeCreateTrackingIssue does its own title summarization
          when the task has none.
          */
          const created = await store.createTask({
            description: trimmedDescription,
            dependencies: depends,
            /*
            FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): an explicit `--title` is written as the
            operator's own words — the store's write guard still sanitises and bounds it, but no
            description-derived text is substituted for a deliberate name.
            */
            ...(explicitTitle ? { title: explicitTitle } : {}),
            ...(originWorkflowId ? { workflowId: originWorkflowId } : {}),
            ...(githubTracking ? { githubTracking } : {}),
            source: {
              sourceType: "cli",
              sourceMetadata: Object.keys(sourceMetadata).length > 0 ? sourceMetadata : undefined,
            },
          }, { invokeTaskCreatedHook: false });

          const reconcileResult = await reconcileDeterministicDuplicate(store, {
            createdTask: created,
            fingerprint: guard.fingerprint,
          });
          createdOrLinked = reconcileResult.canonical;
          didLinkExisting = reconcileResult.outcome === "removed";
        }
      } finally {
        guard.releaseLock();
      }

      return { task: createdOrLinked, linkedExisting: didLinkExisting };
    });

    if (!task.task) {
      console.error("Failed to create or link task");
      await closeBoardContextAndExit(context, 1);
      return;
    }
    const resolvedTask = task.task;
    const linkedExisting = task.linkedExisting;

    /*
    FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): a FRESHLY minted card must not find a
    foreign body at its own mirror path (the RUFU-928/929 shape). Skipped for a linked-existing
    canonical: that card was minted earlier and its mirror is not this command's to re-prove.
    */
    if (!linkedExisting) {
      await assertMintedMirrorAgreesWithRow(context, resolvedTask);
    }

    let resolvedNode: { id: string; name?: string } | undefined;
    if (nodeName) {
      try {
        resolvedNode = await resolveNodeByNameOrId(nodeName);
        await retryBoardCall(context, resolvedTask.id, "set node override", () => store.updateTask(resolvedTask.id, { nodeId: resolvedNode!.id }));
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
    }

    // RUFU-295: this echo previously ignored the stored title entirely and printed a raw description
    // prefix; it now reads the same label the board shows.
    const label = cliTaskLabel(resolvedTask);

    console.log();
    if (context.projectName) {
      console.log(routing.targetLine);
    }
    if (linkedExisting) {
      outputResult(`  ✓ Linked existing ${resolvedTask.id}: ${label}\n`);
    } else {
      outputResult(`  ✓ Created ${resolvedTask.id}: ${label}\n`);
    }
    console.log(`    Column: ${resolvedTask.column}`);
    if (resolvedTask.dependencies.length > 0) {
      console.log(`    Dependencies: ${resolvedTask.dependencies.join(", ")}`);
    }
    if (resolvedNode) {
      console.log(`    Node: ${resolvedNode.name || resolvedNode.id}`);
    }
    console.log(`    Path:   ${cardDirectoryPath(context.projectPath, resolvedTask.id)}`);

    /*
    FNXC:GithubTracking 2026-08-15-04:50:
    Create the tracking issue synchronously before the CLI exits (the create
    call above suppressed the task-created hook; see the create-site note).
    Runs only for fresh creates: a linked-existing canonical already had its
    own create-time pass.
    */
    if (!linkedExisting && resolvedTask.githubTracking?.enabled === true && !resolvedTask.githubTracking?.issue) {
      try {
        await dashboard.createTrackingIssueForTask?.(store, resolvedTask);
        const refreshed = await store.getTask(resolvedTask.id).catch(() => undefined);
        const issue = refreshed?.githubTracking?.issue;
        if (issue) {
          console.log(`    GitHub: ${issue.owner}/${issue.repo}#${issue.number}`);
        }
      } catch (error) {
        console.error(`    ✗ GitHub tracking issue not created: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (attachFiles && attachFiles.length > 0) {
      const { readFile } = await import("node:fs/promises");
      const { basename, extname, resolve } = await import("node:path");

      for (const filePath of attachFiles) {
        const resolvedPath = resolve(filePath);
        const filename = basename(resolvedPath);
        const ext = extname(filename).toLowerCase();
        const mimeType = MIME_TYPES[ext];

        if (!mimeType) {
          console.error(`    ✗ Unsupported file type: ${ext} (${filename})`);
          continue;
        }

        let content: Buffer;
        try {
          content = await readFile(resolvedPath);
        } catch {
          console.error(`    ✗ Cannot read file: ${filePath}`);
          continue;
        }

        const attachment = await retryBoardCall(context, resolvedTask.id, "attach file", () => store.addAttachment(resolvedTask.id, filename, content, mimeType));
        const sizeKB = (attachment.size / 1024).toFixed(1);
        console.log(`    📎 Attached: ${attachment.originalName} (${sizeKB} KB)`);
      }
    }

    console.log();
  } finally {
    await closeProjectStore(context).catch(() => {});
  }
}

export async function runTaskList(projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board read.
  // This command always calls `process.exit(0)` at the end (both branches),
  // so the store must be closed explicitly before each exit — `finally`
  // does not run past `process.exit()` (MEMORY.md).
  const context = await resolveBoardContext(projectName, "list", false, "resolve project");
  const tasks = await retryBoardCall(context, "list", "list tasks", () => context.store.listTasks({ slim: true }));

  if (tasks.length === 0) {
    console.log("\n  No tasks yet. Create one with: fn task create\n");
    await closeBoardContextAndExit(context, 0);
    return;
  }

  console.log();
  if (context.projectName && projectName) {
    console.log(`  Tasks for project '${context.projectName}':`);
    console.log();
  }

  /*
  FNXC:CliBoardVocabulary 2026-07-30-23:40:
  Iterate the columns the BOARD has, not the legacy six — a renamed card was not printed AT ALL.

  This loop ran `for (const col of COLUMNS)` and filtered `t.column === col`, so any task in a
  workflow-defined column matched no iteration and `fn task list` silently omitted it. Not a wrong
  label or a wrong glyph: the card is absent, and the output looks like a shorter, healthy board.
  On a fully renamed board the command prints nothing but the header.

  The glyph note directly above predicted exactly this ("If this ever iterates workflow-resolved
  columns, that difference becomes live and the right answer is a trait lookup, not this") and left
  the deeper bug named as R8/U10 surface work. It is fixed here because the two cannot be separated:
  once the loop can yield a custom id, the terminal test below MUST stop being an id comparison.

  Columns come from the TASKS rather than from a resolved IR, so every card is rendered whatever its
  workflow — a board spanning several workflows has no single column list, and a card must never
  depend on resolution succeeding to be visible. Legacy ids keep their familiar order and labels;
  anything else follows, alphabetically, so the output is deterministic.

  Terminal lanes ARE resolved, because that is a display question with a real answer and this
  function is async with a store in hand. Best-effort: a failed resolve falls back to the legacy
  pair rather than failing the command, and an unresolved custom lane renders as active — the same
  fail-open direction used elsewhere, since showing a finished card with the wrong glyph is a far
  smaller error than the blank board this replaces.
  */
  for (const line of await buildTaskListBoardLines(
    context.store as Parameters<typeof resolveProjectColumnsForRoles>[0],
    tasks,
  )) {
    console.log(line);
  }

  await closeBoardContextAndExit(context, 0);
}

/** A card as the board renderer reads it. */
export interface BoardLineTask {
  id: string;
  column: string;
  title?: string | null;
  description: string;
  dependencies: string[];
}

/**
 * FNXC:CliBoardGlyph 2026-07-31-20:23:
 * The board renderer, INCLUDING its terminal-lane resolve, behind one seam.
 *
 * WHY THIS EXISTS. The resolve below was unreachable by any test: it sat inline in `runTaskList`,
 * which resolves a real project context and ends in `process.exit`, so driving it needs the
 * mock-the-world shell `docs/testing.md` forbids. Blinding it left the whole CLI suite green.
 *
 * Extracting a helper that RECEIVES the lane set would not have helped — such a test passes with the
 * resolve blinded, because the resolve is the uncovered thing, not the decision it feeds. This
 * function RESOLVES, so blinding the resolve fails a test of it. Same seam shape as
 * `resolveReliabilityLanes` in the dashboard.
 *
 * Returns the lines rather than printing them, so a test can read the glyph without capturing
 * stdout. `runTaskList` prints them unchanged.
 */
export async function buildTaskListBoardLines(
  store: Parameters<typeof resolveProjectColumnsForRoles>[0],
  tasks: BoardLineTask[],
): Promise<string[]> {
  /*
  Best-effort: a failed resolve falls back to the legacy pair rather than failing the command, and an
  unresolved custom lane renders as active — showing a finished card with the wrong glyph is a far
  smaller error than failing the whole board.
  */
  const terminalColumns = await resolveProjectColumnsForRoles(store, TERMINAL_ROLES).catch(() => undefined);

  const lines: string[] = [];
  for (const col of boardColumnsForDisplay(tasks)) {
    const colTasks = tasks.filter((t) => t.column === col);
    if (colTasks.length === 0) continue;

    const label = columnLabel(col);
    /*
    FNXC:CliBoardGlyph 2026-07-29-22:40 (lifecycle-column vocabulary):
    All four non-terminal columns rendered the SAME glyph, so the four id comparisons
    were only ever asking "is this column terminal?". Naming `triage` here made it a
    lifecycle-vocabulary site for no behavioural reason — the merged Planning column
    dropped that id, and this comparison silently stopped matching while the output
    stayed correct by accident (the fallthrough gave it `●` anyway).

    Asking the terminal question directly removes the vocabulary dependency. It is
    behaviour-identical ONLY because this loop iterates the legacy `COLUMNS` constant
    (types/board.ts:27 — exactly the six ids), so `col` can never be a custom id. Worth
    stating because the two forms DIVERGE outside that set: the old chain fell through
    to `○` for an unrecognised id, this returns `●`. If this ever iterates
    workflow-resolved columns, that difference becomes live and the right answer is a
    trait lookup, not this.

    NOT claimed as trait-resolved, and the deeper bug is left alone: because the loop
    iterates the legacy enum, a card in a workflow-renamed column is not rendered AT
    ALL. That is the R8/U10 surface change (no surface derives its column set from the
    legacy enum) and a far bigger fix than this glyph.
    */
    /* The "retires with the loop" condition above is now met: `col` can be a custom id, so the terminal
       test is a resolved-lane membership check. DELIBERATE-LITERAL only as the degraded fallback when the
       resolve failed, which is the documented unconverted-caller default. */
    const dot = (terminalColumns ? terminalColumns.has(col) : col === "done") ? "○" : "●";

    lines.push(`  ${dot} ${label} (${colTasks.length})`);
    for (const t of colTasks) {
      const deps = t.dependencies.length ? ` [deps: ${t.dependencies.join(", ")}]` : "";
      const label = cliTaskLabel(t);
      lines.push(`    ${t.id}  ${label}${deps}`);
    }
    lines.push("");
  }
  return lines;
}

/*
FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
A card whose `PROMPT.md` lacks the spec lock's only required section can NEVER be plan-approved, and
before this command nothing on the board answered "which cards are stuck that way?" — the park names a
parser code, the identical-sourceHash dedup re-parks silently, and the cards simply sat in `todo`
(RUFU-424, RUFU-492 measured at filing). `fn task lock-census` is the read-only pre-flight surface:
one row per non-terminal card whose lock parse is unavailable, classified by its real cause.

The classification is never recomputed here. `probeSpecLockReadiness` is fed the SAME binding
derivation the store funnel uses (`specLockBindings`) and the SAME spec reader (`readTaskPlanPrompt`),
so a card cannot read `lockable` here and refuse to lock five seconds later because a diagnostic
invented its own inputs.

Two classes are separated on purpose:
  - `unapprovable` / `prompt-file-missing` trip the exit code (they need a re-spec or a human);
  - `intentionally-inert` (a `DUPLICATE: <ID>` redirect sentinel) never does — ten intentional parks
    would otherwise bury the one card that really is stuck.
*/

/** One census row: a card whose spec lock is unavailable, with its named cause. */
export interface LockCensusRow {
  id: string;
  disposition: SpecLockDisposition;
  reason: string | null;
  missingSection: string | null;
  expectedHeading: string | null;
  recoveryOwner: SpecLockRecoveryOwner;
  path: string;
  summary: string;
}

/** The card fields the census reads. Full rows only: a slim row cannot answer bindings or pause state. */
export type LockCensusTask = Pick<Task, "id" | "dependencies" | "missionId" | "sliceId" | "sourceParentTaskId"> & {
  prompt?: string | null;
  userPaused?: boolean;
  paused?: boolean;
};

export interface LockCensusDeps {
  /** On-disk spec text, or null when `PROMPT.md` is absent or unreadable. */
  readPrompt: (task: LockCensusTask) => Promise<string | null> | string | null;
  /** The `PROMPT.md` path the row names, so the operator can open exactly that file. */
  promptPath: (task: LockCensusTask) => string;
}

/** Rows a human or a script must act on. `intentionally-inert` is deliberately excluded. */
export function isLockCensusActionable(row: Pick<LockCensusRow, "disposition">): boolean {
  return row.disposition === "unapprovable" || row.disposition === "prompt-file-missing";
}

/**
 * Classify every card through the shared probe. Deterministic id order, and only unavailable locks are
 * returned — a lockable card is the healthy case and a census that lists it cannot be scanned.
 */
export async function buildSpecLockCensusRows(
  tasks: readonly LockCensusTask[],
  deps: LockCensusDeps,
): Promise<LockCensusRow[]> {
  const rows: LockCensusRow[] = [];
  for (const task of [...tasks].sort((left, right) => left.id.localeCompare(right.id))) {
    const onDisk = await deps.readPrompt(task);
    const prompt = onDisk ?? task.prompt ?? "";
    const verdict = probeSpecLockReadiness({
      prompt,
      bindings: specLockBindings(task),
      taskId: task.id,
      promptPath: deps.promptPath(task),
      // A held card cannot be re-specced by a planner, so its recovery owner is the operator.
      paused: task.userPaused === true || task.paused === true,
      // The row's `prompt` field can outlive the file, so only the disk read answers this class.
      promptFileMissing: onDisk === null || onDisk.trim() === "",
    });
    if (verdict.status === "lockable") continue;
    rows.push({
      id: task.id,
      disposition: verdict.disposition,
      reason: verdict.reason,
      missingSection: verdict.missingSection,
      expectedHeading: verdict.expectedHeading,
      recoveryOwner: verdict.recoveryOwner,
      path: verdict.promptPath ?? deps.promptPath(task),
      summary: verdict.summary,
    });
  }
  return rows;
}

/**
 * The board membership the census may report: every live card outside a terminal lane.
 *
 * Fail-OPEN by decision. A lane vocabulary that cannot be resolved keeps every card visible and says
 * so, because the failure mode this command exists to prevent is a card that is silently missing from
 * the list — the exact shape the legacy `fn task list` column loop had.
 */
export async function selectSpecLockCensusTasks(
  store: Parameters<typeof resolveProjectColumnsForRoles>[0],
  tasks: readonly LockCensusTask[] & { column?: string }[],
): Promise<{ candidates: typeof tasks; excludedTerminalCount: number; laneVocabularyDegraded: boolean }> {
  const terminalColumns = await resolveProjectColumnsForRoles(store, TERMINAL_ROLES).catch(() => undefined);
  if (!terminalColumns) {
    return { candidates: [...tasks], excludedTerminalCount: 0, laneVocabularyDegraded: true };
  }
  const withColumn = tasks as Array<LockCensusTask & { column?: string }>;
  const candidates = withColumn.filter((task) => !terminalColumns.has(task.column ?? ""));
  return {
    candidates: candidates as typeof tasks,
    excludedTerminalCount: withColumn.length - candidates.length,
    laneVocabularyDegraded: false,
  };
}

const LOCK_CENSUS_COLUMNS = ["id", "disposition", "reason", "missing section", "expected heading", "recovery owner", "path"] as const;

/** Human-readable report lines, shared by the command and its test so neither re-formats the other. */
export function formatSpecLockCensusRows(rows: readonly LockCensusRow[], excludedTerminalCount: number): string[] {
  const lines: string[] = [""];
  if (excludedTerminalCount > 0) lines.push(`  Excluded ${excludedTerminalCount} card(s) in a terminal lane.`);
  if (rows.length === 0) {
    lines.push("  No live card has an unavailable spec lock.");
    lines.push("");
    return lines;
  }
  lines.push(`  ${LOCK_CENSUS_COLUMNS.join(" | ")}`);
  for (const row of rows) {
    lines.push(`  ${[row.id, row.disposition, row.reason ?? "-", row.missingSection ?? "-", row.expectedHeading ?? "-", row.recoveryOwner, row.path].join(" | ")}`);
  }
  const actionable = rows.filter((row) => isLockCensusActionable(row)).length;
  lines.push("");
  lines.push(`  ${rows.length} card(s) with an unavailable spec lock; ${actionable} need a named recovery (the rest are intentional redirect sentinels).`);
  for (const row of rows) {
    lines.push(`    ${row.id}: ${row.summary}`);
  }
  lines.push("");
  return lines;
}

/**
 * `fn task lock-census [--json]` — read-only. It never moves, pauses, edits, or re-parks a card; the
 * exit code is the tripwire a script can key on (1 when any card needs a named recovery).
 */
export async function runTaskLockCensus(options: { json?: boolean } = {}, projectName?: string): Promise<void> {
  const json = options.json === true;
  const context = await resolveBoardContext(projectName, "lock-census", false, "resolve project");
  try {
    const tasks = await retryBoardCall(context, "lock-census", "list tasks", () => context.store.listTasks());
    const membership = await selectSpecLockCensusTasks(
      context.store as unknown as Parameters<typeof resolveProjectColumnsForRoles>[0],
      tasks as unknown as Parameters<typeof selectSpecLockCensusTasks>[1],
    );
    const rows = await buildSpecLockCensusRows(membership.candidates, {
      readPrompt: (task) => readTaskPlanPrompt(context.store.taskDir(task.id)),
      promptPath: (task) => join(context.store.taskDir(task.id), "PROMPT.md"),
    });
    const exitCode = rows.some((row) => isLockCensusActionable(row)) ? 1 : 0;
    if (json) {
      console.log(JSON.stringify(rows, null, 2));
      if (membership.laneVocabularyDegraded) {
        console.error("lock-census: terminal-lane vocabulary unavailable; no card was excluded from the census");
      }
      if (membership.excludedTerminalCount > 0) {
        console.error(`lock-census: excluded ${membership.excludedTerminalCount} card(s) in a terminal lane`);
      }
      await closeBoardContextAndExit(context, exitCode);
    }
    for (const line of formatSpecLockCensusRows(rows, membership.excludedTerminalCount)) {
      console.log(line);
    }
    if (membership.laneVocabularyDegraded) {
      console.log("  WARNING: the terminal-lane vocabulary could not be resolved, so NO card was excluded — this list may include finished cards.");
    }
    await closeBoardContextAndExit(context, exitCode);
  } catch (error) {
    await closeProjectStore(context).catch(() => {});
    throw error;
  }
}

/* ── fn task stale-verdict-census ───────────────────────────────────────────────── */

/*
FNXC:MergeLandedRefVerdict 2026-11-28-05:50 (RUFU-1112):
A read-only census of the failure writes the merge pump got wrong. RUFU-535 is the row this reports:
a card finalized to its complete column, a second merge pass reading the already-deleted task branch,
and the pump's generic arm writing `status:"failed"` plus git's raw "Needed a single revision"
sentence onto it — no sweep owns a complete-lane `failed` row, so nothing repairs it and the card can
only be hand-cleared. This census names exactly those rows so an operator can find them, and it is
built on the SAME evaluator the pump's writer consults, so a census row can never disagree with the
verdict the next merge pass would reach.

It is READ-ONLY BY CONSTRUCTION: no `updateTask`, no `moveTask`, no `logEntry` appears anywhere below.
The repair for a reported row is an operator's Retry on the card, not a silent wipe of `status`/`error`
by a script — a cleared row that never re-ran the merge would be a false `done`, which is the same
lie in the other direction.
*/

/** How the census labels the evaluator's three answers. */
export type StaleVerdictLabel = "false-verdict" | "legitimate-failure" | "undecidable";

/** The one mapping between the shared verdict and the census label, so the two cannot drift. */
export const STALE_VERDICT_LABEL_BY_OUTCOME: Record<LandedRefVanishedOutcome, StaleVerdictLabel> = {
  "landed-ref-vanished": "false-verdict",
  "not-landed": "legitimate-failure",
  unknown: "undecidable",
};

export interface StaleVerdictCensusRow {
  id: string;
  verdict: StaleVerdictLabel;
  column: string | null;
  completeColumn: string | null;
  branchPresence: "present" | "absent" | "unknown";
  landedEvidence: string;
  integrationBranch: string;
  summary: string;
}

export interface StaleVerdictCensusDeps {
  /** The complete-role column of THIS card's own workflow, or null when that is unreadable. */
  completeColumnFor: (task: Task) => Promise<string | null> | string | null;
  /** The shared evaluator: the same call the pump's writer makes, with the same facts behind it. */
  evaluate: (task: Task, completeColumnId: string | null) => Promise<LandedRefVerdictRead>;
  /** The integration branch this card's merge would target, resolved the way the writer resolves it. */
  integrationBranchFor: (task: Task) => string;
}

/** Rows an operator must act on. A legitimate failure and an undecidable one are reported, not actioned. */
export function isStaleVerdictActionable(row: Pick<StaleVerdictCensusRow, "verdict">): boolean {
  return row.verdict === "false-verdict";
}

/**
 * The cards a failure write could have wronged: every card whose row carries a failure status together
 * with an error. A `failed` row with no error was written by some other lane and is not this shape, and
 * a row with an error but no failure status is not a verdict at all.
 */
export function selectStaleVerdictCandidates(tasks: readonly Task[]): Task[] {
  return tasks.filter((task) => task.status === "failed" && typeof task.error === "string" && task.error.trim() !== "");
}

/** Plain-language reason a verdict stands or falls, derived from the measured facts and nothing else. */
function staleVerdictSummary(
  label: StaleVerdictLabel,
  facts: LandedRefVerdictRead["facts"],
  integrationBranch: string,
): string {
  if (label === "false-verdict") {
    return `Delivery is structurally attributed on ${integrationBranch} and this card's task branch is proven gone, yet the row still reads status:"failed". No sweep owns a complete-lane failed row, so only an operator's Retry on this card clears it.`;
  }
  if (label === "legitimate-failure") {
    if (facts.completeColumnId !== null && facts.taskColumn !== facts.completeColumnId) {
      return `Failure stands: the card rests in ${facts.taskColumn ?? "no column"}, not in its complete column ${facts.completeColumnId}, so this is not a post-delivery read.`;
    }
    if (facts.branchPresence === "present") {
      return `Failure stands: the task branch still exists, so nothing here is the vanished-ref shape.`;
    }
    return `Failure stands: the delivery is not structurally attributed on ${integrationBranch} (evidence: ${facts.landedEvidence}).`;
  }
  const missing: string[] = [];
  if (facts.completeColumnId === null) missing.push("the complete-role column");
  if (facts.taskColumn === null) missing.push("the card's column");
  if (facts.branchPresence === "unknown") missing.push("branch presence");
  if (facts.landedEvidence === "unreadable") missing.push("delivery attribution");
  return `Cannot say whether this failure is false: ${missing.length > 0 ? `could not read ${missing.join(" or ")}` : "the facts do not settle it"}. The failure write stays.`;
}

/**
 * Evaluate every candidate through the shared verdict. Deterministic id order, and unlike the spec-lock
 * census this lists ALL candidates — an operator auditing the damage needs the count of cards whose
 * failure was right, not only the ones that were wrong.
 */
export async function buildStaleVerdictCensusRows(
  tasks: readonly Task[],
  deps: StaleVerdictCensusDeps,
): Promise<StaleVerdictCensusRow[]> {
  const rows: StaleVerdictCensusRow[] = [];
  for (const task of [...tasks].sort((left, right) => left.id.localeCompare(right.id))) {
    const completeColumnId = await deps.completeColumnFor(task);
    const integrationBranch = deps.integrationBranchFor(task);
    const { outcome, facts } = await deps.evaluate(task, completeColumnId);
    const verdict = STALE_VERDICT_LABEL_BY_OUTCOME[outcome];
    rows.push({
      id: task.id,
      verdict,
      column: facts.taskColumn,
      completeColumn: facts.completeColumnId,
      branchPresence: facts.branchPresence,
      landedEvidence: facts.landedEvidence,
      integrationBranch,
      summary: staleVerdictSummary(verdict, facts, integrationBranch),
    });
  }
  return rows;
}

const STALE_VERDICT_COLUMNS = ["id", "verdict", "column", "complete column", "branch presence", "landed evidence", "integration branch"] as const;

/** Human-readable report lines, shared by the command and its test so neither re-formats the other. */
export function formatStaleVerdictCensusRows(rows: readonly StaleVerdictCensusRow[], failedRowCount: number): string[] {
  const lines: string[] = [""];
  lines.push(`  ${failedRowCount} card(s) carry a failure status with an error.`);
  if (rows.length === 0) {
    lines.push("  None of them is the shape this census asks about.");
    lines.push("");
    return lines;
  }
  lines.push(`  ${STALE_VERDICT_COLUMNS.join(" | ")}`);
  for (const row of rows) {
    lines.push(`  ${[row.id, row.verdict, row.column ?? "-", row.completeColumn ?? "-", row.branchPresence, row.landedEvidence, row.integrationBranch].join(" | ")}`);
  }
  const actionable = rows.filter((row) => isStaleVerdictActionable(row)).length;
  const legitimate = rows.filter((row) => row.verdict === "legitimate-failure").length;
  const undecidable = rows.filter((row) => row.verdict === "undecidable").length;
  lines.push("");
  lines.push(`  ${actionable} false verdict(s) needing an operator; ${legitimate} legitimate failure(s); ${undecidable} undecidable.`);
  for (const row of rows) {
    lines.push(`    ${row.id}: ${row.summary}`);
  }
  lines.push("");
  return lines;
}

/**
 * `fn task stale-verdict-census [--json]` — read-only census of merge-failure writes that contradict a
 * proven delivery. It reports and exits 1 on a finding; it never clears one. The clear is operator-only
 * because the row's own merge would have to re-run for a status change to mean anything.
 */
export async function runTaskStaleVerdictCensus(options: { json?: boolean } = {}, projectName?: string): Promise<void> {
  const json = options.json === true;
  const context = await resolveBoardContext(projectName, "stale-verdict-census", false, "resolve project");
  try {
    const tasks = await retryBoardCall(context, "stale-verdict-census", "list tasks", () => context.store.listTasks());
    const candidates = selectStaleVerdictCandidates(tasks as unknown as Task[]);
    const rootDir = context.store.getRootDir?.() ?? context.projectPath;
    const settings = await context.store.getSettings().catch(() => ({}) as Partial<Settings>);
    const projectDefaultBranch = await resolveIntegrationBranch(rootDir, settings as Settings).catch(() => null);
    const integrationBranchFor = (task: Task): string => projectDefaultBranch === null
      ? (task.baseBranch?.trim() || "main")
      : resolveTaskMergeTarget(task, { projectDefaultBranch }).branch;
    const rows = await buildStaleVerdictCensusRows(candidates, {
      completeColumnFor: async (task) => (await resolveTaskLifecycleColumns(context.store, task.id).catch(() => undefined))?.complete ?? null,
      integrationBranchFor,
      evaluate: (task, completeColumnId) => readLandedRefVanishedVerdict({
        task,
        rootDir,
        integrationBranch: integrationBranchFor(task),
        completeColumnId,
        projectNamespace: resolveProjectNamespace(context.store),
      }),
    });
    const exitCode = rows.some((row) => isStaleVerdictActionable(row)) ? 1 : 0;
    if (json) {
      console.log(JSON.stringify(rows, null, 2));
      await closeBoardContextAndExit(context, exitCode);
    }
    for (const line of formatStaleVerdictCensusRows(rows, candidates.length)) {
      console.log(line);
    }
    await closeBoardContextAndExit(context, exitCode);
  } catch (error) {
    await closeProjectStore(context).catch(() => {});
    throw error;
  }
}

/*
FNXC:TaskTitleCensus 2026-11-25-15:45 (RUFU-864):
`fn task untitled [--fix] [--json] [--all]` is the QUERY half of Acceptance 3: "a blank title" must not
be a state that is not queryable. Measured 2026-11-02 on the RunFusion board, 82 of 772 rows (11 %)
carried `coalesce(title,'')=''`, and the operator dispositioning 26 stale-paused `todo` cards could not
decide them at all: a listing row with no text identifies nothing, and 25-46 KB of specification is not
something a person reads in a row.

Three shapes reach this state and the census names them separately, because they have different
histories: `absent` (NULL - rows born before the create floor), `empty` ("" - rows the CLI stored from
`--title ""` until Step 4 refused it) and `whitespace` (the same from `--title "   "`).

The remediation title comes from `deriveCreateTaskTitleFloor` - the SAME seam the create floor uses,
imported rather than re-derived here, so a remediated row reads exactly like a row born today. Its last
resort is the card's own ID, never a shared sentinel: the failure being repaired was the literal
"Untitled task" stored 82 times, identical on every row and therefore naming nothing.

The exit code is a tripwire a script can key on, mirroring `fn task lock-census`: 1 while any card still
carries no title, 0 when the census is clean.
*/
export type UntitledTaskTitleState = "absent" | "empty" | "whitespace";

export interface UntitledTaskRow {
  /** The card's own id - the only field that identified these rows before this command existed. */
  id: string;
  column: string;
  lifecycle: "live" | "deleted" | "archived";
  /** Which blank shape the title column holds. */
  titleState: UntitledTaskTitleState;
  /** Body size, so a 46 KB card is visible as large without its body being printed. */
  bodyChars: number;
  /**
   * What `--fix` will actually store: the create floor for this row's body (the card id when nothing
   * derives), already put through the title canonicalisation the store itself runs on every title write.
   * See `untitledCanonicalTitle` for why the census may not print the raw floor.
   */
  derivedTitle: string;
}

/*
FNXC:TaskTitleCensus 2026-11-25-20:45 (RUFU-864):
The census column and the write must be the same string, and the raw floor is not what lands.
`store.updateTask` runs `normalizeTitleForTaskId` on every title write (`task-update.ts:338`), which
removes a token naming ANOTHER card - the RUFU-730 drift strip. Measured on the first real `--fix` run
here: 5 of 76 bodies open with a cross-card reference ("RUFU-225 has sat `in-review` ..."), the store
saved the shortened form, and the command printed both `0 still carry no title` and five `FAILED`
lines in one stdout. Canonicalising the proposal here is the honest half: the table then prints the
name the board will hold. The own-id fallback is not cosmetic - the strip can collapse a title to
nothing, and a card's OWN id is never drift (`hasTitleIdDrift` returns false when a token equals the
row id), so `id` is the one proposal that provably survives the strip.
*/
export function untitledCanonicalTitle(description: string | null | undefined, id: string): string {
  const derived = deriveCreateTaskTitleFloor(description, id);
  return normalizeTitleForTaskId(derived, id).title ?? id;
}

/** A census row is a claim about the title column only, so the widest row shape is accepted. */
type UntitledCensusInput = Pick<Task, "id" | "title" | "description" | "column"> &
  Partial<Pick<Task, "deletedAt" | "lifecycle">>;

/** The blank-title shape a row carries, or `null` when the row holds a real title. */
export function classifyBlankTaskTitle(title: string | null | undefined): UntitledTaskTitleState | null {
  if (typeof title !== "string") return "absent";
  if (title === "") return "empty";
  if (title.trim() === "") return "whitespace";
  return null;
}

/** Census rows for every card whose title column carries no characters, ordered by id. */
export function selectUntitledTaskRows(tasks: readonly UntitledCensusInput[]): UntitledTaskRow[] {
  return tasks
    .map((task) => {
      const titleState = classifyBlankTaskTitle(task.title);
      if (!titleState) return null;
      return {
        id: task.id,
        column: String(task.column ?? ""),
        lifecycle: task.lifecycle ?? (task.deletedAt ? "deleted" : "live"),
        titleState,
        bodyChars: (task.description ?? "").length,
        derivedTitle: untitledCanonicalTitle(task.description, task.id),
      } satisfies UntitledTaskRow;
    })
    .filter((row): row is UntitledTaskRow => row !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Derived titles that repeat across cards. Two cards whose bodies open with the same sentence really do
 * derive the same name, and a duplicate name still identifies a row far better than no name, so `--fix`
 * writes them and the census only WARNS - withholding the fix would leave the card undispositional to
 * keep a uniqueness property nobody asked for.
 */
export function findDuplicateDerivedTitles(rows: readonly UntitledTaskRow[]): string[] {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.derivedTitle, (counts.get(row.derivedTitle) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([title]) => title)
    .sort();
}

interface UntitledCensusSummary {
  /** Whether `--fix` ran. */
  fix: boolean;
  fixedIds: ReadonlySet<string>;
  remaining: number;
  duplicates: readonly string[];
  /** Cards whose stored title differs from the proposal because the store canonicalised it on write. */
  normalized: readonly { id: string; proposed: string; stored: string }[];
  failures: readonly { id: string; error: string }[];
}

/*
FNXC:TaskTitleCensus 2026-11-25-20:45 (RUFU-864):
What a `--fix` write actually has to be judged against. Success is the census's own predicate - the row
carries a title - and NOT byte equality with the string this command proposed, because the store rewrites
a title that names another card (`normalizeTitleForTaskId`, RUFU-730) and logs its own History line while
doing so. The first live run proved the old equality check was a false-failure generator: it reported
`FAILED RUFU-276: wrote "RUFU-225 has sat ..." but the row reads "has sat ..."` for a card that WAS named,
next to `0 still carry no title` in the same output - the self-contradicting report this whole card is
about, reproduced in my own remediation tool. Three verdicts, one per real state: named, renamed by the
store (a note, with the final name printed), and still blank (the only failure the operator can act on).
*/
export type UntitledFixVerdict =
  | { kind: "named"; stored: string }
  | { kind: "normalized"; stored: string }
  | { kind: "still-blank"; stored: string | null };

/** Judge a `--fix` write from the re-read row: non-blank is named, a differing non-blank is the store's rewrite. */
export function verdictUntitledFixWrite(proposed: string, storedTitle: string | null | undefined): UntitledFixVerdict {
  if (typeof storedTitle !== "string" || classifyBlankTaskTitle(storedTitle) !== null) {
    return { kind: "still-blank", stored: typeof storedTitle === "string" ? storedTitle : null };
  }
  return storedTitle === proposed
    ? { kind: "named", stored: storedTitle }
    : { kind: "normalized", stored: storedTitle };
}

/** The operator-facing table. Bounded on purpose: the point of the row is to NAME the card, not to print it. */
export function formatUntitledTaskRows(
  rows: readonly UntitledTaskRow[],
  summary: UntitledCensusSummary,
): string[] {
  const lines: string[] = [];
  lines.push("");
  if (rows.length === 0) {
    lines.push("  No card carries a blank title. Nothing to remediate.");
    lines.push("");
    return lines;
  }

  lines.push(`  Cards with a blank title: ${rows.length}`);
  lines.push("");
  /*
  A tombstone only appears under --all, so the column exists only when the census actually contains one -
  a header promising a value every row leaves blank is the kind of noise this command is here to remove.
  */
  const showsLifecycle = rows.some((row) => row.lifecycle !== "live");
  const header = ["ID", "Lane", "Title is", "Body", "Derived title"];
  if (showsLifecycle) header.push("Lifecycle");
  lines.push(`  ${header.join(" | ")}`);
  for (const row of rows) {
    const written = summary.fix ? (summary.fixedIds.has(row.id) ? "named" : "FAILED") : "--";
    const cells = [row.id, row.column || "-", `${row.titleState} (${written})`, `${row.bodyChars} chars`, row.derivedTitle];
    if (showsLifecycle) cells.push(row.lifecycle);
    lines.push(`  ${cells.join(" | ")}`);
  }
  lines.push("");

  if (!summary.fix) {
    lines.push(
      `  ${rows.length} card(s) carry no title. Run \`fn task untitled --fix\` to name each one from its own body (add --all to include deleted and archived cards).`,
    );
  } else {
    lines.push(`  Named ${summary.fixedIds.size} of ${rows.length} card(s) from their body; ${summary.remaining} still carry no title.`);
  }
  if (summary.duplicates.length > 0) {
    /*
    Two tenses, because the same warning means two different things: after `--fix` the duplicate is a
    fact on the board, and before it the sentence would be a claim about a write that never ran.
    */
    lines.push(
      summary.fix
        ? `  WARNING: ${summary.duplicates.length} derived title(s) repeat another card's opening sentence. They were written anyway - a duplicate name is still a name; distinguish any you want with \`fn task rename <id> "<title>"\`.`
        : `  WARNING: ${summary.duplicates.length} derived title(s) would repeat another card's opening sentence once fixed. A duplicate name is still a name; after \`--fix\` distinguish any you want with \`fn task rename <id> "<title>"\`.`,
    );
    for (const title of summary.duplicates.slice(0, 10)) {
      lines.push(`    - ${title}`);
    }
  }
  for (const normalized of summary.normalized.slice(0, 10)) {
    /*
    A note, never a failure: the card IS named, and the sentence says which name the board holds, so the
    table above and the count below can never disagree about what happened.
    */
    lines.push(`  NOTE ${normalized.id}: the store rewrote the title as it saved it - the row reads "${normalized.stored}".`);
  }
  if (summary.normalized.length > 10) {
    lines.push(`  NOTE: ${summary.normalized.length - 10} more title(s) were rewritten by the store on write.`);
  }
  for (const failure of summary.failures) {
    lines.push(`  FAILED ${failure.id}: ${failure.error}`);
  }
  lines.push("");
  return lines;
}

/**
 * `fn task untitled [--fix] [--json] [--all]` - count, list, and (with --fix) name every card whose title
 * column is blank. `--fix` writes through `store.updateTask`, re-reads each card both before and after
 * the write, and is therefore idempotent: a second pass finds nothing to do and prints zero.
 */
export async function runTaskUntitled(
  options: { fix?: boolean; json?: boolean; all?: boolean } = {},
  projectName?: string,
): Promise<void> {
  const json = options.json === true;
  const fix = options.fix === true;
  /*
  FNXC:TaskTitleCensus 2026-11-25-18:17 (RUFU-864 Code Review P1):
  `--all` promises "include deleted and archived cards", and soft deletion stamps the historical
  `archived` sentinel COLUMN plus `deletedAt`. `includeArchived` alone only lifts the column filter —
  the live-read filter `deleted_at IS NULL` still hides every tombstone, so the measured behaviour was
  `--all` printing the same count as the default pass while its own help promised more. A forensic read
  has to say so on both axes: `includeDeleted` is the option that admits tombstone rows (VAL-DATA-006).
  */
  const listOptions = options.all ? { includeArchived: true, includeDeleted: true } : {};
  const context = await resolveBoardContext(projectName, "untitled", true, "resolve project");
  try {
    const readCensus = async () =>
      selectUntitledTaskRows((await retryBoardCall(context, "untitled", "list tasks", () =>
        context.store.listTasks(listOptions),
      )) as unknown as UntitledCensusInput[]);

    const rows = await readCensus();

    const fixedIds = new Set<string>();
    const normalized: Array<{ id: string; proposed: string; stored: string }> = [];
    const failures: Array<{ id: string; error: string }> = [];
    if (fix) {
      for (const row of rows) {
        try {
          /*
          Re-read before writing: the census is a snapshot, and a card that gained a title between the
          read and this moment - an engine lane, a `fn task rename`, an operator in the dashboard - keeps
          the title it just got instead of being renamed from its body.
          */
          const current = await retryBoardCall(context, row.id, "re-read title", () => context.store.getTask(row.id));
          if (!current) {
            failures.push({ id: row.id, error: "card is no longer on the board" });
            continue;
          }
          if (!classifyBlankTaskTitle(current.title)) continue;

          await retryBoardCall(context, row.id, "set derived title", () =>
            context.store.updateTask(row.id, { title: row.derivedTitle }),
          );
          // Idempotence and success are proven from the stored row, never from the write's return value.
          const after = await context.store.getTask(row.id);
          const verdict = verdictUntitledFixWrite(row.derivedTitle, after?.title);
          if (verdict.kind === "still-blank") {
            failures.push({ id: row.id, error: `wrote "${row.derivedTitle}" but the row still carries no title` });
          } else {
            fixedIds.add(row.id);
            if (verdict.kind === "normalized") {
              normalized.push({ id: row.id, proposed: row.derivedTitle, stored: verdict.stored });
            }
          }
        } catch (error) {
          failures.push({ id: row.id, error: error instanceof Error ? error.message : String(error) });
        }
      }
    }

    // The count the operator acts on is always re-measured from the board, never inferred from the loop.
    const remaining = fix ? (await readCensus()).length : rows.length;
    const duplicates = findDuplicateDerivedTitles(rows);
    const exitCode = remaining > 0 ? 1 : 0;

    if (json) {
      console.log(
        JSON.stringify(
          {
            count: rows.length,
            fixed: fixedIds.size,
            remaining,
            duplicateDerivedTitles: duplicates,
            normalizedTitles: normalized,
            failures,
            cards: rows.map((row) => ({
              ...row,
              fixed: fix ? fixedIds.has(row.id) : false,
              storedTitle: normalized.find((entry) => entry.id === row.id)?.stored,
            })),
          },
          null,
          2,
        ),
      );
      await closeBoardContextAndExit(context, exitCode);
    }

    for (const line of formatUntitledTaskRows(rows, { fix, fixedIds, remaining, duplicates, normalized, failures })) {
      console.log(line);
    }
    await closeBoardContextAndExit(context, exitCode);
  } catch (error) {
    await closeProjectStore(context).catch(() => {});
    throw error;
  }
}

export async function runTaskUpdate(id: string, stepStr: string, status: string, projectName?: string) {
  const stepIndex = parseInt(stepStr, 10);
  if (isNaN(stepIndex)) {
    console.error(`Invalid step number: ${stepStr}`);
    process.exit(1);
  }
  if (!STEP_STATUSES.includes(status as StepStatus)) {
    console.error(`Invalid status: ${status}`);
    console.error(`Valid statuses: ${STEP_STATUSES.join(", ")}`);
    process.exit(1);
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write —
  // wrap resolution+write in one retryable unit via `withBoardWrite`, closing
  // the resolved store on every attempt.
  await withBoardWrite(projectName, { id, action: "update step" }, async (context) => {
    const task = await context.store.updateStep(id, stepIndex, status as StepStatus, { operatorOverride: true });

    const step = task.steps[stepIndex];
    console.log();
    console.log(`  ✓ ${task.id} Step ${stepIndex} (${step.name}) → ${status}`);
    console.log(`    Progress: ${task.steps.filter((s) => s.status === "done").length}/${task.steps.length} steps done`);
    console.log();
  });
}


export async function runTaskDeps(
  operation: "add" | "remove" | "replace" | "set",
  id: string,
  dependencyArgs: string[],
  projectName?: string,
) {
  let mutation: TaskDependencyMutation;
  switch (operation) {
    case "add":
      if (dependencyArgs.length !== 1) throw new Error("Usage: fn task deps add <task> <dependency>");
      mutation = { operation, dependency: dependencyArgs[0] };
      break;
    case "remove":
      if (dependencyArgs.length !== 1) throw new Error("Usage: fn task deps remove <task> <dependency>");
      mutation = { operation, dependency: dependencyArgs[0] };
      break;
    case "replace":
      if (dependencyArgs.length !== 2) throw new Error("Usage: fn task deps replace <task> <old> <new>");
      mutation = { operation, from: dependencyArgs[0], to: dependencyArgs[1] };
      break;
    case "set":
      mutation = { operation, dependencies: dependencyArgs };
      break;
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "update dependencies" }, async (context) => {
    const task = await context.store.updateTaskDependencies(id, mutation);
    console.log();
    console.log(`  ✓ ${task.id}: dependencies → ${task.dependencies.length ? task.dependencies.join(", ") : "none"}`);
    if (task.blockedBy) {
      console.log(`    Blocked by: ${task.blockedBy}`);
    } else {
      console.log("    Blocked by: none");
    }
    /*
    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The deps surface inherits the same two-facts rule: the mutation is saved at the saved-fact line;
    a degraded post-commit History read, should the store seam ever attach one here, prints as the
    second fact instead of failing the command. No-op on the healthy path.
    */
    reportTaskLogReadDegradation(task);
    console.log();
  });
}

/*
FNXC:TaskTitleDerivation 2026-09-26-04:45:
RUFU-295 ships the rename path the request asked for. Before it, a card whose title came out as its
description's first markdown line had exactly one remedy — an operator editing it in the dashboard:
`fn task` exposed no title edit, and `deleteTask` on one's own card is refused (measured on RUFU-294),
so the junk titles on RUFU-280/284/285/292/294 were un-fixable by the agent that created them.

Validation runs HERE rather than relying on the store's `resolveTaskTitleWrite` guard: that guard is the
last line of defence and repairs junk by substituting the derived label, which is right for a write seam
but wrong for a caller that just typed a title — it must hear why its words were refused (AXI:
actionable message, non-zero exit, no stack trace) instead of watching a different string on the card.
The shape list lives in core (`describeTaskTitleRejection`) so this edge and `fn_task_update` cannot drift.

Persisting through `store.updateTask` is deliberate: the update seam keeps the card's PROMPT.md heading
in sync (`task-store/task-update.ts`), so board label and spec heading cannot disagree afterwards.
*/
export async function runTaskRename(id: string, title: string, projectName?: string) {
  const rejection = describeTaskTitleRejection(title);
  if (rejection) {
    throw new Error(`Cannot rename ${id}: ${rejection}.`);
  }
  const trimmed = title.trim();

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "rename task" }, async (context) => {
    const current = await context.store.getTask(id);
    if (!current) throw new Error(`Task not found: ${id}`);
    const task = await context.store.updateTask(id, { title: trimmed });

    console.log();
    console.log(`  ✓ ${task.id}: title → ${task.title}`);
    if (current.title?.trim()) {
      console.log(`    was: ${current.title}`);
    }
    console.log();
  });
}

/*
FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
TWO SEPARATE FACTS, one command exit. A committed board write (move, log, retry, import, comment, deps)
whose post-commit History read then FAILED must not exit non-zero: the write is saved, and a non-zero
exit is indistinguishable from "the write failed" - which is what made the original `fn task move`
report indistinguishable from failure after persisting the move. The store's tolerant seam attaches the
classification to the returned Task under a non-enumerable symbol; these two helpers read it and print
it as a SECOND fact after the command's own saved-fact line. The classification is STRUCTURAL only
(class/table/sqlState) - never error prose, never connection material. Nothing here retries: a
`retryOnLock` re-run of a committed unit is a second write, and the degradation deliberately never
throws, so the lock-retry machinery cannot see it (pinned by the CLI test through `retryOnLock`).
*/
export function describeTaskLogReadDegradation(degradation: TaskLogReadDegradation): string {
  const parts: string[] = [];
  if (degradation.class) parts.push(`class=${degradation.class}`);
  if (degradation.table) parts.push(`table=${degradation.table}`);
  if (degradation.sqlState) parts.push(`sqlState=${degradation.sqlState}`);
  return parts.length > 0 ? parts.join(", ") : "class=unknown";
}

/**
 * Prints the degradation half of the two-facts contract after the command has already printed its
 * saved-fact line. A no-op when the returned Task carries no degradation, so every healthy command's
 * output stays byte-identical.
 */
export function reportTaskLogReadDegradation(task: Task | null | undefined): void {
  const degradation = task ? readTaskLogReadDegradation(task) : null;
  if (!degradation) return;
  console.log();
  console.log(`  ⚠ The card's History read failed AFTER the write was saved (${describeTaskLogReadDegradation(degradation)}).`);
  console.log("    The write is saved - do not repeat the command; repeating a saved write is a second write.");
  console.log();
}

/*
FNXC:TaskLogAppendProof 2026-12-17-17:10 (RUFU-817):
CLI-side proof predicate for `fn task log`. A log append is never announced as landed before the
returned task proves it landed: the entry must carry the exact action text with a timestamp at or after
the moment the write started (unparseable legacy timestamps never satisfy the proof, and a non-array
log proves nothing - fail closed). This mirrors core's taskLogEntryProvesAppend but is deliberately
timestamp-floor-based rather than exact-match-based, because the CLI holds the Task it got back, not
the entry the store minted.

NO automatic retry: a refused append is not provably ABSENT from the card (the write may have landed
while the proof could not confirm it), so an automatic retry could duplicate the operator's note. The
error message tells the operator to re-run the command themselves; the rejection propagates unchanged
(withBoardWrite rethrows everything but LockRetryExhaustedError; retryOnLock retries SQLite lock errors
only) and lands in bin.ts's top-level catch, which prints `Error: ...` and exits 1.
*/
export function taskLogProvesAppend(
  log: unknown,
  message: string,
  startedAtMs: number,
): boolean {
  if (!Array.isArray(log)) return false;
  return log.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const candidate = entry as { timestamp?: unknown; action?: unknown };
    if (candidate.action !== message) return false;
    if (typeof candidate.timestamp !== "string") return false;
    const parsed = Date.parse(candidate.timestamp);
    return !Number.isNaN(parsed) && parsed >= startedAtMs;
  });
}

export async function runTaskLog(id: string, message: string, outcome?: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "log entry" }, async (context) => {
    const startedAtMs = Date.now();
    const task: Task = await context.store.logEntry(id, message, outcome);

    /*
    FNXC:TaskLogAppendProof 2026-12-17-17:12 (RUFU-817):
    The success line below is printed ONLY after the returned task proves the append landed. FUSI-200
    was filed on this command printing its success line while the card's History count stayed frozen;
    an unproven write now exits non-zero with the core not-persisted error instead of smiling.

    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The proof recheck runs on the returned task's log, and that log's side-table hydration is
    POST-COMMIT: when the read FAILED the tolerant seam degrades (entries in hand + classification)
    instead of throwing, and a degraded read proves NOTHING either way - so the proof predicate must
    not judge it. The append's INSERT resolved (the store returned), so the write is saved: print the
    saved fact and the degradation as two separate facts and exit 0. A read that SUCCEEDED and
    DISPROVES the append still throws exactly as before (degradation is null there).
    */
    const degradation = readTaskLogReadDegradation(task);
    if (degradation) {
      console.log();
      console.log(`  ✓ ${id}: logged "${message}" (write committed)`);
      console.log(`  ⚠ History read failed after the committed write (${describeTaskLogReadDegradation(degradation)}).`);
      console.log("    The note is saved - do not repeat the command; repeating a saved note is a second note.");
      console.log();
      return;
    }
    if (!taskLogProvesAppend(task.log, message, startedAtMs)) {
      throw new Error(buildTaskLogNotPersistedMessage(id));
    }

    console.log();
    console.log(`  ✓ ${id}: logged "${message}"`);
    // The count that silently stalled at 60 is now visible on every write (plateaus at the 1000-entry
    // retention cap - a steady count there is not automatically a lost write).
    console.log(`  History: ${task.log?.length ?? 0} entries`);
    console.log();
  });
}

export interface LogsOptions {
  follow?: boolean;
  limit?: number;
  type?: AgentLogType;
  /**
   * FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215): drop one lane's rows from the read, the CLI
   * mirror of `exclude_lane` on `fn_task_logs_read` and `?exclude_lane=` on the API. An UNATTRIBUTED row is
   * never dropped by it (core's rule), so this cannot empty a card whose logs predate attribution. Default
   * unset keeps printing every lane: the flag is a lens, not a new default.
   */
  excludeLane?: AgentLogLane;
}

// ANSI color codes for terminal output
const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  gray: "\x1b[90m",
};

/** Maximum single-line tool detail length that stays compact beside its header. */
const CLI_INLINE_DETAIL_MAX = 120;

/**
 * Format a timestamp for display (UTC, shared agent stamp).
 *
 * FNXC:AgentTimestampFormat 2026-11-10-13:55 (RUFU-345):
 * This is the stamp on every line of `fn task logs`, which an agent quotes verbatim in its reports and which
 * must line up with the `toISOString()` stamps the daemon writes into the same log. `toLocaleTimeString()`
 * printed host-timezone hours in a host-locale shape, so the CLI tail of a log disagreed with the log file by
 * the host offset (measured +02:00, Europe/Bratislava) and changed shape between locales. A date is now
 * included as well: a session log spans days, and a bare local time cannot be placed on a timeline.
 */
function formatTimestamp(timestamp: string): string {
  return formatAgentTimestamp(timestamp);
}

function formatToolDetail(detail: string | undefined): string {
  if (!detail) return "";
  if (!detail.includes("\n") && detail.length <= CLI_INLINE_DETAIL_MAX) {
    return ` (${detail})`;
  }
  const block = detail.split(/\r?\n/).map((line) => `    ${line}`).join("\n");
  return `\n${ANSI.dim}${ANSI.gray}${block}${ANSI.reset}`;
}

/*
FNXC:CliTaskLogs 2026-08-29-04:55:
FN-253 makes tool arguments and results default-persisted. Keep short single-line details inline,
but render longer or multiline payloads as one indented, dimmed block so each log entry remains one
console.log call while terminal readers can scan the complete bounded durable payload.

FNXC:AgentLogLaneAttribution 2026-12-06-00:40 (RUFU-215):
Exported so the Step-4 compatibility characterization can drive this renderer with a legacy+heartbeat corpus:
the claim "a row written before attribution renders byte-for-byte as before" is only evidence if something runs
the row through the renderer. Exporting changes no behavior.
*/
export function formatLogEntry(entry: AgentLogEntry): string {
  const ts = formatTimestamp(entry.timestamp);
  /*
  FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
  `[EXECUTOR]` here is the logger's ROLE, and this line is the one surface where an operator most often asks
  "was this card actually working?". The lane is appended when the row carries one, so a heartbeat row rendered
  under an executor-role agent reads as a poll rather than as the executor's own output. A row with no lane —
  every entry written before attribution — renders byte-for-byte as before.
  */
  const agent = entry.agent ? `[${entry.agent.toUpperCase()}] ` : "";
  const lane = entry.lane ? `${ANSI.dim}[${entry.lane.toUpperCase()}]${ANSI.reset} ` : "";

  switch (entry.type) {
    case "text":
      return `  ${ts} ${agent}${lane}${entry.text}`;
    case "thinking":
      return `${ANSI.dim}${ANSI.gray}  ${ts} ${agent}${lane}[THINK] ${entry.text}${ANSI.reset}`;
    case "tool":
      return `  ${ts} ${agent}${lane}[TOOL] ${entry.text}${formatToolDetail(entry.detail)}`;
    case "tool_result":
      return `  ${ts} ${agent}${lane}[RESULT] ${entry.text}${formatToolDetail(entry.detail)}`;
    case "tool_error":
      return `${ANSI.red}  ${ts} ${agent}${lane}[ERROR] ${entry.text}${formatToolDetail(entry.detail)}${ANSI.reset}`;
    default:
      return `  ${ts} ${agent}${lane}${entry.text}`;
  }
}

/**
 * Print log entries to console
 */
function printEntries(entries: AgentLogEntry[]): void {
  for (const entry of entries) {
    console.log(formatLogEntry(entry));
  }
}

/**
 * Filter and limit entries based on options
 */
/**
 * The CLI's lane-exclusion rule, shared by the initial read's caller and the `--follow` tail.
 *
 * FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215):
 * Exact-lane equality, mirroring core's file-store filter (`entry.lane === excludeLane`) and deliberately NOT
 * the crediting predicate: an UNATTRIBUTED row is never dropped by a lane exclusion, so no `--exclude-lane`
 * value can empty a card whose logs predate attribution — the same backfill-free rule every other surface
 * obeys. Extracted (not inlined) so the rule that decides what an operator sees in a long-lived tail is a
 * function a test can drive rather than a condition inside a file-watcher callback.
 */
export function agentLogLaneExcluded(
  entry: Pick<AgentLogEntry, "lane">,
  excludeLane: AgentLogLane | undefined,
): boolean {
  return excludeLane !== undefined && entry.lane === excludeLane;
}

function filterEntries(entries: AgentLogEntry[], options: LogsOptions): AgentLogEntry[] {
  let result = entries;

  // Filter by type if specified
  if (options.type) {
    result = result.filter((e) => e.type === options.type);
  }

  // Apply limit (default 100, max 1000)
  const limit = Math.min(options.limit ?? 100, 1000);
  if (result.length > limit) {
    result = result.slice(-limit);
  }

  return result;
}


export async function runTaskLogs(id: string, options: LogsOptions = {}, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): resolution + the
  // existence-check/fetch board reads are retried as one unit. `--follow`
  // mode is INTENTIONALLY long-lived (infinite tail until SIGINT) — per the
  // Step 1 audit decision, the store is kept open for the life of the
  // follow session (not retry-wrapped further) and closed explicitly in the
  // SIGINT handler, since `process.exit()` skips pending `finally` blocks.
  const context = await resolveBoardContext(projectName, id, false, "resolve project");

  let entries: AgentLogEntry[];
  try {
    entries = await retryBoardCall(context, id, "read agent logs", async () => {
      // Verify task exists
      try {
        await context.store.getTask(id);
      } catch {
        throw new Error(`Task ${id} not found`);
      }
      return context.store.getAgentLogs(id, options.excludeLane ? { excludeLane: options.excludeLane } : undefined);
    });
  } catch (error) {
    await closeProjectStore(context).catch(() => {});
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
    return;
  }

  if (entries.length === 0 && !options.follow) {
    await closeProjectStore(context);
    console.log(`No agent logs found for ${id}`);
    return;
  }

  if (context.projectName && projectName) {
    console.log(`  Logs for project '${context.projectName}':`);
  }

  // Print existing entries (filtered)
  const filteredEntries = filterEntries(entries, options);
  printEntries(filteredEntries);

  // Follow mode: watch for new entries
  if (options.follow) {
    const projectPath = context.projectPath ?? process.cwd();
    const logPath = join(projectPath, ".fusion", "tasks", id, "agent.log");

    if (!existsSync(logPath)) {
      console.log(`\n  Waiting for log file to be created...`);
    }

    let lastPosition = 0;
    let lastSize = 0;

    // Try to get initial file size
    try {
      const stats = statSync(logPath);
      lastSize = stats.size;
      lastPosition = lastSize;
    } catch {
      // File doesn't exist yet, will watch for creation
    }

    // Track if we're shutting down
    let isShuttingDown = false;

    // Set up SIGINT handler for clean exit
    const sigintHandler = () => {
      if (isShuttingDown) return;
      isShuttingDown = true;

      unwatchFile(logPath);
      console.log("\n  (stopped following logs)");
      void closeProjectStore(context).catch(() => {}).finally(() => {
        try {
          process.exit(0);
        } catch {
          // process.exit is mocked (non-throwing in production) in some test harnesses.
        }
      });
    };

    process.on("SIGINT", sigintHandler);

    // Start watching the file
    watchFile(logPath, { interval: 1000 }, () => {
      if (isShuttingDown) return;

      try {
        const stats = statSync(logPath);

        // File was truncated or recreated
        if (stats.size < lastPosition) {
          lastPosition = 0;
        }

        // New content available
        if (stats.size > lastPosition) {
          const content = readFileSync(logPath, "utf-8");
          const lines = content.slice(lastPosition).split("\n");

          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const entry = JSON.parse(line) as AgentLogEntry;
              /*
              FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215): the tail follows the SAME exclusion rule
              as the initial read (exact lane equality, never an unattributed row), because `--follow`
              `--exclude-lane heartbeat` that started printing polls the moment it caught up would be a filter
              that quietly turns back off.
              */
              const laneExcluded = agentLogLaneExcluded(entry, options.excludeLane);
              // Apply type filter if specified
              if (!laneExcluded && (!options.type || entry.type === options.type)) {
                console.log(formatLogEntry(entry));
              }
            } catch {
              // Skip malformed lines
            }
          }

          lastPosition = stats.size;
        }

        lastSize = stats.size;
      } catch {
        // File may have been deleted, ignore
      }
    });

    // Keep process alive
    await new Promise(() => {
      // Infinite wait - SIGINT handler will exit
    });
    return;
  }

  await closeProjectStore(context);
}

export async function runTaskSetNode(id: string, nodeNameOrId: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): getTask+updateTask are
  // treated as ONE logical board write via `withBoardWrite`; the in-progress
  // guard exit and node-resolution failure exit both occur AFTER context
  // resolution, so they close the store explicitly before `process.exit()`
  // (finally does not run past `process.exit()` — MEMORY.md).
  await withBoardWrite(projectName, { id, action: "set node override" }, async (context) => {
    const task = await context.store.getTask(id);

    /* FNXC:WorkflowLifecycleColumns 2026-08-02-08:20 (fleet: CLI surface): the board's wip lane. With the
       literal these guards never fired on a renamed board, so `fn task set-node` / `clear-node` rewrote the
       node override of a card that was actively executing — the guard exists because that races the run. */
    const nodeGuardLifecycle = await resolveTaskLifecycleColumns(context.store, id);
    if (task.column === (nodeGuardLifecycle?.wip ?? "in-progress")) {
      console.error(`Cannot change node override: task ${id} is in progress`);
      await closeBoardContextAndExit(context, 1);
      return;
    }

    let resolvedNode: { id: string; name?: string };
    try {
      resolvedNode = await resolveNodeByNameOrId(nodeNameOrId);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      await closeBoardContextAndExit(context, 1);
      return;
    }

    await context.store.updateTask(id, { nodeId: resolvedNode.id });
    console.log(`✓ Set node override for ${id}: ${resolvedNode.name || resolvedNode.id}`);
  });
}

export async function runTaskClearNode(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): same shape as
  // runTaskSetNode above.
  await withBoardWrite(projectName, { id, action: "clear node override" }, async (context) => {
    const task = await context.store.getTask(id);

    /* FNXC:WorkflowLifecycleColumns 2026-08-02-08:20 (fleet: CLI surface): the board's wip lane. With the
       literal these guards never fired on a renamed board, so `fn task set-node` / `clear-node` rewrote the
       node override of a card that was actively executing — the guard exists because that races the run. */
    const nodeGuardLifecycle = await resolveTaskLifecycleColumns(context.store, id);
    if (task.column === (nodeGuardLifecycle?.wip ?? "in-progress")) {
      console.error(`Cannot change node override: task ${id} is in progress`);
      await closeBoardContextAndExit(context, 1);
      return;
    }

    await context.store.updateTask(id, { nodeId: null });
    console.log(`✓ Cleared node override for ${id}`);
  });
}

export async function runTaskShow(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (generalized by FN-7734's
  // `withBoardWrite`): wrap the ENTIRE flow — project/store resolution
  // (`getBoardCommandContext`, which can itself hit `database is locked`
  // inside `TaskStore.init()` for the CWD-detected/unregistered fallback
  // branch) AND the board read — in a single retryable unit, not just
  // `store.getTask`. Each attempt resolves a fresh context and closes it in
  // an inner `finally` before the next retry, so a failed attempt never
  // leaks a store handle. Only SQLite lock errors are retried
  // (`retryOnLock`); not-found and other errors propagate immediately
  // without looping. FN-7734 promoted this shape into the shared
  // `withBoardWrite` helper so every other `fn task` subcommand reuses it.
  await withBoardWrite(projectName, { id, action: "read task", writes: false }, async (context) => {
    await runTaskShowWithStore(id, context.store);
  });
}

async function runTaskShowWithStore(id: string, store: TaskStore) {
  const task = await store.getTask(id);
  const settings: Partial<Settings> = "getSettings" in store ? await store.getSettings() : {};

  let nodeSummary = "(default local)";
  if (task.nodeId) {
    let nodeName: string | undefined;
    const central = new CentralCore();
    await central.init();
    try {
      nodeName = (await central.getNode(task.nodeId))?.name;
    } finally {
      await central.close();
    }
    nodeSummary = nodeName ? `${nodeName} (${task.nodeId})` : task.nodeId;
  } else if (settings.defaultNodeId) {
    nodeSummary = `project default: ${settings.defaultNodeId}`;
  }

  console.log();
  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
  The header used to be `task.title || task.description`, so a card with a blank title printed its raw
  46 KB specification as the header line — multi-line markdown spliced into a one-field-per-line
  report — and a card with a blank title AND a blank body printed `  FN-1: ` with nothing after the
  colon. The header is now the same bounded single-line label every other CLI surface prints, and the
  body a titleless card used to smuggle into the header is printed under it instead: the full text,
  indented, because `fn task show` shows the description nowhere else and trimming it would remove the
  only place the body of such a card is readable.
  */
  for (const line of formatTaskShowHeadlines(task)) {
    console.log(line);
  }
  console.log(`  Column: ${columnLabel(task.column)}${task.size ? ` · Size: ${task.size}` : ""}${task.reviewLevel !== undefined ? ` · Review: ${task.reviewLevel}` : ""}`);
  if (task.dependencies.length) {
    console.log(`  Dependencies: ${task.dependencies.join(", ")}`);
  }
  console.log(`  Node: ${nodeSummary}`);
  /*
  FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
  The operator's own read surface answers the ownership question with the SAME core formatter every
  agent-facing surface renders — the token in the line is byte-identical to the one on list rows and
  show output, so `fn task show` cannot disagree with what an agent was told about the holder.
  */
  try {
    const ownershipInput = {
      assignedAgentId: task.assignedAgentId,
      checkedOutBy: task.checkedOutBy,
      column: task.column,
      status: task.status,
      firstExecutionAt: task.firstExecutionAt,
      executionStartedAt: task.executionStartedAt,
    };
    console.log(`  ${formatTaskOwnershipLine(deriveTaskOwnership(ownershipInput), ownershipInput)}`);
  } catch {
    // A stale core must never block the operator's read: the line degrades to absent, not to a wrong answer.
  }
  if (settings.unavailableNodePolicy) {
    console.log(`  Unavailable Node Policy: ${settings.unavailableNodePolicy}`);
  }
  const sourceSummary = formatTaskSource(task);
  if (sourceSummary) {
    console.log(`  Source: ${sourceSummary}`);
  }
  const duplicateLineage = formatTaskDuplicateLineage(task);
  if (duplicateLineage) {
    console.log(`  Duplicate of: ${duplicateLineage}`);
  }
  /*
  FNXC:MergeLaneDecline 2026-11-25-15:20 (RUFU-604 Step 5):
  The refusal a merge lane authored, on the card that was refused. Before this, `fn task show` on a card the
  door refused every pass printed a Column, a Node, and nothing else: the refusal lived in the lane's log, so
  the operator's own read surface agreed the card was fine. Printed only while the refusal STANDS — a gate
  whose newest row is no longer the refused row has been re-reviewed, and its record stays as history rather
  than being reported as today's problem.
  */
  const declineLine = formatMergeLaneDeclineLine(task);
  if (declineLine) {
    console.log(declineLine);
  }
  /*
  FNXC:GateEvidenceRead 2026-12-01-20:11 (RUFU-606):
  `fn task show` is the operator's own read surface AND the shape an agent CLI lane reads, and until now it
  printed an identity header, Steps and a log tail while saying nothing about which gate passed, whether a
  row was operator-waived, whether an enabled gate has zero result rows, or whether the merge was confirmed.
  The bounded block comes from `@fusion/core` so the operator CLI and the four agent surfaces cannot state
  the same facts differently (the RUFU-259 shared-renderer pattern).

  Placement: after the full identity header (id/column/deps/node/source/duplicate/decline are short,
  bounded, one-per-line) and strictly before the Steps list and the log tail, which are this surface's
  large, truncation-prone content - there is no separate PROMPT.md body here. It is printed flush-left with
  stable ASCII `key=value` prefixes (AXI: a bounded, machine-readable block a script can grep) and carries
  no colour and no payload prose, so naive byte-grep of the returned text stays honest about bypasses.
  */
  console.log();
  console.log(renderTaskGateEvidenceSection(task));
  console.log();

  // Steps
  if (task.steps.length > 0) {
    console.log(`  Steps (${task.steps.filter((s) => s.status === "done").length}/${task.steps.length}):`);
    for (let i = 0; i < task.steps.length; i++) {
      const s = task.steps[i];
      const icon = s.status === "done" ? "✓"
        : s.status === "in-progress" ? "▸"
        : s.status === "skipped" ? "–"
        : " ";
      const marker = i === task.currentStep && s.status !== "done" ? " ◀" : "";
      console.log(`    [${icon}] ${i}: ${s.name}${marker}`);
    }
    console.log();
  }

  // Recent log
  if (task.log.length > 0) {
    const recent = task.log.slice(-5);
    console.log(`  Log (last ${recent.length}):`);
    for (const l of recent) {
      /* FNXC:AgentTimestampFormat 2026-11-10-13:55 (RUFU-345): same invariant as formatTimestamp above — the
         `fn task show` log tail is machine-read and must share the agent log's UTC clock. */
      const ts = formatAgentTimestamp(l.timestamp);
      console.log(`    ${ts}  ${l.action}${l.outcome ? ` → ${l.outcome}` : ""}`);
    }
    console.log();
  }
}

/*
FNXC:LandedTruthReopen 2026-11-06-10:20 (RUFU-702):
Parsed argv for `fn task reconcile <id> [--reopen]`. Kept as a pure function (the same shape
`parseChatCliArgs` uses) so the flag's meaning is testable without booting the CLI: the only thing the
bin layer may decide from argv is WHETHER the operator asked for the reopen — what a reopen does is the
engine seam's decision, and it refuses `proven` and `deferred` cards there.
*/
export function parseTaskReconcileArgs(args: string[]): { id: string | null; reopen: boolean } {
  const id = args[0]?.trim() || null;
  return { id, reopen: args.slice(1).includes("--reopen") };
}

/*
FNXC:ApprovalRefusalCarrier 2026-11-21-14:30 (RUFU-1097):
The one sentence `fn task reconcile` prints when a required pre-merge gate is what stands between a landed
card and finalization. Kept pure for the same reason `parseTaskReconcileArgs` is: the CLI's value here is the
WORDS it puts in front of an operator, and a spawned-CLI test cannot assert them without a store, a repo and
a git worktree.

Why the bare token was not enough: RUFU-718 printed `Cannot reconcile RUFU-718: workflow-approval-blocked.`
three times while its `plan-review` row read `passed` and Code Review carried an audited operator bypass.
The token names no gate, and the two situations it covers need opposite remedies — a gate that was never run
("go run it") versus a gate whose answer this lane does not accept ("the gate reported; the refusal is the
door's, not the reviewer's"). `gateStatus: "passed"` beside `gateState: "not-approved"` is the only pair that
tells them apart, so it is quoted verbatim rather than paraphrased.

Nothing here decides anything: the gate id and the carrier arrive from the engine's single derivation over
the merge door's own blocker sentence and the canonical admission decision. No row prose is available by
construction — `gateStatus` and `gateVerdict` are closed-enum tokens — so the sentence cannot leak reviewer
notes, and it never claims an approval or a move that did not happen.
*/
/*
FNXC:MergeLaneDecline 2026-11-25-15:20 (RUFU-604 Step 5):
One line for `fn task show`, kept pure for the same reason `formatApprovalBlockerRefusal` is: the CLI's value
is the WORDS in front of an operator, and asserting them must not need a store, a repo, or a worktree.

It DECIDES nothing. The closed `code`, the named gate, and whether the refusal still stands all come from
`mergeLaneDeclineState`, the same read the board uses, so the CLI and the dashboard cannot disagree about
whether a card is refused. The remedy is engine-owned data quoted verbatim (the same text the detail banner
shows), never paraphrased here, and the refusal's own sentence is deliberately absent: it is authority prose
that can be reworded, and a surface that quoted it would change wording every time.
*/
export function formatMergeLaneDeclineLine(task: Task): string | null {
  const state = mergeLaneDeclineState(task);
  if (!state?.open) return null;
  const { code, gate, at } = state.decline;
  const gateClause = gate ? `gate \`${gate}\`` : "this card";
  return `  Merge decline: ${code} on ${gateClause} since ${formatAgentTimestamp(at)} - ${mergeLaneDeclineRemedy(code)}`;
}

/*
FNXC:SharedBypassRemedy 2026-12-20-02:19 (RUFU-1171, D4/D3/D5):
One shared remedy clause for both reconcile refusal arms, so the sentences cannot drift.
Names the three reachable surfaces that discharge a required pre-merge gate: the task-detail
Actions menu, the HTTP route `POST /tasks/<id>/bypass-review`, and the operator-only
`fn_task_bypass_review` pi-extension tool. Never names a CLI verb (D5) — the waiver is
deliberately off the shell surface an agent can reach (D1/D2). No host, no port (D3).
*/
export function formatAuditedBypassClause(id: string): string {
  return `record the audited bypass with its reason (task-detail Actions menu, POST /tasks/${id}/bypass-review, or the operator-only fn_task_bypass_review tool)`;
}

export function formatApprovalBlockerRefusal(id: string, detail: PreMergeGateApprovalDetail): string {
  const carrier = [
    detail.gateStatus && `status ${detail.gateStatus}`,
    detail.gateVerdict && `verdict ${detail.gateVerdict}`,
  ].filter(Boolean).join(", ");
  const rowClause = !carrier
    ? "it has no result row at all"
    : detail.gateStatus === "passed"
      // The contradiction the operator has to see to act: the gate reported, this lane did not accept it.
      ? `its latest row reads ${carrier} — the gate reported, but this lane does not accept that answer as approval`
      : `its latest row reads ${carrier}`;
  return `Cannot reconcile ${id}: required pre-merge gate '${detail.gateId}' is ${detail.gateState}; ${rowClause}. `
    + `Reconcile never fabricates a verdict and never re-runs a gate — run '${detail.gateId}' or have an operator `
    + formatAuditedBypassClause(id) + `; `
    + `this refusal is also on this task's History.`;
}

/*
FNXC:CompleteLaneGateEvidenceRefusal 2026-12-20-02:19 (RUFU-1171):
Pure renderer for the `complete-lane-gate-evidence` reconcile refusal, extracted so the sentence
can be asserted without booting a store. Names the same three reachable surfaces as the
workflow-approval-blocked arm through the shared `formatAuditedBypassClause` helper (D4).
*/
export function formatCompleteLaneGateEvidenceRefusal(id: string): string {
  return `Cannot reconcile ${id}: the card already sits in its complete column while a gate its workflow requires has no approving evidence there. Reconcile never moves a card backward out of a terminal lane and never fabricates a verdict — run the gate or have an operator ${formatAuditedBypassClause(id)}, and see this task's History for the finding.`;
}

/** Reconcile an in-review card after its already-landed branch was deliberately cleaned up. */
export async function runTaskReconcile(id: string, projectName?: string, options: { reopen?: boolean } = {}) {
  const context = await resolveBoardContext(projectName, id, true, "resolve project");
  /*
  FNXC:HostDotenvBackendGuard 2026-12-12-17:40 (RUFU-795, unified by RUFU-997):
  RUFU-795's third operator channel: `fn task reconcile` used to print nothing until the reconciliation
  itself answered, so a process that died before the store read left no trace at all. The target line
  (project routing, one format shared with create/duplicate/refine) goes to stderr BEFORE any store
  read, on every outcome; the backend half RUFU-795 printed here from a FRESH `resolveBackend()` call
  is now the unified `Board:` line the write gate prints from the BACKEND THE STORE ACTUALLY BOOTED
  WITH (`context.backend`), so the sentence can never name a backend the opened store disagrees with.
  Their absence is therefore itself the evidence that the process died before resolution.
  */
  console.error(reportCardRouting(context));
  try {
    /*
    FNXC:WorkflowRecovery 2026-09-17-06:00 (FN-9304):
    This CLI is a separate process, so its in-memory session/executor registries are structurally
    empty and cannot themselves prove idleness. Leave every liveness and compare-and-set decision to
    `SelfHealingManager.reconcileLandedReviewTask`, the single durable fence shared with the
    self-healing sweep, so the CLI and the engine can never disagree about what "landed" means.

    FNXC:MergeRebuild0919 2026-09-19-21:45:
    Both lines added this function independently; the bodies are identical apart from comment vintage and the
    three-way `live` test, so canonical's newer (2026-09-17) wording wins here and ours contributed nothing beyond it.
    FNXC:PostMergeRecovery 2026-10-01-07:12 (FN-9442):
    A successful manual reconciliation can resume a missing required post-merge gate instead of
    completing the card. Report that recovery as success so the CLI does not misclassify it as an error.
    */
    const manager = new SelfHealingManager(context.store, { rootDir: context.projectPath });
    /*
    FNXC:LandedTruthReopen 2026-11-06-10:20 (RUFU-702):
    The two landed-truth surfaces, both keyed to the SAME classifier the automatic census uses, so the
    sentence printed here is the sentence `--reopen` would have acted on.

    `--reopen` acts on exactly one named card and nothing else; the automatic census stays report-only
    because lifecycle containment (FN-207/FN-217) forbids an automatic move backward out of a terminal lane.
    Without the flag, a card already sitting in a terminal lane is asked the delivery question before it is
    reconciled, because `reconcileLandedReviewTask` would otherwise answer `already-complete` for a card the
    repository says was never delivered — the exact disagreement RUFU-702 exists to close. A verdict this
    process cannot measure (`deferred`, or a store too thin to resolve the lane vocabulary) changes nothing:
    the command behaves as it did before this flag existed.
    */
    if (options.reopen) {
      await reportLandingProofReopen(manager, id, context);
      return;
    }
    const truth = await manager.describeLandedTruth(id).catch(() => ({ state: "unknown" as const }));
    if (truth.state === "refused") {
      console.error(`${id}: ${truth.sentence}`);
      console.error(`Nothing was reconciled or moved — a card whose own default branch refuses its recorded delivery is not a landed card. Reopen exactly this card with: fn task reconcile ${id} --reopen`);
      await closeBoardContextAndExit(context, 1);
      return;
    }
    const result = await manager.reconcileLandedReviewTask(id, { source: "manual", requireAutoMergeEligible: false });
    if (result.outcome === "reconciled") {
      console.log(`Reconciled ${id}: landed ${result.sha} via ${result.strategy} on ${result.baseBranch}; card moved to complete.`);
      return;
    }
    if (result.outcome === "resumed") {
      console.log(`Resumed ${id}: required post-merge evidence gate ${result.gateId} was re-seeded.`);
      return;
    }
    /*
    FNXC:WorkspaceLandedReconcile 2026-11-01-08:27 (RUFU-357):
    The commit-free workspace discharge has its own sentence because the singular success line
    claims a SHA and a merge strategy this card does not have: every repository was proven
    zero-ahead (or landed) against its OWN base and no commit was authored. Naming the bases is the
    per-repo mergeTargetBranch provenance; "no commit authored" keeps the claim honest.
    */
    if (result.outcome === "workspace-discharged") {
      const repoClause = result.repos
        .map((repo) => `${repo.repo} ${repo.basis}${repo.landedSha ? ` at ${repo.landedSha.slice(0, 8)}` : ""} on ${repo.baseBranch}`)
        .join("; ");
      console.log(`Discharged ${id}: ${result.dischargedCount}/${result.repoCount} repositories proven commit-free (${repoClause}); card moved to complete, no commit authored.`);
      return;
    }
    /*
    FNXC:ZeroCommitEmptyInputContentProof 2026-11-03-18:35 (RUFU-384):
    The SINGULAR commit-free discharge gets its own sentence for exactly RUFU-357's reason: the singular
    success line below prints `Merged ${id} at <sha> via <strategy>`, and this card authored neither. Before
    this arm existed, `fn task reconcile RUFU-365` printed the `not-landed` refusal here — "no commit with
    Fusion-Task-Id: … was found on main" — forever, on a card that was never going to produce one. The word
    "Discharged" now matches the workspace lane's vocabulary, and "no commit authored" keeps the claim honest.
    The basis names the proof rather than a sha, because the basis IS the proof.
    */
    /*
    FNXC:ZeroCommitWorkspaceDelivery 2026-11-14-02:05 (RUFU-599):
    The recorded-delivery closeout has its own sentence for RUFU-357's reason plus one of its own: the two
    arms above name what THIS run measured, and this arm reports what the land lane recorded — so there is
    no base branch to print (none was resolved here) and the honest clause is the recorded basis plus the
    empty post-merge-evidence question. "no gate waived" is load-bearing: the close is a delivery verdict,
    not an approval, and an operator reading it must not conclude a reviewer was skipped.
    */
    if (result.outcome === "workspace-delivery-closed") {
      const repoClause = result.repos.map((repo) => `${repo.repo} ${repo.basis}`).join("; ");
      console.log(`Closed ${id}: recorded commit-free workspace delivery (${result.dischargedCount}/${result.repoCount} repositories proven zero-ahead: ${repoClause}) with no required post-merge evidence outstanding; card moved to complete, no commit authored, no gate waived.`);
      return;
    }
    if (result.outcome === "zero-commit-discharged") {
      console.log(`Discharged ${id}: zero-commit delivery authorized and Code Review approved over the canonical empty review input on ${result.baseBranch} (basis: ${result.basis}); card moved to complete, no commit authored.`);
      return;
    }
    if (result.outcome === "already-complete") {
      /*
      FNXC:UnrunPostMergeGateRecovery 2026-09-25-15:35 (RUFU-306):
      "already complete" is only true when nothing is outstanding. A merge-confirmed card still in
      the review lane with an unreported required gate is NOT complete, and saying otherwise sent the
      operator away from the real blocker — RUFU-220 had 1561 insertions on `main`, its row still
      `in-review/failed`, and two CLI runs both reporting there was nothing to do.
      */
      if (result.postMergeEvidence?.pending) {
        console.error(`${id} is NOT complete: the merge is confirmed but its required post-merge evidence gate has not reported (${result.postMergeEvidence.reason}). The card stays in review until that gate runs.`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
      console.log(`${id} is already complete; no reconciliation was needed.`);
      return;
    }
    if (result.outcome === "not-landed") {
      console.error(`Cannot reconcile ${id}: no commit with Fusion-Task-Id: ${id} (or its lineage trailer) was found on ${result.baseBranch}. Reconcile never fabricates an approval.`);
    } else if (result.outcome === "raced") {
      console.error(`Cannot reconcile ${id}: the card changed while reconciling (${result.reason}); retry.`);
    } else {
      const live = result.reason === "live-session" || result.reason === "executing" || result.reason === "checkout-leased";
      /*
      FNXC:WorkspaceLandedReconcile 2026-11-01-08:27 (RUFU-357):
      The unconfirmed workspace refusal must never collapse to the bare word: every repository is
      named with its basis and, where git counted them, its unique commits — e.g.
      `Cannot reconcile SANE-463: workspace (lager-2026 ahead 1; lager-manager zero-ahead).`
      The mergeConfirmed class carries no `repos` detail and keeps the old sentence byte-identically.
      */
      const repoClause = result.repos && result.repos.length > 0
        ? ` (${result.repos.map((repo) =>
            `${repo.repo} ${repo.basis}${typeof repo.uniqueCommitCount === "number" && (repo.basis === "ahead" || repo.basis === "reverted") ? ` ${repo.uniqueCommitCount}` : ""}`,
          ).join("; ")})`
        : "";
      /*
      FNXC:ZeroCommitWorkspaceDelivery 2026-11-02-21:50 (RUFU-451):
      This one refusal has no repository list to name — the card declared no repository at all — so the bare
      code would read as a bug in the tool rather than as the door's answer. The sentence says which proof was
      missing and what to do: the shared zero-commit door (required pre-merge gate evidence, plus the workspace
      tree holding no uncommitted work) refused, and that door's own sentence is on the card's History.
      */
      if (result.reason === "workspace-obligation-free-unproven") {
        console.error(`Cannot reconcile ${id}: the card declares zero commits and names no repository, and the zero-commit delivery door refused to confirm that — a required pre-merge gate has no approving result, the workspace tree holds work the row does not declare, or the row itself still records modified files. See this task's History for the door's reason.`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
      /*
      FNXC:CompleteLaneBoundary 2026-11-08-15:16 (RUFU-349, Code Review finding P2):
      The bare code would read as a tool bug: this refusal means the card is ALREADY in its terminal column
      and a gate its own workflow requires still owes a result there, so reconciliation refuses rather than
      haul it backward — the movement lifecycle containment forbids, not a fence this command could open.
      Name the column so the operator goes to the card instead of retrying the command.
      */
      if (result.reason === "complete-lane-gate-evidence") {
        console.error(formatCompleteLaneGateEvidenceRefusal(id));
        await closeBoardContextAndExit(context, 1);
        return;
      }
      /*
      FNXC:ApprovalRefusalCarrier 2026-11-21-14:30 (RUFU-1097):
      The bare token was the whole answer, and RUFU-718 proves a token is not an answer. The card sat
      `in-review` with `plan-review` = `passed` and Code Review operator-bypassed, and every retry printed
      `Cannot reconcile RUFU-718: workflow-approval-blocked.` — naming no gate and hiding the one fact that
      makes the refusal actionable: the gate's own row says `passed` while the door says it is not approved.
      That is the difference between "go run a review" and "this lane does not accept the answer your gate
      already gave", and only the operator can tell which one they are holding.

      So name the gate and quote the row the authority selected. Both come from the engine's derivation
      (`resolvePreMergeGateApprovalDetail`) — the CLI re-derives no gate logic of its own, and says nothing
      it cannot support when the refusal named no gate (that case falls through to the sentence below,
      byte-identical).
      */
      if (result.reason === "workflow-approval-blocked" && result.approvalDetail) {
        console.error(formatApprovalBlockerRefusal(id, result.approvalDetail));
        await closeBoardContextAndExit(context, 1);
        return;
      }
      /*
      FNXC:LandedReviewReconcile 2026-12-04-06:40 (RUFU-653):
      A card that resolves on no board read used to print `Cannot reconcile <id>: not-in-review.` — a sentence
      about a lane, for a row that is not anywhere. Naming a lane is worse than useless here: it sends the
      operator to look for the card on the board instead of at the one question that matters, which of the two
      happened to it. The remedy is the reconcile-side question RUFU-283's sweep exists to answer — is this
      card's work still unmerged — so the sentence names where that answer is recorded, and deliberately
      names no command: the census is an operator surface, not something this loop can run, and RUFU-540's
      rule is that an agent-facing line pointing at an action nobody in the loop can perform is a loop.
      */
      if (result.reason === "task-not-found") {
        console.error(`Cannot reconcile ${id}: no task row exists for this id on this board, so there is no lane to reconcile it from. Nothing was moved or written. If this card was deleted, its branch and any unmerged commits on it are reported by the landed-truth census (board: Diagnostics → landed-truth reconciliation); check there before concluding the work was delivered.`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
      console.error(`Cannot reconcile ${id}: ${result.reason}${repoClause}${live ? "; something is still working on this task" : ""}.`);
    }
    await closeBoardContextAndExit(context, 1);
  } finally {
    await closeProjectStore(context).catch(() => undefined);
  }
}

/*
FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
`fn task workspace-restore <id>` — the named operator verb for the member-restore fence. Measured
motivation: SANE-399/SANE-484's member worktree directories were reclaimed, the merge door refused
`workspace-member-worktree-missing:<member>` forever, and `fn task reconcile` answered only
`Cannot reconcile <id>: workspace` — no verb could supply the member. This command calls the SAME
fence the automatic sweep calls (SelfHealingManager.restoreWorkspaceMemberWorktrees), prints ONE
verdict line per member, and exits non-zero when any member was refused. It attaches the card's
existing `fusion/<id>` branch; it never creates a fresh branch and never moves the card.
*/
export async function runTaskWorkspaceRestore(id: string, projectName?: string) {
  const context = await resolveBoardContext(projectName, id, true, "resolve project");
  // FNXC:HostDotenvBackendGuard 2026-12-12-17:40 (RUFU-795, unified by RUFU-997): the ad-hoc fresh-`resolveBackend()`
  // backend line is replaced by the unified `Board:` line the write gate prints from `context.backend`.
  console.error(reportCardRouting(context));
  try {
    const manager = new SelfHealingManager(context.store, { rootDir: context.projectPath });
    const verdicts = await manager.restoreWorkspaceMemberWorktrees(id, { source: "manual" });
    let refused = false;
    for (const verdict of verdicts) {
      if (verdict.outcome === "restored") {
        console.log(`${verdict.repoRelPath}: restored — branch attached unchanged at ${verdict.worktreePath}.`);
      } else if (verdict.outcome === "skipped") {
        console.log(`${verdict.repoRelPath}: skipped (${verdict.refusalCode ?? "worktree-live"}) — the member checkout is live; nothing was touched.`);
      } else {
        refused = true;
        console.error(`${verdict.repoRelPath}: refused (${verdict.refusalCode}).`);
      }
    }
    if (refused) {
      console.error(`Cannot restore ${id}: at least one member was refused; each line above names its fixed code. The remedy for \`member-branch-absent\` is the operator's — the branch is gone and nothing recreates it. No branch was created, no card was moved.`);
      await closeBoardContextAndExit(context, 1);
      return;
    }
    await closeBoardContextAndExit(context, 0);
  } finally {
    await closeProjectStore(context).catch(() => undefined);
  }
}

/*
FNXC:LandedTruthReopen 2026-11-06-10:20 (RUFU-702):
Reports `fn task reconcile <id> --reopen`, which reopens exactly one card whose recorded delivery its own
default branch refuses. Every arm states what the repository measured, because the operator's judgement is
the only authority this move has: `proven` means the board is right and the card stays closed, `deferred`
means git could not be consulted — which is never evidence of a false landing — and only a refusal moves
anything. Exit codes follow the rest of the command: 0 when the command did what was asked or proved there
was nothing to do, 1 when the card was not reopened.
*/
async function reportLandingProofReopen(
  manager: SelfHealingManager,
  id: string,
  context: ProjectContext,
): Promise<void> {
  const result = await manager.reopenUnprovenLandedTask(id);
  switch (result.outcome) {
    case "reopened": {
      console.log(`Reopened ${id}: ${result.fromColumn} → ${result.toColumn}. Its recorded delivery is not substantiated by \`${result.integrationBranch}\` (${result.refusalCode}${result.conflictCount !== null ? `, ${result.conflictCount} merge conflicts against it` : ""}); the work stays on \`${result.branchRef ?? "no recorded branch"}\` for re-delivery.`);
      await closeBoardContextAndExit(context, 0);
      return;
    }
    case "proven":
      console.log(`${id} stays closed: its recorded commit IS on \`${result.integrationBranch}\` (proof: ${result.proofKind}). Nothing was reopened.`);
      await closeBoardContextAndExit(context, 0);
      return;
    case "deferred":
      console.error(`Cannot reopen ${id}: the landing could not be measured (${result.reason}). A deferral is not evidence of a false landing, so nothing was moved.`);
      await closeBoardContextAndExit(context, 1);
      return;
    case "refused": {
      const sentences: Record<string, string> = {
        "not-found": `${id} was not found on this board.`,
        "not-in-complete-lane": `${id} is not in a completed lane, so there is no landed claim to reopen. Use \`fn task reconcile ${id}\` to reconcile a review-lane card.`,
        "no-landing-claim": `${id} records no landed commit, so there is no delivery claim to disprove and nothing to reopen.`,
        "engine-paused": "The engine is paused; nothing was moved.",
        "no-reopen-target": "This card's workflow declares no planning lane to reopen into, so the move has no legal target.",
        "move-rejected": `The board refused the move${result.detail ? `: ${result.detail}` : ""}.`,
      };
      console.error(`Cannot reopen ${id}: ${sentences[result.reason] ?? result.reason}`);
      await closeBoardContextAndExit(context, 1);
      return;
    }
  }
}

export async function runTaskMerge(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): resolve context ONCE.
  const context = await resolveBoardContext(projectName, id, true, "resolve project");
  const store = context.store;
  const projectPath = context.projectPath;
  const abortController = new AbortController();
  let wroteLocalMergeStamp = false;
  let handlingSignal = false;
  let handlersInstalled = false;
  let storeClosed = false;
  let signalShutdown: Promise<void> | undefined;

  const closeStoreOnce = async () => {
    if (storeClosed) return;
    storeClosed = true;
    await closeProjectStore(context).catch(() => undefined);
  };

  /*
  FNXC:MergeReliability 2026-08-20-02:41:
  Authorization B requires proof that this one-shot process wrote the stamp; a signal can arrive
  after handlers install but before a merge body claims anything. Observe a successful local
  `merging` write instead of inferring ownership from an indistinguishable row status, so cleanup
  cannot clear another process's fresh generation. A write whose database outcome is unknown stays
  unowned and is recoverable later only through authorization C's age evidence.
  */
  const mergeStore = new Proxy(store, {
    get(target, property) {
      if (property === "updateTask") {
        return async (...args: Parameters<TaskStore["updateTask"]>) => {
          const result = await target.updateTask(...args);
          const patch = args[1];
          if (args[0] === id && patch?.status === "merging") wroteLocalMergeStamp = true;
          return result;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TaskStore;

  const removeSignalHandlers = () => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.off(signal, onSignal);
    handlersInstalled = false;
  };
  const onSignal = (signal: NodeJS.Signals) => {
    if (handlingSignal) return;
    handlingSignal = true;
    const exitCode = signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129;
    // FNXC:MergeReliability 2026-08-20-02:00: A signal can make the merge body reject
    // before its owner-clear settles. Share this promise with catch so only the signal
    // path exits and it cannot terminate before authorization-B cleanup commits.
    signalShutdown = (async () => {
      abortController.abort();
      if (wroteLocalMergeStamp) {
        await clearOwnedMergeStamp(store, id, "MergeAborted").catch(() => undefined);
      }
      await closeStoreOnce();
      removeSignalHandlers();
      process.exit(exitCode);
    })();
  };

  console.log(`\n  Merging ${id} with AI...\n`);

  try {
    /*
    FNXC:MergeReliability 2026-08-20-02:00:
    Authorization C applies before this one-shot CLI claims a merge: residue may belong to a hard-
    killed process, so age evidence (not an indistinguishable `merging` compare) is required.
    */
    if (await reconcileUnownedStaleMergeStamp(store, id)) {
      console.log("  Cleared an age-proven stale merge status before claiming the task.");
    }

    /*
    FNXC:MergeReliability 2026-08-20-02:00:
    Terminal closure is a named interruption. Unlike long-lived serve/dashboard/daemon processes,
    this foreground command handles SIGHUP by aborting, owner-clearing (authorization B), closing,
    and exiting 129; ignoring it would leave an invisible detached merge and Node otherwise exits.
    */
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, onSignal);
    handlersInstalled = true;

    const mergeTaskRecord = await store.getTask(id).catch(() => null);
    const isWorkspaceMerge = !!mergeTaskRecord && isWorkspaceTask(mergeTaskRecord);
    if (isWorkspaceMerge) {
      const workspaceResult = await withWorkspaceMergeDispatchLease(mergeStore, id, (workspaceDispatchFence) =>
        landWorkspaceTask(mergeStore, mergeTaskRecord!, projectPath, {
          onAgentText: (delta) => process.stdout.write(delta),
          signal: abortController.signal,
          workspaceDispatchFence,
          manual: true,
        }),
      );
      console.log();
      for (const repo of workspaceResult.repos) {
        const label = repo.status === "landed" ? `landed ${repo.landedSha?.slice(0, 8) ?? ""} → ${repo.integrationBranch}` : repo.status === "empty" ? "no net changes" : `failed: ${repo.error ?? "unknown"}`;
        console.log(`  ${repo.status === "failed" ? "✗" : "✓"} ${repo.repo}: ${label}`);
      }
      const workspaceMerged = workspaceResult.allLanded && workspaceResult.finalized;
      console.log(`\n  ${workspaceMerged ? "✓ All sub-repos landed — task finalized to done" : workspaceResult.allLanded ? `✗ Merge blocked — ${workspaceResult.finalizeBlockedReason ?? "workspace finalize was blocked"} (task moved back with progress preserved)` : "✗ Partial land — see failures above (task remains in review; landed repos stay landed locally)"}\n`);
      if (!workspaceMerged) await closeBoardContextAndExit(context, 1);
      return;
    }

    /*
    FNXC:GrokCliRouting 2026-07-15-10:17:
    `fn task merge` is a bare CLI door: ProjectContext only has store/path, not a live ProjectEngine, so no engine.getPluginRunner() is available. Do not invent a full PluginRunner bootstrap here (that belongs to InProcessRuntime / ProjectEngineManager). Omitting pluginRunner is intentional — grok-cli/no-key merge selections surface the dual-remediation error. Engine-backed merge already forwards this.getPluginRunner().

    FNXC:GrokCliRouting 2026-08-23-16:30:
    RESTORED, NOT REWRITTEN. FN-9167's merge-stamp work replaced this comment block wholesale while
    leaving the behavior it documents untouched (no `pluginRunner` is forwarded below), so the
    routing decision lost its only record. `grok-runtime-bootstrap.test.ts` pins it here for exactly
    that reason.
    */
    const result = await runAiMerge(mergeStore, projectPath, id, {
      onAgentText: (delta) => process.stdout.write(delta),
      signal: abortController.signal,
    });
    console.log();
    if (result.merged) {
      console.log(`  ✓ Merged ${result.task.id}`);
      console.log(`    Branch:   ${result.branch}`);
      console.log(`    Worktree: ${result.worktreeRemoved ? "removed" : "not found"}`);
      console.log(`    Branch:   ${result.branchDeleted ? "deleted" : "kept"}`);
    } else console.log(`  ✓ Closed ${result.task.id} (${result.error})`);
    console.log("    Status:   done\n");
  } catch (err) {
    // FNXC:MergeReliability 2026-08-20-02:27: A signal owns shutdown once installed;
    // await its cleanup promise rather than racing a generic exit(1) against its clear.
    if (signalShutdown) {
      await signalShutdown;
      return;
    }
    abortController.abort();
    if (wroteLocalMergeStamp) await clearOwnedMergeStamp(store, id, "MergeAborted");
    console.error(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`);
    await closeBoardContextAndExit(context, 1);
  } finally {
    if (handlersInstalled) removeSignalHandlers();
    await closeStoreOnce();
  }
}

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/x-toml",
  ".csv": "text/csv",
  ".xml": "application/xml",
};

export async function runTaskAttach(id: string, filePath: string, projectName?: string) {
  const { readFile } = await import("node:fs/promises");
  const { basename, extname } = await import("node:path");
  const { resolve } = await import("node:path");

  const resolvedPath = resolve(filePath);
  const filename = basename(resolvedPath);
  const ext = extname(filename).toLowerCase();
  const mimeType = MIME_TYPES[ext];

  if (!mimeType) {
    console.error(`Unsupported file type: ${ext}`);
    console.error(`Supported: ${Object.keys(MIME_TYPES).join(", ")}`);
    process.exit(1);
  }

  let content: Buffer;
  try {
    content = await readFile(resolvedPath);
  } catch {
    console.error(`Cannot read file: ${filePath}`);
    process.exit(1);
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): the file read happens
  // BEFORE store resolution (as before), so only the single board write
  // (`addAttachment`) needs retry+close.
  await withBoardWrite(projectName, { id, action: "attach file" }, async (context) => {
    const attachment = await context.store.addAttachment(id, filename, content, mimeType);

    const sizeKB = (attachment.size / 1024).toFixed(1);
    console.log();
    console.log(`  ✓ Attached to ${id}: ${attachment.originalName}`);
    console.log(`    File: ${attachment.filename} (${sizeKB} KB)`);
    console.log(`    Path: .fusion/tasks/${id}/attachments/${attachment.filename}`);
    console.log();
  });
}

export async function runTaskPause(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "pause task" }, async (context) => {
    const task = await context.store.pauseTask(id, true, undefined, { userPaused: true });

    console.log();
    console.log(`  ✓ Paused ${task.id}`);
    console.log();
  });
}

export async function runTaskUnpause(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "unpause task" }, async (context) => {
    const snapshot = await context.store.getTask?.(id);
    /*
    FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
    The store refuses to lift a closure park, so printing `✓ Unpaused` over an unchanged row would be
    the worst possible output: the operator would believe the card is live, and the fence would stay
    standing with no evidence that the attempt happened. Name the door that actually clears it.
    */
    if (snapshot && isOperatorClosureDisposition(snapshot)) {
      console.log();
      console.log(`  ⛔ ${id} is parked as Blocked for operator closure (${OPERATOR_CLOSE_REQUIRED}) and stays parked.`);
      console.log(`     ${OPERATOR_CLOSURE_CLEAR_ACTION}`);
      console.log();
      return;
    }
    const task = snapshot
      ? await context.store.pauseTask(id, false, undefined, { expectedUpdatedAt: snapshot.updatedAt })
      : await context.store.pauseTask(id, false);

    console.log();
    console.log(`  ✓ Unpaused ${task.id}`);
    console.log();
  });
}

/*
FNXC:TaskQueueOrder 2026-12-07-23:22 (operator directive: the CEO/escalation lane needs the FN-509 Boost lever from the CLI):
Boost (`POST /tasks/:id/boost`) existed only on the dashboard HTTP surface, so an agent session or a
shell operator could not move a card to the head of its queue even though the durable rank, the shared
admission comparator and every refusal were already built. This command is a THIN TRANSPORT over the
same core seams the dashboard route uses — `resolveWorkflowIrForTask`, `resolveColumnFlags`,
`resolveQueuePresence` and `store.boostTask` — so a CLI boost and a board click cannot disagree about
which lanes have a queue. It changes nothing else: no work starts, no column moves, no pause lifts.
*/
export async function runTaskBoost(id: string, projectName?: string) {
  await withBoardWrite(projectName, { id, action: "boost task" }, async (context) => {
    const store = context.store;
    const task = await store.getTask?.(id);
    if (!task) {
      console.log();
      console.log(`  ⛔ Task ${id} not found.`);
      console.log();
      process.exitCode = 1;
      return;
    }

    const selection = await store.getTaskWorkflowSelectionAsync?.(task.id);
    const workflowId = selection?.workflowId ?? (await store.getDefaultWorkflowId?.()) ?? "builtin:coding";

    /*
    The lane verdict comes from the SAME core resolver the dashboard route consumes. An unresolved
    column refuses (`unresolved`): showing a success we cannot prove is worse than a refusal, because
    the store would answer the same way under its lock.
    */
    const ir = await resolveWorkflowIrForTask(store, task.id);
    const columns = ir.version === "v2" ? ir.columns : undefined;
    const column = columns?.find((c) => c.id === task.column);
    let columnFlags: ReturnType<typeof resolveColumnFlags> | undefined;
    if (column) {
      const intakeTrait = (column.traits ?? []).find((trait) => trait.trait === "intake");
      const manualIntake = (intakeTrait?.config as { autoTriage?: boolean } | undefined)?.autoTriage === false;
      columnFlags = { ...resolveColumnFlags(column), ...(manualIntake ? { manualIntake: true } : {}) };
    }
    const lanePresence = resolveQueuePresence({
      column: task.column,
      ...(columnFlags ? { columnFlags } : {}),
      isActive: false,
      isDeleted: Boolean(task.deletedAt),
    });
    if (!lanePresence.hasQueue) {
      console.log();
      console.log(`  ⛔ ${id} cannot be boosted: ${lanePresence.reason ?? "no-queue"}.`);
      console.log();
      process.exitCode = 1;
      return;
    }

    // One-shot CLI invocations mint a fresh idempotency key; a retried HTTP call reuses its own.
    const requestId = `cli-${id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const outcome = await store.boostTask(id, { requestId, workflowId });
    if (!outcome.ok) {
      console.log();
      console.log(`  ⛔ ${id} was not boosted: ${outcome.reason}.`);
      console.log();
      process.exitCode = 1;
      return;
    }

    console.log();
    console.log(`  ✓ Boosted ${id} to the head of its queue.`);
    console.log(`    The lane admits it first when a slot frees. Boost starts no work, moves no column, and lifts no pause.`);
    console.log();
  });
}

export async function runTaskMove(id: string, column: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (generalized by FN-7734's
  // `withBoardWrite`): same rationale as runTaskShow above — wrap project/
  // store resolution (`getBoardCommandContext`, which can itself hit
  // `database is locked` inside `TaskStore.init()`) AND the write in one
  // retryable unit, closing the resolved store in an inner `finally` on
  // every attempt. Only `database is locked`/SQLITE_BUSY|LOCKED errors are
  // retried; a genuinely invalid move (bad column, missing task) propagates
  // immediately without looping.
  /*
  FNXC:TaskMovement 2026-07-26-12:35:
  `fn task move` is a human board action and must carry `moveSource: "user"` like
  the dashboard's move route. Without it, moveTask defaulted the source to
  "engine", so an in-progress → todo move from the CLI skipped the
  disposeTaskBeforeMove hard-cancel seam — the board showed Todo while the
  agent session kept running (Move-Task contract violation).
  */
  await withBoardWrite(projectName, { id, action: "move task" }, async (context) => {
    /*
    FNXC:PlanPremises 2026-09-13-05:28:
    Column ids do not imply lifecycle roles: a custom workflow may assign countsTowardWip to a
    legacy-looking id such as todo or review. Resolve the task and workflow before any raw move so
    every first planning-to-WIP admission reaches the canonical premise gate.
    */
    const current = await context.store.getTask(id);
    if (!current) throw new Error(`Task not found: ${id}`);
    const workflowResolution = await resolveWorkflowIrForTaskWithProvenance(context.store, id);
    /*
    FNXC:PlanPremises 2026-09-13-05:43:
    A named workflow that cannot be read must fail closed. Treating its default-workflow fallback as
    authoritative can misclassify a custom WIP column as a harmless raw move and bypass premise admission.
    A genuinely absent selection may still use the configured default workflow.
    */
    if (workflowResolution.source === "default" && workflowResolution.selectionAbsent !== true) {
      throw new Error("The task workflow is temporarily unavailable. Retry this move.");
    }
    const ir = workflowResolution.ir;
    if (!workflowHasColumn(ir, column)) {
      console.error(`Invalid column: ${column}`);
      console.error(`Valid columns: ${ir.version === "v2" ? ir.columns.map((candidate) => candidate.id).join(", ") : COLUMNS.join(", ")}`);
      process.exit(1);
    }
    // Classified once per command so the write and the terminal read-back can never disagree.
    const caller = cliMoveCallerOptions();
    let task;
    if (isFirstPlanningToWipAdmission(ir, current.column, column)) {
      const settings = await context.store.getSettings();
      const rootDir = context.store.getRootDir();
      const allocateWorktree = (reservedNames: Set<string>) =>
        current.repositoryScope?.confirmedBy === "workspace"
          ? null
          : planTaskWorktreePath(current, rootDir, reservedNames, settings);
      const admission = await admitTaskToWip(
        context.store,
        { now: () => Date.now(), allocateWorktree: (_task, reservedNames) => allocateWorktree(reservedNames) },
        current,
        column,
        ir,
        { expectedColumn: current.column, moveSource: "user", workflowMoveSource: "cli-plan-premise-release" },
      );
      /*
      FNXC:ExecutionAdmissionReason 2026-10-18-10:01 (RUFU-718):
      `admission.detail` is now the reason-bearing sentence (which gate, and what happens next), so it
      is what the operator reads. The `Execution admission refused: <code>` form survives only as the
      fallback for a refusal with no sentence at all — printing the wire code when a named cause
      exists is the defect this line had to keep working.
      */
      if (!admission.released) throw new Error(admission.detail ?? `Execution admission refused: ${admission.rejection ?? "release-gate"}`);
      task = admission.task;
    } else {
      /*
      FNXC:CompleteColumnGateEvidence 2026-10-11-19:56 (RUFU-406):
      `moveSource: "user"` stays exactly as written above — it is the INTENT contract (a CLI move is a
      board action, and the hard-cancel/approval-hold consumers key off that stamp). What RUFU-406 adds is
      the PRINCIPAL beside it: measured 2026-09-29, an agent's `fn task move` carried the same `"user"`
      stamp into the terminal lane (RUFU-389) and the durable record could not tell that shell from a
      human's. The classifier never changes the verdict — a card without gate evidence is refused for an
      agent exactly as for an operator — it only makes the refusal readable afterwards.
      */
      task = await context.store.moveTask(id, column as Column, { moveSource: "user", ...caller });
    }
    console.log();
    console.log(`  ✓ Moved ${task.id} → ${columnLabel(task.column)}`);
    /*
    FNXC:CompleteColumnGateEvidence 2026-10-11-20:10 (RUFU-406):
    A close that came from an agent shell says so on the terminal. RUFU-389's card was closed by an agent
    through `fn task move` while the durable record said `moveSource: "user"`, so nothing on the operator's
    screen distinguished a human close from an agent close; this line is that distinction at the moment it
    is still cheap — after the write, on the only lane where gate evidence is demanded (the `complete`
    trait, not the literal id `done`). It is display-only: the classifier cannot and does not influence the
    verdict, and an unmarked (genuinely human) shell prints nothing extra, so shipped output is unchanged
    for the operator who was always the one moving cards by hand.
    */
    if (caller.moveCallerSurface === "agent-cli" && columnHasFlag(ir, column, "complete")) {
      console.log(`  · closed by: agent shell${caller.moveCallerPrincipal?.sessionId ? ` (session ${caller.moveCallerPrincipal.sessionId})` : ""}`);
    }
    /*
    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The move is SAVED at this point (the ✓ line above already printed). If the store's post-commit
    History read degraded, the classification rides the returned task and prints here as the second
    fact - never as a non-zero exit, which would be indistinguishable from a failed move and invite a
    second write. A healthy move prints nothing extra and exits 0 exactly as before.
    */
    reportTaskLogReadDegradation(task);
    console.log();
  });
}

/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
`fn task close-outside <id> --reason "<why>" --comment <operatorCommentId>` is the operator's verb for a
card whose work was delivered outside the Fusion workflow. It exists because the two alternatives were
both wrong: `fn task move <id> done` is refused by the complete-lane gate-evidence guard (a card delivered
elsewhere has no gate rows by construction), and soft delete — what operators do today — removes the card
from EVERY board read, so `done` never shows the work that really shipped.

It is a SIBLING verb, never a `fn task move` flag: `move` is a bare column write and this command owns an
authorization ladder. It is also principal-scoped in the one direction the transport can prove — a shell
with an agent marker is refused with the deterministic `principal-not-authorized` sentence, because the
marker carries no durable agent id and the CLI must not invent an identity to satisfy a policy check.
An agent that was asked to close a card carries it through `fn_task_close_external`, where the principal
is provable. Either way the store seam re-runs the whole ladder; this verb is not the authority.
*/
export async function runTaskCloseOutside(
  id: string,
  options: {
    reason?: string;
    comment?: string;
    approval?: string;
    chatCarry?: boolean;
    dryRun?: boolean;
    projectName?: string;
    /*
    FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
    The content-probe tier of the delivery ladder, named by the operator. A probe nobody named proves
    nothing: `trunkPath` must exist in the trunk tree, `trunkLiteral` must be found via `git grep -l -F`,
    `cardDocumentKey` must return content through the card's documents. Forwarded verbatim to the seam,
    which measures each named probe with the exit-code discipline (0 = present, 1 = absent, else
    unmeasurable).
    */
    deliveryProbe?: { trunkPath?: string; trunkLiteral?: string; cardDocumentKey?: string };
  },
) {
  /* Set inside the callback, reported after it: a failed discovery must not exit inside `withBoardWrite`,
     whose `finally` is what drains the audit sink. */
  let chatCarryFailure: string | null = null;
  await withBoardWrite(options.projectName, { id, action: "close outside the workflow" }, async (context) => {
    /*
    FNXC:CommentOrigin 2026-12-20-19:50 (RUFU-1269 remediation, code-review P0):
    The transport refusal FAILS CLOSED. cliMoveCallerOptions() used to answer "operator-cli" whenever
    the session markers were absent, and those markers are env vars the calling shell strips - so
    `env -u PI_SESSION_ID -u PI_SESSION_FILE -u FUSION_AGENT_SESSION fn task close-outside` walked past
    the agent-transport refusal. The refusal now keys on the comment ORIGIN classifier: only a positive
    interactive-terminal proof (TTY on both standard streams, no agent marker) is operator-terminal and
    may close. agent-shell keeps the original principal-not-authorized sentence byte-identical; anything
    else (unknown) is refused with a sentence that names the door a human can actually open. A
    --dry-run still writes nothing and stays open to every transport (RUFU-1278).
    */
    const origin = resolveCliCommentOrigin();
    /*
    FNXC:OutsideWorkflowClosure 2026-11-30-19:39 (RUFU-1278):
    The agent-transport refusal protects a WRITE, so it is scoped to the write. A `--dry-run` call writes
    no row, no lane crossing and no History line, and the principal question it asks has already been
    answered by the store's own ladder — refusing it would deny an agent the one thing that makes a
    refused batch diagnosable, while protecting nothing. The announcement below keeps the asymmetry
    visible: the dry run exercised the ladder, not the transport.
    */
    if (origin !== "operator-terminal" && options.dryRun !== true) {
      console.error(`  ✗ ${describeOutsideWorkflowClosureRefusal("principal-not-authorized", { taskId: id })}`);
      if (origin === "agent-shell") {
        console.error("    This shell is an agent transport and carries no durable agent id; use the fn_task_close_external tool, which can prove the principal.");
      } else {
        console.error("    This shell cannot prove a human principal: no agent marker and no interactive terminal. Run this command from an operator terminal, or post the request on the board.");
      }
      /*
      FNXC:OutsideWorkflowClosure 2026-12-01-16:35 (RUFU-1270):
      The refusal is recorded by the store before this exit, and the store's audit sink is drained by
      `closeProjectStore` in `withBoardWrite`'s `finally` — which `process.exit` skips. A refused attempt then
      printed `sink accepted=1 written=0 queued=1`: the row that exists to explain a 43-card batch died with
      the process, which is the same failure mode as an audit row with no addressee. The sanctioned exit for a
      path reached after context resolution closes the context first.
      */
      await closeBoardContextAndExit(context, 1);
      return; // unreachable; required so the union below stays narrowed (see the helper's FNXC note)
    }
    /*
    FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
    `--chat-carry` closes the card on the operator's OWN chat instruction, so a human at a terminal needs one
    command instead of "write a comment first" — his objection of 2026-12-01T15:33Z: "naco je tam ten moj
    approve ked uz raz som ta o to cez chat explicitne poziadal". Nothing is trusted from the command line: the
    message is DISCOVERED here and proved by core's `readOperatorChatCarry` against the durable row (role=user,
    no machine marker, this card named, closure verb, seven-day window). A human principal needs no
    session-agent binding — that arm exists to stop one agent quoting another agent's conversation, and this
    transport's principal is a human.
    */
    let discoveredChatCarry: string | null = null;
    if (options.chatCarry) {
      discoveredChatCarry = await discoverOperatorChatCarry(context.store, id);
      if (!discoveredChatCarry) {
        chatCarryFailure = `No qualifying operator chat instruction names ${id}. The search read the 10 most recently active conversations and up to 6 human turns each; every row had to be a human send (no auto-retry or restart-recovery marker), name this card, carry a closure verb (zavri/zatvor/uzavri/close), and be under seven days old.`;
        return;
      }
      console.log(`  · carried on operator chat message ${discoveredChatCarry}`);
    }
    const result = await context.store.closeTaskOutsideWorkflow({
      taskId: id,
      reason: options.reason ?? "",
      ...(options.dryRun ? { dryRun: true } : {}),
      ...(options.deliveryProbe ? { deliveryProbe: options.deliveryProbe } : {}),
      actor: { principal: `cli-operator:${process.env.USER ?? process.env.USERNAME ?? "unknown"}`, actorKind: "operator" },
      authorization: {
        ...(options.comment ? { operatorCommentId: options.comment } : {}),
        ...(options.approval ? { approvalRequestId: options.approval } : {}),
        ...(discoveredChatCarry ? { operatorChatMessageId: discoveredChatCarry } : {}),
      },
    });
    if ("wouldClose" in result) {
      console.log();
      console.log(`  ✓ Dry run: ${id} would close → ${columnLabel(result.toColumn)}${result.recordOnly ? " (record only; the card already stands in its complete lane)" : ""}`);
      if (result.proof.length === 0) {
        console.log("    no checkout leg is recorded, so the card owes nothing measurable from one");
      }
      for (const leg of result.proof) {
        console.log(`    leg ${leg.surface}${leg.repo ? ` (${leg.repo})` : ""}: ${leg.verdict}`);
      }
      /*
      FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
      The dry run prints the delivery verdict beside the leg proof — the tier that would stamp the
      record, in the same wording the History line uses. A dry run that reached the write site has
      already passed the delivery gate, so the verdict is proved; the union is still narrowed because
      the type carries both shapes.
      */
      if (result.delivery.proved) {
        console.log(`    delivery proof: ${result.delivery.tier} ${describeDeliveryEvidence(result.delivery.evidence)}`);
      } else {
        console.log(`    delivery proof: NOT PROVED (${result.delivery.code}): ${result.delivery.missing.join(", ")}`);
      }
      if (origin !== "operator-terminal") {
        console.log("    Nothing was written. A dry run proves the ladder's verdict, never the transport's authority to close.");
      }
      console.log();
      return;
    }
    if (!result.closed) {
      // The deterministic sentence, verbatim — the same wording the tool and the HTTP route print.
      console.error(`  ✗ ${result.sentence}`);
      /* FNXC:OutsideWorkflowClosure 2026-12-01-16:35 (RUFU-1270): same drain reason as the transport refusal —
         a refused close is exactly the record an operator needs, and a bare `process.exit` discarded it. */
      await closeBoardContextAndExit(context, 1);
      /* FNXC:CliTerminalExitNarrowing 2026-12-01-20:26 (RUFU-1270): without this `return` the drain fix silently
         cost `main` its typecheck — the success block below reads `result.toColumn`/`result.recordOnly`, and an
         awaited never-returning call does not narrow `result` to `closed: true`. */
      return; // unreachable; process.exit already ran
    }
    console.log();
    console.log(`  ✓ Closed ${id} → ${columnLabel(result.toColumn)} as delivered outside the workflow`);
    if (result.recordOnly) {
      console.log("    The card already stood in its complete lane; the closure record was written without a move.");
    }
    /*
    FNXC:OutsideWorkflowClosure 2026-12-20-00:40 (RUFU-1279):
    The live close prints the tier the record actually carries, so the terminal answers the same
    question the card's History line answers. Records written before the ladder carry no `delivery` —
    the line is omitted for them rather than invented.
    */
    if (result.record.delivery) {
      console.log(`    delivery proof: ${result.record.delivery.tier} ${describeDeliveryEvidence(result.record.delivery.evidence)}`);
    }
    /*
    FNXC:CommentOrigin 2026-12-20-18:25 (RUFU-1269):
    The success line names the provenance the gate actually consumed — the same fact the card's History
    line and the audit row carry — so the terminal answers "who authorized this?" without a board read.
    The comment arm records its origin; the approval-request and chat arms are named by their own
    reference, since they carry no origin field by design.
    */
    const closureAuthorization = result.record.authorization;
    if (result.record.authorizationOrigin) {
      console.log(`    authorization: comment ${closureAuthorization.operatorCommentId}, origin ${result.record.authorizationOrigin}`);
    } else if (closureAuthorization.operatorChatMessageId) {
      console.log(`    authorization: operator chat message ${closureAuthorization.operatorChatMessageId}`);
    } else if (closureAuthorization.approvalRequestId) {
      console.log(`    authorization: approval request ${closureAuthorization.approvalRequestId}`);
    }
    console.log();
  });
  /*
  FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
  The failed-search exit sits AFTER `withBoardWrite` returned, because the store's audit drain runs in that
  helper's `finally` and a `process.exit` issued inside its callback skips the drain — the defect measured on
  this card's own dry run (a refused attempt printed `sink accepted=1 written=0 queued=1`).
  */
  if (chatCarryFailure) {
    console.error(`  ✗ ${chatCarryFailure}`);
    process.exit(1);
  }
}

/*
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
Finds the operator's own instruction to close THIS card, newest first, out of the conversations the board
already stores. Deliberately narrow and deliberately bounded: ten most recently active sessions, six most
recent human turns each, and every candidate proved by core's reader rather than by a string match here — a
search that decided the arms itself would be a second opinion about the door, and this board has enough of
those. Worst case is ~60 primary-key reads on a verb an operator runs a handful of times a day.

A chat read that throws is treated as "no instruction found", never as a crash: `--chat-carry` is one way to
satisfy the human-reference arm, and a board whose chat store is unhealthy must still answer with the
ladder's own refusal instead of a stack trace. The three chat touches are injectable so the CLI contract
(nothing written without a proved row, the exit landing after the audit drain) is testable without a database.
*/
type OperatorChatCarryProbe = {
  listSessions: (layer: NonNullable<TaskStore["asyncLayer"]>) => Promise<Array<{ id: string }>>;
  listUserMessages: (layer: NonNullable<TaskStore["asyncLayer"]>, sessionId: string) => Promise<Array<{ id: string; role: string }>>;
  readCarry: typeof readOperatorChatCarry;
};

const liveOperatorChatCarryProbe: OperatorChatCarryProbe = {
  async listSessions(layer) {
    const chatStore = new ChatStore(layer);
    return chatStore.listSessions({ projectId: layer.projectId ?? undefined });
  },
  async listUserMessages(layer, sessionId) {
    const chatStore = new ChatStore(layer);
    const messages = await chatStore.getMessages(sessionId, { limit: 30, order: "desc" });
    return messages.filter((entry) => entry.role === "user");
  },
  readCarry: readOperatorChatCarry,
};

export async function discoverOperatorChatCarry(
  store: TaskStore,
  taskId: string,
  probe: OperatorChatCarryProbe = liveOperatorChatCarryProbe,
): Promise<string | null> {
  const layer = store.asyncLayer;
  if (!layer) return null;
  let sessions: Array<{ id: string }>;
  try {
    sessions = (await probe.listSessions(layer)).slice(0, 10);
  } catch {
    return null;
  }
  for (const session of sessions) {
    let candidates: Array<{ id: string; role: string }>;
    try {
      candidates = await probe.listUserMessages(layer, session.id);
    } catch {
      continue;
    }
    for (const message of candidates.slice(0, 6)) {
      try {
        const carry = await probe.readCarry(layer, {
          messageId: message.id,
          taskId,
          // A human principal is acting; the session-binding arm exists for agent carriers only.
          closingAgentId: null,
        });
        if (carry.resolved) return carry.messageId;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export async function runTaskDuplicate(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "duplicate task" }, async (context) => {
    // Routing is evaluated and announced BEFORE the write; the warning is the only
    // thing this changes about the command's behavior when it fires.
    const targetLine = reportCardRouting(context);
    const newTask = await context.store.duplicateTask(id);
    // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert.
    await assertMintedMirrorAgreesWithRow(context, newTask);

    console.log();
    console.log(`  ✓ Duplicated ${id} → ${newTask.id}`);
    console.log(targetLine);
    console.log(`    Path: ${cardDirectoryPath(context.projectPath, newTask.id)}`);
    console.log();
  });
}

export async function runTaskRefine(id: string, feedbackArg?: string, projectName?: string, bodySource?: string) {
  // Get feedback interactively only if not provided (undefined) — BEFORE
  // store resolution, since this is not a board call.
  let feedback = feedbackArg;
  if (feedback === undefined) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    feedback = await rl.question("What needs to be refined? ");
    rl.close();
  }

  if (!feedback?.trim()) {
    console.error("Feedback is required");
    process.exit(1);
  }

  const trimmedFeedback = feedback.trim();
  if (trimmedFeedback.length > MAX_TASK_MESSAGE_LENGTH) {
    console.error(`Feedback must be ${MAX_TASK_MESSAGE_LENGTH} characters or less${describeBodyRefusalSuffix(bodySource)}`);
    process.exit(1);
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "refine task" }, async (context) => {
    // See `runTaskDuplicate`: announce the target project before minting the follow-up card.
    const targetLine = reportCardRouting(context);
    const newTask = await context.store.refineTask(id, trimmedFeedback);
    // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert.
    await assertMintedMirrorAgreesWithRow(context, newTask);

    console.log();
    console.log(`  ✓ Created refinement ${newTask.id} for ${id}`);
    console.log(targetLine);
    console.log(`    Column: ${newTask.column}`);
    console.log(`    Dependency: ${id}`);
    console.log(`    Path: ${cardDirectoryPath(context.projectPath, newTask.id)}`);
    console.log();
  });
}


export async function runTaskArchive(id: string, projectName?: string, options: {force?: boolean} = {}) {
  /* FNXC:CliBoardMutation 2026-08-15-06:35: force is scoped to this command's disposer lifetime; every other CLI archive stays protective by default. */
  archiveForceOverride = options.force === true;
  try {
    await withBoardWrite(projectName, { id, action: "archive task" }, async (context) => {
      // Compatibility test/store doubles may expose archiveTask without the advisory reader.
      const current = typeof (context.store as unknown as {getTask?: unknown}).getTask === "function" ? await context.store.getTask(id) : undefined;
      const refuseLiveArchive = async (verdict: Parameters<typeof describeArchiveLiveness>[1]) => {
        /*
        FNXC:CliBoardMutation 2026-08-15-07:07:
        A CLI liveness refusal is an operator-facing safety result, not an uncaught stack trace.
        Exit through the established board-context path so the command is non-zero while its store closes.
        */
        console.error(`\n  ✗ ${describeArchiveLiveness(id, verdict, {workspaceWorktreeCount: Object.keys(current?.workspaceWorktrees ?? {}).length})}\n`);
        await closeBoardContextAndExit(context, 1);
      };
      if (current && !options.force) {
        const verdict = await evaluateArchiveTaskLiveness(context.store, current);
        if (verdict.live) await refuseLiveArchive(verdict);
      }
      try {
        const task = await context.store.archiveTask(id, {liveExecutionGuard: options.force ? "off" : "refuse"});
        console.log();
        console.log(`  ✓ Archived ${task.id} → ${columnLabel(task.column)}`);
        console.log();
      } catch (error) {
        if (error instanceof TaskIsLiveError) await refuseLiveArchive({live: true, reasons: error.reasons});
        throw error;
      }
    });
  } finally { archiveForceOverride = false; }
}

export async function runTaskUnarchive(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "unarchive task" }, async (context) => {
    const task = await context.store.unarchiveTask(id);

    console.log();
    console.log(`  ✓ Unarchived ${task.id} → ${columnLabel(task.column)}`);
    console.log();
  });
}

export async function runTaskRetry(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): MULTI-STEP mutation
  // (moveTask + updateTask + logEntry, in one of three branches). Resolution
  // is retried once via `resolveBoardContext`; each discrete write is
  // retried independently via `retryBoardCall` rather than retrying the
  // WHOLE sequence, so a lock error on a LATER write does not redo an
  // already-committed earlier one (e.g. double-moving to todo or
  // double-logging the retry entry). The store is closed in a `finally`
  // covering every return path.
  const context = await resolveBoardContext(projectName, id, true, "resolve project");
  try {
    // Fetch task and validate it exists
    let task;
    try {
      task = await retryBoardCall(context, id, "read task", () => context.store.getTask(id));
    } catch {
      throw new Error(`Task ${id} not found`);
    }

    /*
    FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
    Refused at entry, before any counter reset: a Retry that could clear a terminal-until-human park
    from the CLI would make the disposition meaningless, and the measured eight cards were exactly
    "nobody can stop re-dispatching this". The operator door is Retry on the Blocked panel, which
    clears the fence wholly; this surface names it rather than performing a half-reset.
    */
    if (isOperatorClosureDisposition(task)) {
      console.log();
      console.log(`  ⛔ ${id} is parked as Blocked for operator closure (${OPERATOR_CLOSE_REQUIRED}) and was not retried.`);
      console.log(`     ${OPERATOR_CLOSURE_CLEAR_ACTION}`);
      console.log();
      return;
    }

    /*
    FNXC:WorkflowLifecycleColumns 2026-08-02-08:30 (fleet: CLI surface — the retry gate exists TWICE):
    This is the CLI's copy of the dashboard route's retry classifier, and #2713 converted only the route. So
    after that PR `POST /tasks/:id/retry` accepted a renamed board's stalled review card while
    `fn task retry` still refused it with "not in a retryable state" — the same operator action answering
    differently depending on which surface they used.
    Worth stating as a rule: when a gate is duplicated across surfaces, converting one of them creates a
    DISAGREEMENT that is harder to diagnose than the original inert guard. Grep for the classifier by name
    before claiming a lane is converted.
    */
    /*
    FNXC:WorkflowLifecycleColumns 2026-08-02-22:10 (consolidation onto #2730's core resolver):
    ONE DEFINITION, IN CORE. `resolveReviewColumns` is now the authoritative answer to "which columns are
    review", and this inline union was one of THREE in-tree copies that disagreed with each other:

      core (#2730):         mergeOrchestration u mergeBlocker u humanReview — ALL columns
      dashboard routes:     mergeBlocker u humanReview u FIRST mergeOrchestration
      cli/src/extension.ts: mergeBlocker u humanReview u FIRST mergeOrchestration
      this copy:            all three, full union

    The two `.slice(0, 1)` variants were MINE, from #2723's review round: I narrowed to core's then-single
    `.review` because the reviewer was right that a superset let the dashboard act on a lane the engine did not
    own. #2730 answered that question authoritatively in the other direction, so the narrowing is obsolete — and
    keeping any local copy means re-litigating arity per call site forever, which is what produced three answers.

    The legacy fallback stays: an unresolvable or column-less IR keeps `in-review`, so boards that never declared
    traits are unchanged.
    */
    const retryIr = await resolveWorkflowIrForTask(context.store, id).catch(() => undefined);
    const resolvedReviewColumns = retryIr === undefined ? [] : resolveReviewColumns(retryIr);
    const retryReviewColumns = new Set(resolvedReviewColumns.length > 0 ? resolvedReviewColumns : ["in-review"]);
    /*
    FNXC:WorkflowDriftPark 2026-11-29-21:00 (RUFU-1252):
    A drift-parked card that gets Retry's `status: null` / `error: null` and keeps its pin re-parks itself on
    the next dispatch, so the operator presses the door the refusal named and the card answers with the same
    sentence. Retry therefore clears the pin too - but ONLY on the strength of a graph resolved by
    `resolveWorkflowDriftGraph`, the same authority the recovery sweep uses. `retryIr` directly above is NOT
    that read: `resolveWorkflowIrForTask` deliberately degrades to the project default graph when a card's
    own workflow cannot be read, and the default graph does not contain a custom workflow's nodes, so
    classifying against it would null a live pin on an unreadable premise. `{}` for an unreadable graph is
    the fail-closed answer: the recovery sweep still owns that card.
    */
    const driftRetryPinClear = workflowDriftRetryPinClear(
      task,
      isWorkflowDriftParkError(task.error)
        ? await resolveWorkflowDriftGraph(context.store, id).catch(() => undefined)
        : undefined,
    );
    const autoPauseClearPatch = buildAutoPauseClearPatch(task);
    const clearedDeadlockAutoPause = Object.keys(autoPauseClearPatch).length > 0;
    const retryLogSuffix = clearedDeadlockAutoPause
      ? ", cleared deadlock auto-pause"
      : Object.keys(driftRetryPinClear).length > 0
        ? ", cleared the stale workflow pin the drift park named"
        : "";
    const applyRetryReset = async (patch: Parameters<typeof context.store.updateTask>[1]) => {
      if (typeof context.store.updateTaskAtomic !== "function") {
        return context.store.updateTask(id, patch);
      }
      let applied = false;
      const updated = await context.store.updateTaskAtomic(id, (live) => {
        const guardedPatch = buildManualRetryResetPatchIfCurrent(live, task, patch);
        if (guardedPatch) applied = true;
        return guardedPatch;
      });
      if (!applied) throw new Error("Retry was superseded by a newer task lifecycle update");
      return updated;
    };
    const isInReviewStatusNone =
      retryReviewColumns.has(task.column) && (task.status === null || task.status === undefined);
    /*
    FNXC:MergeRetryAdmission 2026-09-20-02:52:
    A completed status-none review card is recoverable only while effective auto-merge is enabled.
    Project or task-level manual review holds intentionally have the same persisted shape, so retry
    must not clear their review state or claim a missing merge handoff.
    */
    const effectiveAutoMergeDisabled = resolveEffectiveAutoMerge(task, await context.store.getSettings()) === false;
    const hasIncompleteSteps = task.steps.some(
      (s: { status: string }) => s.status === "pending" || s.status === "in-progress",
    );
    // FN-4130 / PR #59 follow-up: zero-step review failures with no merge attempts
    // (`mergeRetries ?? 0 === 0`) failed during execution, not merge finalization.
    const isExecutionFailureInReview =
      hasIncompleteSteps || (task.steps.length === 0 && (task.mergeRetries ?? 0) === 0);
    const isInReviewExecutionStall = isInReviewStatusNone && isExecutionFailureInReview;
    /*
    FNXC:CliRetryDeadlockRecovery 2026-09-24-10:48:
    A failed review card carrying the exact automatic deadlock pause is an execution recovery,
    even after every step completes. Reuse the shared pause-clear contract so explicit user pauses
    and other pause reasons remain in the in-review merge-retry path.

    FNXC:NoVerdictReviewRecovery 2026-11-23-01:57 (RUFU-769, narrowing this claim):
    "An execution recovery" is true only for the deadlock-parked review cards whose gate evidence is NOT a
    failed no-verdict required-gate row. That subset is refused above by `noVerdictReviewRetry` before
    anything is written, and `fn_task_retry` refuses it too - it never had a deadlock-recovery leg and took
    the merge-retry branch on the measured card. Read this leg as "a deadlock-parked review card this
    command may still re-queue", never as "any deadlock-parked review card", or two surfaces keep declaring
    different things about one row. No behaviour changed here.
    */
    const isDeadlockAutoPauseRecovery =
      task.status === "failed" && retryReviewColumns.has(task.column) && clearedDeadlockAutoPause;
    /* FNXC:MergeRetryAdmission 2026-09-20-02:17: a completed review card can lose its
       retry handoff before mergeRetries increments; retain it in review and restart merge. */
    const isInReviewMergeRetryStall = !effectiveAutoMergeDisabled && isInReviewStatusNone && (
      (task.mergeRetries ?? 0) > 0
      || (task.steps.length > 0 && task.steps.every((step: { status: string }) => step.status === "done" || step.status === "skipped"))
    );
    const isInReviewRetry =
      retryReviewColumns.has(task.column) &&
      (task.status === "failed" ||
        task.status === "stuck-killed" ||
        isInReviewExecutionStall ||
        isInReviewMergeRetryStall);
    /*
    FNXC:StrandedGateRetry 2026-10-13-04:10 (STAS-299 req 4 + Invariant C):
    One classification, consumed by this command, the extension tool, the chat tool and the board
    route. A card parked in a pre-execution lane whose only failure evidence is a required gate row
    that died with no verdict is retryable on ALL FOUR surfaces or on none — the
    FNXC:WorkflowLifecycleColumns notes on this file counted three copies of the retry gate precisely
    because surfaces that each re-derive "is this retryable?" end up answering one card differently.
    */
    const strandedGateRetry = classifyStrandedGateRetry({ task, ir: retryIr });
    const strandedGateStepIds = strandedGateRetry.kind === "stranded-gate" ? strandedGateRetry.gateStepIds : [];
    /*
    FNXC:UnrunGateRetryAdmission 2026-12-08-06:00: the review-lane arm names the zero-row required
    gates separately so this command's sentence can say "the gate never ran" instead of claiming a row
    was discharged when there is no row.
    */
    const strandedGateUnrunIds = strandedGateRetry.kind === "stranded-gate" ? (strandedGateRetry.unrunGateIds ?? []) : [];
    /*
    FNXC:PlanningStrandedRetry 2026-11-10-15:40 (RUFU-575, CLI surface of four):
    The card SANE-282 was: `queued` in its own planning lane carrying
    `Specification failed after 3 transient errors: Request timed out.`, and THIS line was the answer
    the operator got - "is not in a retryable state (status: queued)". SANE-524 (`needs-replan`, same
    lane, same sentence) got the identical refusal. Core answers the shape identically here, on the
    extension tool, on the chat tool and on the board, so no surface can call the same card
    un-retryable; the refusal below still names the real status for everything the class refuses.

    FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255, the feed this line now passes):
    The third evidence family lives on `workflow_work_items`, not on the task row, so the classifier can
    only see it if this surface reads the card's own task continuations and hands them over. RUFU-1253 sat
    in `todo` with its `plan` row `state='failed'` / `last_error='planning-session-ended-before-completion'`
    and a status-NULL task row, and the sentence below - "is not in a retryable state (status: none)" - was
    the whole answer an operator got (41 cards in that project, 129 board-wide). The read is the shared
    core reader, not a local query, because a read copied per surface drifts exactly the way the
    retryability union this file refuses to re-derive does.
    */
    const planningStrandedRetry = classifyPlanningStrandedRetry({
      task,
      ir: retryIr,
      planContinuations: await readTaskPlanningContinuations(context.store, id),
    });
    const planningStrandedAdmitted = planningStrandedRetry.kind === "planning-stranded";
    /*
    FNXC:NoVerdictReviewRecovery 2026-11-23-01:57 (RUFU-769, the lane binding):
    Byte-for-byte the same widening as `fn_task_retry`, because these two surfaces are the only retries an
    agent or a terminal reaches and both own just a TaskStore. The old `isInReviewStatusNone` key was blind
    to this command's own admission (`isInReviewRetry` accepts `task.status === "failed"`), and the engine's
    in-review stall-deadlock park writes exactly that status on purpose, so the refusal could not fire on
    the cards the gate lets in. On the measured card (RUFU-369, 2026-10-22T07:43:12Z) the extension tool
    took the merge-retry branch for that shape while THIS command's `isDeadlockAutoPauseRecovery` leg would
    have rebound the same row to the hold lane: one card, two destructive answers, and the stall re-armed
    from zero. Binding to the already-resolved `retryReviewColumns` gives both surfaces the same refusal
    before any write, adds no fifth predicate, and leaves every review-lane retry without a failed
    no-verdict required-gate row exactly where it was.
    */
    const noVerdictGate = !effectiveAutoMergeDisabled && retryReviewColumns.has(task.column) && retryIr !== undefined
      ? await resolvePreMergeGateForTask(context.store, task.id, task.enabledWorkflowSteps, task).catch(() => undefined)
      : undefined;
    /*
    FNXC:NoVerdictReviewRecovery 2026-09-23-20:18:
    The standalone CLI owns only a TaskStore, not ProjectEngine's in-memory merge queue. It must not
    seed a review directly: a queued merger has a status-none row before its transient merge stamp.
    Keep that card unchanged for the engine-owned retry route or periodic recovery, both of which
    fence queue admission before inserting the continuation.
    */
    const noVerdictReviewRetry = noVerdictGate !== undefined
      && (task.workflowStepResults ?? []).some((result) =>
        isFailedNoVerdictPreMergeReviewResult(result, noVerdictGate.requiredPreMergeStepIds));
    /*
    FNXC:MissingWorktreeRetry 2026-07-10-18:28:
    Upstream #1992 requires operator retry to recover an in-review task whose session start refused a missing/incomplete/unregistered worktree even when the row is stuck in an invalid merge-active status. This signature-only bypass clears stale session metadata instead of requiring a valid `merging` transition.
    */
    const isMissingWorktreeSessionRetry = isInReviewMissingWorktreeSessionStartFailure(task, retryReviewColumns.has(task.column));

    // Validate task is in a retryable state
    if (noVerdictReviewRetry) {
      throw new Error(`Task ${id} has a failed review with no verdict; retry it through the running dashboard or wait for engine recovery`);
    }
    if (task.status !== 'failed' && task.status !== 'stuck-killed' && !isInReviewRetry && !isMissingWorktreeSessionRetry && strandedGateStepIds.length === 0 && !planningStrandedAdmitted) {
      throw new Error(`Task ${id} is not in a retryable state (status: ${task.status || 'none'})`);
    }

    /*
    FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-284 / RUFU-304):
    Asked here, at the last point before this command writes anything, so every branch below is covered by one
    call rather than one branch. The classifier is the same one the board route's restart planner asks; on this
    surface the destructive write is not the in-place restart but the move back to the hold lane, whose reopen
    hook (`applyReopenFieldClears`) wipes `workflowStepResults` whole — so an approved gate's APPROVE row dies
    with it, and RUFU-284 / RUFU-304 measured the resulting re-burned review cycles in hours. The refusal
    stays narrow enough to leave every legitimate CLI path standing: a merge-active recovery has no
    `mergeConfirmed` and therefore no waiver offered, a verdict-less failed gate row answers a `failed` waiver
    the replay does re-run, and a card outside a review lane is never classified.
    */
    const approvalDestroyingRetry = findApprovalDestroyingRetry({ task, ir: retryIr });
    if (approvalDestroyingRetry) {
      /*
      FNXC:ApprovalDestroyingRetry 2026-11-14-02:10 (RUFU-599 Step 7):
      Narrate the refusal on the card before throwing it. The command's rejection reaches only the terminal that
      typed it; the card kept showing the reviewer's stale `REVISE` line as if nobody had tried anything, so the
      next operator pressed Retry again. One bounded, swallow-everything History write through the shared core
      seam — the sentence is the classifier's own, so the card and the terminal cannot tell two stories.
      */
      await recordApprovalDestroyingRetryRefusal(context.store, id, approvalDestroyingRetry, "cli");
      throw new Error(`Task ${id}: ${approvalDestroyingRetry.sentence}`);
    }

    /*
    FNXC:ReviewEvidenceRetry 2026-12-12-18:30 (RUFU-979, measured on RUFU-379 at 2026-11-12T08:33:53Z):
    The evidence-bearing sibling, asked AFTER the waiver classifier so a card that could answer both keeps
    the RUFU-599 sentence. This command's destructive legs for a review-lane card are the
    `isDeadlockAutoPauseRecovery` / `isExecutionFailureInReview` moves to `retryHoldColumn` below (and the
    generic rebound for every other status the gate admits): the hold-lane crossing's reopen hook wipes
    `workflowStepResults` whole, so the reported shape (both pre-merge gates APPROVE, `status: "failed"`,
    deadlock park, no waiver offered because no gate is refusing) came back with 0 gate rows, 11 `pending`
    steps and `column = todo`. `preserveProgress: true` guards only `resetSteps()`; it does NOT guard the
    results wipe. Placement is ahead of `resetTerminalFailureAutoRecoveryBudget` and every moving leg, so a
    refusal writes nothing lifecycle-shaped.
    */
    const reviewEvidenceRetry = classifyReviewEvidenceRetry({ task, ir: retryIr });
    if (reviewEvidenceRetry.kind === "review-evidence-in-place") {
      const preservedIds = reviewEvidenceRetry.preservedApprovals.map((approval) => approval.workflowStepId);
      // In-place clear through this command's existing fenced seam: no `moveTask`, no branch/worktree touch.
      await retryBoardCall(context, id, "update task", () => applyRetryReset({
        status: null,
        error: null,
        ...autoPauseClearPatch,
        ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
      }));
      const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(
        id,
        `Retry requested from CLI (review-evidence preserved: ${preservedIds.join(", ")} gate approval(s) kept; card stayed in ${task.column}; no move, no gate rows discarded, steps and worktree intact)`,
      ));

      console.log();
      console.log(`  ✓ Retried ${id} in ${task.column} (${preservedIds.join(", ")} approving gate row(s) kept; failure state cleared; card did not move; steps, branch and worktree intact)`);
      /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): the retry is saved; a degraded
         post-commit History read prints as the second fact, never as a non-zero exit. */
      reportTaskLogReadDegradation(loggedEntry);
      console.log();
      return;
    }
    if (reviewEvidenceRetry.kind === "review-evidence-held") {
      // The ONLY write on refusal is the bounded, deduped narration History line.
      await recordReviewEvidenceRetryRefusal(context.store, id, reviewEvidenceRetry.refusal, "cli");
      throw new Error(`Task ${id}: ${reviewEvidenceRetry.refusal.sentence} [${REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE}]`);
    }

    /*
    FNXC:WorkflowLifecycleColumns 2026-07-31-11:20 (fleet — the retry TARGET, live regression on main):
    Retry re-queues the card to its board's HOLD column, resolved from the task's own workflow.

    #2728 converted the retry CLASSIFIER above (`retryReviewColumns.has(task.column)`) and left all
    three re-queue targets below on the literal `"todo"`. That combination is strictly worse than the
    bug it fixed: before, `fn task retry` silently did nothing on a renamed board; after, it
    correctly decides to retry and then THROWS

        TransitionRejectionError: Invalid transition: 'checking' -> 'todo'. Unknown column for this workflow.

    because `todo` is not a column that board declares.

    The census cannot see this: it counts COMPARISONS, and a move target contains none. So the file
    reads 0 guards while the crash is live — which is exactly why the classifier and the target must
    move together.

    Fail-soft to `"todo"` when the workflow cannot be resolved, matching every other fallback here.
    */
    const retryHoldColumn = (await resolveTaskLifecycleColumns(context.store, id))?.hold ?? "todo";

    /*
    FNXC:CliRetryWriteOrder 2026-12-20-08:26 (RUFU-1213):
    CANONICAL RETRY WRITE ORDER for every branch that both resets and moves: refusal checks ->
    fenced applyRetryReset -> moveTask -> logEntry. The fenced reset is the FIRST lifecycle write,
    so a fence rejection (a concurrent writer changed branch/worktree after the command's snapshot)
    writes zero lifecycle bytes and the supersession error is truthful. The move runs second; if IT
    fails after the reset committed, the command must never throw the supersession sentence over
    landed bytes — it narrates the partial application through the shared refusal-notice seam
    (bounded, swallow-everything, one deduped line per card+target) and throws an error that names
    what landed and what did not. The seam's fixed "Retry refused (cli):" prefix is kept on purpose:
    the sentence itself states that the reset landed and the move was refused, so the card never
    reads as untouched — the offer/accept drift RUFU-599 exists to end applies here too.
    */
    const moveWithPartialApplicationReport = async (
      options: NonNullable<Parameters<typeof context.store.moveTask>[2]>,
    ): Promise<void> => {
      try {
        await retryBoardCall(context, id, "move task", () => context.store.moveTask(id, retryHoldColumn as never, options));
      } catch (moveFailure) {
        const reason = moveFailure instanceof Error ? moveFailure.message : String(moveFailure);
        await recordRetryRefusalNotice(context.store, id, {
          sentence:
            `the move to ${retryHoldColumn} was refused (${reason}) after the fenced reset had already landed — ` +
            `the failure state, pause and retry counters are cleared and the card remains in ${task.column}; ` +
            `press Retry again to complete the retry`,
          dedupeKey: `retry-partial-application:${id}:${retryHoldColumn}`,
        }, "cli");
        throw new Error(
          `Retry partially applied for ${id}: the fenced reset landed but the move to ${retryHoldColumn} failed (${reason}). ` +
          `The card remains in ${task.column}; press Retry again to complete the retry.`,
        );
      }
    };

    // FNXC:TaskWedgeNotifications 2026-08-10-20:15: a human Retry proves intervention and mints a fresh bounded terminal-failure budget.
    await context.store.resetTerminalFailureAutoRecoveryBudget(id);

    /*
    FNXC:StrandedGateRetry 2026-10-13-04:10 (STAS-299 Invariant C):
    THIS branch exists because the generic fallthrough at the bottom of this command is destructive
    for this shape: it clears `worktree`, `branch`, `baseBranch` and `baseCommitSha` so a retry can
    pick a fresh base — which discards the branch the executor already built, on a card that lost
    nothing but a verdict. The shared patch clears the failure state and drops only the verdict-less
    gate rows, and the card is not moved: it already sits in the lane a re-queue would send it to,
    and RUFU-261 exists because a move into a hold lane can park the card a retry was asked to run.
    */
    if (strandedGateStepIds.length > 0 || strandedGateUnrunIds.length > 0) {
      await retryBoardCall(context, id, "update task", () => applyRetryReset(buildStrandedGateRetryPatch(task, strandedGateStepIds)));
      const shapeSentence = strandedGateStepIds.length > 0
        ? `verdict-less ${strandedGateStepIds.join(", ")} gate row(s) discharged in ${task.column}; approved plan, step list and worktree preserved`
        : `required gate(s) ${strandedGateUnrunIds.join(", ")} never ran (zero result rows) in ${task.column}; merge-gate re-seed episode re-armed; card did not move`;
      const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(
        id,
        `Retry requested from CLI (${shapeSentence})`,
      ));

      console.log();
      console.log(strandedGateStepIds.length > 0
        ? `  ✓ Retried ${id} in ${task.column} (verdict-less ${strandedGateStepIds.join(", ")} gate discharged; approved plan, steps and worktree intact)`
        : `  ✓ Retried ${id} in ${task.column} (required gate ${strandedGateUnrunIds.join(", ")} never ran; re-seed episode re-armed; steps and worktree intact)`);
      /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): second fact, never a non-zero exit. */
      reportTaskLogReadDegradation(loggedEntry);
      console.log();
      return;
    }

    /*
    FNXC:PlanningStrandedRetry 2026-11-10-15:40 (RUFU-575, CLI surface of four):
    A planning run that exhausted cannot be retried the way a failed implementation run is. The generic
    fallthrough at the bottom of this command MOVES the card and clears `worktree`, `branch`, `baseBranch`
    and `baseCommitSha`; the board's answer for the same row is worse still - it stamps `needs-replan`
    AND deletes `PROMPT.md`. Neither is what a dead spec run needs: the card is already in the lane the
    planner works in, and its spec is either already written or was never written, which is the normal
    residue of a timeout.

    So this branch moves nothing and writes no file. It re-arms `status: "needs-replan"`, which is the
    re-admission request triage's todo rediscovery and `isTaskAwaitingPlanning` already honour, and clears
    the stale error plus the planning recovery bookkeeping. Deliberately placed AFTER the stranded-gate
    branch: a card that both holds an approved plan and carries a spec-exhaustion marker is more precisely
    recovered by re-running the gate against that plan, and that population is already pinned elsewhere.
    */
    if (planningStrandedAdmitted) {
      await retryBoardCall(context, id, "update task", () => applyRetryReset({
        ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
        ...buildPlanningStrandedRetryPatch(task),
      }));
      const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(
        id,
        `Retry requested from CLI (${describePlanningStrandedRetryAdmission(planningStrandedRetry.via, task.column)}; re-armed to needs-replan - the card did not move and its specification, steps, worktree and branch are untouched)`,
      ));

      console.log();
      console.log(`  ✓ Retried ${id} in ${task.column} (planning re-armed to needs-replan; specification, lane, steps and worktree intact)`);
      /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): second fact, never a non-zero exit. */
      reportTaskLogReadDegradation(loggedEntry);
      console.log();
      return;
    }

    /*
    FNXC:TaskRetryReleaseIntent 2026-09-22-07:39 (RUFU-261):
    All three `fn task retry` re-queues below carry `parkOnHold: false` — the explicit RELEASE
    statement at the hold-lane park seam. On HEAD these moves derive `moveSource: "engine"`
    (moves.ts default) and therefore already do not park, but the published CLI surface reproduced
    the retry-parked-card failure on-board (RUFU-196); stating release intent here makes the
    guarantee explicit and regression-proof should the source attribution ever mirror the
    extension tool's `moveSource: "user"` (FNXC:ToolPermissionGates symmetry). `fn task move`
    (a genuine manual gesture) deliberately keeps parking.

    FNXC:LifecycleContainment 2026-12-19-16:25 (RUFU-1131):
    RUFU-1131 closed the option-less fail-open route at the move authority: an undeclared caller may
    no longer step a card backward (WIP -> hold is F5, review -> hold is F2), so these three re-queues
    — all backward moves from a failed card's WIP/review lane — are now REFUSED while they derive the
    engine default. `fn task retry` is a human transport like `fn task move`, so each re-queue now
    declares `moveSource: "user"`: the policy exempts the human door, `parkOnHold: false` keeps the
    RUFU-261 release intent, and the user stamp's documented hard-cancel arm (review -> hold cancels a
    live merge request) now correctly abandons the merge attempt a retry is sending back to
    implementation. The alternative — leaving the source undeclared — would break every retry of a
    failed WIP/review card with a TransitionRejectionError after the atomic reset had already cleared
    the failure state, a half-state this comment exists to prevent.
    */
    if (isMissingWorktreeSessionRetry) {
      /*
      FNXC:CliRetryFence 2026-12-20-08:26 (RUFU-1213, rewrites the 2026-10-04-08:01 note):
      GENERAL RULE: every retry branch that both resets and moves writes in ONE canonical order —
      refusal checks, then the fenced applyRetryReset, then moveTask, then the logEntry narration.
      The fence (`buildManualRetryResetPatchIfCurrent`) compares the live branch/worktree against the
      snapshot captured before the command, and the move's reopen hooks clear exactly those fields —
      so a move-first order guarantees the fence rejects the surface's OWN reset. That is the RUFU-928
      defect: the command threw "Retry was superseded by a newer task lifecycle update" over an
      already-committed destructive move, leaving the card in todo with emptied gate rows, unreset
      counters and no History line. COUNTER-STICK PROOF: with the reset first, the reopen hooks clear
      status/error/pause/recoveryRetryCount/branch/worktree but never restore mergeRetries, the reset
      counter keys, or any sourceMetadata episode key — the final read shows the reset values (this
      branch's and the execution branch's tests assert worktreeSessionRetryCount and mergeRetries
      reach 0 after reset-then-move).
      */
      await retryBoardCall(context, id, "update task", () => applyRetryReset({
        status: null,
        error: null,
        worktree: null,
        branch: null, branchWriteOrigin: "engine" as const,
        sessionFile: null,
        ...autoPauseClearPatch,
        ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
      }));
      await moveWithPartialApplicationReport({ preserveProgress: true, moveSource: "user" });
      const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(id, `Retry requested from CLI (unusable worktree session-start recovery → todo, preserving progress${retryLogSuffix})`));

      console.log();
      console.log(`  ✓ Retried ${id} → todo (unusable worktree session metadata cleared)`);
      /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): second fact, never a non-zero exit. */
      reportTaskLogReadDegradation(loggedEntry);
      console.log();
      return;
    }

    // In-review retry: distinguish between execution failures (incomplete steps)
    // and merge failures (all steps done).
    if (isInReviewRetry) {
      /*
      FNXC:CliRetryDeadlockRecovery 2026-09-25-00:05:
      `parkOnHold: false` (RUFU-261 release intent) is kept on BOTH retry branches: an explicit
      operator Retry that resurrects an automatic deadlock pause re-queues the card to be RUN, so
      re-parking it in the hold lane would re-create the deadlock FN-9384 exists to clear.
      */
      if (isExecutionFailureInReview || isDeadlockAutoPauseRecovery) {
        // Canonical order (FNXC:CliRetryWriteOrder): the fenced reset FIRST — the move's reopen
        // hooks clear branch/worktree, the very fields the fence compares, so move-first would make
        // the fence reject this surface's own reset over an already-committed move (RUFU-928).
        await retryBoardCall(context, id, "update task", () => applyRetryReset({
          status: null,
          error: null,
          ...autoPauseClearPatch,
          ...driftRetryPinClear,
          ...buildManualRetryResetPatch({ resetMergeRetries: isDeadlockAutoPauseRecovery, reopenGateReseedEpisode: true }),
        }));
        await moveWithPartialApplicationReport({ preserveProgress: true, parkOnHold: false, moveSource: "user" });
        const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(
          id,
          isInReviewExecutionStall
            ? `Retry requested from CLI (stranded in-review execution retry → todo, preserving progress${retryLogSuffix})`
            : `Retry requested from CLI (execution failure in-review → todo, preserving progress${retryLogSuffix})`,
        ));

        console.log();
        console.log(`  ✓ Retried ${id} → todo (execution failure, preserving step progress)`);
        /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): second fact, never a non-zero exit. */
        reportTaskLogReadDegradation(loggedEntry);
        console.log();
        return;
      }

      await retryBoardCall(context, id, "update task", () => applyRetryReset({
        status: null,
        error: null,
        ...autoPauseClearPatch,
        ...driftRetryPinClear,
        ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
      }));
      const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(id, `Retry requested from CLI (in-review merge retry, mergeRetries reset${retryLogSuffix})`));

      console.log();
      console.log(`  ✓ Retried ${id} in review (merge retry state cleared)`);
      /* FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005): second fact, never a non-zero exit. */
      reportTaskLogReadDegradation(loggedEntry);
      console.log();
      return;
    }

    /*
    FNXC:WorkflowLifecycleColumns 2026-12-20-08:26 (RUFU-1213, rewrites the 2026-07-31-12:30 note):
    THE GENERIC RETRY FALLTHROUGH — a plainly `failed` or `stuck-killed` card. CANONICAL ORDER, the
    same rule every moving branch now shares: refusal checks -> fenced applyRetryReset -> moveTask ->
    logEntry. The old move-first rationale ("moveTask reads from the store's durable index and may
    overwrite task.json-only updates, so apply the manual retry reset patch after the move") is
    OBSOLETE: the fenced reset now runs FIRST, while the live row still matches the command's
    snapshot, so the fence admits it. The move then runs its reopen hooks, which clear
    status/error/pause/recoveryRetryCount/branch/worktree but never restore mergeRetries, the reset
    counter keys, or any sourceMetadata episode key — the counter-stick proof is asserted on the
    final read by the missing-worktree and execution-branch tests (worktreeSessionRetryCount and
    mergeRetries reach 0 after reset-then-move).
    */
    // Clear failure state and stale branch refs so retry can choose a fresh base. The fenced reset
    // runs BEFORE the move (FNXC:CliRetryWriteOrder): move-first would clear branch/worktree via the
    // reopen hooks and make the fence reject the surface's own reset over a committed move.
    await retryBoardCall(context, id, "update task", () => applyRetryReset({
      status: null,
      error: null,
      worktree: null,
      branch: null, branchWriteOrigin: "engine" as const,
      baseBranch: null,
      baseCommitSha: null,
      ...autoPauseClearPatch,
      ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
    }));
    await moveWithPartialApplicationReport({ parkOnHold: false, moveSource: "user" });

    // Log the retry action
    const loggedEntry = await retryBoardCall(context, id, "log entry", () => context.store.logEntry(
      id,
      clearedDeadlockAutoPause ? "Retry requested from CLI (cleared deadlock auto-pause)" : "Retry requested from CLI",
      "Task reset to todo for retry",
    ));

    console.log();
    console.log(`  ✓ Retried ${id} → todo (failure state cleared)`);
    /*
    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The generic retry fallthrough - the ordinary failed/stuck-killed path. The retry is saved at
    this point; a degraded post-commit History read prints as the second fact, never as a non-zero
    exit that reads as "the retry failed" and invites a second retry write.
    */
    reportTaskLogReadDegradation(loggedEntry);
    console.log();
  } finally {
    await closeProjectStore(context).catch(() => {});
  }
}

/*
FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
Classify a `deleteTask` refusal by the typed error NAME with duck-typed id arrays - the same
shape the dashboard HTTP route uses (register-task-workflow-routes.ts). Never by message text:
a dependency-flavoured prose match would turn every unrelated error into a retry loop. Each
refusal names exactly one reference class and the holders of it.
*/
type TaskDeleteReferenceClass = "lineage" | "dependency";

function classifyDeleteReferenceRefusal(err: unknown): { class: TaskDeleteReferenceClass; holderIds: string[] } | null {
  if (!err || typeof err !== "object") return null;
  const candidate = err as { name?: unknown; childIds?: unknown; dependentIds?: unknown };
  if (candidate.name === "TaskHasLineageChildrenError" && Array.isArray(candidate.childIds)) {
    return { class: "lineage", holderIds: candidate.childIds as string[] };
  }
  if (candidate.name === "TaskHasDependentsError" && Array.isArray(candidate.dependentIds)) {
    return { class: "dependency", holderIds: candidate.dependentIds as string[] };
  }
  return null;
}

/*
FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
Three requirements shaped this command:
1. An accepted parameter must be forwarded. `--force` used to be parsed, received, and dropped
   before the `deleteTask` call, so its own refusal text routed the operator to an option the CLI
   could not supply and the card sat in its lane forever.
2. `--force` stays minimally destructive: it authorizes both reference classes but the option set
   is EVIDENCE-LED and CUMULATIVE - a clearing flag enters the options only after the store
   actually refused that class, and once set it is never dropped (dropping the lineage flag on the
   third attempt would make the store refuse lineage again). At most three `deleteTask` calls.
3. Every refusal this command emits must name a surface that exists.
*/
export async function runTaskDelete(
  id: string,
  force?: boolean,
  allowResurrection?: boolean,
  projectName?: string,
  referenceClearing?: { clearLineageReferences?: boolean; clearDependencyReferences?: boolean },
) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): MULTI-STEP mutation
  // (existence check, interactive confirm prompt, delete). Resolution and
  // the existence check are retried together; the interactive confirm
  // prompt runs with the context still open (no board call inside it, so no
  // retry is needed there); the terminal `deleteTask` write is retried
  // independently. Every exit path (not-found, cancel, delete failure,
  // success) closes the context first, since `process.exit()` skips pending
  // `finally` blocks.
  const context = await resolveBoardContext(projectName, id, true, "resolve project");

  // Check if task exists first
  try {
    await retryBoardCall(context, id, "read task", () => context.store.getTask(id));
  } catch {
    console.error(`✗ Task ${id} not found`);
    await closeBoardContextAndExit(context, 1);
    return;
  }

  // Prompt for confirmation unless force is used
  if (!force) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    const answer = await rl.question(`Are you sure you want to delete ${id}? [y/N] `);
    rl.close();

    const trimmed = answer.trim().toLowerCase();
    if (trimmed !== "y" && trimmed !== "yes") {
      console.log("Cancelled.");
      await closeBoardContextAndExit(context, 0);
      return;
    }
  }

  /*
  FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
  Authorization map. `--force` authorizes both reference classes; each explicit flag authorizes
  exactly its own class; `--allow-resurrection` is orthogonal tombstone-reuse authority and is
  forwarded unchanged - it never clears references.
  */
  const lineageAuthorized = force === true || referenceClearing?.clearLineageReferences === true;
  const dependencyAuthorized = force === true || referenceClearing?.clearDependencyReferences === true;

  const deleteOptions: {
    allowResurrection: boolean;
    removeLineageReferences?: boolean;
    removeDependencyReferences?: boolean;
    auditContext: { agentId: string; runId: string; callerKind: "operator-cli" };
  } = {
    allowResurrection: allowResurrection === true,
    auditContext: {
      // FNXC:TaskDeleteAttribution 2026-07-26-14:30: `fn task delete` prompts a human for
      // confirmation at a terminal, so it is an operator surface, not unattributed automation.
      agentId: "cli",
      runId: `synthetic-cli-delete-${id}-${Date.now()}`,
      callerKind: "operator-cli",
    },
  };

  // Holders named by each refusal the ladder answered with a clearing flag (reported on success).
  const clearedLineageHolderIds: string[] = [];
  const clearedDependencyHolderIds: string[] = [];

  let deleted = false;
  // Cap: plain attempt + at most one re-attempt per refused class = three `deleteTask` calls.
  for (let attempt = 0; attempt < 3 && !deleted; attempt++) {
    try {
      await retryBoardCall(context, id, "delete task", () => context.store.deleteTask(id, deleteOptions));
      deleted = true;
    } catch (err) {
      const refusal = classifyDeleteReferenceRefusal(err);
      const message = err instanceof Error ? err.message : String(err);
      if (!refusal) {
        console.error(`✗ Failed to delete ${id}: ${message}`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
      const flagKey = refusal.class === "lineage" ? "removeLineageReferences" : "removeDependencyReferences";
      if (deleteOptions[flagKey] === true) {
        // The store refused a class this ladder already authorized and set; re-clearing cannot
        // help (the clear runs in the delete's own transaction), so terminate as before.
        console.error(`✗ Failed to delete ${id}: ${message}`);
        await closeBoardContextAndExit(context, 1);
        return;
      }
      /*
      FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
      Interactive consent for a class neither --force nor the class's own explicit flag authorized.
      This is the CLI equivalent of the dashboard's force-delete confirm: one yes/N per refused
      class, naming the holders and the honest consequence. A declined prompt exits 1 with the
      store's refusal text and clears nothing (the refused attempt committed no write). Deliberate
      divergence from the dashboard: its confirm retries with BOTH options at once, while this
      ladder clears only the class the store actually refused - the required parity is the effect
      (the delete completes and every affected card is named), not the retry shape; the narrower
      rule keeps --force minimally destructive.
      */
      const classAuthorized = refusal.class === "lineage" ? lineageAuthorized : dependencyAuthorized;
      if (!classAuthorized) {
        const consequence = refusal.class === "lineage"
          ? `Unlinking also clears each child's stored plan-approval evidence (approvedPlanFingerprint, awaitingApprovalReason) and runs its spec-drift reconciliation.`
          : `Removing the dependency replans the dependent (status "needs-replan", stale blockedBy cleared, plan-review evidence superseded, unclaimed continuations cancelled).`;
        console.log(
          `  ${id} is still ${refusal.class === "lineage" ? "a lineage parent of" : "a dependency prerequisite of"}: ${refusal.holderIds.join(", ")}`,
        );
        console.log(`  ${consequence}`);
        const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
        const answer = await rl.question(`Clear these ${refusal.class} references and delete ${id}? [y/N] `);
        rl.close();
        const trimmed = answer.trim().toLowerCase();
        if (trimmed !== "y" && trimmed !== "yes") {
          console.error(`✗ Failed to delete ${id}: ${message}`);
          await closeBoardContextAndExit(context, 1);
          return;
        }
      }
      // Evidence-led: the flag enters the (cumulative) option set only now, because the store
      // just refused this class. The refusal text names the holders for the success report.
      deleteOptions[flagKey] = true;
      if (refusal.class === "lineage") clearedLineageHolderIds.push(...refusal.holderIds);
      else clearedDependencyHolderIds.push(...refusal.holderIds);
    }
  }

  if (!deleted) {
    console.error(`✗ Failed to delete ${id}: reference clearing did not converge`);
    await closeBoardContextAndExit(context, 1);
    return;
  }

  console.log();
  console.log(`  ✓ Deleted ${id}`);
  /*
  FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
  Report what was unlinked and the honest consequence of each class. Unlinking is NOT harmless:
  it clears the child's plan-approval evidence and dependency removal replans the dependent, so
  the output says so instead of claiming nothing else changed.
  */
  if (clearedLineageHolderIds.length > 0) {
    console.log(`  - unlinked lineage parent reference on ${clearedLineageHolderIds.join(", ")}`);
    console.log(`    (unlinking also cleared each child's stored plan-approval evidence and ran its spec-drift reconciliation)`);
  }
  if (clearedDependencyHolderIds.length > 0) {
    console.log(`  - removed dependency references from ${clearedDependencyHolderIds.join(", ")}`);
    console.log(`    (removal replanned each dependent: status "needs-replan", stale blockedBy cleared, plan-review evidence superseded, unclaimed continuations cancelled)`);
  }
  console.log();
  await closeProjectStore(context);
}

export async function runTaskImportGitHubInteractive(
  ownerRepo: string,
  options: TaskImportOptions = {},
  projectName?: string
): Promise<void> {
  // Parse owner/repo
  const match = ownerRepo.match(/^([^/]+)\/([^/]+)$/);
  if (!match) {
    console.error(`Invalid owner/repo format: ${ownerRepo}`);
    console.error(`Expected format: owner/repo (e.g., dustinbyrne/fusion)`);
    process.exit(1);
  }

  const [, owner, repo] = match;
  const { limit = 30, labels } = options;

  console.log(`\n  Fetching issues from ${owner}/${repo}...\n`);

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): INTENTIONALLY
  // interactive (issue-selection prompt) — per the Step 1 audit decision,
  // resolution happens once and the store stays open for the interactive
  // selection prompt (no board call inside the prompt itself, so no retry
  // is needed there); only discrete board calls (the initial `listTasks`
  // and each per-issue `createTask`) are retried. The store is closed in a
  // `finally` covering every exit path.
  const context = await resolveBoardContext(projectName, "import", true, "resolve project");
  const store = context.store;
  try {
    const existingTasks = await retryBoardCall(context, "import", "list tasks", () => store.listTasks({ slim: false }));

    let issues: GitHubIssue[];
    try {
      issues = await fetchGitHubIssues(owner, repo, { limit, labels });
    } catch (err) {
      console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}\n`);
      await closeBoardContextAndExit(context, 1);
      return;
    }

    if (issues.length === 0) {
      console.log(`  No open issues found in ${owner}/${repo}.\n`);
      return;
    }

    /*
     * FNXC:CliQuietMode 2026-07-16-00:00:
     * Issue choices and validation feedback are required context for this
     * selection prompt. Preserve them through the output seam when quiet mode
     * gates informational stdout.
     */
    outputResult(`  Found ${issues.length} issues:\n\n`);
    for (let i = 0; i < issues.length; i++) {
      const issue = issues[i];
      const importedTask = existingTasks.find((task) => dashboard.isGitHubIssueAlreadyImported(task, {
        owner,
        repo,
        issueNumber: issue.number,
        sourceUrl: issue.html_url,
      }));
      const status = importedTask ? ` [Imported as ${importedTask.id}]` : "";
      outputResult(`  ${i + 1}. #${issue.number} ${issue.title.slice(0, 80)}${issue.title.length > 80 ? "…" : ""}${status}\n`);
    }

    outputResult("\n");

    // Create readline interface for interactive selection
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });

    let selectedIndices: number[] = [];
    let validInput = false;

    while (!validInput) {
      const answer = await rl.question('  Enter numbers to import (comma-separated) or "all": ');
      const trimmed = answer.trim().toLowerCase();

      if (trimmed === "all") {
        selectedIndices = issues.map((_, i) => i);
        validInput = true;
      } else {
        const nums = trimmed
          .split(",")
          .map((s) => parseInt(s.trim(), 10))
          .filter((n) => !isNaN(n));

        if (nums.length === 0) {
          outputResult("  Please enter at least one number or 'all'\n");
          continue;
        }

        const outOfRange = nums.filter((n) => n < 1 || n > issues.length);
        if (outOfRange.length > 0) {
          outputResult(`  Invalid selection: ${outOfRange.join(", ")} (range: 1-${issues.length})\n`);
          continue;
        }

        selectedIndices = nums.map((n) => n - 1); // Convert to 0-based
        validInput = true;
      }
    }

    rl.close();

    console.log();

    const importedIssueGithubTracking = await retryBoardCall(context, "import", "resolve github tracking", () => resolveImportedIssueGithubTracking(store));

    let created = 0;
    let skipped = 0;

    for (const idx of selectedIndices) {
      const issue = issues[idx];

      // Re-evaluate the shared dedup helper against tasks created earlier in this run.
      const importedTask = existingTasks.find((task) => dashboard.isGitHubIssueAlreadyImported(task, {
        owner,
        repo,
        issueNumber: issue.number,
        sourceUrl: issue.html_url,
      }));
      if (importedTask) {
        console.log(`  → Skipping #${issue.number}: already imported as ${importedTask.id}`);
        skipped++;
        continue;
      }

      // Prepare title (truncate to 200 chars)
      const title = issue.title.slice(0, 200);

      // Prepare description
      const body = issue.body?.trim() || "(no description)";
      const description = `${body}\n\nSource: ${issue.html_url}`;

      // Create the task
      // FN-5060: intentional same-content sibling; deterministic guard skipped here.
      const source = dashboard.buildGitHubIssueSource(owner, repo, issue);
      const task = await retryBoardCall(context, "import", "create task", () => store.createTask({
        title: title || undefined,
        description,
        /* FNXC:WorkflowLifecycleColumns 2026-07-29-20:15 (U11): no explicit column —
           `createTaskImpl` resolves the WORKFLOW'S intake column, and `input.column` would
           override it. Hard-coding `"triage"` created the card in a column the default
           lineage no longer declares (#2515), i.e. straight into the stranded state. */
        dependencies: [],
        sourceIssue: source.sourceIssue,
        source: {
          sourceType: "github_import",
          sourceMetadata: source.sourceMetadata,
        },
        ...(importedIssueGithubTracking ? { githubTracking: importedIssueGithubTracking } : {}),
      }));
      // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert.
      await assertMintedMirrorAgreesWithRow(context, task);

      const label = cliTaskLabel(task);
      outputResult(`  ✓ Created ${task.id}: ${label}\n`);
      existingTasks.push(task);
      created++;
    }

    console.log();
    console.log(`  ✓ Imported ${created} tasks from ${owner}/${repo}${skipped > 0 ? ` (${skipped} skipped)` : ""}`);
    console.log();
  } finally {
    await closeProjectStore(context).catch(() => {});
  }
}

// ── GitHub Issue Import ───────────────────────────────────────────

export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  labels: Array<{ name: string }>;
  created_at: string;
  updated_at: string;
}

export interface FetchGitHubIssuesOptions {
  limit?: number;
  labels?: string[];
  since?: string;
}

export async function fetchGitHubIssues(
  owner: string,
  repo: string,
  options: FetchGitHubIssuesOptions = {}
): Promise<GitHubIssue[]> {
  const { limit = 30, labels, since } = options;

  if (!isGhAvailable() || !isGhAuthenticated()) {
    throw new Error("GitHub CLI (gh) is not available or not authenticated. Run 'gh auth login'.");
  }

  // Build query parameters - only open issues, no PRs
  const params = new URLSearchParams();
  params.append("state", "open");
  params.append("per_page", String(Math.min(limit, 100)));
  if (labels && labels.length > 0) {
    params.append("labels", labels.join(","));
  }
  if (since) {
    params.append("since", since);
  }

  const path = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.toString()}`;

  try {
    const issues = await runGhJsonAsync<Array<GitHubIssue & { pull_request?: unknown }>>(["api", path]);
    return issues.filter((issue) => !issue.pull_request).slice(0, limit);
  } catch (error) {
    throw new Error(getGhErrorMessage(error));
  }
}

export interface TaskImportOptions {
  limit?: number;
  labels?: string[];
}

async function resolveImportedIssueGithubTracking(store: TaskStore): Promise<{ enabled: true } | undefined> {
  const projectSettings = await store.getSettings();
  if (projectSettings.githubLinkImportedIssuesToTracking === true) {
    /*
    FNXC:GithubImportTracking 2026-07-01-00:00:
    The import-only linking setting deliberately bypasses ordinary new-task defaults for GitHub issue imports only. CLI import paths set githubTracking.enabled so the tracking hook adopts the sourceIssue instead of creating another issue.
    */
    return { enabled: true };
  }

  const globalSettings = await store.getGlobalSettingsStore().getSettings();
  const resolvedTracking = resolveTaskGithubTracking(
    { githubTracking: undefined },
    projectSettings,
    globalSettings,
  );
  return resolvedTracking.enabled ? { enabled: true } : undefined;
}

export async function runTaskImportFromGitHub(
  ownerRepo: string,
  options: TaskImportOptions = {},
  projectName?: string
): Promise<void> {
  // Parse owner/repo
  const match = ownerRepo.match(/^([^/]+)\/([^/]+)$/);
  if (!match) {
    console.error(`Invalid owner/repo format: ${ownerRepo}`);
    console.error(`Expected format: owner/repo (e.g., dustinbyrne/fusion)`);
    process.exit(1);
  }

  const [, owner, repo] = match;
  const { limit = 30, labels } = options;

  console.log(`\n  Importing issues from ${owner}/${repo}...\n`);

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): MULTI-STEP mutation
  // (loop of creates, no interactivity). Resolution + initial list are
  // retried once; each `createTask` call in the loop is retried
  // independently — self-correcting on retry via the shared helper against
  // the growing existing-task set, so redoing an earlier iteration after a LATER
  // one's lock error is harmless. Store closed in a `finally`.
  const context = await resolveBoardContext(projectName, "import", true, "resolve project");
  const store = context.store;
  try {
    const existingTasks = await retryBoardCall(context, "import", "list tasks", () => store.listTasks({ slim: false }));

    let issues: GitHubIssue[];
    try {
      issues = await fetchGitHubIssues(owner, repo, { limit, labels });
    } catch (err) {
      console.error(`  ✗ ${err instanceof Error ? err.message : String(err)}\n`);
      await closeBoardContextAndExit(context, 1);
      return;
    }

    if (issues.length === 0) {
      console.log(`  No open issues found in ${owner}/${repo}.\n`);
      return;
    }

    const importedIssueGithubTracking = await retryBoardCall(context, "import", "resolve github tracking", () => resolveImportedIssueGithubTracking(store));

    let created = 0;
    let skipped = 0;

    for (const issue of issues) {
      // Re-evaluate the shared dedup helper against tasks created earlier in this run.
      const importedTask = existingTasks.find((task) => dashboard.isGitHubIssueAlreadyImported(task, {
        owner,
        repo,
        issueNumber: issue.number,
        sourceUrl: issue.html_url,
      }));
      if (importedTask) {
        console.log(`  → Skipping #${issue.number}: already imported as ${importedTask.id}`);
        skipped++;
        continue;
      }

      // Prepare title (truncate to 200 chars)
      const title = issue.title.slice(0, 200);

      // Prepare description
      const body = issue.body?.trim() || "(no description)";
      const description = `${body}\n\nSource: ${issue.html_url}`;

      // Create the task
      // FN-5060: intentional same-content sibling; deterministic guard skipped here.
      const source = dashboard.buildGitHubIssueSource(owner, repo, issue);
      const task = await retryBoardCall(context, "import", "create task", () => store.createTask({
        title: title || undefined,
        description,
        /* FNXC:WorkflowLifecycleColumns 2026-07-29-20:15 (U11): no explicit column —
           `createTaskImpl` resolves the WORKFLOW'S intake column, and `input.column` would
           override it. Hard-coding `"triage"` created the card in a column the default
           lineage no longer declares (#2515), i.e. straight into the stranded state. */
        dependencies: [],
        sourceIssue: source.sourceIssue,
        source: {
          sourceType: "github_import",
          sourceMetadata: source.sourceMetadata,
        },
        ...(importedIssueGithubTracking ? { githubTracking: importedIssueGithubTracking } : {}),
      }));
      // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert.
      await assertMintedMirrorAgreesWithRow(context, task);

      const label = cliTaskLabel(task);
      outputResult(`  ✓ Created ${task.id}: ${label}\n`);
      existingTasks.push(task);
      created++;
    }

    console.log();
    console.log(`  ✓ Imported ${created} tasks from ${owner}/${repo}${skipped > 0 ? ` (${skipped} skipped)` : ""}`);
    console.log();
  } finally {
    await closeProjectStore(context).catch(() => {});
  }
}

export type GitLabImportResource = "project-issues" | "group-issues" | "merge-requests";

async function createGitLabClientForStore(store: TaskStore): Promise<dashboard.GitLabClient> {
  const projectSettings = await store.getSettings();
  const globalSettings = await store.getGlobalSettingsStore().getSettings();
  const auth = dashboard.resolveGitlabAuth({ projectSettings, globalSettings });
  if (!auth.ok) throw new Error(auth.message);
  return new dashboard.GitLabClient(auth.auth);
}

export async function runTaskImportFromGitLab(
  target: string,
  options: TaskImportOptions & { resource?: GitLabImportResource } = {},
  projectName?: string,
): Promise<void> {
  const resource = options.resource ?? "project-issues";
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): MULTI-STEP mutation
  // (loop of creates+logs, no interactivity). Resolution + initial list are
  // retried once; each per-item create+log pair is retried independently —
  // self-correcting via the `isGitLabAlreadyImported` check, so redoing an
  // earlier iteration after a LATER one's lock error is harmless. Store
  // closed in a `finally`.
  const context = await resolveBoardContext(projectName, "import", true, "resolve project");
  const store = context.store;
  try {
    const client = await createGitLabClientForStore(store);
    console.log(`\n  Importing GitLab ${resource} from ${target}...\n`);
    const labelArray = options.labels ?? [];
    const items = resource === "project-issues"
      ? await client.listProjectIssues(target, { limit: options.limit, labels: labelArray })
      : resource === "group-issues"
        ? await client.listGroupIssues(target, { limit: options.limit, labels: labelArray })
        : await client.listMergeRequests(target, { limit: options.limit, labels: labelArray });
    if (items.length === 0) {
      console.log("  No GitLab resources found.\n");
      return;
    }
    const existingTasks = await retryBoardCall(context, "import", "list tasks", () => store.listTasks({ slim: false, includeArchived: false }));
    let created = 0;
    let skipped = 0;
    for (const item of items) {
      const provenance = dashboard.buildGitLabTaskProvenance({ auth: client.auth, resourceType: resource === "merge-requests" ? "merge_request" : resource === "group-issues" ? "group_issue" : "project_issue", item, projectInput: resource !== "group-issues" ? target : undefined, groupInput: resource === "group-issues" ? target : undefined });
      if (existingTasks.some((task) => dashboard.isGitLabAlreadyImported(task, provenance))) {
        console.log(`  → Skipping #${item.iid}: already imported`);
        skipped += 1;
        continue;
      }
      const title = resource === "merge-requests" ? `Review MR !${item.iid}: ${item.title.slice(0, 180)}` : item.title.slice(0, 200);
      const task = await retryBoardCall(context, "import", "create task", () => store.createTask({
        title: title || undefined,
        description: dashboard.buildGitLabTaskDescription(item),
        /* FNXC:WorkflowLifecycleColumns 2026-07-29-20:15 (U11): no explicit column —
           `createTaskImpl` resolves the WORKFLOW'S intake column, and `input.column` would
           override it. Hard-coding `"triage"` created the card in a column the default
           lineage no longer declares (#2515), i.e. straight into the stranded state. */
        dependencies: [],
        sourceIssue: provenance.sourceIssue,
        gitlabTracking: provenance.gitlabTracking,
        source: { sourceType: "gitlab_import", sourceMetadata: provenance.sourceMetadata },
      }));
      const loggedEntry = await retryBoardCall(context, task.id, "log entry", () => store.logEntry(task.id, resource === "merge-requests" ? "Imported merge request from GitLab" : "Imported from GitLab", item.webUrl));
      // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert.
      await assertMintedMirrorAgreesWithRow(context, task);
      existingTasks.push(task);
      created += 1;
      /*
      FNXC:TaskTitleCreationFloor 2026-11-25-15:08 (RUFU-864):
      The GitHub importer already echoed through `cliTaskLabel`; the GitLab copy printed the raw stored
      title, the one echo left that would render `Created FN-1: ` with nothing after the colon for a
      row whose title is blank. Single-sourced with every other echo.
      */
      outputResult(`  ✓ Created ${task.id}: ${cliTaskLabel(task)}\n`);
      /*
      FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
      The import lane writes one History line per imported item; a degraded post-commit History read
      prints as the second fact beside that item's saved-fact line, never as a non-zero exit that would
      read as "the import failed" after the card was created.
      */
      reportTaskLogReadDegradation(loggedEntry);
    }
    console.log(`\n  ✓ Imported ${created} GitLab tasks${skipped > 0 ? ` (${skipped} skipped)` : ""}\n`);
  } finally {
    await closeProjectStore(context).catch(() => {});
  }
}

export async function runTaskComment(id: string, message?: string, author?: string, projectName?: string, bodySource?: string, replan?: boolean) {
  // Interactive prompt runs BEFORE store resolution (not a board call).
  let text = message;
  if (text === undefined) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    text = await rl.question("Comment: ");
    rl.close();
  }

  if (!text || text.trim().length === 0) {
    console.error("Error: Comment is required");
    process.exit(1);
  }

  const trimmed = text.trim();
  if (trimmed.length > MAX_TASK_MESSAGE_LENGTH) {
    /*
    FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
    The bound and its sentence are unchanged. This is the RUFU-381 shape that made a 35 KB comment read as `too
    long` with no source named: the bound stays and the source is now named, as a SUFFIX so the prefix stays
    byte-identical for assertions elsewhere. `--body-file` is what makes a long body reachable from the shell at
    all, so the refusal that guards it has to say which source overflowed.
    */
    console.error(`Error: Comment must be between 1 and ${MAX_TASK_MESSAGE_LENGTH} characters${describeBodyRefusalSuffix(bodySource)}`);
    process.exit(1);
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write.
  await withBoardWrite(projectName, { id, action: "add comment" }, async (context) => {
    /*
    FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
    Resolve the author BEFORE the write, never from `process.env.USER` at the call site: an agent shell
    (pi markers or the engine-injected FUSION_AGENT_SESSION) must name its own agent author or be refused
    with COMMENT_AUTHOR_UNPROVEN - one loud stderr block, a deduped History row, exit 1, and no comment row.
    The parameter default `author = "user"` is deliberately GONE: leaving it would make an omitted
    --author indistinguishable from an explicit `--author user` and silently strand the operator's $USER
    fallback. `withBoardWrite` re-runs this whole callback after a lock error, so the History row uses the
    deduped seam; a failing log write must never mask the refusal. The comment write is skipped on this
    path, so neither log seam is called inside another locked operation.
    */
    const resolution = resolveCommentAuthor({ kind: "comment", explicit: author, env: process.env });
    if (!resolution.ok) {
      console.error(
        `Error: [${resolution.code}] this shell is an agent session, so a comment cannot be authored as the operator.\n` +
        "  Remedy: pass --author agent-<your agent id>, or run this from an operator terminal. Nothing was written.",
      );
      const store = context.store as unknown as Partial<TaskStore>;
      const refusalLog = store.logEntryOnce
        ? store.logEntryOnce(id, {
            action: `Comment refused: ${resolution.code}`,
            outcome: "agent shell did not name an agent author; no comment written",
            dedupeKey: `comment-author-unproven:${id}`,
            windowMs: 60_000,
          })
        : store.logEntry?.(id, `Comment refused: ${resolution.code}`, "agent shell did not name an agent author; no comment written");
      await Promise.resolve(refusalLog).catch(() => undefined);
      await closeBoardContextAndExit(context, 1);
      return;
    }
    const resolvedAuthor = resolution.author;
    let task;
    try {
      task = await context.store.addTaskComment(id, trimmed, resolvedAuthor, undefined, resolveCliCommentOrigin());
    } catch (err) {
      /*
      FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
      A contaminated comment is refused at the store seam: the rejection sentence (code point, index,
      script — never the raw character) goes to stderr, the exit is non-zero, and NEITHER success line
      prints. The refusal names no author: the operator's own text is refused, not blamed (RUFU-920).
      */
      if (err instanceof StoredTextCharsetError) {
        console.error(`Error: ${err.rejection}`);
        await closeBoardContextAndExit(context, 1);
      }
      throw err;
    }
    const latestComment = task.comments?.[task.comments.length - 1];

    /*
    FNXC:CommentDelivery 2026-09-27-20:40 (RUFU-259 Step 4):
    This command used to print "Comment added" and stop, which is the sentence this card exists to retire:
    an add that reaches nobody is not a delivery. The same core seam every dashboard surface uses runs here,
    so the answer reports the agent the body actually reached. No `onRouted`: this process has no heartbeat
    monitor, so the CLI never wakes anyone — the durable inbox row IS the hand-off, read at the next beat.
    A hand-off that cannot be attempted must not fail the command: the comment row is already written, so
    `null` degrades to the honest "nobody has been told" sentence rather than a non-zero exit.
    */
    const delivery = await deliverTaskCommentFromStore({
      store: context.store,
      task,
      comment: {
        id: latestComment?.id ?? "",
        text: trimmed,
        author: resolvedAuthor,
        createdAt: latestComment?.createdAt,
        kind: "comment",
      },
      source: "cli-comment",
      /*
      FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
      `--replan` sets the seam's spec-change intent: the comment routes to the planning side and the
      host applies the durable re-entry (status needs-replan + episode). Omitted, the intent defaults
      to "note" and the command is byte-identical to before.
      */
      intent: replan ? "spec-change" : undefined,
    }).catch(() => null);

    console.log();
    console.log(`  ✓ Comment added to ${task.id}`);
    if (latestComment) {
      console.log(`    ID: ${latestComment.id}`);
    }
    console.log(`    ${describeTaskCommentDelivery(delivery)}`);
    /*
    FNXC:CommentOutputHonesty 2026-12-17-18:36 (RUFU-1105):
    The RUFU-259 line above reports INBOX ROUTING; it is not a planner-inclusion claim. This sentence
    reports the second fact separately, derived from the shared strict predicate on the author actually
    STORED - never from the delivery result. Before this card the two facts were conflated: a comment
    whose author could never satisfy the planner's predicate still printed two success signals.
    */
    console.log(`    ${describePlannerContextInclusion(resolvedAuthor)}`);
    /*
    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The comment surface inherits the same two-facts rule: if the store seam this command rides ever
    degrades its post-commit History read, the classification rides the returned task and prints here
    as a second fact. addTaskComment does not ride the side table today, so this is a no-op on the
    healthy path and future-proofing on the degraded one.
    */
    reportTaskLogReadDegradation(task);
    console.log();
  });
}

/*
FNXC:CommentOutputHonesty 2026-12-17-18:36 (RUFU-1105):
One sentence naming whether the note is inside the planner's mandatory section, derived from the same
predicate the planner reads. Agent-authored rows say "agent comment", not "third-party attribution",
so an agent that posts under its own id sees the honest class too.
*/
function describePlannerContextInclusion(author: string): string {
  if (isOperatorCommentAuthor(author)) {
    return "Planner context: yes - this note is in the spec prompt the planner must address";
  }
  const klass = describeOperatorCommentAuthor(author);
  return klass === "agent"
    ? `Planner context: no - author "${author}" is recorded as an agent comment`
    : `Planner context: no - author "${author}" is recorded as third-party attribution`;
}

export async function runTaskComments(id: string, projectName?: string) {
  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board read.
  await withBoardWrite(projectName, { id, action: "read comments", writes: false }, async (context) => {
    const task = await context.store.getTask(id);
    const comments = task.comments || [];

    console.log();
    if (comments.length === 0) {
      console.log(`  No comments on ${id}`);
      console.log();
      return;
    }

    console.log(`  Comments for ${id}:`);
    for (const comment of comments) {
      /* FNXC:AgentTimestampFormat 2026-11-10-13:55 (RUFU-345): comment listings are quoted by agents via
         `fn task comments`; the stamp must be the shared UTC clock, not a host-locale rendering.
         FNXC:CommentOutputHonesty 2026-12-17-18:36 (RUFU-1105): each row also carries its author class
         from the shared predicate, so a shell-username row reads as an attribution, not an instruction. */
      console.log(`    ${comment.id} · ${comment.author} (${describeOperatorCommentAuthor(comment.author)}) · ${formatAgentTimestamp(comment.updatedAt || comment.createdAt)}`);
      console.log(`    ${comment.text}`);
    }
    console.log();
  });
}

export async function runTaskSteer(id: string, message?: string, projectName?: string, bodySource?: string, explicitAuthor?: string, replan?: boolean) {
  // Get message interactively if not provided as argument — BEFORE store
  // resolution (not a board call).
  let text = message;
  if (text === undefined) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    text = await rl.question("Message: ");
    rl.close();
  }

  // Validate message
  if (!text || text.trim().length === 0) {
    console.error("Error: Message is required");
    process.exit(1);
  }

  const trimmed = text.trim();
  if (trimmed.length > MAX_TASK_MESSAGE_LENGTH) {
    console.error(`Error: Message must be between 1 and ${MAX_TASK_MESSAGE_LENGTH} characters${describeBodyRefusalSuffix(bodySource)}`);
    process.exit(1);
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): single board write;
  // preserves the existing ENOENT→not-found translation (a non-lock error,
  // so it propagates immediately without retry-looping).
  await withBoardWrite(projectName, { id, action: "add steering comment" }, async (context) => {
    /*
    FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
    Same contract as `fn task comment`, mirrored rather than shared by parameter order: resolve before the
    write, refuse an agent shell that does not name its own agent author with COMMENT_AUTHOR_UNPROVEN (loud
    stderr, deduped History row, exit 1, no steering row), and pass the RESOLVED author to both the store
    write and the RUFU-259 delivery payload - both hard-coded "user" before this change, which is how an
    agent's steering re-triaged RUFU-693 as operator input. The operator arm still stores "user".
    */
    const resolution = resolveCommentAuthor({ kind: "steer", explicit: explicitAuthor, env: process.env });
    if (!resolution.ok) {
      console.error(
        `Error: [${resolution.code}] this shell is an agent session, so a steering comment cannot be authored as the operator.\n` +
        "  Remedy: pass --author agent-<your agent id>, or run this from an operator terminal. Nothing was written.",
      );
      const store = context.store as unknown as Partial<TaskStore>;
      const refusalLog = store.logEntryOnce
        ? store.logEntryOnce(id, {
            action: `Steering comment refused: ${resolution.code}`,
            outcome: "agent shell did not name an agent author; no steering comment written",
            dedupeKey: `comment-author-unproven:${id}`,
            windowMs: 60_000,
          })
        : store.logEntry?.(id, `Steering comment refused: ${resolution.code}`, "agent shell did not name an agent author; no steering comment written");
      await Promise.resolve(refusalLog).catch(() => undefined);
      await closeBoardContextAndExit(context, 1);
      return;
    }
    const resolvedAuthor = resolution.author;
    let task;
    try {
      task = await context.store.addSteeringComment(id, trimmed, resolvedAuthor, undefined, undefined, resolveCliCommentOrigin());
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as Record<string, unknown>).code === "ENOENT") {
        console.error(`Error: Task not found: ${id}`);
        await closeBoardContextAndExit(context, 1);
      }
      /*
      FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
      Same refusal contract as `fn task comment`: stderr sentence, non-zero exit, no success line.
      */
      if (err instanceof StoredTextCharsetError) {
        console.error(`Error: ${err.rejection}`);
        await closeBoardContextAndExit(context, 1);
      }
      throw err;
    }

    // Show success with preview
    const preview = trimmed.length > 60 ? trimmed.slice(0, 60) + "…" : trimmed;

    /*
    FNXC:CommentDelivery 2026-09-27-20:45 (RUFU-259 Step 4):
    `fn task steer` was the loudest instance of the defect: it is the command an operator types when they
    believe the agent is listening, and it only appended a row. Delivery goes through the same seam as
    every other surface (no `onRouted` — no heartbeat monitor in this process), and the answer now states
    who received it instead of only that a row was written. `addSteeringComment` returns the TASK, so the
    id handed to the seam is the appended row's, not the task's.
    */
    const latestSteering = task.steeringComments?.at(-1);
    const delivery = await deliverTaskCommentFromStore({
      store: context.store,
      task,
      comment: {
        id: latestSteering?.id ?? "",
        text: latestSteering?.text ?? trimmed,
        author: resolvedAuthor,
        createdAt: latestSteering?.createdAt,
        kind: "steering",
      },
      source: "cli-steer",
      /*
      FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
      Same opt-in as `fn task comment`: `--replan` declares the steering text is a spec-change request.
      */
      intent: replan ? "spec-change" : undefined,
    }).catch(() => null);

    console.log();
    console.log(`  ✓ Steering comment added to ${task.id}`);
    console.log(`    "${preview}"`);
    console.log(`    ${describeTaskCommentDelivery(delivery)}`);
    /*
    FNXC:CommentOutputHonesty 2026-12-17-18:36 (RUFU-1105):
    Same two-facts split as `fn task comment`: inbox routing and planner inclusion are stated
    separately, and the inclusion sentence derives from the predicate on the stored author.
    */
    console.log(`    ${describePlannerContextInclusion(resolvedAuthor)}`);
    /*
    FNXC:PostCommitReadHonesty 2026-12-18-06:15 (RUFU-1005):
    The steer surface inherits the same two-facts rule as `fn task comment` (see the comment seam):
    a degraded post-commit History read prints as the second fact, never as a non-zero exit that would
    read as "the steer failed" after the row was written.
    */
    reportTaskLogReadDegradation(task);
    console.log();
  });
}

// ── PR Creation ─────────────────────────────────────────────────────────────
//
// The PR-creation implementation moved to commands/pr.ts as `runPrCreate` when
// the per-task `fn task pr-create` command was retired in favor of the unified
// `fn pr` namespace (U8, R13). These re-exports are kept ONLY so existing
// importers/tests that referenced the old symbols keep resolving; `fn task
// pr-create` no longer dispatches from bin.ts. Prefer `runPrCreate` / `fn pr
// create` for new code.
export type { PrCreateOptions } from "./pr.js";
export { runPrCreate as runTaskPrCreate } from "./pr.js";

// ── Planning Mode ───────────────────────────────────────────────────────────

/** Helper to display thinking indicator */
function showThinking(): void {
  process.stdout.write("  AI is thinking...");
}

/** Helper to clear thinking indicator */
function clearThinking(): void {
  process.stdout.write("\r" + " ".repeat(20) + "\r");
}

/** Prompt for text (multi-line) question */
// FNXC:CliQuietMode 2026-07-16-01:00: Planning questions, choices, and
// validation are required prompt UI and must bypass the global stdout gate.
function writePromptUi(text: string): void {
  outputResult(text);
}

async function promptText(question: PlanningQuestion): Promise<string> {
  writePromptUi(`\n  ${question.question}\n`);
  if (question.description) {
    writePromptUi(`  ${question.description}\n`);
  }
  writePromptUi("  (Enter your response. Type DONE on its own line when finished):\n\n");

  const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
  const lines: string[] = [];

  return new Promise((resolve) => {
    const askLine = () => {
      rl.question("  ").then((line) => {
        if (line.trim() === "DONE") {
          rl.close();
          resolve(lines.join("\n"));
        } else {
          lines.push(line);
          askLine();
        }
      });
    };
    askLine();
  });
}

/** Prompt for single_select question */
async function promptSingleSelect(question: PlanningQuestion): Promise<string> {
  writePromptUi(`\n  ${question.question}\n`);
  if (question.description) {
    writePromptUi(`  ${question.description}\n`);
  }
  writePromptUi("\n");

  if (!question.options || question.options.length === 0) {
    throw new Error("Single select question has no options");
  }

  for (let i = 0; i < question.options.length; i++) {
    const opt = question.options[i];
    writePromptUi(`  ${i + 1}. ${opt.label}\n`);
    if (opt.description) {
      writePromptUi(`     ${opt.description}\n`);
    }
  }

  const rl = createInterface({ input: process.stdin, output: promptOutputStream() });

  while (true) {
    const answer = await rl.question("\n  Select (1-" + question.options.length + "): ");
    const num = parseInt(answer.trim(), 10);

    if (!isNaN(num) && num >= 1 && num <= question.options.length) {
      rl.close();
      return question.options[num - 1].id;
    }

    writePromptUi(`  Invalid selection. Please enter a number between 1 and ${question.options.length}\n`);
  }
}

/** Prompt for multi_select question */
async function promptMultiSelect(question: PlanningQuestion): Promise<string[]> {
  writePromptUi(`\n  ${question.question}\n`);
  if (question.description) {
    writePromptUi(`  ${question.description}\n`);
  }
  writePromptUi("  (Enter comma-separated numbers, e.g., 1,3,4):\n\n");

  if (!question.options || question.options.length === 0) {
    throw new Error("Multi select question has no options");
  }

  for (let i = 0; i < question.options.length; i++) {
    const opt = question.options[i];
    writePromptUi(`  ${i + 1}. ${opt.label}\n`);
    if (opt.description) {
      writePromptUi(`     ${opt.description}\n`);
    }
  }

  const rl = createInterface({ input: process.stdin, output: promptOutputStream() });

  while (true) {
    const answer = await rl.question("\n  Select (comma-separated): ");
    const nums = answer
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n));

    if (nums.length === 0) {
      writePromptUi("  Please select at least one option\n");
      continue;
    }

    const invalid = nums.filter((n) => n < 1 || n > question.options!.length);
    if (invalid.length > 0) {
      writePromptUi(`  Invalid selection: ${invalid.join(", ")}. Range: 1-${question.options.length}\n`);
      continue;
    }

    rl.close();
    return nums.map((n) => question.options![n - 1].id);
  }
}

/** Prompt for confirm question */
async function promptConfirm(question: PlanningQuestion): Promise<boolean> {
  writePromptUi(`\n  ${question.question}\n`);
  if (question.description) {
    writePromptUi(`  ${question.description}\n`);
  }

  const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
  const answer = await rl.question("\n  [Y/n]: ");
  rl.close();

  const trimmed = answer.trim().toLowerCase();
  return trimmed === "" || trimmed === "y" || trimmed === "yes";
}

/** Display planning summary */
function displaySummary(summary: PlanningSummary): void {
  console.log();
  console.log("  ╔══════════════════════════════════════════════════════════════╗");
  console.log("  ║                    Planning Summary                            ║");
  console.log("  ╠══════════════════════════════════════════════════════════════╣");
  console.log(`  ║ Title: ${summary.title.slice(0, 55).padEnd(55)} ║`);
  console.log("  ╠══════════════════════════════════════════════════════════════╣");

  // Description (wrapped to box width)
  const descLines = wrapText(summary.description, 58);
  for (const line of descLines.slice(0, 10)) {
    console.log(`  ║ ${line.padEnd(58)} ║`);
  }
  if (descLines.length > 10) {
    console.log(`  ║ ... (${descLines.length - 10} more lines) ...`.padEnd(62) + " ║");
  }

  console.log("  ╠══════════════════════════════════════════════════════════════╣");
  console.log(`  ║ Size: ${summary.suggestedSize.padEnd(52)} ║`);

  if (summary.suggestedDependencies.length > 0) {
    console.log(`  ║ Dependencies: ${summary.suggestedDependencies.join(", ").slice(0, 45).padEnd(45)} ║`);
  } else {
    console.log(`  ║ Dependencies: none`.padEnd(62) + " ║");
  }

  console.log("  ╠══════════════════════════════════════════════════════════════╣");
  console.log("  ║ Key Deliverables:                                              ║");
  for (const deliverable of summary.keyDeliverables) {
    console.log(`  ║   • ${deliverable.slice(0, 54).padEnd(54)} ║`);
  }
  console.log("  ╚══════════════════════════════════════════════════════════════╝");
  console.log();
}

/** Wrap text to specified width */
function wrapText(text: string, width: number): string[] {
  const lines: string[] = [];
  const paragraphs = text.split("\n");

  for (const paragraph of paragraphs) {
    if (paragraph.trim() === "") {
      lines.push("");
      continue;
    }

    let remaining = paragraph.trim();
    while (remaining.length > 0) {
      if (remaining.length <= width) {
        lines.push(remaining);
        break;
      }

      let breakPoint = width;
      while (breakPoint > 0 && remaining[breakPoint] !== " ") {
        breakPoint--;
      }

      if (breakPoint === 0) {
        // No space found, force break
        breakPoint = width;
      }

      lines.push(remaining.slice(0, breakPoint));
      remaining = remaining.slice(breakPoint).trim();
    }
  }

  return lines;
}

/** Run the planning mode */
export async function runTaskPlan(
  initialPlanArg?: string,
  yesFlag = false,
  projectName?: string,
  baseBranch?: string,
  resumeSessionId?: string,
): Promise<string | undefined> {
  let initialPlan = initialPlanArg;

  // If no initial plan, prompt interactively
  if (!initialPlan && !resumeSessionId) {
    const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
    console.log("\n  Let's plan your task. What would you like to accomplish?\n");
    initialPlan = await rl.question("  Describe your idea: ");
    rl.close();

    if (!initialPlan?.trim()) {
      console.error("\n  Description is required");
      process.exit(1);
    }
  }

  // FNXC:CliBoardMutation 2026-07-09-00:00 (FN-7734): INTENTIONALLY
  // long-lived/interactive (multi-turn planning Q&A loop with network
  // planning-session calls) — per the Step 1 audit decision, the Q&A loop
  // itself is NOT retry-wrapped (forbidden by this task's "Do NOT" list);
  // only the ONE discrete board write (`store.createTask` on confirm) is
  // retried via `retryBoardCall`. The resolved context is closed explicitly
  // on every exit path (all `process.exit()` calls, the SIGINT handler, and
  // both `return` paths), since `process.exit()` skips pending `finally`
  // blocks (MEMORY.md).
  const context = await resolveBoardContext(projectName, "plan", true, "resolve project");
  const store = context.store;

  // Create (or resume) the planning session
  let sessionId: string;
  let firstQuestion: PlanningQuestion;

  /*
  FNXC:PlanningMultiTask 2026-07-24-03:40:
  Review P1: CLI planning sessions were memory-only (setAiSessionStore only ran in the
  dashboard server), so `--resume` could never find a session across invocations and CLI
  claim/linkage state was invisible to the dashboard. Wire the durable AiSessionStore over
  the resolved board store before any session work; legacy stores without an async layer
  stay in-memory and resume is honestly reported as unavailable.
  */
  const durablePlanningStore = await ensureDurablePlanningSessionStore(store).catch(() => false);

  try {
    showThinking();
    const projectPath = context.projectPath;
    if (resumeSessionId) {
      /*
      FNXC:PlanningMultiTask 2026-07-24-02:30:
      Agent/CLI parity with the dashboard's reopen loop: resuming an existing session (even a
      validated one that already created a task) continues the interview. When no question is
      awaiting input, a refine turn regenerates one — the server reopens the session and
      rotates the creation epoch when its current epoch already produced a task, so a later
      /validate creates a NEW task instead of replaying the old one.

      FNXC:PlanningMultiTask 2026-07-24-03:40:
      Review findings: resume failures THROW instead of process.exit (fn_task_plan runs inside
      the pi host process — an exit killed the whole agent session), and the regenerating
      refine turn only fires WITH expressed intent (the provided description becomes the
      refine focus) so merely resuming never rotates the epoch or un-validates the plan.
      */
      const existing = await getPlanningSession(resumeSessionId);
      if (!existing) {
        clearThinking();
        await closeProjectStore(context).catch(() => {});
        throw new SessionNotFoundError(
          durablePlanningStore
            ? `Planning session ${resumeSessionId} not found or expired.`
            : `Planning session ${resumeSessionId} not found — this store does not persist planning sessions, so resume only works within the process that created the session.`,
        );
      }
      sessionId = resumeSessionId;
      if (existing.currentQuestion) {
        firstQuestion = existing.currentQuestion;
      } else {
        const focus = initialPlan?.trim();
        if (!focus) {
          clearThinking();
          await closeProjectStore(context).catch(() => {});
          throw new InvalidSessionStateError(
            "This plan has no question awaiting input. Provide a description of what to refine next (it becomes the refine focus) to continue the interview.",
          );
        }
        const regenerated = await submitResponse(sessionId, { refine: true, focus }, projectPath, undefined, store);
        if (regenerated.type !== "question") {
          clearThinking();
          await closeProjectStore(context).catch(() => {});
          throw new InvalidSessionStateError("Could not resume the interview for this session.");
        }
        firstQuestion = regenerated.data;
      }
      clearThinking();
    } else {
      const result = await createSession("127.0.0.1", initialPlan!.trim(), store, projectPath);
      clearThinking();
      sessionId = result.sessionId;
      firstQuestion = result.firstQuestion;
    }
  } catch (err) {
    clearThinking();

    if (err instanceof SessionNotFoundError || err instanceof InvalidSessionStateError) {
      // Resume-branch failures propagate to the caller (bin prints; fn_task_plan returns a tool error).
      throw err;
    }
    if (err instanceof RateLimitError) {
      console.error("\n  Rate limit exceeded. Maximum 1000 planning sessions per hour.\n");
      await closeBoardContextAndExit(context, 1);
      return undefined;
    }

    console.error(`\n  Failed to start planning session: ${err instanceof Error ? err.message : String(err)}\n`);
    await closeBoardContextAndExit(context, 1);
    return undefined;
  }

  // FNXC:PlanningMultiTask 2026-07-24-02:30: surface the session id so agents/operators can resume this plan later (`fn task plan --resume <id>` / fn_task_plan resumeSessionId) to create further tasks.
  console.log(`\n  Planning session: ${sessionId}`);

  // Interactive Q&A loop
  let currentQuestion = firstQuestion;
  let cancelled = false;

  // Handle Ctrl+C gracefully
  const handleSigint = () => {
    cancelled = true;
    console.log("\n\n  Planning session cancelled.\n");
    void closeProjectStore(context).catch(() => {}).finally(() => {
        try {
          process.exit(0);
        } catch {
          // process.exit is mocked (non-throwing in production) in some test harnesses.
        }
      });
  };

  process.on("SIGINT", handleSigint);

  try {
    while (!cancelled) {
      // Get user response based on question type
      let response: Record<string, unknown>;

      try {
        switch (currentQuestion.type) {
          case "text": {
            const textResponse = await promptText(currentQuestion);
            response = { [currentQuestion.id]: textResponse };
            break;
          }
          case "single_select": {
            const selectResponse = await promptSingleSelect(currentQuestion);
            response = { [currentQuestion.id]: selectResponse };
            break;
          }
          case "multi_select": {
            const multiResponse = await promptMultiSelect(currentQuestion);
            response = { [currentQuestion.id]: multiResponse };
            break;
          }
          case "confirm": {
            const confirmResponse = await promptConfirm(currentQuestion);
            response = { [currentQuestion.id]: confirmResponse };
            break;
          }
          default: {
            console.error(`\n  Unknown question type: ${String((currentQuestion as unknown as Record<string, unknown>).type)}`);
            await closeBoardContextAndExit(context, 1);
            return undefined;
          }
        }
      } catch (promptErr) {
        // Prompt was cancelled (Ctrl+C handled above)
        if (cancelled) {
          return undefined;
        }
        throw promptErr;
      }

      // `/validate` is an explicit user command available in every text answer.
      // The session never auto-finalizes: only this command calls validateSession.
      let result: { type: "question"; data: PlanningQuestion } | { type: "complete"; data: PlanningSummary };

      try {
        const requestedValidation = Object.values(response).some((value) =>
          typeof value === "string" && value.trim().toLowerCase() === "/validate",
        );
        showThinking();
        result = requestedValidation
          ? { type: "complete", data: await validateSession(sessionId) }
          : await submitResponse(sessionId, response) as typeof result;
        clearThinking();
      } catch (err) {
        clearThinking();

        if (err instanceof SessionNotFoundError) {
          console.error("\n  Session expired. Please start again.\n");
          await closeBoardContextAndExit(context, 1);
          return undefined;
        }
        if (err instanceof InvalidSessionStateError) {
          console.error(`\n  Invalid session state: ${err.message}\n`);
          await closeBoardContextAndExit(context, 1);
          return undefined;
        }

        console.error(`\n  Error: ${err instanceof Error ? err.message : String(err)}\n`);
        await closeBoardContextAndExit(context, 1);
        return undefined;
      }

      if (result.type === "complete") {
        // Display summary
        displaySummary(result.data);

        // Ask for confirmation (unless --yes flag)
        let confirmed = yesFlag;
        if (!yesFlag) {
          const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
          const answer = await rl.question("  Create this task? [Y/n]: ");
          rl.close();
          const trimmed = answer.trim().toLowerCase();
          confirmed = trimmed === "" || trimmed === "y" || trimmed === "yes";
        }

        if (confirmed) {
          /*
          FNXC:PlanningMultiTask 2026-07-24-02:30:
          Review finding (P1 agent-native parity): the CLI/agent surface used to call
          store.createTask directly with no proposalClaimId — no idempotency, no session
          linkage, tasks outside the epoch sequence. It now creates through the same
          claim-aware path as the dashboard (epoch-derived key, claim CAS lifecycle,
          validate-on-create), which also makes the retryBoardCall wrapper safe: a retried
          call reconciles the already-inserted task instead of duplicating it (FN-7734).
          */
          const { task, alreadyCreated } = await retryBoardCall(context, "plan", "create task", () =>
            createTaskFromPlanSession(sessionId, store, { baseBranch: baseBranch?.trim() || undefined }));
          // FNXC:BoardBackendIdentity 2026-12-12-18:05 (RUFU-997): minted-mirror collision assert (fresh creates only).
          if (!alreadyCreated) {
            await assertMintedMirrorAgreesWithRow(context, task);
          }

          console.log();
          outputResult(`  ${alreadyCreated ? "✓ Task already created from this plan:" : "✓ Created"} ${task.id}: ${cliTaskLabel(task)}\n`);
          console.log(`    Column: ${task.column ?? "triage"}`);
          if (task.dependencies.length > 0) {
            console.log(`    Dependencies: ${task.dependencies.join(", ")}`);
          }
          console.log(`    Path:   .fusion/tasks/${task.id}/`);
          console.log();

          /*
          FNXC:PlanningMultiTask 2026-07-24-02:30:
          Task creation is not the end of the plan (dashboard parity): the operator can keep
          refining and create another task — the refine turn reopens the session and rotates
          the creation epoch server-side. Non-interactive callers (--yes / fn_task_plan) stop
          after one task and can continue later via `fn task plan --resume <sessionId>`.
          */
          if (!yesFlag) {
            // FNXC:PlanningMultiTask 2026-07-24-03:20: close the interface on every path, including thrown prompts (review finding — a leaked readline keeps the process alive).
            const rlContinue = createInterface({ input: process.stdin, output: promptOutputStream() });
            let wantsMore = false;
            let focus = "";
            try {
              const continueAnswer = await rlContinue.question("  Keep refining this plan to create another task? [y/N]: ");
              wantsMore = ["y", "yes"].includes(continueAnswer.trim().toLowerCase());
              if (wantsMore) {
                focus = (await rlContinue.question("  What should the next refinement focus on? ")).trim();
              }
            } finally {
              rlContinue.close();
            }
            if (!wantsMore) {
              return task.id;
            }
            /*
            FNXC:PlanningMultiTask 2026-07-24-03:40:
            Review finding: a provider error on this refine turn used to escape the loop's
            error handling AFTER the task was created, discarding the task id. The task
            exists — report the refine failure and return it.
            */
            try {
              showThinking();
              const refined = await submitResponse(sessionId, { refine: true, ...(focus ? { focus } : {}) }, context.projectPath, undefined, store);
              clearThinking();
              if (refined.type === "question") {
                currentQuestion = refined.data;
                continue;
              }
              console.log("\n  Could not continue the interview; the created task is ready.\n");
            } catch (refineErr) {
              clearThinking();
              console.error(`\n  Refine failed (${refineErr instanceof Error ? refineErr.message : String(refineErr)}); the created task is ready. Resume later with: fn task plan --resume ${sessionId}\n`);
            }
          }

          return task.id;
        }

        console.log("\n  Task creation cancelled.\n");
        return undefined;
      }

      // Next question
      currentQuestion = result.data;
    }
  } finally {
    process.off("SIGINT", handleSigint);
    await closeProjectStore(context).catch(() => {});
  }
}
