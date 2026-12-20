/**
 * AgentStore - persistence for agent lifecycle management.
 *
 * FNXC:PostgresRuntimeStorage 2026-07-14-18:49:
 * Agent records, heartbeat events, runs, task sessions, API keys, config
 * revisions, and blocked-state snapshots are stored in project-scoped PostgreSQL tables.
 * Managed instruction bundle markdown files remain on disk because they are
 * edited as normal project files.
 */

import { mkdir, readFile, writeFile, readdir, unlink, rename, access, appendFile } from "node:fs/promises";
import { constants as fsConstants, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  Agent,
  AgentState,
  AgentCapability,
  /*
  FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
  The closed built-in ownership vocabulary, imported as a TYPE so `Agent.builtinRole`, `AgentData`, and the
  impact record all speak the same tokens as the `agents.builtin_role` column.
  */
  BuiltinAgentRole,
  AgentCreateInput,
  AgentUpdateInput,
  AgentApiKey,
  AgentApiKeyCreateResult,
  AgentHeartbeatEvent,
  AgentHeartbeatRun,
  AgentHeartbeatRunStats,
  BlockedStateSnapshot,
  AgentDetail,
  AgentBudgetConfig,
  AgentBudgetStatus,
  AgentTaskSession,
  AgentConfigRevision,
  AgentConfigSnapshot,
  AgentAccessState,
  AgentPermissionPolicy,
  OrgTreeNode,
  InstructionsBundleConfig,
  AgentRating,
  AgentRatingSummary,
  AgentRatingInput,
  Task,
  AgentLogEntry,
} from "../types.js";
import {
  AGENT_CONFIG_ACTOR_CORE_INTERNAL,
  AGENT_CONFIG_ACTOR_UNKNOWN,
  AGENT_VALID_TRANSITIONS,
  agentToConfigSnapshot,
  deriveAgentConfigSource,
  diffConfigSnapshots,
  isEphemeralAgent,
  CheckoutConflictError,
  DEFAULT_HEARTBEAT_PROCEDURE_PATH,
  getDefaultHeartbeatProcedurePath,
  getCanonicalAgentInstructionsBundleDirName,
  getLegacyAgentAssetDirectoryName,
  getLegacyAgentInstructionsBundleDirName,
  getSafeAgentAssetIdSegment,
} from "../types.js";
import type { AgentConfigActor } from "../types.js";
import type { CentralClaimStore, CheckoutClaimContext, RunMutationContext } from "../types.js";
import type { TaskStore } from "../store.js";
import {columnsWithFlag, resolveTaskLifecycleColumns} from "../workflows/workflow-lifecycle-traits.js";
/*
FNXC:AgentLaneState 2026-11-28-06:40 (RUFU-1224): resume-time pause-marker cleanup asked a locally spelled
`currentState === "paused" || currentState === "error"`. That is the shared stopped-lane vocabulary, and
RUFU-247's rule is that consumers ask the leaf instead of re-spelling it - a copy here would silently stop
clearing the marker for any state the registry adds.
*/
import { isAgentStateStopped } from "./agent-pause-reasons.js";
/*
FNXC:AssignedAgentLaneDown 2026-11-28-12:40 (RUFU-1224):
The claim gate uses the shared lane verdict, not a local state test, so the surface that refuses to hand a
card to a lane and the surface that tells the operator that lane is down ask one question of one authority.
*/
import { isAgentLaneDown } from "./agent-lane-state.js";
import { classifyWorkflowAgentNode } from "../workflows/workflow-ir-types.js";
import { findWorkflowNodeInstance } from "../workflows/workflow-node-instance.js";
import { resolveWorkflowIrForTask } from "../workflows/workflow-ir-resolver.js";
import { withTaskWorkflowSerialization } from "../task-store/async/async-workflow-workitems.js";
import { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "../types.js";
import { computeAccessState, normalizePermissions } from "./agent-permissions.js";
import { assertImplementationTaskBindAllowed, evaluateImplementationTaskBind, isWorkflowPrincipalEligible } from "./agent-role-policy.js";
import { normalizeAgentPermissionPolicy } from "./agent-permission-policy.js";
import { normalizeAgentRoles } from "../types/agents/agents.js";
import { Database } from "../db/db.js";
import type { AsyncDataLayer } from "../postgres/data-layer.js";
import { appendAgentActivityEvent } from "../task-store/async/async-agent-activity.js";
import { resolveAgentActivityAttribution } from "../task-store/agent-activity-outbox.js";
import * as postgresSchema from "../postgres/schema/index.js";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { acquireTaskAdvisoryXactLock } from "../task-store/task-advisory-lock.js";

/*
 * FNXC:SqliteFinalRemoval 2026-06-25-23:30:
 * Async Drizzle helpers for backend-mode (PostgreSQL) AgentStore operations.
 * Each helper targets the project-schema tables via Drizzle and is the async
 * equivalent of the sync this.db.prepare() call sites below.
 */
import type { QueryHandle } from "../async-stores/async-mission-store-queries.js";
import {
  mergeAgentRow,
  writeAgent as writeAgentAsync,
  readAgent as readAgentAsync,
  listAgentRows as listAgentRowsAsync,
  findAgentRowsByName as findAgentRowsByNameAsync,
  deleteAgent as deleteAgentAsync,
  recordHeartbeat as recordHeartbeatAsync,
  getHeartbeatHistory as getHeartbeatHistoryAsync,
  appendConfigRevision as appendConfigRevisionAsync,
  readConfigRevisions as readConfigRevisionsAsync,
  findConfigRevisionById as findConfigRevisionByIdAsync,
  addRating as addRatingAsync,
  getRatings as getRatingsAsync,
  deleteRating as deleteRatingAsync,
  saveRun as saveRunAsync,
  getRunDetail as getRunDetailAsync,
  getRecentRuns as getRecentRunsAsync,
  getRunById as getRunByIdAsync,
  listActiveHeartbeatRuns as listActiveHeartbeatRunsAsync,
  getRunStatusCounts as getRunStatusCountsAsync,
  getTaskSession as getTaskSessionAsync,
  upsertTaskSession as upsertTaskSessionAsync,
  deleteTaskSession as deleteTaskSessionAsync,
  readApiKeys as readApiKeysAsync,
  insertApiKey as insertApiKeyAsync,
  revokeApiKeyRow as revokeApiKeyRowAsync,
  getLastBlockedState as getLastBlockedStateAsync,
  setLastBlockedState as setLastBlockedStateAsync,
  clearLastBlockedState as clearLastBlockedStateAsync,
  /*
  FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
  Pre-delete impact measurement, so the operator can see what an agent owns before the row is removed.
  */
  selectAgentDeletionImpact,
  type AgentDeletionImpact,
} from "../async-stores/async-agent-store.js";
import { createLogger } from "../process/logger.js";
import { agentRunLogFileName } from "./agent-log-constants.js";
import { agentLogRunSpillDir, agentLogSpillBaseFromAgentsDir, resolveAgentLogDetailsForRead, spillAgentLogDetail } from "./agent-log-detail-spill.js";
import { FsWatchPollController } from "../process/fs-watch-poll-controller.js";
import {
  BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG,
  BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST,
  // FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): the column is the ownership authority, so
  // provisioning reads it through the one narrowing point for its vocabulary.
  asBuiltinAgentRole,
  type BuiltinWorkflowRole,
} from "./workflow-role-agent-defaults.js";
import {
  BUILTIN_MEMORY_AGENT_DEFAULT,
  BUILTIN_MEMORY_AGENT_FALLBACK_NAME,
  BUILTIN_MEMORY_AGENT_NAME,
  BUILTIN_MEMORY_AGENT_PROVENANCE_KEY,
} from "./memory-agent-defaults.js";
/*
FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
The bounded FN-9177 seam is the ONLY emitter used for provisioning outcomes, and the host is the injected
TaskStore (the same host every other core best-effort row uses). Bounded so an absent, throwing, rejecting,
or never-settling audit store cannot change a provisioning outcome — telemetry must never become the reason
a project fails to start.
*/
import { emitBoundedRunAudit } from "../run-audit/emit-bounded-run-audit.js";
import type { RunAuditMutationType } from "../types/audit/run-audit.js";

const agentStoreLog = createLogger("agent-store");

/**
 * Raised when a normalized durable-agent display name identifies more than one record.
 * Exact agent IDs never use this conflict path.
 *
 * FNXC:AgentIdentityResolution 2026-10-04-10:41:
 * Durable display names are operator-editable and legacy data may contain duplicates. Name-capable
 * surfaces must expose every matching ID in stable order rather than selecting a database-order
 * winner or making unrelated exact-ID reads depend on a full roster scan.
 */
export class AmbiguousAgentNameError extends Error {
  readonly code = "AMBIGUOUS_AGENT_NAME";

  constructor(
    readonly query: string,
    readonly normalizedName: string,
    readonly candidateAgentIds: string[],
  ) {
    super(`Agent name "${query}" is ambiguous; matching agent IDs: ${candidateAgentIds.join(", ")}`);
    this.name = "AmbiguousAgentNameError";
  }
}

function normalizeAgentLookupName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/*
FNXC:WorkflowAgentIdentities 2026-08-08-06:11:
Only a unique subset of the two managed mirror names is an incomplete default bundle eligible for
repair. Extra or duplicate inventory entries are operator-owned configuration and must not be
silently normalized during startup.
*/
function isCanonicalOrPartialBuiltinWorkflowBundle(config: InstructionsBundleConfig | undefined): boolean {
  if (config?.mode !== "managed" || config.entryFile !== "AGENTS.md") return false;
  return config.files.every((file) => (file === "AGENTS.md" || file === "soul.md")
    && config.files.indexOf(file) === config.files.lastIndexOf(file));
}

function isCompleteBuiltinWorkflowBundle(config: InstructionsBundleConfig | undefined): boolean {
  return isCanonicalOrPartialBuiltinWorkflowBundle(config)
    && config!.files.length === BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG.files.length;
}

/**
 * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
 * Refuses a `updateAgent` call that AUTHORS a change to a built-in provenance mirror.
 *
 * Why a refusal rather than a silent strip: the caller believes it changed something. Silently dropping the
 * key would leave it holding a metadata object that the store does not contain, and the disagreement would
 * surface later as a role with no owner — the same silent class this card removes. Only a CHANGE is
 * refused: callers legitimately round-trip a whole `metadata` object (dashboard config save, import,
 * restore) and the mirrors must pass through untouched.
 *
 * The mirror set is a named list, never a negation, so a new metadata key defaults to writable.
 */
const BUILTIN_PROVENANCE_MIRROR_KEYS = ["builtInWorkflowRole", "workflowRole", BUILTIN_MEMORY_AGENT_PROVENANCE_KEY] as const;

/**
 * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
 * Derives the three provenance jsonb mirrors from a role token, so every writer produces the SAME mirror
 * shape from the SAME authority. Declared keys are stripped first, which is what makes the derivation
 * total: a demotion (`null`) and a reassignment (role A to role B) both leave no stale mirror behind.
 *
 * The mirrors stay writable-for-consumers on purpose — existing readers key off `builtInWorkflowRole` and
 * `builtInMemoryAgent` — but they are output, never input; `agents.builtin_role` is the authority.
 */
function applyBuiltinOwnershipMirrors(
  metadata: Record<string, unknown> | undefined,
  role: BuiltinAgentRole | null | undefined,
): Record<string, unknown> {
  const { builtInWorkflowRole: _workflow, workflowRole: _role, [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: _memory, ...rest } = metadata ?? {};
  if (role === "memory-keeper") return { ...rest, [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: true };
  if (role) return { ...rest, builtInWorkflowRole: true, workflowRole: role };
  return rest;
}

function assertBuiltinProvenanceMirrorsUnchanged(agent: Agent, updates: { metadata?: Record<string, unknown> }): void {
  if (updates.metadata === undefined) return;
  const prior = agent.metadata ?? {};
  const next = updates.metadata;
  const tampered = BUILTIN_PROVENANCE_MIRROR_KEYS.filter((key) => prior[key] !== next[key]);
  if (tampered.length === 0) return;
  throw new Error(
    `Agent ${agent.id}: built-in provenance metadata [${tampered.join(", ")}] is a derived mirror of the `
    + `agents.builtin_role column and cannot be written through updateAgent; change ownership via the column.`,
  );
}

function compareBuiltinWorkflowOwnerAge(a: Agent, b: Agent): number {
  const aTime = Date.parse(a.createdAt);
  const bTime = Date.parse(b.createdAt);
  const aValid = Number.isFinite(aTime);
  const bValid = Number.isFinite(bTime);
  if (aValid && bValid && aTime !== bTime) return aTime - bTime;
  if (aValid !== bValid) return aValid ? -1 : 1;
  return a.id.localeCompare(b.id);
}

/* ============================================================================
 * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
 * Built-in role provisioning's ownership decision and its durable record.
 *
 * WHY THIS EXISTS, measured: `provisionBuiltinWorkflowRoleAgents` decided "who owns this role?" from
 * `metadata.builtInWorkflowRole` + `metadata.workflowRole`, and its own loser-demoting step DELETED those
 * two keys. Once a project lost them wholesale the next `AgentStore.init()` saw zero owners and created a
 * fresh agent per role under a display name the project already held, and the init after that repeated it.
 * saneca measured 80 rows across the five built-in names, ~75 carrying neither key, in 14 batches of
 * exactly five between 2026-10-03T15:26Z and 2026-10-06T13:12Z — and a run-audit query over that window for
 * agent creation returned NOTHING while no log line mentioned it, so the board read healthy for eight
 * weeks. The fixes below are therefore three separate properties, and a reviewer should check all three:
 *   1. ownership is a COLUMN (`agents.builtin_role`) the database enforces, not droppable jsonb;
 *   2. a missing owner is REPAIRED (re-adopt a provably-demoted row) or REFUSED AND RECORDED — never
 *      answered by silently creating a second same-named row;
 *   3. every create / re-adoption / refusal / demotion lands a run-audit row AND a log line.
 * ==========================================================================*/

/** Run-audit id for "provisioning created a new row to own a role". Declared in core's closed union. */
export const BUILTIN_PROVISIONED_MUTATION_TYPE: RunAuditMutationType = "agent:builtin-provisioned";

/** Run-audit id for every ownership decision that was not a plain create. Declared in core's closed union. */
export const BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE: RunAuditMutationType = "agent:builtin-ownership-repair";

/**
 * Synthetic agent id for these rows. It is NOT `"system"`, which authenticates real mutations elsewhere,
 * and NOT an agent that could ever exist — these rows describe the store's own startup decision.
 */
export const BUILTIN_PROVISIONING_AUDIT_AGENT_ID = "builtin-provisioning";

/** Which provisioning path made the decision. Closed enum. */
export type BuiltinProvisioningPath = "workflow-role" | "memory-keeper";

/**
 * The closed set of ownership outcomes. `re-adopted` and `refused-operator-owned` are the two the
 * duplicate-set bug turns on: the first proves a project HEALED without a new row, the second proves an
 * operator's own same-named agent was neither adopted nor duplicated.
 */
export type BuiltinOwnershipOutcome =
  | "re-adopted"
  | "refused-operator-owned"
  | "demoted-duplicate"
  | "provisioning-refused";

/** How the owner came to own the role. Closed enum. */
export type BuiltinOwnershipSource = "created" | "re-adopted";

/**
 * One collected provisioning outcome. Records are gathered INSIDE the advisory-xact transaction and
 * emitted AFTER it settles — see `emitBuiltinOwnershipAudit` for why that ordering is mandatory.
 * Every field is an id, a count, or a fixed enum; display names and error prose are unrepresentable here.
 */
export interface BuiltinOwnershipAuditRecord {
  mutationType: typeof BUILTIN_PROVISIONED_MUTATION_TYPE | typeof BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE;
  path: BuiltinProvisioningPath;
  role: string;
  outcome?: BuiltinOwnershipOutcome;
  ownershipSource?: BuiltinOwnershipSource;
  agentId?: string;
  ownerAgentId?: string;
  sameNameRowCount?: number;
  sameNameNonEphemeralCount?: number;
  sameNameWithoutOwnershipCount?: number;
}

/** The three same-name measurements written to the audit row. Counts only — never the names themselves. */
export interface SameNameCounts {
  sameNameRowCount: number;
  sameNameNonEphemeralCount: number;
  sameNameWithoutOwnershipCount: number;
}

/**
 * Counts every row in `agents` sharing `name`, EPHEMERAL ROWS INCLUDED.
 *
 * This deliberately does NOT reuse `findAgentByName` / `hasNonEphemeralAgentWithName`: those exclude
 * ephemeral task workers on purpose, and that exclusion is precisely why a second same-named durable row
 * can be created without ever tripping the name-uniqueness gate. Reusing them would measure away the very
 * collision this record exists to report.
 */
export function countSameNameAgents(agents: readonly Agent[], name: string): SameNameCounts {
  const rows = agents.filter((agent) => agent.name === name);
  return {
    sameNameRowCount: rows.length,
    sameNameNonEphemeralCount: rows.filter((agent) => !isEphemeralAgent(agent)).length,
    sameNameWithoutOwnershipCount: rows.filter((agent) => asBuiltinAgentRole(agent.builtinRole) === undefined).length,
  };
}

/**
 * The re-adoption proof. An existing same-named row may be adopted as a role owner ONLY when every clause
 * holds — bare name equality is never sufficient, or an operator who named their own agent "Workflow
 * Executor" would be silently conscripted into the engine's routing.
 *
 * `title` and `bundleConfig` are NOT columns (they live inside the `data` jsonb), which is why this proof
 * is a TypeScript decision over the deserialized `Agent` and cannot be pushed into the migration's SQL.
 */
export function isProvablyDemotedBuiltinWorkflowAgent(
  row: Agent,
  definition: { name: string; title: string },
): boolean {
  if (asBuiltinAgentRole(row.builtinRole) !== undefined) return false;
  // A task-worker row is implementation infrastructure; it is never adoptable as a durable owner.
  if (isEphemeralAgent(row)) return false;
  if (row.name !== definition.name) return false;
  if (row.title !== definition.title) return false;
  return isCanonicalOrPartialBuiltinWorkflowBundle(row.bundleConfig);
}

/** Database row shape returned by SELECT on agentRatings. */
interface AgentRatingRow {
  id: string;
  agentId: string;
  raterType: string;
  raterId: string | null;
  score: number;
  category: string | null;
  comment: string | null;
  runId: string | null;
  taskId: string | null;
  createdAt: string;
}

/** Events emitted by AgentStore */
export interface AgentStoreEvents {
  /** Emitted when an agent is created */
  "agent:created": (agent: Agent) => void;
  /** Emitted when an agent is updated */
  "agent:updated": (agent: Agent, previousState?: AgentState) => void;
  /** Emitted when an agent is deleted */
  "agent:deleted": (agentId: string) => void;
  /** Emitted when a heartbeat is recorded */
  "agent:heartbeat": (agentId: string, event: AgentHeartbeatEvent) => void;
  /** Emitted when an agent state changes */
  "agent:stateChanged": (agentId: string, from: AgentState, to: AgentState) => void;
  /** Emitted when a config revision is recorded */
  "agent:configRevision": (agentId: string, revision: AgentConfigRevision) => void;
  /** Emitted when a task is assigned to an agent (taskId is non-empty) */
  "agent:assigned": (agent: Agent, taskId: string) => void;
  /** Emitted when a rating is added */
  "rating:added": (rating: AgentRating) => void;
  /** Emitted when a log entry is appended to a run's JSONL log. */
  "run:log": (agentId: string, runId: string, entry: AgentLogEntry) => void;
}

/** Ownership metadata that must be persisted with the initial active heartbeat-run row. */
export type HeartbeatRunInitialMetadata = Pick<
  AgentHeartbeatRun,
  "invocationSource" | "triggerDetail" | "contextSnapshot" | "processPid"
>;

/** Options for AgentStore constructor */
export interface AgentStoreOptions {
  /** Root directory for kb data (default: .fusion) */
  rootDir?: string;
  /** Optional TaskStore for checkout/release operations */
  taskStore?: TaskStore;
  /** Optional authoritative central claim store for cross-node checkout mutex. */
  claimStore?: CentralClaimStore;
  /** Project ID for central claim ownership rows (required when claimStore is set). */
  projectId?: string;
  /** Optional default nodeId when checkout leaseContext omits one. */
  nodeId?: string;
  /**
  /**
   * FNXC:SqliteFinalRemoval 2026-06-25-23:10:
   * When an AsyncDataLayer is injected, AgentStore operates in "backend mode":
   * all data access delegates to PostgreSQL via Drizzle and no SQLite Database
   * is constructed. When absent, the legacy SQLite path is byte-identical to
   * pre-migration. This mirrors the TaskStore dual-path pattern from
   * runtime-backend-injection. (The inMemoryDb test-only option was removed
   * as part of the SQLite runtime removal.)
   */
  asyncLayer?: AsyncDataLayer;
}

/** Agent data as stored in SQLite JSON columns */
interface AgentData {
  id: string;
  name: string;
  /*
  FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
  Declared here because `listAgents`/`getAgent` route every row through `parseAgent`, and a field this
  whitelist omits is a field the caller never sees. `mergeAgentRow` already put the authoritative
  `agents.builtin_role` value on the object; without this declaration `parseAgent` dropped it and
  provisioning would read "nobody owns this role" for a project whose column says otherwise — the
  duplicate-set bug re-authored inside its own fix. Measured: every listed row reported `builtinRole`
  undefined while `metadata.workflowRole` was set and the DB index rejected a second claim.
  */
  builtinRole?: BuiltinAgentRole | null;
  roles?: AgentCapability[];
  /** Deprecated compatibility projection persisted for legacy consumers. */
  role: AgentCapability;
  state: AgentState;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
  lastHeartbeatAt?: string;
  metadata: Record<string, unknown>;
  title?: string;
  icon?: string;
  imageUrl?: string;
  reportsTo?: string;
  runtimeConfig?: Record<string, unknown>;
  pauseReason?: string;
  permissions?: Record<string, boolean>;
  permissionPolicy?: AgentPermissionPolicy;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  lastError?: string;
  instructionsPath?: string;
  instructionsText?: string;
  soul?: string;
  memory?: string;
  bundleConfig?: InstructionsBundleConfig;
  heartbeatProcedurePath?: string;
}
interface AgentRow {
  id: string;
  name: string;
  role: AgentCapability;
  state: AgentState;
  taskId: string | null;
  createdAt: string;
  updatedAt: string;
  lastHeartbeatAt: string | null;
  metadata: string | null;
  data: string | null;
}
interface AgentLock {
  promise: Promise<unknown>;
}

/**
 * Default recurring heartbeat interval (1 hour). The engine's
 * HeartbeatTriggerScheduler already falls back to this value when an agent
 * has no explicit interval, but we also write it onto non-ephemeral agents at
 * creation time so the persisted config mirrors the effective schedule.
 */
export const DEFAULT_AGENT_HEARTBEAT_INTERVAL_MS = 3_600_000;

export function formatCurrentTaskLine(taskId: string, linkedTask: Pick<Task, "column"> | null | undefined): string {
  /*
  FNXC:AgentTaskStateDrift 2026-06-27-16:05:
  FN-7138 requires human-readable agent surfaces to include the linked task column so coordinators can distinguish legitimate transient triage/planning ownership from stale execution drift.
  */
  if (!linkedTask) {
    return `Current Task: ${taskId} (unresolved)`;
  }
  /*
  FNXC:WorkflowResolvedColumns 2026-07-31-08:10 (fleet phase — FLAGGED AND LEFT COUNTED):
  DELIBERATE-LITERAL — marked so it is no longer merely flagged. The note below already decided this
  stays; it said so in prose, which the census cannot read, so the site kept reading as backlog and
  every later pass re-derived the same answer. The marker moves it to `deliberateByFile`.
  A pure formatter over `Pick<Task, "column">` — no store, no task id, and its output PRINTS the column
  name for a human reader. Same class as `github-tracking-comments.ts:165` and
  `in-process-runtime`'s duration helpers: threading a resolution into a string builder to pick a word is
  the wrong trade, and the line degrades gracefully (it says "(not active — <column>)" only for the
  built-in completion id; on a renamed board it falls through to "(<column>)", which is still accurate, just
  specific).
  */
  /*
  DELIBERATE-LITERAL — reviewed 2026-07-31-12:10 (fleet). This picks a WORD for a human reader, not
  a lifecycle decision: `(not active — done)` versus `(done)`. It degrades gracefully on a renamed
  board — it falls through to `(<column>)`, still accurate, just less specific — and threading a
  resolution into a synchronous string builder to choose an adjective is the wrong trade.

  Marked rather than left counted because three separate workers have now independently re-derived
  this same conclusion. An unmarked correct site costs a fleet cycle every time the census points
  at it.
  */
  if (linkedTask.column === "done") {
    return `Current Task: ${taskId} (not active — ${linkedTask.column})`;
  }
  return `Current Task: ${taskId} (${linkedTask.column})`;
}

/**
 * Compute the runtimeConfig to persist for a newly created agent.
 *
 * - Ephemeral/task-worker agents (see {@link isEphemeralAgent}) keep whatever
 *   the caller supplied — task workers explicitly opt out of heartbeats via
 *   `runtimeConfig.enabled: false` and must not get a timer reintroduced.
 * - Every other agent has `heartbeatIntervalMs` filled in with the default
 *   when the caller omitted it, matching the scheduler's fallback behavior.
 *
 * Returns `undefined` when there's nothing to persist (only possible for
 * ephemeral agents with no incoming config).
 */
function normalizeStoredPermissions(raw: Record<string, boolean> | undefined): Record<string, boolean> | undefined {
  if (!raw) return undefined;
  const normalized = normalizePermissions(raw);
  if (normalized.size === 0) return undefined;
  return Object.fromEntries([...normalized].map((permission) => [permission, true]));
}

function resolveCreationRuntimeConfig(
  incoming: Record<string, unknown> | undefined,
  metadata: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const isEphemeral = isEphemeralAgent({ metadata });
  if (isEphemeral) {
    return incoming;
  }
  const rc: Record<string, unknown> = { ...(incoming ?? {}) };
  if (typeof rc.enabled !== "boolean") {
    rc.enabled = true;
  }
  if (typeof rc.autoClaimRelevantTasks !== "boolean") {
    rc.autoClaimRelevantTasks = true;
  }
  if (typeof rc.heartbeatIntervalMs !== "number" || !Number.isFinite(rc.heartbeatIntervalMs)) {
    rc.heartbeatIntervalMs = DEFAULT_AGENT_HEARTBEAT_INTERVAL_MS;
  }
  return rc;
}

/**
 * Process-wide cache of initialized Database connections, keyed by absolute
 * rootDir. Without this, callers that re-instantiate AgentStore per request
 * (the dashboard does this in ~65 places) reopen the SQLite file, re-run the
 * full schema migration, and re-execute `PRAGMA integrity_check` (a full table
 * scan) every time — on a multi-hundred-MB DB that's seconds per request and
 * leaks file handles. Sharing one Database object reduces all of that to a
 * one-time cost per process.
 *
 * In-memory DBs are intentionally *not* cached: they're test-only and each
 * test wants its own isolated `:memory:` connection.
 */
const agentStoreDbCache = new Map<string, Database>();

/*
FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
How many rows a run may still write AFTER its row is persisted `completed`. RUFU-783 (`64329e1de0`) moved
the close of a healthy heartbeat INSIDE the accepted `fn_heartbeat_done` execute
(`closePersistedRunAtDoneBoundary` -> `endHeartbeatRun(runId, "completed")` -> `saveRun` -> the fence in
`appendRunLog`), so the rows that say "this run is over" now arrive after the fence armed itself: the done's
own `tool_result` — the row that pairs with the `tool` row the Activity view and the zombie census both
read — plus the closing assistant text, which the AgentLogger holds in a buffer (`FLUSH_SIZE_BYTES = 1024`,
`FLUSH_INTERVAL_MS = 500`) and flushes as one row per flush AFTER the boundary.

Zero would truncate every healthy run log at its last sentence; unbounded puts the 922-cycle leak
(`run-451c5d7b`, 8,826 cycles across 174 episodes) straight back. Six rows is the boundary's own shape with
one flush of headroom, and it is a hard bound: the artifact freezes at zero. `terminated`/`failed` — the
watchdog, `startRun`'s safety net, an operator cancel — and a runId only proven terminal by a lazy read
(a boundary this process never served) are owed NOTHING and keep the immediate freeze. The engine-side
window that lets these rows reach this sink is `RUN_LOG_TERMINAL_TAIL_CALLBACKS` in
`packages/engine/src/agent-heartbeat.ts`: it is counted in provider callbacks, not rows, because a text
flush is one row out of dozens of admitted deltas — the row bound here is the artifact bound.
*/
export const RUN_LOG_TERMINAL_TAIL_ROWS = 6;

/*
FNXC:HeartbeatDispatchContention 2026-12-09-17:24 (RUFU-941):
The stats TYPES (AgentHeartbeatRunStats and friends) live in types/agents/agents.ts — the public
@fusion/core surface — so the dashboard's typed AgentDetail read can render them. The honesty
contract lives with them: measured zero vs could-not-measure null, four separately classified
statuses, terminated as a mid-session kill and never a failure.
*/

/** Default observation window for heartbeat run stats: one hour. */
export const AGENT_RUN_STATS_DEFAULT_WINDOW_MS = 60 * 60 * 1000;

/**
 * Paged-read limit for the stats helper: the same 50-row page getActiveHeartbeatRun and
 * getCompletedHeartbeatRuns already consume, so all three reads answer from one window.
 */
export const AGENT_RUN_STATS_READ_LIMIT = 50;

/**
 * AgentStore manages agent lifecycle with SQLite-backed persistence.
 * Follows the same patterns as TaskStore for consistency.
 */
export class AgentStore extends EventEmitter {
  private rootDir: string;
  private agentsDir: string;
  private locks: Map<string, AgentLock> = new Map();
  private _db: Database | null = null;
  private taskStore?: TaskStore;
  private readonly claimStore?: CentralClaimStore;
  private readonly claimProjectId?: string;
  private readonly defaultNodeId?: string;

  /**
   * FNXC:SqliteFinalRemoval 2026-06-25-23:15:
   * When set, AgentStore operates in backend mode (PostgreSQL via Drizzle).
   * All data access delegates to async helpers. No SQLite Database is
   * constructed. This mirrors the TaskStore dual-path pattern.
   */
  public readonly asyncLayer: AsyncDataLayer | null = null;

  /*
  FNXC:IncompletePgPorts 2026-07-26-20:40:
  In-memory agent rows filled by getAgent() so getCachedAgent can serve sync
  heartbeat config resolution under PostgreSQL (no sync SQLite handle).
  */
  private readonly agentMemoryCache = new Map<string, Agent>();

  /** True when AsyncDataLayer was injected. Gates all SQLite construction. */
  public get backendMode(): boolean {
    return this.asyncLayer !== null;
  }

  /*
   * FNXC:AgentStore 2026-07-09-08:15:
   * FN-7723 — `fn agent stop`/`start` mutate the agent row from a SEPARATE
   * process (the CLI opens its own AgentStore, writes, and exits), so the
   * engine's long-lived in-process `agent:updated`/`agent:stateChanged`
   * listeners (HeartbeatTriggerScheduler.watchAgentLifecycle) never fire for
   * those transitions — the only prior reconciliation was the 60s
   * `auditTimerRegistrations` sweep. This opt-in fs.watch+poll lifecycle
   * (started ONLY by the long-lived engine store, never the CLI/dashboard
   * short-lived stores) mirrors TaskStore's proven watch()/checkForChanges()
   * pattern: watch the `.fusion` dir for a fast-path nudge, always run a
   * poll fallback gated by db.getLastModified(), diff agent rows against a
   * last-seen snapshot, and re-emit the EXISTING `agent:updated`/
   * `agent:stateChanged` events (no new event names) so the engine's current
   * listeners react within a bounded latency instead of waiting up to 60s.
   * The audit sweep is retained unmodified as the durable backstop.
   *
   * FNXC:AgentStore 2026-07-09-14:20:
   * FN-7726 — the mechanical fs.watch+poll lifecycle (fail-soft watch setup,
   * setInterval, teardown) is now owned by the shared `FsWatchPollController`
   * (see fs-watch-poll-controller.ts) instead of being duplicated inline;
   * this store still owns the `agentSnapshotCache`/`lastKnownModified`/
   * `pollingInProgress` diff/gating state and the actual diff body in
   * checkForChanges(), passed to the controller as `onPoll`.
   */
  private readonly watchPoll = new FsWatchPollController();
  /** Back-compat accessor so existing tests can reach the live FSWatcher via `storeAny.watcher`. */
  private get watcher(): FSWatcher | null {
    return this.watchPoll.watcher;
  }
  /** Last-seen (state, updatedAt) per agent id, used to diff external changes. Populated on startWatching() and kept current by every in-process write via touchWatchSnapshot(). */
  private agentSnapshotCache: Map<string, { state: AgentState; updatedAt: string }> = new Map();
  private lastKnownModified = 0;
  private pollingInProgress = false;

  constructor(options: AgentStoreOptions = {}) {
    super();

    if (!options.rootDir && process.env.VITEST === "true") {
      throw new Error(
        "AgentStore requires an explicit rootDir during test execution. Pass an absolute path to avoid writing to unintended locations.",
      );
    }

    this.rootDir = options.rootDir ?? resolve(".fusion");
    this.agentsDir = join(this.rootDir, "agents");
    this.taskStore = options.taskStore;
    this.claimStore = options.claimStore;
    this.claimProjectId = options.projectId;
    this.defaultNodeId = options.nodeId;
    if (this.claimStore && !this.claimProjectId) {
      throw new Error("AgentStore requires projectId when claimStore is configured");
    }
    this.asyncLayer = options.asyncLayer ?? null;
  }

  private get backendProjectId(): string {
    const projectId = this.asyncLayer?.projectId;
    /*
    FNXC:AgentHeartbeatIsolation 2026-07-14-00:37:
    Backend heartbeat runs are project-owned. Reject unbound backend heartbeat/run access instead of silently reading or writing the legacy empty-string partition, which could mix ownership on a shared PostgreSQL cluster.
    */
    if (!projectId) {
      throw new Error("AgentStore backend heartbeat/run operations require asyncLayer.projectId");
    }
    return projectId;
  }

  /** The durable project partition used by workflow routing and capacity leases. */
  public get workflowProjectId(): string | undefined {
    return this.asyncLayer?.projectId;
  }

  /**
   * Whether this instance was constructed with a `TaskStore` mount.
   *
   * FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
   * Diagnostic-only capability read, never a lifecycle authority. `taskStore` is accepted
   * ONLY in the constructor (no setter exists and none may be added), so a composition root
   * that forgot the mount can only be caught by observation. `handoffTaskToWorkflowExecutor`,
   * `claimTaskForAgent`, and the checkout/release guards throw "TaskStore not configured…"
   * when unmounted; on 2026-10-10 that raw throw escaped the heartbeat handoff tool as a
   * `tool_error` and stranded an executor-class card. `HeartbeatMonitor.start()` reads this
   * getter once to warn at startup when a root handed it an unmounted store, naming the
   * composition defect before a lane pays for it.
   */
  public get taskStoreConfigured(): boolean {
    return this.taskStore !== undefined;
  }

  /**
   * FNXC:WorkflowAgentRouting 2026-08-07-05:52:
   * Workflow capacity is a PostgreSQL lease rather than a process-local count.
   * The project advisory lock serializes project then agent admission across
   * engine processes; model work starts only after this short transaction ends.
   */
  public async acquireWorkflowSessionCapacity(input: {
    agentId: string;
    attemptId: string;
    maxProjectSessions?: number;
    maxAgentSessions?: number;
    leaseDurationMs?: number;
  }): Promise<"acquired" | "project-capacity" | "agent-capacity"> {
    if (!this.asyncLayer) return "acquired";
    const projectId = this.backendProjectId;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (input.leaseDurationMs ?? 10 * 60_000)).toISOString();
    return this.asyncLayer.transactionImmediate(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${projectId}), hashtext('workflow-agent-capacity'))`);
      /*
       * FNXC:WorkflowAgentRouting 2026-08-07-07:16:
       * Capacity is a crash-safe lease, not a permanent counter. Reclaim only
       * expired rows while holding the same project admission lock used for the
       * count and insert, so a dead engine frees slots without oversubscription.
       */
      await tx.delete(postgresSchema.project.workflowAgentCapacityLeases).where(and(
        eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, projectId),
        lte(postgresSchema.project.workflowAgentCapacityLeases.expiresAt, now.toISOString()),
      ));
      const existing = await tx.select({ attemptId: postgresSchema.project.workflowAgentCapacityLeases.attemptId })
        .from(postgresSchema.project.workflowAgentCapacityLeases)
        .where(and(
          eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, projectId),
          eq(postgresSchema.project.workflowAgentCapacityLeases.attemptId, input.attemptId),
        )).limit(1);
      if (existing[0]) return "acquired";
      const projectCount = await tx.select({ count: sql<number>`count(*)::int` })
        .from(postgresSchema.project.workflowAgentCapacityLeases)
        .where(eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, projectId));
      if (input.maxProjectSessions !== undefined && (projectCount[0]?.count ?? 0) >= input.maxProjectSessions) return "project-capacity";
      const agentCount = await tx.select({ count: sql<number>`count(*)::int` })
        .from(postgresSchema.project.workflowAgentCapacityLeases)
        .where(and(
          eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, projectId),
          eq(postgresSchema.project.workflowAgentCapacityLeases.agentId, input.agentId),
        ));
      if (input.maxAgentSessions !== undefined && (agentCount[0]?.count ?? 0) >= input.maxAgentSessions) return "agent-capacity";
      await tx.insert(postgresSchema.project.workflowAgentCapacityLeases).values({
        projectId, agentId: input.agentId, attemptId: input.attemptId, createdAt: now.toISOString(), expiresAt,
      });
      return "acquired";
    });
  }

  /** Renew only the caller's project-scoped attempt; a reclaimed lease never resurrects. */
  public async renewWorkflowSessionCapacity(attemptId: string, leaseDurationMs = 10 * 60_000): Promise<boolean> {
    if (!this.asyncLayer) return true;
    const now = new Date();
    const result = await this.asyncLayer.db.update(postgresSchema.project.workflowAgentCapacityLeases)
      .set({ expiresAt: new Date(now.getTime() + leaseDurationMs).toISOString() })
      .where(and(
        eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, this.backendProjectId),
        eq(postgresSchema.project.workflowAgentCapacityLeases.attemptId, attemptId),
        /*
         * FNXC:WorkflowAgentRouting 2026-08-07-07:30:
         * Renew a currently live lease only. An expired row may already have
         * been reclaimed by another engine's admission transaction.
         */
        gt(postgresSchema.project.workflowAgentCapacityLeases.expiresAt, now.toISOString()),
      ))
      .returning({ attemptId: postgresSchema.project.workflowAgentCapacityLeases.attemptId });
    return result.length > 0;
  }

  /** Release is project-scoped and idempotent so cancellation and recovery may race safely. */
  public async releaseWorkflowSessionCapacity(attemptId: string): Promise<void> {
    if (!this.asyncLayer) return;
    await this.asyncLayer.db.delete(postgresSchema.project.workflowAgentCapacityLeases).where(and(
      eq(postgresSchema.project.workflowAgentCapacityLeases.projectId, this.backendProjectId),
      eq(postgresSchema.project.workflowAgentCapacityLeases.attemptId, attemptId),
    ));
  }

  private get db(): Database {
        throw new Error("SQLite Database is not available in backend mode (asyncLayer injected)");
}

  /**
   * Initialize the store by creating necessary directories.
   * Should be called before other operations.
   *
   * FNXC:SqliteFinalRemoval 2026-06-25-23:20:
   * In backend mode (asyncLayer injected), skip all SQLite construction and
   * one-shot SQLite migrations. The PostgreSQL schema baseline already
   * covers these migrations. Only create the agents directory.
   */
  async init(): Promise<void> {
    await mkdir(this.agentsDir, { recursive: true });
    /*
    FNXC:WorkflowAgentRouting 2026-08-07-03:12:
    Every upgraded or new project must have the four durable workflow owners
    once storage is ready. Their heartbeat remains disabled; graph routing may
    still invoke them independently of the heartbeat scheduler.

    FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
    Role provisioning is now wrapped exactly the way Memory Keeper's already was. Before this, a name
    collision raised `AgentAlreadyExistsError` out of `createAgent` and `init()` had no handler, so startup
    aborted and the whole board hung — a role with no owner was answered by a crash, not a decision. The
    provisioning path itself now refuses-and-records before it can reach that throw, so anything escaping
    here is genuinely unexpected; degrading with a warning keeps the project runnable either way, and
    `routeWorkflowPrincipal` still reaches a role-pool member.
    */
    try {
      await this.provisionBuiltinWorkflowRoleAgents();
    } catch (error) {
      agentStoreLog.warn(`Unable to provision built-in workflow role agents: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Memory upkeep is optional; its collision-safe provisioning must never prevent startup.
    try {
      await this.provisionBuiltinMemoryAgent();
    } catch (error) {
      agentStoreLog.warn(`Unable to provision built-in memory agent: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * One-shot migration that re-points every non-ephemeral agent off the
   * legacy shared `.fusion/HEARTBEAT.md` path onto their own per-agent
   * `.fusion/agents/<id>/HEARTBEAT.md` file. The legacy file's contents
   * are copied to the new location when present so operator edits are
   * preserved across the upgrade. The legacy file itself is left in place
   * — the migration is non-destructive in case the operator wants a
   * reference copy.
   *
   * Idempotent: tracks completion in the `__meta` table and short-circuits
   * on subsequent calls. Failures during file copy are logged via the
   * legacy console (no log dependency in core) and do not block startup —
   * the agent's `heartbeatProcedurePath` is still flipped, and the engine's
   * heartbeat resolver will fall back to the built-in template until the
   * file is seeded on next dashboard interaction.
   */
  private async migrateHeartbeatProcedurePathOnce(): Promise<void> {
    const migrationKey = "heartbeatProcedurePathPerAgent";
    const migrationVersion = "1";
    const row = this.db.prepare("SELECT value FROM __meta WHERE key = ?").get(migrationKey) as
      | { value: string }
      | undefined;
    if (row?.value === migrationVersion) {
      return;
    }

    // The legacy shared file lives at <projectRoot>/.fusion/HEARTBEAT.md.
    // `this.rootDir` is already `<projectRoot>/.fusion`, so the file is just
    // "HEARTBEAT.md" relative to it.
    let legacyContent: string | null = null;
    try {
      legacyContent = await readFile(join(this.rootDir, "HEARTBEAT.md"), "utf-8");
    } catch {
      legacyContent = null;
    }

    const agents = await this.listAgents({ includeEphemeral: false });
    let migratedCount = 0;
    for (const agent of agents) {
      if (agent.heartbeatProcedurePath !== DEFAULT_HEARTBEAT_PROCEDURE_PATH) {
        continue;
      }

      const newRelPath = await this.resolveCompatibleHeartbeatProcedurePath(agent);
      const newAbsPath = join(this.rootDir, "..", newRelPath);

      // Best-effort copy of operator edits to the new per-agent location.
      // Skip the write when the per-agent file already exists (someone
      // could have set this up manually) so we never clobber it.
      if (legacyContent !== null) {
        try {
          await mkdir(dirname(newAbsPath), { recursive: true });
          // Only seed the file if it doesn't already exist.
          try {
            await access(newAbsPath, fsConstants.F_OK);
          } catch {
            await writeFile(newAbsPath, legacyContent, "utf-8");
          }
        } catch {
          // Non-fatal — proceed with path flip even if the file copy failed.
        }
      }

      const updated: Agent = {
        ...agent,
        heartbeatProcedurePath: newRelPath,
        updatedAt: new Date().toISOString(),
      };
      await this.writeAgent(updated);
      migratedCount += 1;
    }

    this.db.prepare(`
      INSERT INTO __meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(migrationKey, migrationVersion);
    if (migratedCount > 0) {
      this.db.bumpLastModified();
    }
  }

  /**
   * One-way migration helper for projects that still have legacy agent JSON
   * files. Runtime code does not read these files after startup migration.
   */
  async importLegacyFileAgents(): Promise<number> {
    const files = await readdir(this.agentsDir).catch(() => [] as string[]);
    const agentFiles = files.filter((file) =>
      file.endsWith(".json") &&
      !file.includes("-heartbeats") &&
      !file.includes("-sessions") &&
      !file.includes("-runs") &&
      !file.includes("-revisions") &&
      !file.includes("-last-blocked")
    );

    let imported = 0;
    for (const file of agentFiles) {
      const agentId = file.replace(/\.json$/, "");
      const existing = await this.getAgent(agentId);
      if (existing) {
        continue;
      }

      try {
        const content = await readFile(join(this.agentsDir, file), "utf-8");
        const agent = this.parseAgent(JSON.parse(content) as AgentData);
        await this.writeAgent(agent);
        imported += 1;
      } catch {
        // Legacy files may be partially written or manually edited; ignore them.
      }
    }

    return imported;
  }

  /**
   * One-way migration helper for legacy structured run JSON files.
   * Runtime reads come from SQLite; this only seeds old projects.
   */
  async importLegacyFileRuns(): Promise<number> {
    /*
    FNXC:PostgresOnlyDataAccess 2026-07-17-14:20:
    One-shot legacy SQLite migration. In backend mode the INSERT below hits the
    removed-SQLite stub, and this method's per-file try/catch would swallow the
    throw and silently report "0 imported". There are no legacy SQLite file runs
    to import against PostgreSQL (the PG baseline already covers this), so no-op
    cleanly instead of laundering a stub throw into a false success.
    */
    /* FNXC:SqliteDualPathCleanup 2026-07-26-14:15: legacy run-dir import is SQLite-only; no-op under PG. */
    return 0;
  }

  private async importLegacyFileDataOnce(): Promise<void> {
    const migrationKey = "agentLegacyFileImportVersion";
    const migrationVersion = "2";
    const row = this.db.prepare("SELECT value FROM __meta WHERE key = ?").get(migrationKey) as
      | { value: string }
      | undefined;
    if (row?.value === migrationVersion) {
      return;
    }

    await this.importLegacyFileAgents();
    await this.importLegacyFileRuns();
    this.db.prepare(`
      INSERT INTO __meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(migrationKey, migrationVersion);
    this.db.bumpLastModified();
  }

  /**
   * One-shot migration that rewrites legacy `state = "terminated"` agents to
   * `state = "paused"` and preserves the origin via
   * `pauseReason = "migrated-from-terminated"`.
   *
   * Heartbeat run rows intentionally keep their independent `terminated`
   * terminal status; this migration only normalizes the agent lifecycle state.
   */
  private async migrateTerminatedAgentStateOnce(): Promise<void> {
    const migrationKey = "removeTerminatedAgentState";
    const migrationVersion = "1";
    const row = this.db.prepare("SELECT value FROM __meta WHERE key = ?").get(migrationKey) as
      | { value: string }
      | undefined;
    if (row?.value === migrationVersion) {
      return;
    }

    const rows = this.db.prepare("SELECT * FROM agents WHERE state = 'terminated'").all() as unknown as AgentRow[];
    let migratedCount = 0;
    for (const row of rows) {
      const agent = this.mapAgentRow(row);
      const updated: Agent = {
        ...agent,
        state: "paused",
        pauseReason: "migrated-from-terminated",
        updatedAt: new Date().toISOString(),
      };
      await this.writeAgent(updated);
      migratedCount += 1;
    }

    this.db.prepare(`
      INSERT INTO __meta (key, value)
      VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(migrationKey, migrationVersion);
    if (migratedCount > 0) {
      this.db.bumpLastModified();
    }
  }

  /**
   * Find the first non-ephemeral agent by exact name.
   *
   * Ephemeral task-worker/spawned agents are excluded so callers can use this
   * for durable identity checks without transient runtime workers conflicting.
   *
   * @param name - Agent name to match exactly
   * @returns Matching non-ephemeral agent, or null when none exists
   */
  async findAgentByName(name: string, executor?: QueryHandle): Promise<Agent | null> {
    // FNXC:SqliteFinalRemoval 2026-06-25-23:45:
    // Backend mode: read via async Drizzle helper, filter ephemeral in-memory.
        const agents = await findAgentRowsByNameAsync(
      executor ?? this.asyncLayer!.db,
      name,
      this.workflowProjectId,
    );
    for (const agent of agents) {
      if (!isEphemeralAgent(agent)) {
        return this.parseAgent(agent as unknown as AgentData);
      }
    }
    return null;
}

  async hasNonEphemeralAgentWithName(name: string): Promise<boolean> {
    const normalizedName = name.trim();
    if (!normalizedName) {
      return false;
    }

    const existing = await this.findAgentByName(normalizedName);
    return existing !== null;
  }

  /**
   * Create a new agent with a default state based on ephemeral classification.
   *
   * For non-ephemeral agents, ensures `runtimeConfig.heartbeatIntervalMs` is
   * persisted at creation time — previously it was only ever written when the
   * user interacted with the dashboard dropdown, so agents created and never
   * touched would end up with no interval on disk. That made the dashboard's
   * freshness check behave inconsistently between agents that had been
   * configured and agents that hadn't, even though the scheduler applied the
   * same default (1h) to both at runtime. Writing the default explicitly
   * removes that divergence and keeps the persisted config truthful.
   *
   * Also enforces non-ephemeral name uniqueness: durable agents cannot share a
   * name, while ephemeral task-worker agents are allowed to duplicate names.
   *
   * @param input - Creation parameters
   * @returns The created agent
   * @throws Error if input is invalid or a duplicate non-ephemeral name exists
   */
  async createAgent(input: AgentCreateInput, executor?: QueryHandle): Promise<Agent> {
    if (!input.name?.trim()) {
      throw new Error("Agent name is required");
    }
    const roles = normalizeAgentRoles(input.roles, input.role);

    const normalizedName = input.name.trim();
    const metadata = input.metadata ?? {};
    const ephemeral = isEphemeralAgent({ metadata, name: input.name, role: roles[0], reportsTo: input.reportsTo });

    if (!ephemeral) {
      const existing = await this.findAgentByName(normalizedName, executor);
      if (existing) {
        throw new Error(`Agent with name "${normalizedName}" already exists (agentId: ${existing.id})`);
      }
    }

    const now = new Date().toISOString();
    const agentId = `agent-${randomUUID().slice(0, 8)}`;

    const runtimeConfig = resolveCreationRuntimeConfig(input.runtimeConfig, metadata);

    // Default heartbeatProcedurePath for new non-ephemeral agents so operators
    // get an editable HEARTBEAT.md file from day one. Each agent gets its
    // own per-agent file (under `.fusion/agents/<id>/HEARTBEAT.md`) so
    // tweaks to one agent's procedure do not bleed into the rest of the
    // team. Ephemeral task workers skip this — they're short-lived and
    // don't need persistent procedure files.
    const resolvedHeartbeatProcedurePath = input.heartbeatProcedurePath
      ?? (ephemeral ? undefined : getDefaultHeartbeatProcedurePath(agentId, input.name));

    /*
    FNXC:AgentPermissions 2026-07-02-00:00:
    FN-7413 makes permission configuration lifetime-agnostic: durable identity agents and ephemeral task-worker agents may both store explicit capability grants and runtime permission policies. Missing policies stay absent for every lifetime so legacy rows and newly created agents inherit the project default at runtime instead of being materialized as explicit unrestricted overrides.
    */
    const normalizedPermissionPolicy = input.permissionPolicy
      ? normalizeAgentPermissionPolicy(input.permissionPolicy)
      : undefined;

    const agent: Agent = {
      id: agentId,
      name: normalizedName,
      roles,
      role: roles[0],
      // Non-ephemeral agents start active so they immediately participate in
      // heartbeat scheduling; ephemeral/task-worker agents start idle and are
      // activated by the engine when work is assigned.
      state: ephemeral ? "idle" : "active",
      createdAt: now,
      updatedAt: now,
      metadata,
      ...(input.title && { title: input.title }),
      ...(input.icon && { icon: input.icon }),
      ...(input.imageUrl && { imageUrl: input.imageUrl }),
      ...(input.reportsTo && { reportsTo: input.reportsTo }),
      ...(runtimeConfig && { runtimeConfig }),
      ...(normalizeStoredPermissions(input.permissions) && { permissions: normalizeStoredPermissions(input.permissions) }),
      ...(normalizedPermissionPolicy && { permissionPolicy: normalizedPermissionPolicy }),
      ...(input.instructionsPath && { instructionsPath: input.instructionsPath }),
      ...(input.instructionsText && { instructionsText: input.instructionsText }),
      ...(input.soul && { soul: input.soul }),
      ...(input.memory && { memory: input.memory }),
      ...(input.bundleConfig && { bundleConfig: input.bundleConfig }),
      ...(resolvedHeartbeatProcedurePath && { heartbeatProcedurePath: resolvedHeartbeatProcedurePath }),
      /*
      FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
      Carried only when the caller explicitly claims a built-in role, so an ordinary `createAgent` call
      leaves the field `undefined` and `writeAgent` stores NULL. The partial unique index on
      (project_id, builtin_role) is what makes a duplicate claim impossible at the database level.
      */
      ...(input.builtinRole !== undefined && { builtinRole: input.builtinRole }),
    };

    await this.writeAgent(agent, executor);
    this.emit("agent:created", agent);

    return agent;
  }

  /**
   * Get an agent by ID.
   * @param agentId - The agent ID
   * @returns The agent, or null if not found
   */
  async getAgent(agentId: string): Promise<Agent | null> {
    /*
    FNXC:SqliteDualPathCleanup 2026-07-26-14:05:
    Agent reads are PostgreSQL-only via readAgentAsync. Populate getCachedAgent memory so sync heartbeat resolveAgentConfig can honor per-agent runtimeConfig without a SQLite handle.
    */
    const agent = await readAgentAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);
    const parsed = agent ? this.parseAgent(agent) : null;
    if (parsed) this.agentMemoryCache.set(agentId, parsed);
    else this.agentMemoryCache.delete(agentId);
    return parsed;
  }

  /**
   * Get computed access capabilities for an agent.
   * @param agentId - The agent ID
   * @returns Computed access state, or null if agent not found
   */
  async getAccessState(agentId: string): Promise<AgentAccessState | null> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      return null;
    }

    return computeAccessState(agent);
  }

  /**
   * Get computed budget usage status for an agent.
   * @param agentId - The agent ID
   * @returns Computed budget usage status
   * @throws Error if agent not found
   */
  async getBudgetStatus(agentId: string): Promise<AgentBudgetStatus> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const totalInputTokens = agent.totalInputTokens ?? 0;
    const totalOutputTokens = agent.totalOutputTokens ?? 0;
    const currentUsage = totalInputTokens + totalOutputTokens;

    const runtimeConfig = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
    const budgetConfig = runtimeConfig.budgetConfig as AgentBudgetConfig | undefined;
    const rawLastResetAt = runtimeConfig.budgetResetAt;
    const lastResetAt = typeof rawLastResetAt === "string" ? rawLastResetAt : null;

    if (!budgetConfig || budgetConfig.tokenBudget === undefined) {
      return {
        agentId,
        currentUsage,
        budgetLimit: null,
        usagePercent: null,
        thresholdPercent: null,
        isOverBudget: false,
        isOverThreshold: false,
        lastResetAt,
        nextResetAt: null,
      };
    }

    const tokenBudget = budgetConfig.tokenBudget;
    const usagePercent = Math.min((currentUsage / tokenBudget) * 100, 100);
    const usageThreshold = budgetConfig.usageThreshold ?? 0.8;
    const thresholdPercent = usageThreshold * 100;

    return {
      agentId,
      currentUsage,
      budgetLimit: tokenBudget,
      usagePercent,
      thresholdPercent,
      isOverBudget: currentUsage >= tokenBudget,
      isOverThreshold: usagePercent >= thresholdPercent,
      lastResetAt,
      nextResetAt: this.computeNextResetAt(budgetConfig.budgetPeriod, budgetConfig.resetDay),
    };
  }

  /**
   * Get detailed agent info including heartbeat history and dispatch-contention stats.
   * @param agentId - The agent ID
   * @param heartbeatLimit - Max number of heartbeat events to return (default: 50)
   * @returns Agent detail, or null if not found
   */
  async getAgentDetail(agentId: string, heartbeatLimit = 50): Promise<AgentDetail | null> {
    const agent = await this.getAgent(agentId);
    if (!agent) return null;

    /*
    FNXC:HeartbeatDispatchContention 2026-12-09-17:24 (RUFU-941):
    The contention stats ride the SAME composed read the detail view already performs, so every surface
    that serves GET /api/agents/:id carries them without a second store round-trip. Stats are per
    agentId; the runlog surface is never consulted (see getHeartbeatRunStats).
    */
    const [history, activeRun, completedRuns, heartbeatRunStats] = await Promise.all([
      this.getHeartbeatHistory(agentId, heartbeatLimit),
      this.getActiveHeartbeatRun(agentId),
      this.getCompletedHeartbeatRuns(agentId),
      this.getHeartbeatRunStats(agentId),
    ]);

    return {
      ...agent,
      heartbeatHistory: history,
      activeRun: activeRun ?? undefined,
      completedRuns,
      heartbeatRunStats,
    };
  }

  private mapRatingRow(row: AgentRatingRow): AgentRating {
    return {
      id: row.id,
      agentId: row.agentId,
      raterType: row.raterType as AgentRating["raterType"],
      raterId: row.raterId ?? undefined,
      score: row.score,
      category: row.category ?? undefined,
      comment: row.comment ?? undefined,
      runId: row.runId ?? undefined,
      taskId: row.taskId ?? undefined,
      createdAt: row.createdAt,
    };
  }

  async addRating(agentId: string, input: AgentRatingInput): Promise<AgentRating> {
    if (input.score < 1 || input.score > 5) {
      throw new Error("Rating score must be between 1 and 5");
    }

    const rating: AgentRating = {
      id: `rating-${randomUUID().slice(0, 8)}`,
      agentId,
      raterType: input.raterType,
      raterId: input.raterId,
      score: input.score,
      category: input.category,
      comment: input.comment,
      runId: input.runId,
      taskId: input.taskId,
      createdAt: new Date().toISOString(),
    };

    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:15:
     * Backend-mode: delegate to async Drizzle addRating helper. The score CHECK
     * constraint is enforced by PostgreSQL (VAL-SCHEMA-005).
     *
     * FNXC:AgentRatingsProjectIsolation 2026-08-12-01:00:
     * Ratings use the soft workflow project accessor: unbound compatibility stores
     * must retain trigger-stamped writes rather than throw like heartbeat operations.
     */
    const saved = await addRatingAsync(this.asyncLayer!.db, rating, this.workflowProjectId);
    this.emit("rating:added", saved);
    return saved;
}

  async getRatings(agentId: string, options?: { limit?: number; category?: string }): Promise<AgentRating[]> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:15:
     * Backend-mode: delegate to async Drizzle getRatings helper.
     *
     * FNXC:AgentRatingsProjectIsolation 2026-08-12-01:00:
     * workflowProjectId is intentionally soft so an unbound store keeps its historic
     * unscoped compatibility read instead of invoking backendProjectId's hard guard.
     */
    return getRatingsAsync(this.asyncLayer!.db, agentId, options, this.workflowProjectId);
}

  async getRatingSummary(agentId: string): Promise<AgentRatingSummary> {
    const ratings = await this.getRatings(agentId);

    if (ratings.length === 0) {
      return {
        agentId,
        averageScore: 0,
        totalRatings: 0,
        categoryAverages: {},
        recentRatings: [],
        trend: "insufficient-data",
      };
    }

    const averageScore = Math.round((ratings.reduce((sum, rating) => sum + rating.score, 0) / ratings.length) * 100) / 100;

    const categoryBuckets = new Map<string, { total: number; count: number }>();
    for (const rating of ratings) {
      if (rating.category === undefined) {
        continue;
      }
      const existing = categoryBuckets.get(rating.category) ?? { total: 0, count: 0 };
      existing.total += rating.score;
      existing.count += 1;
      categoryBuckets.set(rating.category, existing);
    }

    const categoryAverages: Record<string, number> = {};
    for (const [category, bucket] of categoryBuckets) {
      categoryAverages[category] = Math.round((bucket.total / bucket.count) * 100) / 100;
    }

    const recentRatings = ratings.slice(0, 10);

    let trend: AgentRatingSummary["trend"] = "insufficient-data";
    if (ratings.length >= 10) {
      const recentWindow = ratings.slice(0, 5);
      const previousWindow = ratings.slice(5, 10);
      const recentAvg = recentWindow.reduce((sum, rating) => sum + rating.score, 0) / recentWindow.length;
      const previousAvg = previousWindow.reduce((sum, rating) => sum + rating.score, 0) / previousWindow.length;

      if (Math.abs(recentAvg - previousAvg) <= 0.01) {
        trend = "stable";
      } else if (recentAvg > previousAvg) {
        trend = "improving";
      } else {
        trend = "declining";
      }
    }

    return {
      agentId,
      averageScore,
      totalRatings: ratings.length,
      categoryAverages,
      recentRatings,
      trend,
    };
  }

  async deleteRating(ratingId: string): Promise<void> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:15:
     * Backend-mode: delegate to async Drizzle deleteRating helper.
     *
     * FNXC:AgentRatingsProjectIsolation 2026-08-12-01:00:
     * Use the soft workflow project binding to scope bound deletes without breaking
     * the documented unbound compatibility path.
     */
    await deleteRatingAsync(this.asyncLayer!.db, ratingId, this.workflowProjectId);
    return;
}

  /**
   * Get the managed instructions directory path for an agent.
   * Does not create the directory.
   */
  getInstructionsDir(agentId: string): string {
    const agent = this.readAgent(agentId);
    const agentName = agent?.name ?? "";
    return join(this.agentsDir, getCanonicalAgentInstructionsBundleDirName(agentName, agentId));
  }

  /**
   * List markdown files in an agent's managed instructions bundle.
   * Returns [] when the bundle directory does not exist.
   */
  async listBundleFiles(agentId: string): Promise<string[]> {
    const bundleDir = await this.resolveCompatibleBundleDir(agentId, false);

    try {
      const entries = await readdir(bundleDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return [];
      }
      throw err;
    }
  }

  /**
   * Read a markdown file from an agent's managed instructions bundle.
   */
  async readBundleFile(agentId: string, filePath: string): Promise<string> {
    this.validateBundleFilePath(filePath);
    const bundleDir = await this.resolveCompatibleBundleDir(agentId, false);
    const resolvedPath = join(bundleDir, filePath);
    return readFile(resolvedPath, "utf-8");
  }

  /**
   * Write a markdown file to an agent's managed instructions bundle.
   */
  async writeBundleFile(agentId: string, filePath: string, content: string): Promise<void> {
    return this.withLock(agentId, async () => {
      this.validateBundleFilePath(filePath);

      const bundleDir = await this.resolveCompatibleBundleDir(agentId, true);
      await mkdir(bundleDir, { recursive: true });

      const existingFiles = await this.listBundleFiles(agentId);
      const isOverwrite = existingFiles.includes(filePath);
      if (!isOverwrite && existingFiles.length >= 10) {
        throw new Error("Instruction bundles are limited to 10 markdown files");
      }

      const resolvedPath = join(bundleDir, filePath);
      const tempPath = `${resolvedPath}.tmp.${Date.now()}`;
      await writeFile(tempPath, content, "utf-8");
      await rename(tempPath, resolvedPath);
    });
  }

  /**
   * Delete a markdown file from an agent's managed instructions bundle.
   */
  async deleteBundleFile(agentId: string, filePath: string): Promise<void> {
    return this.withLock(agentId, async () => {
      this.validateBundleFilePath(filePath);
      const bundleDir = await this.resolveCompatibleBundleDir(agentId, false);
      await unlink(join(bundleDir, filePath));
    });
  }

  /**
   * Set an agent's instructions bundle configuration.
   */
  async setBundleConfig(agentId: string, config: InstructionsBundleConfig): Promise<Agent> {
    const entryFile = config.entryFile?.trim();
    if (!entryFile) {
      throw new Error("Bundle config entryFile is required");
    }

    if (config.mode === "external" && !config.externalPath?.trim()) {
      throw new Error("Bundle config externalPath is required when mode is 'external'");
    }

    const normalizedConfig: InstructionsBundleConfig = {
      ...config,
      entryFile,
      files: [...(config.files ?? [])],
      ...(config.externalPath !== undefined ? { externalPath: config.externalPath } : {}),
    };

    const updated = await this.updateAgent(agentId, { bundleConfig: normalizedConfig }, AGENT_CONFIG_ACTOR_CORE_INTERNAL);

    if (normalizedConfig.mode === "managed") {
      await mkdir(await this.resolveCompatibleBundleDir(agentId, true), { recursive: true });
    }

    return updated;
  }

  /**
   * Migrate legacy instructionsText/instructionsPath fields into bundleConfig.
   */
  async migrateLegacyInstructions(agentId: string): Promise<Agent> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    if (agent.bundleConfig) {
      return agent;
    }

    const entryFile = "AGENTS.md";
    const hasInstructionsText = typeof agent.instructionsText === "string" && agent.instructionsText.length > 0;
    const hasInstructionsPath = typeof agent.instructionsPath === "string" && agent.instructionsPath.length > 0;

    if (!hasInstructionsText && !hasInstructionsPath) {
      return this.updateAgent(agentId, {
        bundleConfig: { mode: "managed", entryFile, files: [] },
      }, AGENT_CONFIG_ACTOR_CORE_INTERNAL);
    }

    await mkdir(await this.resolveCompatibleBundleDir(agentId, true), { recursive: true });

    const files: string[] = [];

    if (hasInstructionsText) {
      await this.writeBundleFile(agentId, entryFile, agent.instructionsText ?? "");
      files.push(entryFile);
    }

    if (hasInstructionsPath) {
      const sourcePath = join(this.rootDir, agent.instructionsPath ?? "");
      const sourceContent = await readFile(sourcePath, "utf-8");

      if (hasInstructionsText) {
        const secondaryFile = basename(agent.instructionsPath ?? "");
        await this.writeBundleFile(agentId, secondaryFile, sourceContent);
        if (!files.includes(secondaryFile)) {
          files.push(secondaryFile);
        }
      } else {
        await this.writeBundleFile(agentId, entryFile, sourceContent);
        files.push(entryFile);
      }
    }

    return this.updateAgent(agentId, {
      instructionsPath: undefined,
      instructionsText: undefined,
      bundleConfig: {
        mode: "managed",
        entryFile,
        files,
      },
    }, AGENT_CONFIG_ACTOR_CORE_INTERNAL);
  }

  /**
   * Update an agent with partial updates.
   * @param agentId - The agent ID
   * @param updates - Fields to update
   * @param actor - Server-derived author of this mutation. Defaults to the fail-closed
   *   `unknown` surface, which derives `source: "system"` - a writer that names no actor can
   *   never impersonate a human (RUFU-1116).
   * @returns The updated agent
   * @throws Error if agent not found
   */
  async updateAgent(agentId: string, updates: AgentUpdateInput, actor?: AgentConfigActor): Promise<Agent> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const nextName = "name" in updates && typeof updates.name === "string" ? updates.name.trim() : undefined;
      if (nextName !== undefined && !nextName) {
        throw new Error("Agent name cannot be empty");
      }

      const beforeSnapshot = agentToConfigSnapshot(agent);
      const updatedAt = new Date().toISOString();

      /*
      FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
      The built-in provenance jsonb keys are DERIVED MIRRORS of `agents.builtin_role`, which is the single
      authority. A caller may replace `metadata` wholesale — the mirrors ride along unchanged and that is
      fine — but may not AUTHOR a change to one, because a mirror that disagrees with the column leaves two
      conflicting stories about who owns a role. Provisioning writes both representations through
      `writeAgent`, never through this door.
      */
      assertBuiltinProvenanceMirrorsUnchanged(agent, updates);

      const normalizedUpdatedPermissionPolicy =
        "permissionPolicy" in updates && updates.permissionPolicy !== undefined
          ? normalizeAgentPermissionPolicy(updates.permissionPolicy)
          : updates.permissionPolicy;

      const roles = updates.roles !== undefined || updates.role !== undefined
        ? normalizeAgentRoles(updates.roles, updates.role)
        : agent.roles;
      const updated: Agent = {
        ...agent,
        name: nextName ?? agent.name,
        roles,
        role: roles[0],
        metadata: updates.metadata !== undefined ? updates.metadata : agent.metadata,
        updatedAt,
        ...("title" in updates && { title: updates.title }),
        ...("icon" in updates && { icon: updates.icon }),
        ...("imageUrl" in updates && { imageUrl: updates.imageUrl }),
        ...("reportsTo" in updates && { reportsTo: updates.reportsTo }),
        ...("runtimeConfig" in updates && { runtimeConfig: updates.runtimeConfig }),
        ...("pauseReason" in updates && { pauseReason: updates.pauseReason }),
        ...("permissions" in updates && { permissions: normalizeStoredPermissions(updates.permissions) }),
        ...("permissionPolicy" in updates && { permissionPolicy: normalizedUpdatedPermissionPolicy }),
        ...("lastError" in updates && { lastError: updates.lastError }),
        ...("totalInputTokens" in updates && { totalInputTokens: updates.totalInputTokens }),
        ...("totalOutputTokens" in updates && { totalOutputTokens: updates.totalOutputTokens }),
        ...("instructionsPath" in updates && { instructionsPath: updates.instructionsPath }),
        ...("instructionsText" in updates && { instructionsText: updates.instructionsText }),
        ...(updates.soul !== undefined && { soul: updates.soul }),
        ...(updates.memory !== undefined && { memory: updates.memory }),
        ...("bundleConfig" in updates && { bundleConfig: updates.bundleConfig }),
        ...("heartbeatProcedurePath" in updates && { heartbeatProcedurePath: updates.heartbeatProcedurePath }),
        /*
        FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
        Ownership changed through the sanctioned column door: write the COLUMN and re-DERIVE the mirrors from
        it. Placed after the `metadata:` field above so the derived shape is what actually persists. Passing
        `null` demotes the agent and strips every mirror.
        */
        ...("builtinRole" in updates && {
          builtinRole: updates.builtinRole ?? null,
          metadata: applyBuiltinOwnershipMirrors(
            updates.metadata !== undefined ? updates.metadata : agent.metadata,
            updates.builtinRole ?? null,
          ),
        }),
      };

      await this.writeAgent(updated);

      const afterSnapshot = agentToConfigSnapshot(updated);
      const diffs = diffConfigSnapshots(beforeSnapshot, afterSnapshot);

      if (diffs.length > 0) {
        const revision = this.createConfigRevision({
          agentId,
          before: beforeSnapshot,
          after: afterSnapshot,
          diffs,
          actor,
          createdAt: updatedAt,
        });
        await this.appendConfigRevision(revision);
        this.emit("agent:configRevision", agentId, revision);
      }

      this.emit("agent:updated", updated);

      return updated;
    });
  }

  /**
   * Get config revision history for an agent (most recent first).
   */
  async getConfigRevisions(agentId: string, limit?: number): Promise<AgentConfigRevision[]> {
    const revisions = await this.readConfigRevisions(agentId);
    const ordered = revisions.reverse();

    if (limit === undefined) {
      return ordered;
    }

    const normalizedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    return ordered.slice(0, normalizedLimit);
  }

  /**
   * Get a specific config revision for an agent.
   */
  async getConfigRevision(agentId: string, revisionId: string): Promise<AgentConfigRevision | null> {
    const revisions = await this.readConfigRevisions(agentId);
    return revisions.find((revision) => revision.id === revisionId) ?? null;
  }

  /**
   * Roll back agent to a previous configuration revision.
   * @param actor - Server-derived author of the rollback; recorded on the rollback row
   *   alongside its `source: "rollback"` stamp (RUFU-1116).
   */
  async rollbackConfig(agentId: string, revisionId: string, actor?: AgentConfigActor): Promise<{ agent: Agent; revision: AgentConfigRevision }> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const targetRevision = await this.getConfigRevision(agentId, revisionId);
      if (!targetRevision) {
        const revisionOwner = await this.findConfigRevisionAcrossAgents(revisionId);
        if (revisionOwner && revisionOwner.agentId !== agentId) {
          throw new Error(`Config revision ${revisionId} belongs to agent ${revisionOwner.agentId}`);
        }

        throw new Error(`Config revision ${revisionId} not found for agent ${agentId}`);
      }

      if (targetRevision.agentId !== agentId) {
        throw new Error(`Config revision ${revisionId} belongs to agent ${targetRevision.agentId}`);
      }

      const beforeSnapshot = agentToConfigSnapshot(agent);
      const updatedAt = new Date().toISOString();
      const restoredAgent: Agent = {
        ...agent,
        ...this.snapshotToAgentConfig(targetRevision.before),
        updatedAt,
      };

      /*
      FNXC:BuiltinAgentOwnership 2026-12-18-13:53 (RUFU-1510):
      The derived provenance mirrors always equal the derivation of the surviving `builtin_role`
      authority column; a historical snapshot never outranks that column. `snapshotToAgentConfig`
      deliberately does not carry `builtinRole`, so the column survived the spread above while
      `metadata` was replaced by the snapshot's stale object — the exact silent row/column
      disagreement RUFU-701 removed for `updateAgent`. Re-derive the three mirrors BEFORE the write
      (and before the rollback revision's `after` snapshot is computed, so the revision diff records
      the true post-rollback metadata). This is re-derivation, NOT the refusing guard: a legitimate
      rollback to a pre-mirror revision must not throw. Non-mirror metadata still restores history
      verbatim — the rollback contract is untouched.
      */
      restoredAgent.metadata = applyBuiltinOwnershipMirrors(restoredAgent.metadata, restoredAgent.builtinRole);

      await this.writeAgent(restoredAgent);

      const rollbackRevision = this.createConfigRevision({
        agentId,
        before: beforeSnapshot,
        after: agentToConfigSnapshot(restoredAgent),
        source: "rollback",
        actor,
        rollbackToRevisionId: revisionId,
        createdAt: updatedAt,
      });

      await this.appendConfigRevision(rollbackRevision);
      this.emit("agent:updated", restoredAgent);
      this.emit("agent:configRevision", agentId, rollbackRevision);

      return {
        agent: restoredAgent,
        revision: rollbackRevision,
      };
    });
  }

  /**
   * Update an agent's state with validation.
   * @param agentId - The agent ID
   * @param newState - The target state
   * @returns The updated agent
   * @throws Error if transition is invalid or agent not found
   */
  async updateAgentState(agentId: string, newState: AgentState): Promise<Agent> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const currentState = agent.state;

      // Validate transition
      if (currentState === newState) {
        return agent; // No change needed
      }

      const validTransitions = AGENT_VALID_TRANSITIONS[currentState];
      if (!validTransitions.includes(newState)) {
        throw new Error(
          `Invalid state transition: ${currentState} -> ${newState}. Valid transitions: ${validTransitions.join(", ")}`
        );
      }

      /*
       * FNXC:AgentStore 2026-07-24-12:00:
       * FN-8569 observed CEO Reports Health rows with a live state and stale
       * `error-unrecoverable` marker. Resuming from paused/error performs
       * best-effort pauseReason cleanup only; it is not an atomicity guarantee
       * because independent updateAgent marker writes can recreate desync. The
       * engine-side reports-health classifier remains the authoritative defense.
       * Preserve lastError as diagnostic history for operator triage.
       */
      const clearsPauseReasonOnResume = isAgentStateStopped(currentState)
        && (newState === "active" || newState === "idle" || newState === "running");
      const updated: Agent = {
        ...agent,
        state: newState,
        ...(clearsPauseReasonOnResume && { pauseReason: undefined }),
        updatedAt: new Date().toISOString(),
      };

      await this.writeAgent(updated);
      this.emit("agent:stateChanged", agentId, currentState, newState);
      /*
      FNXC:AgentActivityStream 2026-08-14-19:18:
      FN-9041 removes roster state churn from the durable work-activity feed. State remains
      observable through the roster and this live agent:stateChanged event without consuming
      outbox retention reserved for task and workflow activity.
      */
      this.emit("agent:updated", updated, currentState);

      return updated;
    });
  }

  /**
   * Assign a task to an agent.
   * @param agentId - The agent ID
   * @param taskId - The task ID to assign, or undefined to unassign
   * @returns The updated agent
   */
  async assignTask(agentId: string, taskId: string | undefined, runContext?: RunMutationContext): Promise<Agent> {
    /*
    FNXC:AgentRouting 2026-07-12-11:55:
    FN-7851 / issue #2015: assignTask was an UNGUARDED binding primitive. Guard new assignments with the shared
    bind evaluator (assignTask is an explicit route: a caller chose this agent). Clearing (taskId undefined) is
    always allowed, and hosts without a TaskStore or with an unresolvable task stay fail-open because this
    primitive is also used for display-only linkage in stores that cannot resolve tasks.
    */
    /*
    FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
    The pre-bind read is now held for the whole primitive, because the emit below has to know what the
    binding WAS. Same read the bind evaluator already needed — no extra round trip.
    */
    let priorAgent: Agent | null = null;
    if (taskId !== undefined) {
      priorAgent = await this.getAgent(agentId);
      if (!priorAgent) {
        throw new Error(`Agent ${agentId} not found`);
      }
      let task: Task | null = null;
      if (this.taskStore) {
        try {
          task = await this.taskStore.getTask(taskId);
        } catch {
          task = null;
        }
      }
      if (task) {
        assertImplementationTaskBindAllowed(priorAgent, task, {
          explicitRouting: true,
          executorRoleOverride: task.sourceMetadata?.executorRoleOverride === true,
        });
      }
    }

    const updated = await this.syncExecutionTaskLink(agentId, taskId);

    /*
    Emit agent:assigned only when assigning a task (not when clearing) AND only when the bound task
    actually changed. RUFU-411: `agent:assigned` is the assignment WAKE trigger for every durable agent
    (HeartbeatTriggerScheduler.watchAssignments), so emitting it for a no-op re-bind announced a hand-off
    that did not happen and started a heartbeat session that could only report "nothing to do". This is
    the same `assignmentChanged` discipline `updateTask` applies to `task:assignee-changed` — a wake
    class that is emitted on every other wake path only when state moved was the outlier here.
    Persisted state and `agent:updated` are untouched, so a redundant bind stays idempotent rather than
    silently skipping the write; only the wake announcement is withheld.
    */
    const assignmentChanged = taskId !== undefined && priorAgent?.taskId !== taskId;
    if (taskId !== undefined && assignmentChanged) {
      this.emit("agent:assigned", updated, taskId);
      // FNXC:AgentActivityStream 2026-08-09-09:09: assignment does not observe an acting manager, so no fromAgentId is inferred.
      if (this.asyncLayer) try { await appendAgentActivityEvent(this.asyncLayer, { type: "task:handed-off", attributionClaim: resolveAgentActivityAttribution([{ id: agentId, provenance: "roster" }], "executor"), toAgentIdClaim: resolveAgentActivityAttribution([{ id: agentId, provenance: "roster" }], "executor"), taskId, occurredAt: updated.updatedAt, discriminator: `${taskId}:${updated.updatedAt}`, metadata: { reason: "unlisted", source: "executor", delegationDirection: "unknown" } }); } catch { /* monitoring must not block assignment */ }
    }

    // Log the assignment to the task when a non-empty taskId is provided
    if (taskId && this.taskStore) {
      await this.taskStore.logEntry(taskId, `Task assigned to agent ${agentId}`, undefined, runContext);
    }

    return updated;
  }

  /**
   * Synchronize execution task ownership on an agent without firing
   * assignment-side effects (`agent:assigned`, task assignment logs).
   *
   * Used by runtime execution bookkeeping so durable assigned agents can
   * reflect active task ownership without triggering heartbeat assignment wakeups.
   */
  async resolveCurrentTaskLink(taskId: string): Promise<Pick<Task, "id" | "column"> | null> {
    /*
    FNXC:AgentTaskStateDrift 2026-06-27-16:05:
    AgentStore owns agent.taskId but may not have a TaskStore in every host. Expose a null-safe lookup for display-only column context without making task lookup a hard dependency.
    */
    if (!this.taskStore) {
      return null;
    }
    try {
      const task = await this.taskStore.getTask(taskId);
      return task ? { id: task.id, column: task.column } : null;
    } catch {
      return null;
    }
  }

  async syncExecutionTaskLink(agentId: string, taskId: string | undefined): Promise<Agent> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const updated: Agent = {
        ...agent,
        taskId,
        updatedAt: new Date().toISOString(),
      };

      await this.writeAgent(updated);
      this.emit("agent:updated", updated);
      return updated;
    });
  }

  /**
   * Claim task ownership for the calling agent with safety guards.
   *
   * Guards:
   * - task must exist and not be paused
   * - task must not be in its workflow's Complete column
   * - task must not already be assigned to another agent
   * - task checkout must be unheld or already held by this agent
   *
   * On success, updates both durable task assignment (assignedAgentId) and the
   * agent's active execution linkage (agent.taskId). Task linkage is only updated
   * after ownership + checkout checks pass.
   */
  /**
   * Release a durable heartbeat owner's queued task to the normal executor pool.
   *
   * The task-row atomic update is the ownership fence: losing a concurrent
   * reassignment, checkout, or lifecycle move is a harmless no-op. Assignment
   * update semantics then synchronize the former agent's task link.
   */
  async handoffTaskToWorkflowExecutor(
    agentId: string,
    taskId: string,
    runContext?: RunMutationContext,
    options: { allowAgentOwnedPause?: boolean; allowIdleWipPrincipalHold?: boolean; requireUnavailableOwner?: boolean } = {},
  ): Promise<{ ok: true; task: Task } | { ok: false; reason: string; task?: Task }> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for task-handoff operations");
    }

    // Resolve workflow lanes before taking the non-reentrant task-row lock.
    const lanes = await resolveTaskLifecycleColumns(this.taskStore, taskId).catch(() => undefined);
    const handoffIr = options.allowIdleWipPrincipalHold
      ? await resolveWorkflowIrForTask(this.taskStore, taskId).catch(() => undefined)
      : undefined;
    const wipColumns = new Set(handoffIr ? columnsWithFlag(handoffIr, "countsTowardWip") : []);
    const layer = this.asyncLayer;
    if (!layer) {
      throw new Error("TaskStore handoff requires PostgreSQL persistence");
    }

    const outcome = await this.taskStore.withTaskLock(taskId, async () => await layer.transactionImmediate(async (tx) => {
      await acquireTaskAdvisoryXactLock(tx, layer.projectId, taskId);
      return withTaskWorkflowSerialization(tx, layer.projectId, taskId, async () => {
      const rows = await tx.select().from(postgresSchema.project.tasks).where(and(
        eq(postgresSchema.project.tasks.id, taskId),
        eq(postgresSchema.project.tasks.projectId, this.backendProjectId),
        isNull(postgresSchema.project.tasks.deletedAt),
      )).for("update");
      const row = rows[0];
      if (!row) return { ok: false as const, reason: "deleted" };
      const current = this.taskStore!.rowToTask(this.taskStore!.pgRowToTaskRow(row));
      if (current.assignedAgentId !== agentId) {
        return { ok: false as const, reason: current.assignedAgentId ? "assigned_to_other" : "already_released", task: current };
      }
      const canReleaseAgentPause = options.allowAgentOwnedPause
        && current.paused === true
        && current.pausedByAgentId === agentId
        && !current.userPaused;
      if (current.userPaused || (current.paused && !canReleaseAgentPause)) {
        return { ok: false as const, reason: "paused", task: current };
      }
      if (current.checkedOutBy) return { ok: false as const, reason: "checkout_held", task: current };
      const idleWipHandoff = options.allowIdleWipPrincipalHold === true && wipColumns.has(current.column);
      let heldItemId: string | undefined;
      if (idleWipHandoff || options.requireUnavailableOwner) {
        const [owner] = await tx.select().from(postgresSchema.project.agents).where(and(
          eq(postgresSchema.project.agents.id, agentId),
          eq(postgresSchema.project.agents.projectId, this.backendProjectId),
        )).for("update");
        if (owner && isWorkflowPrincipalEligible(mergeAgentRow(owner as Parameters<typeof mergeAgentRow>[0]))) {
          return { ok: false as const, reason: "owner_available", task: current };
        }
      }
      if (idleWipHandoff) {
        if (current.paused || current.userPaused) return { ok: false as const, reason: "paused", task: current };
        const items = await tx.select().from(postgresSchema.project.workflowWorkItems).where(and(
          eq(postgresSchema.project.workflowWorkItems.taskId, taskId),
          eq(postgresSchema.project.workflowWorkItems.projectId, this.backendProjectId),
        ));
        const active = items.filter(item => ACTIVE_WORKFLOW_WORK_ITEM_STATES.includes(item.state as import("../types.js").WorkflowWorkItemState));
        const held = active.length === 1 ? active[0] : undefined;
        const pinnedNode = handoffIr?.nodes.find(node => node.id === current.workflowIrPinNodeId);
        const instanceId = held?.nodeInstanceId;
        const directExecutor = pinnedNode != null && held?.nodeId === pinnedNode.id
          && (instanceId == null || instanceId === pinnedNode.id)
          && classifyWorkflowAgentNode(pinnedNode) === "executor";
        const nestedUnderPin = instanceId != null && pinnedNode != null && (
          (pinnedNode.kind === "foreach" && instanceId.startsWith(`${pinnedNode.id}#${current.currentStep}:`))
          || (pinnedNode.kind === "optional-group" && instanceId.startsWith(`${pinnedNode.id}::`))
        );
        const nestedNode = nestedUnderPin ? findWorkflowNodeInstance(handoffIr, instanceId) : undefined;
        const nestedExecutor = nestedNode != null && nestedNode.id === held?.nodeId
          && classifyWorkflowAgentNode(nestedNode) === "executor";
        if (!held || held.kind !== "task" || held.state !== "held"
          || (!directExecutor && !nestedExecutor)
          || held.blockedReason !== "workflow-principal-named-principal-unavailable:executor"
          || (held.workflowRole != null && held.workflowRole !== "executor")
          || (held.authorityKind != null && held.authorityKind !== "task-assignee")
          || (held.principalAgentId != null && held.principalAgentId !== agentId)
          || held.leaseOwner != null) {
          return { ok: false as const, reason: "not_idle_executor_hold", task: current };
        }
        heldItemId = held.id;
      } else if (current.column !== (lanes?.hold ?? "todo")) {
        return { ok: false as const, reason: "not_queued", task: current };
      }

      /*
      FNXC:DurableAgentHandoff 2026-10-04-16:26:
      The task advisory transaction is the cross-process ownership fence. It
      reads the current owner, clears that exact assignment, and removes the
      former agent link before commit, so an operator reassignment or executor
      claim cannot be erased by a stale heartbeat from another daemon.
      */
      const handoffUpdatedAt = new Date().toISOString();
      const [updatedRow] = await tx.update(postgresSchema.project.tasks).set({
        assignedAgentId: null,
        ...(canReleaseAgentPause ? { paused: 0, pausedByAgentId: null } : {}),
        updatedAt: handoffUpdatedAt,
      }).where(and(
        eq(postgresSchema.project.tasks.id, taskId),
        eq(postgresSchema.project.tasks.projectId, this.backendProjectId),
        eq(postgresSchema.project.tasks.assignedAgentId, agentId),
        isNull(postgresSchema.project.tasks.deletedAt),
      )).returning();
      if (!updatedRow) return { ok: false as const, reason: "fence_lost", task: current };
      await tx.update(postgresSchema.project.agents).set({ taskId: null, updatedAt: new Date().toISOString() }).where(and(
        eq(postgresSchema.project.agents.id, agentId),
        eq(postgresSchema.project.agents.projectId, this.backendProjectId),
        eq(postgresSchema.project.agents.taskId, taskId),
      ));

      if (heldItemId) {
        const resumed = await this.taskStore!.transitionWorkflowWorkItem(heldItemId, "runnable", {
          expectedState: "held", blockedReason: null, lastError: null, retryAfter: null,
          leaseOwner: null, leaseExpiresAt: null,
          principalAgentId: null, workflowRole: null, authorityKind: null,
        }, tx);
        if (resumed.state !== "runnable") throw new Error("Workflow executor handoff lost its held continuation");
      }

      const releasedTask = this.taskStore!.rowToTask(this.taskStore!.pgRowToTaskRow(updatedRow));
      /*
      FNXC:DurableAgentHandoff 2026-10-04-17:19:
      Publish the released task.json while the ownership-row transaction still
      holds PostgreSQL's row lock. An ordinary assignment cannot commit between
      this mirror write and the handoff commit, so its later publication always
      wins rather than a stale heartbeat restoring an unassigned projection.
      */
      await this.taskStore!.writeTaskJsonFile(this.taskStore!.taskDir(taskId), releasedTask);
      return { ok: true as const, task: releasedTask };
      });
    }));

    if (!outcome.ok) return outcome;

    // Read once before publication so a stale post-commit observation is never
    // used as a cache/event payload without the fenced revalidation below.
    await this.taskStore.getTask(taskId);
    // Test-only seam: lets a second store commit after this refresh read.
    await (this.taskStore as unknown as {
      __afterHandoffPublicationReadForTest?: () => void | Promise<void>;
    }).__afterHandoffPublicationReadForTest?.();

    await this.taskStore.withTaskLock(taskId, async () => await layer.transactionImmediate(async (tx) => {
      await acquireTaskAdvisoryXactLock(tx, layer.projectId, taskId);
      const rows = await tx.select().from(postgresSchema.project.tasks).where(and(
        eq(postgresSchema.project.tasks.id, taskId),
        eq(postgresSchema.project.tasks.projectId, this.backendProjectId),
        isNull(postgresSchema.project.tasks.deletedAt),
      )).for("update");
      const row = rows[0];
      if (!row) return;
      const publishedTask = this.taskStore!.rowToTask(this.taskStore!.pgRowToTaskRow(row));
      /*
      FNXC:DurableAgentHandoff 2026-10-04-20:44:
      Refresh cache and lifecycle observers from a row re-read under the same
      ownership fence as the handoff. The row lock makes ordinary assignment
      writers either win before this revalidation or wait until this committed
      publication completes; a stale released snapshot is never re-published.
      This revalidated safe publisher belongs in the exact task-update producer
      inventory, so the census cannot silently omit this handoff path.
      */
      if (this.taskStore!.isWatching) this.taskStore!.taskCache.set(taskId, { ...publishedTask });
      this.taskStore!.emitTaskLifecycleEventSafely("task:updated", [publishedTask]);
    }));
    await this.taskStore.logEntry(taskId, `Durable agent ${agentId} handed task to Workflow Executor`, undefined, runContext);
    return outcome;
  }

  async claimTaskForAgent(agentId: string, taskId: string, runContext?: RunMutationContext): Promise<{ ok: true; task: Task } | { ok: false; reason: string; task?: Task }> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for task-claim operations");
    }

    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    let task: Task | null = null;
    try {
      task = await this.taskStore.getTask(taskId);
    } catch {
      task = null;
    }
    if (!task) {
      return { ok: false, reason: "task_not_found" };
    }

    if (task.paused) {
      return { ok: false, reason: "paused", task };
    }

    /*
    FNXC:AgentRouting 2026-09-23-21:35 (RUFU-264):
    Symmetric refusal for the operator park. The dispatch invariant
    (`FNXC:TaskDispatch 2026-07-19-14:40`, scheduler.ts) makes `userPaused` a
    durable operator stop that no candidacy path may dispatch, and the
    auto-claim candidate selector refuses it — but a claim issued from a
    snapshot taken before an operator parked the card (or a direct tool claim on
    a `userPaused` card) used to succeed here, silently overruling the Move-Task
    hard cancel. The distinct `user_paused` reason keeps "operator said stop"
    separable from an engine park in the engine's claim-skip log.
    */
    if (task.userPaused === true) {
      return { ok: false, reason: "user_paused", task };
    }

    /*
    FNXC:AssignedAgentLaneDown 2026-11-28-12:40 (RUFU-1224):
    A durable lane that is not running may not CLAIM work, and the refusal is NAMED rather than silent.

    Every other refusal in this function is about the card; this is the first that is about the claimer, and it
    closes the hole that let a card accumulate an owner who cannot pick it up. The card-side symptoms were
    measured on a real board: the card sat in `todo`, the column had room, and the operator's own summary read
    "No execution slot / WIP full, Retry offered" while the assigned agent had been `paused` with
    `error-retry-exhausted` for days. A claim that succeeds for a stopped lane manufactures exactly that state,
    because the card now has a plausible owner and no lane that will ever poll it — and the scheduler's
    candidacy filters already refuse to dispatch such a card, so the claim's only effect is to make a dead
    assignment look intentional.

    The predicate is the shared `isAgentLaneDown`, the same one the scheduler, the capacity count, the read
    surfaces, and the stall announcement use, so the claim gate and the announcement can never disagree about
    who is down. It is `isAgentStateStopped` (paused / error / error-retry-exhausted / error-unrecoverable),
    which is also what `recoverUnavailableQueuedAgentOwnership` treats as an owner worth releasing.

    This refuses the CLAIM and nothing else: it does not clear `assignedAgentId`, does not reset the agent's
    retry budget, and does not unpause — repairing the lane stays an operator action on the Agents panel, and
    an automatic clear here would burn the budget an exhaustion park exists to protect.
    */
    if (isAgentLaneDown(agent)) {
      return { ok: false, reason: "agent_lane_down", task };
    }

    /*
    FNXC:AgentRouting 2026-07-12-11:50:
    FN-7851 / issue #2015: route the claim through the shared bind evaluator so role AND per-agent
    assignmentPolicy are enforced identically to every other binding surface. executorRoleOverride is honored
    only for explicit routing (task already assigned to this agent) — an override-marked task must not become
    auto-claimable by role-incompatible agents; policy "none" is never overridable.
    */
    const isExplicitlyAssignedToAgent = task.assignedAgentId === agentId;
    const bindVerdict = evaluateImplementationTaskBind(agent, task, {
      explicitRouting: isExplicitlyAssignedToAgent,
      executorRoleOverride: isExplicitlyAssignedToAgent && task.sourceMetadata?.executorRoleOverride === true,
    });
    if (!bindVerdict.allowed) {
      return { ok: false, reason: bindVerdict.reason, task };
    }

    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-08:10 (fleet phase):
    The terminal guard on a claim. On a renamed board neither literal matched, so an agent could CLAIM a
    finished card — the claim succeeded and the agent began work on completed output. `this.taskStore` is
    already in hand two lines up, so this costs one resolution on a path that already does a task read.
    */
    const claimLifecycle = await resolveTaskLifecycleColumns(this.taskStore, taskId);
    if (task.column === (claimLifecycle?.complete ?? "done")) {
      return { ok: false, reason: "terminal", task };
    }

    if (task.assignedAgentId && task.assignedAgentId !== agentId) {
      return { ok: false, reason: "assigned_to_other", task };
    }

    if (task.checkedOutBy && task.checkedOutBy !== agentId) {
      return { ok: false, reason: "checkout_conflict", task };
    }

    try {
      await this.checkoutTask(agentId, taskId, undefined, runContext);
    } catch (error) {
      if (error instanceof CheckoutConflictError) {
        return { ok: false, reason: "checkout_conflict", task };
      }
      throw error;
    }

    const claimedTask = await this.taskStore.updateTask(taskId, { assignedAgentId: agentId }, runContext);
    await this.syncExecutionTaskLink(agentId, taskId);

    return { ok: true, task: claimedTask };
  }

  /**
   * Acquire a checkout lease for a task.
   * Throws CheckoutConflictError when another agent already holds the lease.
   */
  async checkoutTask(
    agentId: string,
    taskId: string,
    leaseContext?: CheckoutClaimContext,
    runContext?: RunMutationContext,
  ): Promise<Task> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for checkout operations");
    }

    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const task = await this.taskStore.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    if (task.checkedOutBy && task.checkedOutBy !== agentId) {
      throw new CheckoutConflictError(taskId, task.checkedOutBy, agentId);
    }

    /*
    FNXC:AgentRouting 2026-07-12-11:55:
    FN-7851 / issue #2015: checkout was an UNGUARDED binding primitive — a role-incompatible or policy-excluded
    agent (e.g. a liaison) could acquire the lease directly (dashboard POST /tasks/:id/checkout, direct callers)
    even though claimTaskForAgent would have refused. Guard fresh checkouts with the shared bind evaluator.
    Lease renewals (agent already holds the lease, e.g. executor renewTaskLease) stay exempt so recovery of an
    existing hold never strands; policy "none" still cannot acquire a NEW hold by any path.
    */
    if (task.checkedOutBy !== agentId) {
      assertImplementationTaskBindAllowed(agent, task, {
        explicitRouting: task.assignedAgentId === agentId,
        executorRoleOverride: task.assignedAgentId === agentId && task.sourceMetadata?.executorRoleOverride === true,
      });
    }

    const nextRenewedAt = leaseContext?.renewedAt ?? new Date().toISOString();
    const existingNodeId = task.checkoutNodeId ?? null;
    const existingEpoch = task.checkoutLeaseEpoch ?? 0;
    const tryClaimCheckout = "tryClaimCheckout" in this.taskStore
      ? (this.taskStore as TaskStore & {
        tryClaimCheckout: NonNullable<TaskStore["tryClaimCheckout"]>;
      }).tryClaimCheckout
      : undefined;

    if (tryClaimCheckout) {
      const requestNodeId = this.claimStore
        ? (leaseContext?.nodeId ?? this.defaultNodeId)
        : (leaseContext?.nodeId ?? existingNodeId ?? "");
      if (this.claimStore && !requestNodeId) {
        throw new Error("checkoutTask requires leaseContext.nodeId or AgentStore nodeId when claimStore is configured");
      }

      if (this.claimStore && this.claimProjectId) {
        const isSameAgentHolder = task.checkedOutBy === agentId;
        const isSameNodeHolder = existingNodeId !== null && requestNodeId === existingNodeId;
        const expectedEpoch = isSameAgentHolder && isSameNodeHolder ? existingEpoch : undefined;

        const centralResult = await Promise.resolve(this.claimStore.tryClaimTask({
          projectId: this.claimProjectId,
          taskId,
          nodeId: requestNodeId!,
          agentId,
          runId: leaseContext?.runId ?? task.checkoutRunId ?? null,
          renewedAt: nextRenewedAt,
          expectedEpoch,
        }));

        if (!centralResult.ok) {
          throw new CheckoutConflictError(taskId, centralResult.current.ownerAgentId, agentId);
        }

        const claim = centralResult.claim;
        const mirrorLease = {
          agentId,
          nodeId: claim.ownerNodeId,
          runId: claim.ownerRunId,
          renewedAt: claim.leaseRenewedAt,
          leaseEpoch: claim.leaseEpoch,
        };
        const mirrorPrecondition = {
          expectedCheckedOutBy: task.checkedOutBy ?? null,
          expectedNodeId: existingNodeId,
          expectedLeaseEpoch: existingEpoch,
        };

        let result = await tryClaimCheckout.call(this.taskStore, taskId, mirrorLease, mirrorPrecondition);
        if (!result.ok) {
          const mirrorTask = await this.taskStore.getTask(taskId);
          if (mirrorTask) {
            result = await tryClaimCheckout.call(this.taskStore, taskId, mirrorLease, {
              expectedCheckedOutBy: mirrorTask.checkedOutBy ?? null,
              expectedNodeId: mirrorTask.checkoutNodeId ?? null,
              expectedLeaseEpoch: mirrorTask.checkoutLeaseEpoch ?? 0,
            });
          }
          if (!result.ok) {
            await this.taskStore.logEntry(
              taskId,
              "Warning: central checkout claim succeeded but per-project mirror update failed",
              undefined,
              runContext,
            );
            const latestTask = await this.taskStore.getTask(taskId);
            if (!latestTask) {
              throw new Error(`Task ${taskId} not found`);
            }
            return latestTask;
          }
        }

        await this.taskStore.logEntry(taskId, `Checked out by agent ${agentId}`, undefined, runContext);
        return result.task;
      }

      const isSameAgentHolder = task.checkedOutBy === agentId;
      const isRenewal = isSameAgentHolder
        && existingNodeId !== null
        && leaseContext?.nodeId === existingNodeId
        && leaseContext?.leaseEpoch === existingEpoch;

      if (isSameAgentHolder && !isRenewal) {
        throw new CheckoutConflictError(taskId, agentId, agentId);
      }

      const result = await tryClaimCheckout.call(this.taskStore, taskId, {
        agentId,
        nodeId: leaseContext?.nodeId ?? existingNodeId ?? "",
        runId: leaseContext?.runId ?? task.checkoutRunId ?? null,
        renewedAt: nextRenewedAt,
        leaseEpoch: isRenewal ? existingEpoch : existingEpoch + 1,
      }, {
        expectedCheckedOutBy: task.checkedOutBy ?? null,
        expectedNodeId: existingNodeId,
        expectedLeaseEpoch: existingEpoch,
      });

      if (!result.ok) {
        if (result.reason === "row_not_found") {
          throw new Error(`Task ${taskId} not found`);
        }
        const currentHolder = result.current?.checkedOutBy;
        throw new CheckoutConflictError(taskId, currentHolder ?? "unknown", agentId);
      }

      await this.taskStore.logEntry(taskId, `Checked out by agent ${agentId}`, undefined, runContext);
      return result.task;
    }

    const nextEpoch = leaseContext?.leaseEpoch ?? task.checkoutLeaseEpoch ?? 0;
    if (
      task.checkedOutBy === agentId
      && existingNodeId === (leaseContext?.nodeId ?? existingNodeId)
      && existingEpoch === nextEpoch
    ) {
      return this.taskStore.updateTask(taskId, {
        checkoutRunId: leaseContext?.runId ?? task.checkoutRunId ?? null,
        checkoutLeaseRenewedAt: nextRenewedAt,
      });
    }

    const updated = await this.taskStore.updateTask(taskId, {
      checkedOutBy: agentId,
      checkedOutAt: task.checkedOutBy === agentId ? task.checkedOutAt : undefined,
      checkoutNodeId: leaseContext?.nodeId ?? null,
      checkoutRunId: leaseContext?.runId ?? null,
      checkoutLeaseRenewedAt: nextRenewedAt,
      checkoutLeaseEpoch: nextEpoch,
    });
    await this.taskStore.logEntry(taskId, `Checked out by agent ${agentId}`, undefined, runContext);
    return updated;
  }

  /**
   * Release a checkout lease for a task.
   */
  async releaseTask(agentId: string, taskId: string, runContext?: RunMutationContext): Promise<Task> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for checkout operations");
    }

    const task = await this.taskStore.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    if (task.checkedOutBy && task.checkedOutBy !== agentId) {
      throw new Error("Cannot release: not the checkout holder");
    }

    if (!task.checkedOutBy) {
      return task;
    }

    if (this.claimStore && this.claimProjectId && task.checkoutNodeId) {
      await this.claimStore.releaseTaskClaim({
        projectId: this.claimProjectId,
        taskId,
        nodeId: task.checkoutNodeId,
        agentId,
      });
    }

    const updated = await this.taskStore.updateTask(taskId, {
      checkedOutBy: null,
      checkedOutAt: null,
      checkoutNodeId: null,
      checkoutRunId: null,
      checkoutLeaseRenewedAt: null,
    });
    await this.taskStore.logEntry(taskId, `Released by agent ${agentId}`, undefined, runContext);
    return updated;
  }

  /**
   * Force release a task checkout lease regardless of holder.
   */
  async forceReleaseTask(taskId: string, runContext?: RunMutationContext): Promise<Task> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for checkout operations");
    }

    const updated = await this.taskStore.updateTask(taskId, {
      checkedOutBy: null,
      checkedOutAt: null,
      checkoutNodeId: null,
      checkoutRunId: null,
      checkoutLeaseRenewedAt: null,
      checkoutLeaseEpoch: null,
    });
    await this.taskStore.logEntry(taskId, "Checkout force-released", undefined, runContext);
    return updated;
  }

  /**
   * Get the current checkout lease holder for a task.
   */
  async getCheckedOutBy(taskId: string): Promise<string | undefined> {
    if (!this.taskStore) {
      throw new Error("TaskStore not configured for checkout operations");
    }

    const task = await this.taskStore.getTask(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }

    return task.checkedOutBy;
  }

  /**
   * Reset budget token usage counters for an agent.
   * @param agentId - The agent ID
   * @throws Error if agent not found
   */
  async resetBudgetUsage(agentId: string): Promise<void> {
    await this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const budgetResetAt = new Date().toISOString();
      const updated: Agent = {
        ...agent,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        runtimeConfig: {
          ...(agent.runtimeConfig ?? {}),
          budgetResetAt,
        },
        updatedAt: budgetResetAt,
      };

      await this.writeAgent(updated);
      this.emit("agent:updated", updated);
    });
  }

  /**
   * Reset an agent from any state back to "idle".
   * Clears transient execution state (taskId, lastError, pauseReason)
   * and ends any active heartbeat run.
   * @param agentId - The agent ID
   * @returns The reset agent
   * @throws Error if agent not found or transition is invalid
   */
  async resetAgent(agentId: string): Promise<Agent> {
    let agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    // End any active heartbeat run before transitioning
    const activeRun = await this.getActiveHeartbeatRun(agentId);
    if (activeRun) {
      await this.endHeartbeatRun(activeRun.id, "terminated");
    }

    // Any non-idle state can transition directly to idle in the new
    // lifecycle (see AGENT_VALID_TRANSITIONS in types.ts), so no
    // intermediate hop is required.
    if (agent.state !== "idle") {
      agent = await this.updateAgentState(agentId, "idle");
    }

    if (agent.taskId !== undefined) {
      agent = await this.assignTask(agentId, undefined);
    }

    if (agent.lastError !== undefined || agent.pauseReason !== undefined) {
      agent = await this.updateAgent(agentId, {
        lastError: undefined,
        pauseReason: undefined,
      });
    }

    return agent;
  }

  /**
   * List all agents, optionally filtered by state.
   * @param filter - Optional filter criteria
   * @returns Array of agents
   */
  async listAgents(
    filter?: { state?: AgentState; role?: AgentCapability; includeEphemeral?: boolean },
    executor?: QueryHandle,
  ): Promise<Agent[]> {
    // FNXC:WorkflowAgentRouting 2026-08-07-03:12:
    // Role-pool membership is canonical multi-tag state, so SQL must not use the
    // deprecated singular projection to exclude a matching durable principal.
    const agents = await listAgentRowsAsync(
      executor ?? this.asyncLayer!.db,
      { state: filter?.state },
      this.workflowProjectId,
    );
    return agents
      .map((a) => this.parseAgent(a as unknown as AgentData))
      .filter((agent) => !filter?.role || agent.roles.includes(filter.role))
      .filter((agent) => filter?.includeEphemeral === true || !isEphemeralAgent(agent));
  }

  /**
   * Emit every collected provisioning outcome, AFTER the locking transaction has settled.
   *
   * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
   * The placement IS the design, and a reviewer should check it before reading the decision logic.
   * Provisioning runs on the connection that holds `pg_advisory_xact_lock(...)`, which is what FN-8764
   * fixed: `recordRunAuditEvent(layer, …)` opens its OWN `transactionImmediate` on a SECOND pooled
   * connection, so calling it while the lock is held reproduces exactly the exhaustion that fix removed
   * (DEFAULT_POOL_MAX=3 → the lock holder can never finish and every DB-backed route queues forever).
   * Writing the row INSIDE that transaction via `recordRunAuditEventWithinTransaction(tx, …)` is the other
   * wrong answer: a refused audit insert rolls the transaction back, so the provisioning writes are undone
   * by their own telemetry — a lifecycle dependency in the opposite direction.
   *
   * So outcomes are COLLECTED inside `provision(tx)` and emitted here, on the pool, after the transaction
   * has settled. ACCEPTED TRADE-OFF, recorded on the record: the audit row is then NOT atomic with the
   * create, and a process dying between commit and emit loses the row. That is the cheaper failure — the
   * defect this card removes is that the event was unanswerable at all, not that it was occasionally
   * missing — and the bounded seam additionally guarantees a hostile sink changes no provisioning outcome.
   */
  private emitBuiltinOwnershipAudit(records: readonly BuiltinOwnershipAuditRecord[]): void {
    if (records.length === 0) return;
    /*
    FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
    `workflowProjectId` is read here, NOT the `backendProjectId` getter. That getter THROWS on an unbound
    project by design (heartbeat/run callers must not silently touch the legacy empty-string partition),
    and calling it from telemetry would turn an audit row into a provisioning failure — the exact lifecycle
    dependency the bounded seam exists to prevent. Measured: a fake store with no `asyncLayer.projectId`
    turned every provisioning outcome into a thrown Error out of `provisionBuiltinMemoryAgent`.
    */
    const projectId = this.workflowProjectId || "unbound";
    for (const record of records) {
      const { mutationType, path, role, ...fields } = record;
      void emitBoundedRunAudit(
        this.taskStore,
        {
          agentId: BUILTIN_PROVISIONING_AUDIT_AGENT_ID,
          // Deterministic and short: the (event, project, role) triple, never a growing id.
          runId: `${mutationType}:${projectId}:${role}`,
          domain: "database",
          mutationType,
          target: role,
          metadata: { path, role, ...fields },
        },
        { log: agentStoreLog },
      );
    }
  }

  /**
   * Log the same fact the audit row carries, so the two surfaces agree — including on the non-PostgreSQL
   * branch, where no audit store exists and this line is the only record that anything happened at all.
   */
  private logBuiltinOwnershipAudit(record: BuiltinOwnershipAuditRecord): void {
    const counts = `sameName=${record.sameNameRowCount ?? "?"}/${record.sameNameNonEphemeralCount ?? "?"}/${record.sameNameWithoutOwnershipCount ?? "?"}`;
    const subject = record.ownerAgentId ?? record.agentId ?? "none";
    const line = `[agents] built-in ${record.path} ownership role=${record.role} outcome=${record.outcome ?? record.ownershipSource ?? "?"} subject=${subject} ${counts}`;
    // A refusal or a demotion is an operator-visible decision; a create or a repair is routine startup work.
    if (record.outcome === "refused-operator-owned" || record.outcome === "provisioning-refused" || record.outcome === "demoted-duplicate") {
      agentStoreLog.warn(line);
    } else {
      agentStoreLog.log(line);
    }
  }

  /**
   * Idempotently seed the permanent owners that route built-in workflow stages.
   * Matching operator-created agents are intentionally not reused: provenance
   * makes upgrade repair deterministic while operators remain free to add pool
   * members with the same tag.
   *
   * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
   * Two changes, both load-bearing:
   * 1. Ownership is READ from the durable `agents.builtin_role` column (the jsonb mirror is consulted only
   *    to REPAIR a row that predates migration 0101, and is then rewritten into the column).
   * 2. A role with no owner is no longer answered by an unconditional create. It is decided as
   *    re-adopt (a provably-demoted built-in) → refuse-and-record (an operator owns that name) → create
   *    (nothing shares the name). Refusing is safe rather than an outage because `routeWorkflowPrincipal`
   *    falls through to the role pool (`authority: "role-pool"`) before it holds with the named reason
   *    `role-pool-exhausted`, so a role without a built-in owner still routes to any durable capable pool
   *    member, and a hold in that shape is visible and queryable — unlike 80 silent duplicate rows.
   * Every outcome lands an audit row AND a log line.
   */
  async provisionBuiltinWorkflowRoleAgents(): Promise<Agent[]> {
    const records: BuiltinOwnershipAuditRecord[] = [];
    const provision = async (executor?: QueryHandle): Promise<Agent[]> => {
      const existing = await this.listAgents({ includeEphemeral: true }, executor);
      const supportedRoles = new Set<BuiltinWorkflowRole>(BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST.map(({ role }) => role));
      const groups = new Map<BuiltinWorkflowRole, Agent[]>();
      for (const agent of existing) {
        const columnRole = asBuiltinAgentRole(agent.builtinRole);
        const mirrorRole = agent.metadata?.builtInWorkflowRole === true && typeof agent.metadata?.workflowRole === "string"
          ? asBuiltinAgentRole(agent.metadata.workflowRole)
          : undefined;
        // The column wins; the mirror exists only to repair a row the 0101 backfill could not reach.
        const role = columnRole ?? mirrorRole;
        if (!role || role === "memory-keeper" || !supportedRoles.has(role as BuiltinWorkflowRole)) continue;
        const group = groups.get(role as BuiltinWorkflowRole) ?? [];
        group.push(agent);
        groups.set(role as BuiltinWorkflowRole, group);
      }
      // A row already owning some role is never re-adopted into another one.
      const claimed = new Set<string>([...groups.values()].flat().map((agent) => agent.id));

      const result: Agent[] = [];
      for (const definition of BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST) {
        const role = definition.role;
        const group = (groups.get(role) ?? []).slice().sort(compareBuiltinWorkflowOwnerAge);

        /*
        FNXC:WorkflowAgentIdentities 2026-08-08-06:11:
        Corrupt legacy data can contain multiple provenance owners. Select by creation time then id, not
        query order. FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): demotion now clears the COLUMN
        as well as the two metadata keys. Clearing only the keys was the one-way strip that made the losing
        row permanently unfindable as a built-in, so the NEXT init could not see it and created a fresh
        same-named agent — the mechanism that produced saneca's 14 batches. The loser stays a fully usable
        durable agent with its operator-owned identity and policy intact.
        */
        for (const loser of group.slice(1)) {
          const { builtInWorkflowRole: _builtIn, workflowRole: _role, ...metadata } = loser.metadata ?? {};
          await this.writeAgent({ ...loser, metadata, builtinRole: null, updatedAt: new Date().toISOString() }, executor);
          const record: BuiltinOwnershipAuditRecord = {
            mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
            path: "workflow-role",
            role,
            outcome: "demoted-duplicate",
            ownerAgentId: group[0]?.id,
            agentId: loser.id,
            ...countSameNameAgents(existing, definition.name),
          };
          records.push(record);
          this.logBuiltinOwnershipAudit(record);
        }

        let agent = group[0];
        if (agent) {
          /*
          FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
          Converge the winner onto BOTH representations. A row that owns its role only through the jsonb
          mirror (created before migration 0101, or by a path that never wrote the column) gets the column
          repaired and the repair recorded; this is the heal, and it is why a keyless project converges
          instead of growing a second set.
          */
          const needColumn = asBuiltinAgentRole(agent.builtinRole) !== role;
          const needMirror = agent.metadata?.builtInWorkflowRole !== true || agent.metadata?.workflowRole !== role;
          if (needColumn || needMirror) {
            agent = {
              ...agent,
              builtinRole: role,
              metadata: { ...(agent.metadata ?? {}), builtInWorkflowRole: true, workflowRole: role },
              updatedAt: new Date().toISOString(),
            };
            await this.writeAgent(agent, executor);
            const record: BuiltinOwnershipAuditRecord = {
              mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
              path: "workflow-role",
              role,
              outcome: "re-adopted",
              ownershipSource: "re-adopted",
              ownerAgentId: agent.id,
              ...countSameNameAgents(existing, definition.name),
            };
            records.push(record);
            this.logBuiltinOwnershipAudit(record);
          }
          const canonicalOrPartialBundle = isCanonicalOrPartialBuiltinWorkflowBundle(agent.bundleConfig);
          const customInstructions = Boolean(agent.instructionsPath?.trim())
            || agent.bundleConfig?.mode === "external"
            || (agent.bundleConfig !== undefined && !canonicalOrPartialBundle)
            || (Boolean(agent.instructionsText?.trim()) && agent.instructionsText !== definition.instructionsText);
          const updates: Partial<Agent> = {};
          if (!customInstructions && !agent.instructionsText?.trim()) updates.instructionsText = definition.instructionsText;
          if (!agent.soul?.trim()) updates.soul = definition.soul;
          // FNXC:WorkflowAgentIdentities 2026-08-08-06:38: Do not rewrite complete canonical
          // rows on every startup; partial default-owned inventories converge once, while
          // noncanonical inventories remain operator-owned.
          if (!customInstructions && !isCompleteBuiltinWorkflowBundle(agent.bundleConfig)) {
            updates.bundleConfig = { ...BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG, files: [...BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG.files] };
          }
          if (Object.keys(updates).length > 0) {
            agent = { ...agent, ...updates, updatedAt: new Date().toISOString() };
            await this.writeAgent(agent, executor);
          }
          result.push(agent);
          continue;
        }

        const counts = countSameNameAgents(existing, definition.name);
        /*
        FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
        RE-ADOPTION. The project holds a row under the built-in display name but nothing owns the role, so
        the ownership was LOST rather than never granted. Adopt only a row that is provably a demoted
        built-in (see `isProvablyDemotedBuiltinWorkflowAgent`: no column claim, not ephemeral, canonical
        name, canonical title, canonical-or-partial managed bundle). This is the difference between healing
        saneca's keyless set in place and adding a fifteenth copy of "Workflow Executor".
        */
        const adoptable = existing
          .filter((row) => !claimed.has(row.id) && isProvablyDemotedBuiltinWorkflowAgent(row, definition))
          .sort(compareBuiltinWorkflowOwnerAge)[0];
        if (adoptable) {
          agent = {
            ...adoptable,
            builtinRole: role,
            metadata: { ...(adoptable.metadata ?? {}), builtInWorkflowRole: true, workflowRole: role },
            updatedAt: new Date().toISOString(),
          };
          await this.writeAgent(agent, executor);
          claimed.add(agent.id);
          const record: BuiltinOwnershipAuditRecord = {
            mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
            path: "workflow-role",
            role,
            outcome: "re-adopted",
            ownershipSource: "re-adopted",
            ownerAgentId: agent.id,
            ...counts,
          };
          records.push(record);
          this.logBuiltinOwnershipAudit(record);
          result.push(agent);
          continue;
        }

        /*
        FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
        REFUSE RATHER THAN DUPLICATE. Something already wears this exact display name and is NOT provably a
        built-in, so it belongs to the operator. Creating a second same-named row is what made the saneca
        set unreadable in every agent list and picker, and adopting it would have conscripted the operator's
        agent into engine routing. Skip the role, record it, and keep `init()` alive — routing still reaches
        a pool member, and the reason is now durable in two surfaces.
        */
        if (counts.sameNameRowCount > 0) {
          const record: BuiltinOwnershipAuditRecord = {
            mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
            path: "workflow-role",
            role,
            outcome: "refused-operator-owned",
            ...counts,
          };
          records.push(record);
          this.logBuiltinOwnershipAudit(record);
          continue;
        }

        agent = await this.createAgent({
          name: definition.name,
          roles: [definition.role],
          title: definition.title,
          builtinRole: definition.role,
          metadata: { builtInWorkflowRole: true, workflowRole: definition.role },
          /*
          FNXC:WorkflowAgentRouting 2026-08-10-01:15:
          Heartbeat OFF and auto-claim OFF is correct for these four: they are invoked BY the workflow engine
          as stage principals and must not run autonomous loops or claim work on their own. This no longer
          costs routability — `isWorkflowPrincipalEligible` treats built-in owners as routable structurally,
          precisely so the heartbeat setting and the routing question stay separate concerns.
          */
          runtimeConfig: { enabled: false, autoClaimRelevantTasks: false },
          instructionsText: definition.instructionsText,
          soul: definition.soul,
          bundleConfig: { ...BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG, files: [...BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG.files] },
        }, executor);
        claimed.add(agent.id);
        const record: BuiltinOwnershipAuditRecord = {
          mutationType: BUILTIN_PROVISIONED_MUTATION_TYPE,
          path: "workflow-role",
          role,
          ownershipSource: "created",
          agentId: agent.id,
          ...counts,
        };
        records.push(record);
        this.logBuiltinOwnershipAudit(record);
        result.push(agent);
      }
      return result;
    };
    if (!this.asyncLayer) {
      const agents = await provision();
      // No audit store exists on this branch, so the log line above is the only record — still emitted.
      await Promise.all(agents.map((agent) => this.materializeBuiltinWorkflowRoleBundle(agent)));
      return agents;
    }
    /*
     * FNXC:WorkflowAgentRouting 2026-08-07-07:16:
     * The provisioning work MUST run on `tx`, not on the pool. The lock holder
     * previously called provision() with no executor, so its reads/writes asked
     * the pool for a SECOND connection while concurrent callers occupied the
     * remaining slots blocking on this same advisory lock. With DEFAULT_POOL_MAX=3
     * that self-deadlocks: the holder can never finish, the waiters can never take
     * the lock, and every later query — i.e. every DB-backed API route — queues
     * forever behind an exhausted pool. Keep the lock and the work on one connection.
     *
     * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): the same one-connection rule is why the
     * audit rows are NOT written here. `provision(tx)` only appends to `records`; the emit happens after
     * `transactionImmediate` has settled, in `emitBuiltinOwnershipAudit`.
     */
    const agents = await this.asyncLayer.transactionImmediate(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${this.backendProjectId}), hashtext('builtin-workflow-role-provisioning'))`);
      return provision(tx);
    });
    this.emitBuiltinOwnershipAudit(records);
    /*
    FNXC:WorkflowAgentIdentities 2026-08-08-06:11:
    Commit durable ownership before writing managed mirrors. A filesystem failure leaves a complete,
    retryable row state; later provisioning can converge without holding an agent file lock while it
    waits for the project advisory lock.
    */
    await Promise.all(agents.map((agent) => this.materializeBuiltinWorkflowRoleBundle(agent)));
    return agents;
  }

  /*
  FNXC:MemoryAgent 2026-08-16-02:31:
  Memory Keeper is custom because it is not a workflow-stage principal. Its heartbeat defaults off
  until an operator opts in, while auto-claim remains off because it only maintains memory. This
  runs during init, where createAgent name collisions would abort startup; preflight probes,
  a fallback name, a null degraded result, and the init-side catch keep an operator's same-named
  agent untouched and the project runnable.
  */
  /**
   * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
   * Outcomes are collected inside the advisory-xact transaction and emitted after it settles, for the same
   * pool-exhaustion reason documented on `provisionBuiltinWorkflowRoleAgents`.
   */
  async provisionBuiltinMemoryAgent(): Promise<Agent | null> {
    const records: BuiltinOwnershipAuditRecord[] = [];
    const provision = async (executor?: QueryHandle): Promise<Agent | null> => {
      const existing = await this.listAgents({ includeEphemeral: true }, executor);
      const counts = countSameNameAgents(existing, BUILTIN_MEMORY_AGENT_NAME);
      /*
      FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
      Ownership is read from the `agents.builtin_role` column with the `memory-keeper` token; the
      `builtInMemoryAgent` jsonb flag (FN-9170) is kept in sync as a mirror for existing consumers and is
      consulted only to repair a row that predates migration 0101. Demotion clears BOTH, so a loser can
      never be re-adopted by one representation while the other says it is not a built-in.
      */
      const owners = existing
        .filter((agent) => {
          const columnRole = asBuiltinAgentRole(agent.builtinRole);
          if (columnRole !== undefined) return columnRole === "memory-keeper";
          return agent.metadata?.[BUILTIN_MEMORY_AGENT_PROVENANCE_KEY] === true;
        })
        .sort(compareBuiltinWorkflowOwnerAge);
      let owner = owners[0];
      for (const loser of owners.slice(1)) {
        const { [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: _builtInMemoryAgent, ...metadata } = loser.metadata ?? {};
        await this.writeAgent({ ...loser, metadata, builtinRole: null, updatedAt: new Date().toISOString() }, executor);
        const record: BuiltinOwnershipAuditRecord = {
          mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
          path: "memory-keeper",
          role: "memory-keeper",
          outcome: "demoted-duplicate",
          ownerAgentId: owner?.id,
          agentId: loser.id,
          ...counts,
        };
        records.push(record);
        this.logBuiltinOwnershipAudit(record);
      }
      if (owner && asBuiltinAgentRole(owner.builtinRole) !== "memory-keeper") {
        // Mirror-only ownership (pre-0101) is repaired into the column and recorded as the heal it is.
        owner = {
          ...owner,
          builtinRole: "memory-keeper",
          metadata: { ...(owner.metadata ?? {}), [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: true },
          updatedAt: new Date().toISOString(),
        };
        await this.writeAgent(owner, executor);
        const record: BuiltinOwnershipAuditRecord = {
          mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
          path: "memory-keeper",
          role: "memory-keeper",
          outcome: "re-adopted",
          ownershipSource: "re-adopted",
          ownerAgentId: owner.id,
          ...counts,
        };
        records.push(record);
        this.logBuiltinOwnershipAudit(record);
      }
      if (!owner) {
        /*
        FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
        Same three-way decision as the role path, scoped to Memory Keeper. FN-9170's collision handling
        already refused rather than crashed, but it probed through `findAgentByName`, which EXCLUDES
        ephemeral task workers — so an ephemeral row wearing the name was invisible to the guard, and the
        counts written here are the first durable evidence of that shape. A provably-demoted Memory Keeper
        (canonical name + title + managed bundle, no ownership claim, not ephemeral) is re-adopted in place
        instead of duplicated under the fallback name.
        */
        const adoptable = existing
          .filter((row) =>
            !isEphemeralAgent(row)
            && asBuiltinAgentRole(row.builtinRole) === undefined
            && row.name === BUILTIN_MEMORY_AGENT_NAME
            && row.title === BUILTIN_MEMORY_AGENT_DEFAULT.title
            /*
            FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
            Memory Keeper's managed bundle IS the workflow bundle (`BUILTIN_MEMORY_AGENT_DEFAULT.bundleConfig`
            is `BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG`), so the same canonical-or-partial proof applies.
            `InstructionsBundleConfig.mode` is only "managed" | "external", so the partiality lives in the
            `files` inventory, not in a mode token.
            */
            && isCanonicalOrPartialBuiltinWorkflowBundle(row.bundleConfig))
          .sort(compareBuiltinWorkflowOwnerAge)[0];
        if (adoptable) {
          owner = {
            ...adoptable,
            builtinRole: "memory-keeper",
            metadata: { ...(adoptable.metadata ?? {}), [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: true },
            updatedAt: new Date().toISOString(),
          };
          await this.writeAgent(owner, executor);
          const record: BuiltinOwnershipAuditRecord = {
            mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
            path: "memory-keeper",
            role: "memory-keeper",
            outcome: "re-adopted",
            ownershipSource: "re-adopted",
            ownerAgentId: owner.id,
            ...counts,
          };
          records.push(record);
          this.logBuiltinOwnershipAudit(record);
          return owner;
        }
        /*
        FNXC:MemoryAgent 2026-08-11-10:17:
        Probe through the provisioning transaction executor. Opening a second pooled query while the
        startup advisory lock is held can exhaust a small pool behind concurrent startup callers.
        */
        const canonicalTaken = (await this.findAgentByName(BUILTIN_MEMORY_AGENT_NAME, executor)) !== null;
        const name = canonicalTaken ? BUILTIN_MEMORY_AGENT_FALLBACK_NAME : BUILTIN_MEMORY_AGENT_NAME;
        if (canonicalTaken && (await this.findAgentByName(BUILTIN_MEMORY_AGENT_FALLBACK_NAME, executor)) !== null) {
          agentStoreLog.warn(`Built-in memory agent not provisioned: both "${BUILTIN_MEMORY_AGENT_NAME}" and "${BUILTIN_MEMORY_AGENT_FALLBACK_NAME}" are in use`);
          const record: BuiltinOwnershipAuditRecord = {
            mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
            path: "memory-keeper",
            role: "memory-keeper",
            outcome: "refused-operator-owned",
            ...counts,
          };
          records.push(record);
          return null;
        }
        try {
          owner = await this.createAgent({
            name,
            roles: [...BUILTIN_MEMORY_AGENT_DEFAULT.roles],
            title: BUILTIN_MEMORY_AGENT_DEFAULT.title,
            // FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701): the column claim plus its mirror.
            builtinRole: "memory-keeper",
            metadata: { [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: true },
            /*
            FNXC:MemoryAgent 2026-08-16-02:31:
            Memory consolidation is opt-in: newly provisioned Memory Keepers must not begin
            hourly autonomous heartbeats until an operator enables the existing heartbeat toggle.
            Keep auto-claim off and the one-hour interval ready for that later opt-in.
            */
            runtimeConfig: { enabled: false, autoClaimRelevantTasks: false, heartbeatIntervalMs: 3_600_000 },
            instructionsText: BUILTIN_MEMORY_AGENT_DEFAULT.instructionsText,
            soul: BUILTIN_MEMORY_AGENT_DEFAULT.soul,
            bundleConfig: { ...BUILTIN_MEMORY_AGENT_DEFAULT.bundleConfig, files: [...BUILTIN_MEMORY_AGENT_DEFAULT.bundleConfig.files] },
          }, executor);
        } catch (error) {
          if (error instanceof Error && error.message.includes("already exists")) {
            agentStoreLog.warn(`Built-in memory agent not provisioned because its candidate name was claimed during creation`);
            const record: BuiltinOwnershipAuditRecord = {
              mutationType: BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
              path: "memory-keeper",
              role: "memory-keeper",
              outcome: "refused-operator-owned",
              ...counts,
            };
            records.push(record);
            return null;
          }
          throw error;
        }
        const record: BuiltinOwnershipAuditRecord = {
          mutationType: BUILTIN_PROVISIONED_MUTATION_TYPE,
          path: "memory-keeper",
          role: "memory-keeper",
          ownershipSource: "created",
          agentId: owner.id,
          ...counts,
        };
        records.push(record);
        this.logBuiltinOwnershipAudit(record);
        return owner;
      }
      const metadata = { ...(owner.metadata ?? {}), [BUILTIN_MEMORY_AGENT_PROVENANCE_KEY]: true };
      const currentRuntimeConfig = owner.runtimeConfig ?? {};
      /*
      FNXC:MemoryAgent 2026-08-16-02:31:
      Startup convergence owns the safe maintenance defaults but never an operator's explicit
      heartbeat choice. Preserve either boolean direction across init runs; missing legacy config
      adopts the opt-in default without unnecessarily rewriting an already-converged owner.
      */
      const enabled = typeof currentRuntimeConfig.enabled === "boolean" ? currentRuntimeConfig.enabled : false;
      const runtimeConfig = currentRuntimeConfig.enabled === enabled
        && currentRuntimeConfig.autoClaimRelevantTasks === false
        && currentRuntimeConfig.heartbeatIntervalMs === DEFAULT_AGENT_HEARTBEAT_INTERVAL_MS
        ? currentRuntimeConfig
        : { ...currentRuntimeConfig, enabled, autoClaimRelevantTasks: false, heartbeatIntervalMs: DEFAULT_AGENT_HEARTBEAT_INTERVAL_MS };
      const updates: Partial<Agent> = {
        roles: [...BUILTIN_MEMORY_AGENT_DEFAULT.roles],
        role: "custom",
        title: owner.title ?? BUILTIN_MEMORY_AGENT_DEFAULT.title,
        metadata,
        runtimeConfig,
        instructionsText: owner.instructionsText?.trim() ? owner.instructionsText : BUILTIN_MEMORY_AGENT_DEFAULT.instructionsText,
        soul: owner.soul?.trim() ? owner.soul : BUILTIN_MEMORY_AGENT_DEFAULT.soul,
      };
      const nextOwner = { ...owner, ...updates };
      if (JSON.stringify(nextOwner) === JSON.stringify(owner)) return owner;
      owner = { ...nextOwner, updatedAt: new Date().toISOString() };
      await this.writeAgent(owner, executor);
      return owner;
    };
    if (!this.asyncLayer) {
      const created = await provision();
      this.emitBuiltinOwnershipAudit(records);
      return created;
    }
    const settled = await this.asyncLayer.transactionImmediate(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${this.backendProjectId}), hashtext('builtin-memory-agent-provisioning'))`);
      return provision(tx);
    });
    this.emitBuiltinOwnershipAudit(records);
    return settled;
  }

  /**
   * Create an API key for an agent.
   * Persists only the SHA-256 token hash; plaintext token is returned once.
   */
  async createApiKey(agentId: string, options?: { label?: string }): Promise<AgentApiKeyCreateResult> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const token = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const createdAt = new Date().toISOString();
      const label = options?.label?.trim();

      const key: AgentApiKey = {
        id: `key-${randomUUID().slice(0, 8)}`,
        agentId,
        tokenHash,
        createdAt,
        ...(label ? { label } : {}),
      };

      /*
       * FNXC:SqliteFinalRemoval 2026-06-26-09:20:
       * Backend-mode: delegate to async Drizzle insertApiKey helper.
       */
            await insertApiKeyAsync(this.asyncLayer!.db, key, this.workflowProjectId);

      return { key, token };
    });
  }

  /**
   * List all API keys for an agent, including revoked keys.
   */
  async listApiKeys(agentId: string): Promise<AgentApiKey[]> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    return this.readApiKeys(agentId);
  }

  /**
   * Revoke an API key for an agent.
   * Revoking an already-revoked key is a no-op.
   */
  async revokeApiKey(agentId: string, keyId: string): Promise<AgentApiKey> {
    return this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      const keys = await this.readApiKeys(agentId);
      const keyIndex = keys.findIndex((key) => key.id === keyId);
      if (keyIndex === -1) {
        throw new Error(`API key ${keyId} not found for agent ${agentId}`);
      }

      const existing = keys[keyIndex];
      if (existing.revokedAt) {
        return existing;
      }

      const revoked: AgentApiKey = {
        ...existing,
        revokedAt: new Date().toISOString(),
      };

      /*
       * FNXC:SqliteFinalRemoval 2026-06-26-09:20:
       * Backend-mode: delegate to async Drizzle revokeApiKeyRow helper.
       */
            await revokeApiKeyRowAsync(this.asyncLayer!.db, keyId, agentId, revoked, this.workflowProjectId);

      return revoked;
    });
  }

  /**
   * Delete an agent and its heartbeat history.
   * @param agentId - The agent ID
   * @throws Error if agent not found
   */
  /**
   * FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
   * Measure what an agent row owns BEFORE it is deleted, so a destructive delete stops being a guess.
   *
   * `deleteAgent` cascades six `agent_*` child tables and leaves every non-FK reference dangling. That is
   * invisible from the agent list, so an operator cleaning up a duplicate built-in set could not tell a
   * inert extra row from the sole lease owner of live workflow work. Returns ids and counts only — never
   * task titles, audit payloads, or error prose — and performs NO deletion.
   *
   * `soleBuiltinOwner` is the field the dashboard delete route refuses on: deleting the only owner of a
   * role silently re-opens the provisioning decision, which is the exact regression this card removes.
   */
  async getAgentDeletionImpact(agentId: string): Promise<AgentDeletionImpact> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }
    const measured = this.asyncLayer
      ? await selectAgentDeletionImpact(this.asyncLayer.db, agentId, this.workflowProjectId)
      : {
        cascadeOwnedCounts: {},
        assignedTaskIds: [],
        heldCheckoutTaskIds: [],
        openContinuationIds: [],
        leaseHeldContinuationIds: [],
        danglingEventCounts: { runAuditEvents: 0, agentRatings: 0, agentActivityEvents: 0 },
      };
    const builtinRole = asBuiltinAgentRole(agent.builtinRole);
    // Sole-owner is proven against the same column authority provisioning uses, not the jsonb mirror.
    const siblings = builtinRole === undefined
      ? []
      : (await this.listAgents({ includeEphemeral: true })).filter((row) => asBuiltinAgentRole(row.builtinRole) === builtinRole && row.id !== agentId);
    return { agentId, ...measured, builtinRole, soleBuiltinOwner: builtinRole !== undefined && siblings.length === 0 } as AgentDeletionImpact;
  }

  async deleteAgent(agentId: string, options?: { force?: boolean; reassignTo?: string }): Promise<void> {
    await this.withLock(agentId, async () => {
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      if (this.taskStore && typeof (this.taskStore as { getTasksByAssignedAgent?: unknown }).getTasksByAssignedAgent === "function") {
        const assignedTasks = await this.taskStore.getTasksByAssignedAgent(agentId);
        for (const task of assignedTasks) {
          if (task.checkedOutBy === agentId && options?.force !== true) {
            throw new Error(`Agent ${agentId} holds checkout for task ${task.id}; pass force=true to delete`);
          }

          await this.taskStore.updateTask(task.id, {
            assignedAgentId: options?.reassignTo ?? null,
            checkedOutBy: task.checkedOutBy === agentId ? null : undefined,
          });
        }
      }

      // FNXC:SqliteFinalRemoval 2026-06-25-23:55:
      // Backend mode: delete via async Drizzle helper (cascading FKs handle
      // heartbeats, runs, task sessions, API keys, config revisions, etc.).
            await deleteAgentAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);

      // FN-7723: keep this instance's own change-detection snapshot in sync
      // with its own delete so a later poll never mistakes the row's absence
      // for an external delete (deletes are pruned from the cache, not
      // re-emitted, since agent:deleted already fires below).
      this.agentSnapshotCache.delete(agentId);

      this.emit("agent:deleted", agentId);
    });
  }

  /**
   * Record a heartbeat event for an agent.
   * @param agentId - The agent ID
   * @param status - Heartbeat status
   * @param runId - Optional run ID (uses active run if not provided)
   * @returns The recorded heartbeat event
   */
  async recordHeartbeat(
    agentId: string,
    status: AgentHeartbeatEvent["status"],
    runId?: string
  ): Promise<AgentHeartbeatEvent> {
    if (this.backendMode) {
      void this.backendProjectId;
    }
    return this.withLock(agentId, async () => {
      // Verify agent exists
      const agent = await this.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }

      // Get or determine run ID
      let effectiveRunId = runId;
      if (!effectiveRunId) {
        const activeRun = await this.getActiveHeartbeatRun(agentId);
        effectiveRunId = activeRun?.id ?? `run-${randomUUID().slice(0, 8)}`;
      }

      const event: AgentHeartbeatEvent = {
        timestamp: new Date().toISOString(),
        status,
        runId: effectiveRunId,
      };

      // FNXC:SqliteFinalRemoval 2026-06-26-00:00:
      // Backend mode: record heartbeat via async Drizzle helper.
            await recordHeartbeatAsync(this.asyncLayer!.db, {
        agentId,
        timestamp: event.timestamp,
        status: event.status,
        runId: event.runId,
      }, this.workflowProjectId);

      // Update agent's lastHeartbeatAt if status is ok
      if (status === "ok") {
        const updated: Agent = {
          ...agent,
          lastHeartbeatAt: event.timestamp,
          updatedAt: event.timestamp,
        };
        await this.writeAgent(updated);
      }

      /*
      FNXC:SqliteDualPathCleanup 2026-07-27-06:15:
      Dual-path collapse left a bare `else` that made this emit the else-body, so
      status==="ok" heartbeats never fired agent:heartbeat after a successful write.
      Emit for every persisted heartbeat (ok and non-ok).
      */
      this.emit("agent:heartbeat", agentId, event);

      return event;
    });
  }

  /**
   * Get heartbeat history for an agent.
   * @param agentId - The agent ID
   * @param limit - Maximum number of events to return (default: 50)
   * @returns Array of heartbeat events (newest first)
   */
  async getHeartbeatHistory(agentId: string, limit = 50): Promise<AgentHeartbeatEvent[]> {
    // FNXC:SqliteFinalRemoval 2026-06-26-00:05:
    // Backend mode: read via async Drizzle helper.
    void this.backendProjectId;
    return getHeartbeatHistoryAsync(this.asyncLayer!.db, agentId, limit, this.workflowProjectId);
}

  /**
   * Start a new heartbeat run for an agent.
   * Persists the run to structured storage as the source of truth.
   * @param agentId - The agent ID
   * @param initialMetadata - Ownership metadata known before the run becomes observable.
   * @returns The created run
   *
   * FNXC:HeartbeatRunPersistence 2026-10-23-05:49:
   * Monitor-owned active rows must contain their process ownership in the first
   * durable write. Self-healing correctly terminates legacy rows with no owner,
   * so a follow-up enrichment write creates a race that can terminate a live
   * on-demand run before it begins execution.
   */
  async startHeartbeatRun(
    agentId: string,
    initialMetadata: HeartbeatRunInitialMetadata = {},
  ): Promise<AgentHeartbeatRun> {
    const runId = `run-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const run: AgentHeartbeatRun = {
      id: runId,
      agentId,
      startedAt: now,
      endedAt: null,
      status: "active",
      ...initialMetadata,
    };

    // Persist to structured storage as source of truth
    await this.saveRun(run);

    await this.recordHeartbeat(agentId, "ok", runId);

    return run;
  }

  /**
   * End a heartbeat run.
   * Updates the persisted run's terminal state in structured storage.
   * Also records a heartbeat event for history views.
   * @param runId - The run ID
   * @param status - End status (completed or terminated)
   */
  async endHeartbeatRun(runId: string, status: "completed" | "terminated"): Promise<void> {
    const now = new Date().toISOString();

    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:25:
     * Backend-mode: read the run via async getRunById helper instead of sync
     * this.db.prepare(). The saveRun + recordHeartbeat calls below already
     * have backend-mode branches.
     */
    const found = await getRunByIdAsync(this.asyncLayer!.db, this.backendProjectId, runId);
    if (!found) {
      return;
    }
    const agentId = found.agentId;
    const existingRun: AgentHeartbeatRun = found.run ?? {
      id: runId,
      agentId: found.agentId,
      startedAt: now,
      endedAt: null,
      status: "active",
    };

    const updatedRun: AgentHeartbeatRun = {
      ...existingRun,
      endedAt: now,
      status,
    };
    await this.saveRun(updatedRun);
    await this.recordHeartbeat(agentId, status === "terminated" ? "missed" : "ok", runId);
  }

  /**
   * Get the active heartbeat run for an agent.
   * Reads from structured run storage first (source of truth),
   * falls back to heartbeat event reconstruction for legacy data.
   * @param agentId - The agent ID
   * @returns The active run, or null if none
   */
  async getActiveHeartbeatRun(agentId: string): Promise<AgentHeartbeatRun | null> {
    const recentRuns = await this.getRecentRuns(agentId, 50);
    return recentRuns.find((run) => run.status === "active") ?? null;
  }

  /**
   * Get all completed heartbeat runs for an agent.
   * Reads from structured run storage first (source of truth),
   * falls back to heartbeat event reconstruction for legacy data.
   * Returns terminal runs (completed, terminated, failed) in newest-first order.
   * @param agentId - The agent ID
   * @returns Array of completed runs
   */
  async getCompletedHeartbeatRuns(agentId: string): Promise<AgentHeartbeatRun[]> {
    const recentRuns = await this.getRecentRuns(agentId, 50);
    return recentRuns
      .filter((run) => run.status !== "active")
      .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  }

  /*
  FNXC:HeartbeatDispatchContention 2026-12-09-17:24 (RUFU-941):
  The operator asked for one number the board never had: how many AI sessions an agent consumed and how
  many were overlapping duplicates, readable from a durable surface instead of reconstructed from runlog
  spans. Runlog row spans under-count duration (rows flush at end of run; a measured 117 s row span sat
  beside 3 260 963 ms of real elapsedMs), so durations here come ONLY from the persisted rows' own
  startedAt/endedAt, never from the runlog files.

  Aggregation is per agentId and NEVER per display name: the operator's name-grouped table (24 rows named
  CEO) is a different mechanism (registry duplicates, owned elsewhere) and a name-grouped count would
  launder it into this number. All four AgentHeartbeatRun statuses are classified separately — a
  terminated row is a mid-session kill, not a failure — because `zeroAgentRunSummary` folds terminated
  into the unnamed remainder and that is how a 71 %-terminated day stayed invisible on the board.

  Measured zero and could-not-measure stay distinct: overlapEpisodes is null when the paged read was
  truncated (the live row or the overlapping predecessor may sit beyond the page), and avgMs/maxMs are
  null when no terminated run in the window carries a parseable startedAt/endedAt pair. A missing or
  unparseable endedAt is unmeasurable, never guessed.
  */
  /**
   * Compute heartbeat dispatch contention stats for ONE agent from persisted run rows only.
   *
   * Read path: `getRecentRuns(agentId, AGENT_RUN_STATS_READ_LIMIT)` — the same 50-row page
   * `getActiveHeartbeatRun`/`getCompletedHeartbeatRuns` already use, so a live row is found inside the
   * same window the other reads see. When that page is exactly full the read is truncated: older runs
   * may exist beyond it, so `complete` is false and `overlapEpisodes` refuses to answer (null), while
   * the per-status counts and durations still report what the page holds.
   *
   * Window membership: a run counts when its `[startedAt, endedAt ?? now]` interval touches the window,
   * so a run that started before the window and is still live participates in overlap counts. A run
   * whose startedAt is unparseable cannot be placed in the window and is excluded entirely.
   *
   * @param agentId - The agent whose runs are counted (per agentId, never per display name)
   * @param windowMs - Observation window length; default one hour
   */
  async getHeartbeatRunStats(agentId: string, windowMs: number = AGENT_RUN_STATS_DEFAULT_WINDOW_MS): Promise<AgentHeartbeatRunStats> {
    const nowMs = Date.now();
    const windowStartMs = nowMs - windowMs;
    const runs = await this.getRecentRuns(agentId, AGENT_RUN_STATS_READ_LIMIT);
    const complete = runs.length < AGENT_RUN_STATS_READ_LIMIT;

    const byStatus = { active: 0, completed: 0, terminated: 0, failed: 0 };
    const intervals: Array<{ startMs: number; endMs: number }> = [];
    const terminatedDurations: number[] = [];
    let terminatedUnmeasurable = 0;

    for (const run of runs) {
      const startMs = Date.parse(run.startedAt);
      if (!Number.isFinite(startMs)) continue; // unplaceable in the window; excluded, never guessed
      const hasEnd = typeof run.endedAt === "string" && Number.isFinite(Date.parse(run.endedAt));
      const rawEndMs = hasEnd ? Date.parse(run.endedAt as string) : nowMs;
      // A run interval never ends before it starts; a skew-corrected end only bounds overlap math.
      const endMs = Math.max(startMs, rawEndMs);
      // A run belongs to the window when its [start, end] interval intersects it: an in-flight run's
      // end is already `now`, so a live run started before the window still participates.
      const inWindow = startMs <= nowMs && endMs >= windowStartMs;
      if (!inWindow) continue;

      byStatus[run.status] += 1;
      intervals.push({ startMs, endMs });

      if (run.status === "terminated") {
        // Duration proof is the persisted pair only: missing/unparseable/skewed endedAt is unmeasurable.
        if (hasEnd && rawEndMs >= startMs) {
          terminatedDurations.push(rawEndMs - startMs);
        } else {
          terminatedUnmeasurable += 1;
        }
      }
    }

    /*
     * Overlap episodes: pairs whose [start, end] intervals intersect (an in-flight run's end is now).
     * The list is sorted by start first — the storage helper returns newest-first, and the
     * "j starts before i ends" test is only an intersection test once starts are ascending.
     * O(n^2) over a bounded 50-row page.
     */
    let overlapEpisodes: number | null = null;
    if (complete) {
      intervals.sort((a, b) => a.startMs - b.startMs);
      let pairs = 0;
      for (let i = 0; i < intervals.length; i += 1) {
        for (let j = i + 1; j < intervals.length; j += 1) {
          if (intervals[j].startMs < intervals[i].endMs) pairs += 1;
        }
      }
      overlapEpisodes = pairs;
    }

    const measuredCount = terminatedDurations.length;
    return {
      windowMs,
      complete,
      byStatus,
      overlapEpisodes,
      terminatedDurations: {
        count: measuredCount,
        unmeasurableCount: terminatedUnmeasurable,
        avgMs: measuredCount > 0 ? Math.round(terminatedDurations.reduce((sum, ms) => sum + ms, 0) / measuredCount) : null,
        maxMs: measuredCount > 0 ? Math.max(...terminatedDurations) : null,
      },
    };
  }

  /**
   * List every heartbeat run currently in `status = 'active'` across all
   * agents. Used by self-healing to detect orphaned runs from prior process
   * incarnations that crashed before calling endHeartbeatRun(). Without this
   * sweep an active row blocks all subsequent timer ticks for the agent
   * because HeartbeatTriggerScheduler.onTimerTick treats any active run as
   * "already running".
   */
  async listActiveHeartbeatRuns(): Promise<AgentHeartbeatRun[]> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:25:
     * Backend-mode: delegate to async Drizzle listActiveHeartbeatRuns helper.
     */
        return listActiveHeartbeatRunsAsync(this.asyncLayer!.db, this.backendProjectId);
}

  // ─────────────────────────────────────────────────────────────────────────
  // Task Session Management
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Get a task session for an agent.
   * @param agentId - The agent ID
   * @param taskId - The task ID
   * @returns The session, or null if not found
   */
  async getTaskSession(agentId: string, taskId: string): Promise<AgentTaskSession | null> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:30:
     * Backend-mode: delegate to async Drizzle getTaskSession helper.
     */
        return getTaskSessionAsync(this.asyncLayer!.db, agentId, taskId, this.workflowProjectId);
}

  /**
   * Create or update a task session for an agent.
   * @param session - The session data
   * @returns The saved session
   */
  async upsertTaskSession(session: AgentTaskSession): Promise<AgentTaskSession> {
    const now = new Date().toISOString();
    const existing = await this.getTaskSession(session.agentId, session.taskId);

    const saved: AgentTaskSession = {
      ...session,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:30:
     * Backend-mode: delegate to async Drizzle upsertTaskSession helper.
     */
        await upsertTaskSessionAsync(this.asyncLayer!.db, saved, this.workflowProjectId);

    return saved;
  }

  /**
   * Delete a task session.
   * @param agentId - The agent ID
   * @param taskId - The task ID
   */
  async deleteTaskSession(agentId: string, taskId: string): Promise<void> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:30:
     * Backend-mode: delegate to async Drizzle deleteTaskSession helper.
     */
        await deleteTaskSessionAsync(this.asyncLayer!.db, agentId, taskId, this.workflowProjectId);
    return;
}

  // ─────────────────────────────────────────────────────────────────────────
  // Org Hierarchy
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Get agents that report to a specific agent.
   * @param agentId - The parent agent ID
   * @returns Array of agents that report to this agent
   */
  async getAgentsByReportsTo(agentId: string): Promise<Agent[]> {
    const all = await this.listAgents();
    return all.filter((a) => a.reportsTo === agentId);
  }

  /**
   * Walk the chain of command for an agent.
   * @param agentId - Starting agent ID
   * @returns Ordered chain [self, manager, grandManager, ...]
   */
  async getChainOfCommand(agentId: string): Promise<Agent[]> {
    const chain: Agent[] = [];
    const visited = new Set<string>();
    let currentId: string | undefined = agentId;

    for (let depth = 0; depth < 20 && currentId; depth += 1) {
      if (visited.has(currentId)) {
        break;
      }
      visited.add(currentId);

      const agent = await this.getAgent(currentId);
      if (!agent) {
        return depth === 0 ? [] : chain;
      }

      chain.push(agent);
      currentId = agent.reportsTo;
    }

    return chain;
  }

  /**
   * Build the recursive org tree for all agents.
   * @param filter - Optional filter for listing agents
   * @returns Root nodes with nested children
   */
  async getOrgTree(filter?: { includeEphemeral?: boolean }): Promise<OrgTreeNode[]> {
    const agents = await this.listAgents(filter);
    if (agents.length === 0) {
      return [];
    }

    const agentsById = new Map(agents.map((agent) => [agent.id, agent]));
    const childrenByParent = new Map<string, Agent[]>();
    const roots: Agent[] = [];

    for (const agent of agents) {
      if (!agent.reportsTo || !agentsById.has(agent.reportsTo)) {
        roots.push(agent);
        continue;
      }

      const siblings = childrenByParent.get(agent.reportsTo) ?? [];
      siblings.push(agent);
      childrenByParent.set(agent.reportsTo, siblings);
    }

    const sortByCreatedAtAsc = (a: Agent, b: Agent): number =>
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();

    for (const children of childrenByParent.values()) {
      children.sort(sortByCreatedAtAsc);
    }
    roots.sort(sortByCreatedAtAsc);

    const buildNode = (agent: Agent): OrgTreeNode => ({
      agent,
      children: (childrenByParent.get(agent.id) ?? []).map((child) => buildNode(child)),
    });

    return roots.map((root) => buildNode(root));
  }

  /**
   * Resolve an agent by authoritative exact ID or normalized durable display name.
   *
   * Resolution is id-first: an exact ID is a single indexed by-id read (`getAgent`), and only an
   * ID miss enumerates the roster for normalized-name lookup. Durability is NOT decided here —
   * an exact ID returns the row it names, ephemeral included; a surface that requires a durable
   * identity applies {@link isEphemeralAgent} itself.
   *
   * @param shortname - Agent ID or normalized agent name
   * @returns Matching agent, or null when no identity matches
   * @throws {AmbiguousAgentNameError} when a normalized name matches multiple durable agents
   */
  async resolveAgent(shortname: string): Promise<Agent | null> {
    /*
    FNXC:AgentIdentityResolution 2026-10-04-10:41:
    Project-scoped IDs are authoritative and must remain readable even when legacy durable rows
    share a display name. Only an ID miss may enumerate durable agents for normalized-name lookup.

    FNXC:AgentIdentityResolution 2026-11-11-07:18 (RUFU-543):
    An exact-id caller must never pay for the whole-roster listing. `fn_agent_evaluation_followup`
    failed on 2026-10-03 with a bare `Failed query: select ... from "project"."agents" ... order by
    "project"."agents"."created_at" desc, "project"."agents"."id" desc` and no underlying cause,
    while `fn_agent_show` on the same agent succeeded minutes earlier in the same session — the
    caller already held an exact id yet its failure surface was a full `project.agents` SELECT.
    Replaying that verbatim statement against a fresh partition succeeds, so the statement shape is
    not the defect; being forced through it at all was. The requirement this encodes: keep the
    exact-id branch on the single-row by-id read and never route an id hit back through
    `listAgents()`, whose `ORDER BY created_at DESC, id DESC` widens one tool call's blast radius to
    every row in the project. Pinned by `agent-resolve-by-id.pg.test.ts`, which asserts zero
    `listAgents` calls inside a direct `resolveAgent(exactId)` window.
    */
    const exact = await this.getAgent(shortname);
    if (exact) {
      return exact;
    }

    const normalizedTarget = normalizeAgentLookupName(shortname);
    if (!normalizedTarget) {
      return null;
    }

    const matches = (await this.listAgents())
      .filter((agent) => normalizeAgentLookupName(agent.name) === normalizedTarget);
    if (matches.length > 1) {
      throw new AmbiguousAgentNameError(
        shortname,
        normalizedTarget,
        matches.map((agent) => agent.id).sort((a, b) => a.localeCompare(b)),
      );
    }
    return matches[0] ?? null;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Rich Run Storage
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Save a rich heartbeat run record (structured JSON, not JSONL events).
   * @param run - The heartbeat run data
   */
  async saveRun(run: AgentHeartbeatRun): Promise<void> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:35:
     * Backend-mode: delegate to async Drizzle saveRun helper.
     */
        await saveRunAsync(this.asyncLayer!.db, this.backendProjectId, run);
    // FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524): terminal row persisted → the run log closes.
    this.fenceRunLogIfTerminal(run);
    return;
}

  /**
   * Get a specific run by ID.
   * @param agentId - The agent ID
   * @param runId - The run ID
   * @returns The run detail, or null if not found
   */
  async getRunDetail(agentId: string, runId: string): Promise<AgentHeartbeatRun | null> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:35:
     * Backend-mode: delegate to async Drizzle getRunDetail helper.
     */
        return getRunDetailAsync(this.asyncLayer!.db, this.backendProjectId, agentId, runId);
}

  /**
   * Get recent runs for an agent from structured run storage.
   * @param agentId - The agent ID
   * @param limit - Max number of runs to return (default: 20)
   * @returns Array of runs (newest first)
   */
  async getRecentRuns(agentId: string, limit = 20): Promise<AgentHeartbeatRun[]> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:35:
     * Backend-mode: delegate to async Drizzle getRecentRuns helper.
     */
        return getRecentRunsAsync(this.asyncLayer!.db, this.backendProjectId, agentId, limit);
}

  async getRunStatusCounts(agentIds?: readonly string[]): Promise<{ completedRuns: number; failedRuns: number }> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:35:
     * Backend-mode: delegate to async Drizzle getRunStatusCounts helper.
     */
        return getRunStatusCountsAsync(this.asyncLayer!.db, this.backendProjectId, agentIds);
}

  // ─────────────────────────────────────────────────────────────────────────
  // Run-scoped log storage (JSONL files alongside run JSON in agentsDir)
  // ─────────────────────────────────────────────────────────────────────────

  /** Maximum byte size for any single log entry field (64 KB) to bound disk growth. */
  private static readonly RUN_LOG_ENTRY_MAX_BYTES = 64 * 1024;

  /*
  FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
  A heartbeat run's JSONL log is a CLOSED artifact once the run row is terminal. Measured on
  `.fusion/agents/agent-ce645ede-runlogs-<runId>.jsonl` across 8,387 files: 174 episodes carried two or
  more `fn_heartbeat_done` cycles and 8,826 cycles in total, the worst file (`run-451c5d7b`) holding 922 —
  one `tool` row plus one `tool_result` at `durationMs: 1` per cycle, 2-8 s apart, 36 episodes still
  growing inside the last 24 h — while the run's own row already said `terminated`.

  The runtime cannot be the enforcement point: `session.dispose()` in `packages/engine/src/pi.ts` stops
  nothing observable, because there is no in-repo API to interrupt an in-flight provider prompt loop. So
  the WRITE side refuses. These three sets are the whole mechanism:
  - `terminalRunLogRunIds` — runIds whose run row this store persisted (or proved) terminal.
  - `runLogFenceWarned` — one operator-visible warning per (agentId, runId).
  - `runLogFenceProofInFlight` — at most one terminality proof per runId.
  All three are in-process and FIFO-bounded: the fence is a growth brake, not a ledger, and an evicted
  runId can only ever re-open a log that is already proven closed.
  */
  private readonly terminalRunLogRunIds = new Set<string>();
  /*
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
  Remaining post-terminal rows per fenced runId. Presence in `terminalRunLogRunIds` is the fence; presence
  HERE with a positive value is the boundary's own tail. A runId absent from this map is hard-closed, which
  is why `terminated`/`failed` need no entry at all.
  */
  private readonly runLogTerminalTailRows = new Map<string, number>();
  private readonly runLogFenceWarned = new Set<string>();
  private readonly runLogFenceProofInFlight = new Set<string>();
  /** Bound on each fence set above; oldest entries are evicted first (Set iteration order is insertion order). */
  private static readonly RUN_LOG_FENCE_MAX_TRACKED = 4096;

  /** Return the path to the JSONL run-log file for a given agent/run pair. */
  private runLogPath(agentId: string, runId: string): string {
    return join(this.agentsDir, agentRunLogFileName(agentId, runId));
  }

  /** Keep a bounded FIFO set small enough for a long-lived daemon. */
  private rememberInBoundedSet(tracked: Set<string>, key: string): void {
    if (tracked.has(key)) return;
    tracked.add(key);
    if (tracked.size > AgentStore.RUN_LOG_FENCE_MAX_TRACKED) {
      const oldest = tracked.values().next().value;
      if (oldest !== undefined) tracked.delete(oldest);
    }
  }

  /**
   * Register a run whose row carries a terminal status. Every terminal write in the store funnels through
   * `saveRun` (`endHeartbeatRun` and the heartbeat recovery path both end here), so this is the single
   * place a run log may be declared closed — a second registration point would be a drift waiting to open
   * one lane's logs while another's stay fenced.
   */
  private fenceRunLogIfTerminal(run: AgentHeartbeatRun): void {
    if (run.status === "active") return;
    const firstTerminalWrite = !this.terminalRunLogRunIds.has(run.id);
    this.rememberInBoundedSet(this.terminalRunLogRunIds, run.id);
    /*
    FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
    First terminal write wins the allowance, and only the `completed` transition is owed one. A later
    `saveRun` for an already-registered runId never re-seeds: `settleRunOnClosedRow` re-saves a closed row,
    and an allowance handed out again there would be a second boundary tail on one artifact — the leak in a
    new costume.
    */
    if (firstTerminalWrite && run.status === "completed") {
      this.runLogTerminalTailRows.set(run.id, RUN_LOG_TERMINAL_TAIL_ROWS);
    }
  }

  /**
   * Prove terminality for a runId this process never persisted, so a run closed by an EARLIER engine
   * process stays fenced after a restart. Deliberately lazy and non-blocking: one read per distinct runId
   * (not per row), never awaited by the caller, and a refused or failed proof leaves the append path
   * exactly as it was. The id and agent match is load-bearing — the read is keyed by runId alone.
   */
  private scheduleRunLogTerminalProof(agentId: string, runId: string): void {
    if (!this.asyncLayer || this.runLogFenceProofInFlight.has(runId)) return;
    this.runLogFenceProofInFlight.add(runId);
    void getRunByIdAsync(this.asyncLayer.db, this.backendProjectId, runId)
      .then((found) => {
        if (!found || found.agentId !== agentId || found.run?.id !== runId) return;
        if (found.run && found.run.status !== "active") {
          // Zero allowance: a run this process never closed owes no boundary tail to the log.
          this.rememberInBoundedSet(this.terminalRunLogRunIds, runId);
        }
      })
      .catch(() => {
        // An unreadable run table is not evidence of anything: keep appending, exactly as before.
      })
      .finally(() => {
        this.runLogFenceProofInFlight.delete(runId);
      });
  }

  /**
   * Append a single {@link AgentLogEntry} to the JSONL run log for the given run.
   * Individual `text` and `detail` fields are capped at 64 KB so one large tool
   * result cannot grow the file unboundedly.
   * @param agentId - The agent ID
   * @param runId - The run ID
   * @param entry - The log entry to append
   */
  /*
  FNXC:AgentLogging 2026-08-29-05:06:
  FN-253 makes tool detail default-persisted and dual-sunk by heartbeat loggers. Run logs previously
  bypassed the shared task-log detail bound, so normalize tool detail before the existing 64 KB outer
  guard while writing and emitting the same safe entry for reconnect-safe live viewers.
  */
  async appendRunLog(agentId: string, runId: string, entry: AgentLogEntry): Promise<void> {
    /*
    FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
    Proven-terminal runId refuses the row outright — before the detail spill, before the file append and
    before the `run:log` fan-out, so a zombie session cannot grow the artifact, cannot spill bodies into
    the run's spill directory, and cannot keep repainting the dashboard SSE viewer. It never throws: an
    append that refuses is a dropped row, while an append that raises would surface inside the runtime's
    own logging loop. A runId nobody has persisted terminal yet schedules one proof and appends as before.
    */
    if (this.terminalRunLogRunIds.has(runId)) {
      /*
      FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
      The boundary's own tail is admitted (and counted) while its budget lasts; the budget decrement happens
      HERE, ahead of the spill, so a row that is refused cannot have written anything. Past the budget the
      artifact is frozen for good.
      */
      const owed = this.runLogTerminalTailRows.get(runId) ?? 0;
      if (owed > 0) {
        if (owed === 1) this.runLogTerminalTailRows.delete(runId);
        else this.runLogTerminalTailRows.set(runId, owed - 1);
      } else {
        const warnKey = `${agentId}|${runId}`;
        if (!this.runLogFenceWarned.has(warnKey)) {
          this.rememberInBoundedSet(this.runLogFenceWarned, warnKey);
          console.warn(
            `[agent-store] dropped run-log append for terminal runId=${runId} (agentId=${agentId}) — run-log fence is closed`,
          );
        }
        return;
      }
    }
    this.scheduleRunLogTerminalProof(agentId, runId);
    const cap = AgentStore.RUN_LOG_ENTRY_MAX_BYTES;
    /*
     * FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340):
     * This sink used to cut `detail` to the inline bound and clamp any remainder with a prose
     * `... (truncated, N chars)` suffix before writing its own JSONL, so a run log could not answer "what did
     * the tool actually return" — and it did so INDEPENDENTLY of the task sink, which is why the two sinks
     * disagreed by construction. `detail` is now this seam's own call: the entry's producer directory is
     * derived from `agentsDir` (never from the task directory the entry names — Decision 2), so run bodies live
     * under `run/<agentId>/<runId>/` and are reclaimed by scanning `getRunLogs` for that same run, with no
     * referrer edge to forget. An entry whose pair the engine fan-out already resolved for THIS directory is
     * reused instead of re-derived. The 64 KB `text` guard stays exactly as it was: `text` keeps its old
     * contract and never spills.
     */
    const spilled = spillAgentLogDetail(
      { detail: entry.detail, type: entry.type, ...(entry.detailSpill && { detailSpill: entry.detailSpill }) },
      agentLogRunSpillDir(agentLogSpillBaseFromAgentsDir(this.agentsDir), agentId, runId),
    );
    const safeEntry: AgentLogEntry = {
      ...entry,
      text: entry.text.length > cap ? `${entry.text.slice(0, cap)}\n\n... (truncated, ${entry.text.length} chars)` : entry.text,
      ...(spilled.detail !== undefined && { detail: spilled.detail }),
      ...(spilled.spill !== undefined && { detailSpill: spilled.spill }),
    };
    const line = JSON.stringify(safeEntry) + "\n";
    await appendFile(this.runLogPath(agentId, runId), line, "utf-8");
    this.emit("run:log", agentId, runId, safeEntry);
  }

  /**
   * Read all log entries for a given run from its JSONL file.
   * Returns an empty array when the file does not exist (e.g., the run had no
   * logs or was recorded before this feature was added).
   * @param agentId - The agent ID
   * @param runId - The run ID
   * @param opts.limit - Optional maximum number of entries to return (newest-first capped)
   */
  async getRunLogs(agentId: string, runId: string, opts?: { limit?: number }): Promise<AgentLogEntry[]> {
    const filePath = this.runLogPath(agentId, runId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf-8");
    } catch {
      return [];
    }
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const entries: AgentLogEntry[] = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as AgentLogEntry);
      } catch {
        // Skip malformed lines — append-only means partial writes can occur on crash
      }
    }
    if (opts?.limit !== undefined && entries.length > opts.limit) {
      // Read-surface resolution: a limited page resolves the rows it returns, not the whole file.
      return resolveAgentLogDetailsForRead(entries.slice(entries.length - opts.limit));
    }
    return resolveAgentLogDetailsForRead(entries);
  }

  /**
   * Get the most recently persisted blocked-task dedup state for an agent.
   */
  async getLastBlockedState(agentId: string): Promise<BlockedStateSnapshot | null> {
    // FNXC:PostgresCutover 2026-07-04: delegate to async Drizzle helper in backend mode.
        return getLastBlockedStateAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);
}

  /**
   * Persist the latest blocked-task dedup state for an agent.
   */
  async setLastBlockedState(agentId: string, state: BlockedStateSnapshot): Promise<void> {
    await this.withLock(agentId, async () => {
      // FNXC:PostgresCutover 2026-07-04: delegate to async Drizzle helper in backend mode.
            await setLastBlockedStateAsync(this.asyncLayer!.db, agentId, state, this.workflowProjectId);
      return;
});
  }

  /**
   * Clear any persisted blocked-task dedup state for an agent.
   */
  async clearLastBlockedState(agentId: string): Promise<void> {
    await this.withLock(agentId, async () => {
      // FNXC:PostgresCutover 2026-07-04: delegate to async Drizzle helper in backend mode.
            await clearLastBlockedStateAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);
      return;
});
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Private helpers
  // ─────────────────────────────────────────────────────────────────────────

  private getConfigRevisionsPath(agentId: string): string {
    return join(this.agentsDir, `${agentId}-revisions.jsonl`);
  }

  private async appendConfigRevision(revision: AgentConfigRevision): Promise<void> {
    // FNXC:SqliteFinalRemoval 2026-06-26-00:10: backend mode async delegation.
        await appendConfigRevisionAsync(this.asyncLayer!.db, revision, this.workflowProjectId);
    return;
}

  private async readConfigRevisions(agentId: string): Promise<AgentConfigRevision[]> {
    // FNXC:SqliteFinalRemoval 2026-06-26-00:10: backend mode async delegation.
        return readConfigRevisionsAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);
}

  private createConfigRevision(params: {
    agentId: string;
    before: AgentConfigSnapshot;
    after: AgentConfigSnapshot;
    /**
     * Server-derived author. A missing actor defaults to the fail-closed `unknown` surface,
     * which derives `source: "system"` (RUFU-1116): no revision may reach `source: "user"`
     * unless the actor surface is `dashboard` or an agent-less `cli` call.
     */
    actor?: AgentConfigActor;
    /** Explicit source override; only rollback rows pass one. */
    source?: AgentConfigRevision["source"];
    createdAt?: string;
    rollbackToRevisionId?: string;
    diffs?: AgentConfigRevision["diffs"];
  }): AgentConfigRevision {
    const diffs = params.diffs ?? diffConfigSnapshots(params.before, params.after);
    const actor = params.actor ?? AGENT_CONFIG_ACTOR_UNKNOWN;
    const source = params.source ?? deriveAgentConfigSource(actor);

    const changedFields = diffs.map((diff) => diff.field).join(", ");
    const summary =
      source === "rollback"
        ? diffs.length > 0
          ? `Rolled back config fields: ${changedFields}`
          : `Rolled back to revision ${params.rollbackToRevisionId ?? "unknown"}`
        : diffs.length > 0
          ? `Updated ${changedFields}`
          : "No config changes";

    return {
      id: `revision-${randomUUID().slice(0, 8)}`,
      agentId: params.agentId,
      createdAt: params.createdAt ?? new Date().toISOString(),
      before: params.before,
      after: params.after,
      diffs,
      summary,
      source,
      actor,
      ...(params.rollbackToRevisionId ? { rollbackToRevisionId: params.rollbackToRevisionId } : {}),
    };
  }

  private snapshotToAgentConfig(
    snapshot: AgentConfigSnapshot,
  ): Pick<
    Agent,
    | "name"
    | "role"
    | "title"
    | "icon"
    | "imageUrl"
    | "reportsTo"
    | "runtimeConfig"
    | "permissions"
    | "permissionPolicy"
    | "instructionsPath"
    | "instructionsText"
    | "soul"
    | "memory"
    | "bundleConfig"
    | "heartbeatProcedurePath"
    | "metadata"
  > {
    return {
      name: snapshot.name,
      role: snapshot.role,
      title: snapshot.title,
      icon: snapshot.icon,
      imageUrl: snapshot.imageUrl,
      reportsTo: snapshot.reportsTo,
      runtimeConfig: snapshot.runtimeConfig ? { ...snapshot.runtimeConfig } : undefined,
      permissions: snapshot.permissions ? { ...snapshot.permissions } : undefined,
      permissionPolicy: snapshot.permissionPolicy
        ? {
            presetId: snapshot.permissionPolicy.presetId,
            rules: { ...snapshot.permissionPolicy.rules },
          }
        : undefined,
      instructionsPath: snapshot.instructionsPath,
      instructionsText: snapshot.instructionsText,
      soul: snapshot.soul,
      memory: snapshot.memory,
      bundleConfig: snapshot.bundleConfig
        ? {
            ...snapshot.bundleConfig,
            files: [...snapshot.bundleConfig.files],
          }
        : undefined,
      heartbeatProcedurePath: snapshot.heartbeatProcedurePath,
      metadata: { ...snapshot.metadata },
    };
  }

  private async findConfigRevisionAcrossAgents(revisionId: string): Promise<AgentConfigRevision | null> {
    // FNXC:PostgresCutover 2026-07-04: delegate to async Drizzle helper in backend mode.
        return findConfigRevisionByIdAsync(this.asyncLayer!.db, revisionId, this.workflowProjectId);
}

  private computeNextResetAt(period: AgentBudgetConfig["budgetPeriod"], resetDay?: number): string | null {
    if (!period || period === "lifetime") {
      return null;
    }

    const now = new Date();

    if (period === "daily") {
      const nextMidnight = new Date(now);
      nextMidnight.setHours(0, 0, 0, 0);
      nextMidnight.setDate(nextMidnight.getDate() + 1);
      return nextMidnight.toISOString();
    }

    if (period === "weekly") {
      const normalizedResetDay =
        typeof resetDay === "number" && Number.isFinite(resetDay)
          ? Math.max(0, Math.min(6, Math.floor(resetDay)))
          : 0;
      const nextWeeklyReset = new Date(now);
      nextWeeklyReset.setHours(0, 0, 0, 0);

      const currentDay = nextWeeklyReset.getDay();
      let daysUntilReset = (normalizedResetDay - currentDay + 7) % 7;
      if (daysUntilReset === 0) {
        daysUntilReset = 7;
      }

      nextWeeklyReset.setDate(nextWeeklyReset.getDate() + daysUntilReset);
      return nextWeeklyReset.toISOString();
    }

    if (period === "monthly") {
      const normalizedResetDay =
        typeof resetDay === "number" && Number.isFinite(resetDay)
          ? Math.max(1, Math.min(31, Math.floor(resetDay)))
          : 1;

      const createMonthlyReset = (year: number, month: number): Date => {
        const lastDayOfMonth = new Date(year, month + 1, 0).getDate();
        const clampedResetDay = Math.min(normalizedResetDay, lastDayOfMonth);
        return new Date(year, month, clampedResetDay, 0, 0, 0, 0);
      };

      let nextMonthlyReset = createMonthlyReset(now.getFullYear(), now.getMonth());
      if (nextMonthlyReset <= now) {
        nextMonthlyReset = createMonthlyReset(now.getFullYear(), now.getMonth() + 1);
      }

      return nextMonthlyReset.toISOString();
    }

    return null;
  }

  /** Seed only missing or blank default-owned mirror files after the provisioning transaction commits. */
  private async materializeBuiltinWorkflowRoleBundle(agent: Agent): Promise<void> {
    // FNXC:WorkflowAgentIdentities 2026-08-08-06:38: Take the per-agent file lock only after
    // the advisory transaction commits, serializing default seeding with dashboard file edits
    // without creating inverse DB/file waits.
    return this.withLock(agent.id, async () => {
      const role = agent.metadata?.workflowRole;
      const definition = BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST.find((candidate) => candidate.role === role);
      if (!definition || agent.metadata?.builtInWorkflowRole !== true) return;
      const config = agent.bundleConfig;
      if (!isCanonicalOrPartialBuiltinWorkflowBundle(config)) return;
      /*
      FNXC:WorkflowAgentIdentities 2026-08-08-06:27:
      A non-default inline body or any path is an operator-owned instruction source, even when a
      legacy canonical mirror config remains on the row. Do not create default mirror files beside
      that source: startup may repair default-owned rows, but it must never inject a competing setup.
      */
      if (agent.instructionsPath?.trim()
        || (agent.instructionsText?.trim() && agent.instructionsText !== definition.instructionsText)) return;
      // FNXC:WorkflowAgentIdentities 2026-08-08-06:38: Follow the public bundle APIs'
      // legacy/display-name compatibility rule so upgrades never strand existing managed files
      // in a second directory.
      const bundleDir = await this.resolveCompatibleBundleDir(agent.id, true);
      await mkdir(bundleDir, { recursive: true });
      for (const [file, content] of [["AGENTS.md", definition.instructionsText], ["soul.md", definition.soul]] as const) {
        const path = join(bundleDir, file);
        let current = "";
        try { current = await readFile(path, "utf-8"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (!current.trim()) await writeFile(path, content, "utf-8");
      }
    });
  }

  private getCanonicalBundleDir(agent: Agent): string {
    return join(this.agentsDir, getCanonicalAgentInstructionsBundleDirName(agent.name, agent.id));
  }

  private getLegacyBundleDir(agentId: string): string {
    return join(this.agentsDir, getLegacyAgentInstructionsBundleDirName(agentId));
  }

  private async resolveCompatibleBundleDir(agentId: string, createIfMissing: boolean): Promise<string> {
    const agent = await this.getAgent(agentId);
    if (!agent) {
      throw new Error(`Agent ${agentId} not found`);
    }

    const canonicalDir = this.getCanonicalBundleDir(agent);
    if (await this.pathExists(canonicalDir)) {
      return canonicalDir;
    }

    const compatibleDir = await this.findExistingDisplayNameBundleDir(agent);
    if (compatibleDir) {
      return compatibleDir;
    }

    const legacyDir = this.getLegacyBundleDir(agent.id);
    if (await this.pathExists(legacyDir)) {
      return legacyDir;
    }

    return createIfMissing ? canonicalDir : canonicalDir;
  }

  private async findExistingDisplayNameBundleDir(agent: Agent): Promise<string | null> {
    const safeId = getSafeAgentAssetIdSegment(agent.id);
    try {
      const entries = await readdir(this.agentsDir, { withFileTypes: true });
      const candidates = entries
        .filter((entry) => entry.isDirectory() && entry.name.endsWith("-instructions"))
        .map((entry) => entry.name)
        .filter((name) => {
          const base = name.slice(0, -"-instructions".length);
          return base.endsWith(`-${safeId}`);
        })
        .sort((a, b) => a.localeCompare(b));

      if (candidates.length === 0) {
        return null;
      }

      const canonicalName = getCanonicalAgentInstructionsBundleDirName(agent.name, agent.id);
      const selected = candidates.find((candidate) => candidate === canonicalName) ?? candidates[0];
      return join(this.agentsDir, selected);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  private async resolveCompatibleHeartbeatProcedurePath(agent: Agent): Promise<string> {
    const canonicalPath = getDefaultHeartbeatProcedurePath(agent.id, agent.name);
    const canonicalAbs = join(this.rootDir, "..", canonicalPath);
    if (await this.pathExists(canonicalAbs)) {
      return canonicalPath;
    }

    const safeId = getSafeAgentAssetIdSegment(agent.id);
    try {
      const entries = await readdir(this.agentsDir, { withFileTypes: true });
      const compatibleDir = entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .find((name) => name.endsWith(`-${safeId}`));
      if (compatibleDir) {
        const candidatePath = `.fusion/agents/${compatibleDir}/HEARTBEAT.md`;
        if (await this.pathExists(join(this.rootDir, "..", candidatePath))) {
          return candidatePath;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const legacyPath = `.fusion/agents/${getLegacyAgentAssetDirectoryName(agent.id)}/HEARTBEAT.md`;
    const legacyAbs = join(this.rootDir, "..", legacyPath);
    if (await this.pathExists(legacyAbs)) {
      return legacyPath;
    }

    return canonicalPath;
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await access(path, fsConstants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  private validateBundleFilePath(filePath: string): void {
    if (typeof filePath !== "string") {
      throw new Error("Bundle file path must be a string");
    }

    const trimmedPath = filePath.trim();
    if (!trimmedPath) {
      throw new Error("Bundle file path cannot be empty");
    }

    const normalizedPath = trimmedPath.replace(/\\/g, "/");
    if (normalizedPath.startsWith("/")) {
      throw new Error("Bundle file path must be relative (absolute paths are not allowed)");
    }

    const segments = normalizedPath.split("/");
    if (segments.some((segment) => segment === "..")) {
      throw new Error("Bundle file path cannot include '..' path traversal segments");
    }

    if (!normalizedPath.endsWith(".md")) {
      throw new Error("Bundle file path must end with .md");
    }

    const filename = basename(normalizedPath);
    if (!filename) {
      throw new Error("Bundle file name cannot be empty");
    }

    if (filename.length > 500) {
      throw new Error("Bundle file name cannot exceed 500 characters");
    }
  }

  private async readApiKeys(agentId: string): Promise<AgentApiKey[]> {
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26-09:20:
     * Backend-mode: delegate to async Drizzle readApiKeys helper.
     */
        return readApiKeysAsync(this.asyncLayer!.db, agentId, this.workflowProjectId);
}

  private readAgent(_agentId: string): Agent | null {
    // SQLite sync read path. In PG backend mode there is no synchronous DB
    // handle, so this returns null — the async path is wired via getAgent()
    // (which delegates to readAgentAsync). The remaining internal sync caller
    // (getInstructionsDir) uses it only for non-critical path computation;
    // resolveCompatibleBundleDir now uses getAgent() directly.
        return null;
}

  private mapAgentRow(row: AgentRow): Agent {
    const data = this.parseJson<Partial<AgentData>>(row.data, {});
    const metadata = this.parseJson<Record<string, unknown>>(row.metadata, {});
    return this.parseAgent({
      ...data,
      id: row.id,
      name: row.name,
      roles: (data.roles?.length ? data.roles : [row.role]),
      role: row.role,
      state: row.state,
      taskId: row.taskId ?? undefined,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastHeartbeatAt: row.lastHeartbeatAt ?? undefined,
      metadata,
    } as AgentData);
  }

  private parseJson<T>(value: string | null | undefined, fallback: T): T {
    if (!value) {
      return fallback;
    }
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }

  /**
   * Synchronously read an agent from SQLite (for use in synchronous hot paths).
   * Returns null if the agent does not exist, cannot be parsed, or the store is
   * in PG backend mode (no synchronous DB handle — async callers must use
   * {@link getAgent} which delegates to `readAgentAsync`).
   * @param agentId - The agent ID
   */
  getCachedAgent(agentId: string): Agent | null {
    /*
    FNXC:IncompletePgPorts 2026-07-26-20:40:
    PostgreSQL path: return agentMemoryCache populated by getAgent(). Still
    null until the first async getAgent warms the cache (heartbeat timer path
    uses async getAgentConfig as authority).
    */
    /* FNXC:SqliteDualPathCleanup 2026-07-26-14:15: getCachedAgent is memory/PG-only; no SQLite readAgent. */
    return this.agentMemoryCache.get(agentId) ?? null;
  }

  private parseAgent(data: AgentData): Agent {
    return {
      id: data.id,
      name: data.name,
      roles: normalizeAgentRoles(data.roles, data.role),
      role: normalizeAgentRoles(data.roles, data.role)[0],
      state: data.state,
      taskId: data.taskId,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
      lastHeartbeatAt: data.lastHeartbeatAt,
      /*
      FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
      Carried through so `listAgents` preserves the ownership column that `mergeAgentRow` read. Normalized
      through the same narrowing point so a hand-edited jsonb value outside the closed vocabulary cannot
      reach provisioning's decision.
      */
      builtinRole: asBuiltinAgentRole(data.builtinRole),
      metadata: data.metadata ?? {},
      title: data.title,
      icon: data.icon,
      imageUrl: data.imageUrl,
      reportsTo: data.reportsTo,
      runtimeConfig: data.runtimeConfig,
      pauseReason: data.pauseReason,
      permissions: normalizeStoredPermissions(data.permissions),
      permissionPolicy: data.permissionPolicy ? normalizeAgentPermissionPolicy(data.permissionPolicy) : undefined,
      totalInputTokens: data.totalInputTokens,
      totalOutputTokens: data.totalOutputTokens,
      lastError: data.lastError,
      instructionsPath: data.instructionsPath,
      instructionsText: data.instructionsText,
      soul: data.soul,
      memory: data.memory,
      bundleConfig: data.bundleConfig,
      heartbeatProcedurePath: data.heartbeatProcedurePath,
    };
  }

  private async writeAgent(agent: Agent, executor?: QueryHandle): Promise<void> {
    // FNXC:SqliteFinalRemoval 2026-06-25-23:40:
    // Backend mode: delegate to async Drizzle writeAgent helper.
        await writeAgentAsync(executor ?? this.asyncLayer!.db, agent, this.asyncLayer!.projectId);
    return;
}

  /**
   * FN-7723: build the change-detection snapshot for an agent.
   *
   * Deliberately does NOT key equality on `updatedAt` alone: `updatedAt` is a
   * millisecond-resolution ISO string, and two writes issued in quick
   * succession (e.g. `createAgent()` immediately followed by
   * `updateAgentState()` in a test, or two rapid CLI mutations) can land in
   * the SAME millisecond, producing an identical `updatedAt` even though
   * `state` genuinely changed. Comparing `state` explicitly (in addition to
   * `updatedAt`, which still catches non-state metadata churn) closes that
   * race so a stop/start transition is never silently missed.
   */
  private watchSnapshotOf(agent: Agent): { state: AgentState; updatedAt: string } {
    return { state: agent.state, updatedAt: agent.updatedAt };
  }

  // ── Cross-process change detection (FN-7723) ────────────────────────────────────

  /**
   * Whether this store is actively watching for cross-process changes
   * (fs.watch and/or poll fallback registered).
   */
  isWatching(): boolean {
    return this.watchPoll.isWatching();
  }

  /**
   * Start opt-in cross-process change detection.
   *
   * Only the long-lived engine `AgentStore` instance should call this (see
   * packages/engine/src/runtimes/in-process-runtime.ts). The CLI's
   * short-lived `AgentStore` (packages/cli/src/commands/agent.ts) and
   * per-request dashboard stores must NOT call this — they mutate and exit
   * (or are ephemeral) so there is nothing for them to watch.
   *
   * Mirrors TaskStore.watch(): a sentinel `fs.watch` on the rootDir for a
   * fast-path nudge (fail-soft if unavailable), plus an always-on poll
   * fallback gated by `db.getLastModified()` so a no-op tick is one cheap
   * `__meta` read.
   */
  async startWatching(pollIntervalMs = 2000): Promise<void> {
    if (this.watchPoll.isWatching()) return; // already watching

    const agents = await this.listAgents({ includeEphemeral: true });
    this.agentSnapshotCache.clear();
    for (const agent of agents) {
      this.agentSnapshotCache.set(agent.id, this.watchSnapshotOf(agent));
    }
    /*
    FNXC:PostgresCutover 2026-07-10 (fork review): db.getLastModified() is the
    sqlite __meta counter and throws in backend mode — startWatching previously
    logged "SQLite Database is not available in backend mode" at startup and
    fell back to the 60s audit sweep. In backend mode there is no cheap
    cross-process modified counter, so the gate is disabled and every poll tick
    runs the (already bounded) listAgents diff directly.
    */
    this.lastKnownModified = this.backendMode ? 0 : this.db.getLastModified();

    this.watchPoll.start({
      dir: this.rootDir,
      pollIntervalMs,
      onPoll: () => this.checkForChanges(),
      log: agentStoreLog,
      errorContext: { rootDir: this.rootDir },
    });
  }

  /**
   * Diff current agent rows against the last-seen snapshot and re-emit the
   * EXISTING `agent:updated`/`agent:stateChanged` events for any agent whose
   * `state` or `updatedAt` advanced since this instance last observed it.
   * Gated by `db.getLastModified()` so an unchanged DB costs one `__meta`
   * SELECT. Compares `state` explicitly (not just `updatedAt`) so a genuine
   * transition is never masked by an `updatedAt` millisecond collision
   * between two rapid writes (see `watchSnapshotOf()`).
   *
   * Exposed (not private) so tests can drive a poll cycle directly instead
   * of waiting on the real setInterval, per docs/testing.md's "no real
   * polling waits" rule — mirrors TaskStore's own testable checkForChanges().
   */
  async checkForChanges(): Promise<void> {
    if (this.pollingInProgress) return;
    this.pollingInProgress = true;
    try {
      

      const agents = await this.listAgents({ includeEphemeral: true });
      const seenIds = new Set<string>();
      for (const agent of agents) {
        seenIds.add(agent.id);
        const cached = this.agentSnapshotCache.get(agent.id);
        if (!cached) {
          // A brand-new agent row this instance has never seen. createAgent()
          // already emits agent:created in-process; a cross-process create is
          // out of scope for this task (agents are created via the dashboard/
          // CLI in the same flow that would also emit agent:created there).
          // Just seed the cache so future updates to it diff correctly.
          this.agentSnapshotCache.set(agent.id, this.watchSnapshotOf(agent));
          continue;
        }
        const stateChanged = cached.state !== agent.state;
        const updatedAtChanged = cached.updatedAt !== agent.updatedAt;
        if (!stateChanged && !updatedAtChanged) continue;

        const previousState = cached.state;
        this.agentSnapshotCache.set(agent.id, this.watchSnapshotOf(agent));

        if (stateChanged) {
          this.emit("agent:stateChanged", agent.id, previousState, agent.state);
          /*
          FNXC:AgentActivityStream 2026-08-14-19:18:
          FN-9041 keeps cross-process reconciliation on the roster/live state channel rather than
          writing state churn to the durable work-activity outbox. Cache updates and both emitted
          events remain intact so separate-process state observers still receive this transition.
          */
          this.emit("agent:updated", agent, previousState);
        } else {
          this.emit("agent:updated", agent);
        }
      }

      // Prune cache entries for agents deleted by another process. deleteAgent()
      // already emits agent:deleted in-process for the originating instance;
      // cross-process delete detection is not required by this task's scope
      // (delete is a rare, operator-driven action, unlike stop/start), so we
      // just keep the cache from growing unbounded.
      for (const id of this.agentSnapshotCache.keys()) {
        if (!seenIds.has(id)) this.agentSnapshotCache.delete(id);
      }
    } catch (err) {
      agentStoreLog.warn("checkForChanges poll cycle failed", {
        lastKnownModified: this.lastKnownModified,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pollingInProgress = false;
    }
  }

  /**
   * Stop cross-process change detection and clear all handles.
   */
  stopWatching(): void {
    this.watchPoll.stop();
    this.agentSnapshotCache.clear();
  }

  /**
   * Close the underlying SQLite connection and release resources.
   */
  close(): void {
    this.stopWatching();

    if (!this._db) {
      return;
    }

    if (agentStoreDbCache.get(this.rootDir) === this._db) {
      agentStoreDbCache.delete(this.rootDir);
    }

    try {
      this._db.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("database is not open")) {
        throw error;
      }
    } finally {
      this._db = null;
    }
  }

  private async withLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    // Get or create lock for this agent
    let lock = this.locks.get(agentId);
    if (!lock) {
      lock = { promise: Promise.resolve() };
      this.locks.set(agentId, lock);
    }

    // Chain operations
    const operation = lock.promise.then(fn, fn);
    lock.promise = operation;

    return operation as Promise<T>;
  }
}
