/**
 * FNXC:CodeOrganization 2026-07-16-20:00:
 * Memory client API peeled from legacy.ts.
 */
import type { StashScopeDiscovery } from "@fusion/core";
import { api } from "../client/client.js";
import { withProjectId } from "../client/health.js";

export function fetchMemory(projectId?: string): Promise<{ content: string }> {
  return api<{ content: string }>(withProjectId("/memory", projectId));
}

export function saveMemory(content: string, projectId?: string): Promise<{ success: boolean }> {
  return api<{ success: boolean }>(withProjectId("/memory", projectId), {
    method: "PUT",
    body: JSON.stringify({ content }),
  });
}

export interface MemoryFileInfo {
  path: string;
  label: string;
  layer: "long-term" | "daily" | "dreams";
  size: number;
  updatedAt: string;
}

export function fetchMemoryFiles(projectId?: string): Promise<{ files: MemoryFileInfo[] }> {
  return api<{ files: MemoryFileInfo[] }>(withProjectId("/memory/files", projectId));
}

export function fetchMemoryFile(path: string, projectId?: string): Promise<{ path: string; content: string }> {
  const query = `path=${encodeURIComponent(path)}`;
  return api<{ path: string; content: string }>(withProjectId(`/memory/file?${query}`, projectId));
}

/*
FNXC:MemorySurfaceTruth 2026-11-18-02:05:
Mirrors the `describeMemoryFileWrite` fields the file-save route now returns. The Memory screen's
Save button posts to `/memory/file` with a path, and that path-scoped write stays in the local
workspace even when the screen reads Stash — so the response has to carry where the bytes landed or
the edit silently disappears on the next load.
*/
export interface MemoryFileWriteTruth {
  /** Always `file`: the per-file editor writes the local memory workspace. */
  storedIn: "file";
  /** Backend the memory screen reads from. */
  configuredBackend: string;
  /** True when the save did not reach the backend the screen reads. */
  diverges: boolean;
  notice: string | null;
}

export function saveMemoryFile(
  path: string,
  content: string,
  projectId?: string,
): Promise<{ success: boolean } & MemoryFileWriteTruth> {
  return api<{ success: boolean } & MemoryFileWriteTruth>(withProjectId("/memory/file", projectId), {
    method: "PUT",
    body: JSON.stringify({ path, content }),
  });
}

/**
 * Compact memory content using AI to distill it down to the most important insights.
 * Reads one memory file, compacts it via AI, and writes the result back.
 *
 * FNXC:CodeOrganization 2026-07-17-00:00:
 * Call contract is explicit: first arg is always an optional memory path, second is
 * optional projectId. Do not overload a single string as path-or-projectId — that
 * dropped project scoping for values that did not look like paths (e.g. bare project ids).
 *
 * @param path - Optional memory file path to compact (omit to compact default)
 * @param projectId - Optional project ID for multi-project support
 * @returns Promise resolving to the compacted memory content
 */
export function compactMemory(
  path?: string,
  projectId?: string,
): Promise<{ path?: string; content: string } & Partial<MemoryFileWriteTruth>> {
  return api<{ path?: string; content: string } & Partial<MemoryFileWriteTruth>>(withProjectId("/memory/compact", projectId), {
    method: "POST",
    body: JSON.stringify(path ? { path } : {}),
  });
}

/**
 * Trigger manual memory dream processing.
 * Synthesizes daily notes into dreams and promotes durable lessons to long-term memory.
 *
 * @param projectId - Optional project ID for multi-project support
 * @returns Promise resolving to dream processing result
 */
export function triggerMemoryDreams(projectId?: string): Promise<{
  success: boolean;
  summary?: string;
  dreamsWritten?: boolean;
  longTermUpdatesWritten?: boolean;
  error?: string;
}> {
  return api(withProjectId("/memory/dream", projectId), {
    method: "POST",
  });
}

/** Memory audit report type (mirrors @fusion/core MemoryAuditReport) */
export interface MemoryAuditReport {
  generatedAt: string;
  workingMemory: {
    exists: boolean;
    size: number;
    sectionCount: number;
    lastModified?: string;
  };
  insightsMemory: {
    exists: boolean;
    size: number;
    insightCount: number;
    categories: Record<string, number>;
    lastUpdated?: string;
  };
  extraction: {
    runAt: string;
    success: boolean;
    insightCount: number;
    duplicateCount: number;
    skippedCount: number;
    summary: string;
    error?: string;
  };
  pruning: {
    applied: boolean;
    reason: string;
    sizeDelta: number;
    originalSize: number;
    newSize: number;
  };
  checks: Array<{
    id: string;
    name: string;
    passed: boolean;
    details: string;
  }>;
  health: "healthy" | "warning" | "issues";
}

/**
 * Fetch memory insights content.
 * Returns { content: string | null, exists: boolean }.
 * content is null when no insights file exists yet.
 */
export function fetchMemoryInsights(projectId?: string): Promise<{ content: string | null; exists: boolean }> {
  return api<{ content: string | null; exists: boolean }>(withProjectId("/memory/insights", projectId));
}

/**
 * Save memory insights content.
 * The insights file stores parsed long-term memory grouped by category.
 */
export function saveMemoryInsights(content: string, projectId?: string): Promise<{ success: boolean }> {
  return api<{ success: boolean }>(withProjectId("/memory/insights", projectId), {
    method: "PUT",
    body: JSON.stringify({ content }),
  });
}

/**
 * Trigger AI-powered insight extraction from working memory.
 * Reads working memory, generates insights via AI, merges/prunes existing insights,
 * and generates an audit report.
 *
 * Returns: { success: boolean, summary: string, insightCount: number, pruned: boolean }
 */
export function triggerInsightExtraction(projectId?: string): Promise<{ success: boolean; summary: string; insightCount: number; pruned: boolean }> {
  return api<{ success: boolean; summary: string; insightCount: number; pruned: boolean }>(withProjectId("/memory/extract", projectId), {
    method: "POST",
  });
}

/**
 * Fetch memory audit report.
 * The audit checks working memory and insights memory state, extraction history,
 * and generates health recommendations.
 */
export function fetchMemoryAudit(projectId?: string): Promise<MemoryAuditReport> {
  return api<MemoryAuditReport>(withProjectId("/memory/audit", projectId));
}

/**
 * Fetch quick memory stats (lightweight, no AI).
 * Useful for dashboard displays showing memory size and insight counts.
 *
 * Returns: { workingMemorySize: number, insightsSize: number, insightsExists: boolean }
 */
export function fetchMemoryStats(projectId?: string): Promise<{ workingMemorySize: number; insightsSize: number; insightsExists: boolean }> {
  return api<{ workingMemorySize: number; insightsSize: number; insightsExists: boolean }>(withProjectId("/memory/stats", projectId));
}

/**
 * Memory backend capabilities returned by the backend status API.
 */
export interface MemoryBackendCapabilities {
  readable: boolean;
  writable: boolean;
  supportsAtomicWrite: boolean;
  hasConflictResolution: boolean;
  persistent: boolean;
}

/**
 * Memory backend status response from GET /api/memory/backend
 */
export interface MemoryBackendStatus {
  /** The effective backend type after runtime resolution */
  currentBackend: string;
  /** Capabilities of the effective backend */
  capabilities: MemoryBackendCapabilities;
  /** List of registered backend types available */
  availableBackends: string[];
  /** Whether the qmd CLI is available on PATH */
  qmdAvailable?: boolean;
  /** Suggested install command when qmd is unavailable */
  qmdInstallCommand?: string;
  /**
   * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
   * What the last Stash read for THIS project cost in dropped rows, or null when this process has
   * read nothing for it. `outcome: "dropped-foreign"` is the operator-relevant class: the server
   * answered, and the answer belonged to another Fusion project on the same Stash account. Counts
   * and one fixed class only - never a URL, a row identifier, or any recalled text. Mirrors
   * `StashReadScope` in `@fusion/core` (the browser bundle keeps its own structural copy, the way
   * `MemorySearchResult` does here).
   */
  stashReadScope?: StashReadScope | null;
  /*
  FNXC:MemoryIndexTruth 2026-11-24-10:25 (RUFU-927):
  The qmd project-lane binding verdict — the operator answer to "is this index actually pointing at my
  workspace?", which no surface carried before. `qmdAvailable: true` was being read as a healthy lane while
  the collection indexed a directory the workspace used to occupy, because a moved workspace keeps a
  collection NAME derived from its old absolute path. One closed verdict plus both paths; the browser bundle
  keeps its own structural copy the way `MemorySearchResult` and `StashReadScope` do here.
  */
  qmdIndex?: {
    verdict: "bound" | "drifted" | "absent" | "unknown";
    collectionName: string;
    memoryDir: string;
    reportedPath: string | null;
    failureCode?: string;
    sentence: string;
    checkedAt: string;
    fromCache: boolean;
  } | null;
}

export interface MemorySearchResult {
  path: string;
  lineStart: number;
  lineEnd: number;
  snippet: string;
  score: number;
  backend: string;
}

/**
 * How many rows a Stash read dropped for this project (`0` when there is nothing to report).
 *
 * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): one predicate shared by both memory surfaces so
 * the Settings section and the Memory view cannot disagree about when the sentence appears; the
 * wording itself is shared by the `memory.stashScopeDropped` key they both call.
 */
export function stashScopeDroppedCount(scope?: StashReadScope | null): number {
  if (!scope) return 0;
  return scope.droppedForeignCount + scope.droppedUnidentifiedCount;
}

/**
 * One Stash read's project-scope accounting (mirrors `StashReadScope` in `@fusion/core`).
 *
 * FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): the closed three-value class plus counts. A
 * Stash read is scoped by OWNER on the server, so per-project isolation is verified client-side and
 * counted here; `matchedCount` is `ownCount` plus both drop counts.
 */
export interface StashReadScope {
  outcome: "all-own" | "dropped-foreign" | "dropped-unidentified";
  matchedCount: number;
  ownCount: number;
  droppedForeignCount: number;
  droppedUnidentifiedCount: number;
  limit: number;
  at: number;
}

/*
FNXC:MemoryTestInstrument 2026-12-14-22:21 (RUFU-1349):
Client mirrors of the two instrument records the memory test response now carries, mirroring the same
local-declaration pattern `StashReadScope` above uses. Counts, booleans and enum strings only — this
payload is reachable without any credential, so no recalled text ever rides it.
*/

/** Why the semantic lane did or did not run for the probed query. Closed set, verbatim from core. */
export type StashVectorLaneReason =
  | "attempted"
  | "flag-off"
  | "empty-query"
  | "single-token"
  | "capability-cached";

/** The semantic lane's recorded verdict for the (server, project) pair the probe exercised. */
export interface StashVectorLaneState {
  enabled: boolean;
  attempted: boolean;
  reason: StashVectorLaneReason;
  lane: "scoped" | "personal";
  rowCount: number;
  matchedCount: number;
  ownCount: number;
  droppedForeignCount: number;
  droppedUnidentifiedCount: number;
  limit: number;
  at: number;
}

/** Pre-merge sizes of the two memory lanes the probe's search merged. */
export interface MemorySearchLaneCounts {
  remoteCount: number;
  fileCount: number;
  mergedCount: number;
  limit: number;
}

export interface MemoryRetrievalTestResult {
  query: string;
  /** Which backend this probe actually asked — the configured one, not always qmd. */
  testedBackend: string;
  qmdAvailable: boolean;
  /** True only when qmd is configured but not installed, so files were read instead. */
  usedFallback: boolean;
  /** Set when the probe could not test what is configured. */
  notice?: string | null;
  /** Last Stash read outcome recorded by real recall paths. */
  stashReadOutcome?: string | null;
  /*
  FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
  The scope half of the same answer. `stashScopeConfigured` is the workspace id the operator set (null when
  isolation is still client-side), `stashScopeIsolation` names which mechanism actually isolated the last
  read, and `stashScopeRefusal` is set only when the configured scope was itself refused (`forbidden` = the
  key is not a member, `format` = the value is not a UUID). The panel needs all three because a refusal that
  renders as "no results" is the silent fallback STAS-494 forbids.
  */
  stashScopeConfigured?: string | null;
  stashScopeIsolation?: string | null;
  stashScopeRefusal?: string | null;
  /** Last scoped-read drop counts for this project (see `MemoryBackendStatus.stashReadScope`). */
  stashReadScope?: StashReadScope | null;
  /*
  FNXC:MemoryTestInstrument 2026-12-14-22:21 (RUFU-1349):
  The three instrument fields. ALL OPTIONAL on purpose: hand-built fixtures (MemorySection tests,
  settings-mobile, SettingsModal mocks) construct this object by hand, and a required field would turn
  every one of them red at typecheck without adding one bit of truth.
  */
  /** The `stashVectorSearch` flag exactly as the backend resolved it. */
  stashVectorSearch?: boolean;
  /** The semantic lane's verdict for THIS probe, or null when it did not run / is not observable. */
  semanticLane?: StashVectorLaneState | null;
  /** Pre-merge sizes of the two memory lanes, or null when the two-lane path did not run. */
  lanes?: MemorySearchLaneCounts | null;
  qmdInstallCommand: string;
  results: MemorySearchResult[];
}

export interface QmdInstallResult {
  success: boolean;
  qmdAvailable: boolean;
  qmdInstallCommand: string;
}

/**
 * Fetch the current memory backend status and capabilities.
 * Use this to determine which backend is active and what operations it supports.
 */
export function fetchMemoryBackendStatus(projectId?: string): Promise<MemoryBackendStatus> {
  return api<MemoryBackendStatus>(withProjectId("/memory/backend", projectId));
}

export function installQmd(projectId?: string): Promise<QmdInstallResult> {
  return api<QmdInstallResult>(withProjectId("/memory/install-qmd", projectId), {
    method: "POST",
  });
}

export function testMemoryRetrieval(query: string, projectId?: string): Promise<MemoryRetrievalTestResult> {
  return api<MemoryRetrievalTestResult>(withProjectId("/memory/test", projectId), {
    method: "POST",
    body: JSON.stringify({ query }),
  });
}

/*
FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
The client half of the scope lookup the operator asked for ("keby si to furion vedelo samo vytiahnut zo
stash, ma url ma api key"). The shape of this function IS the safety property: the body can only ever carry
`label`, never `apply` and never `op`. `apply: true` is what makes the route write `stashScopeUserId`, and
the operator chose the flow where the button only fills the form field and Save persists it — so a later
edit that "just passes apply through" would move the settings write out of the revision-tracked Save path.
`StashScopeDiscover.test.tsx` asserts the serialized body carries neither key.
*/
export interface StashScopeDiscoverResponse extends StashScopeDiscovery {
  /** True only when the route wrote settings — unreachable while this client sends no `apply`. */
  appliedToSettings: boolean;
  /** The scope already configured on the project, so the UI can say "unchanged" instead of refilling. */
  currentConfigured: string | null;
  /** Set on a discovery answer: the found scope equals the configured one. */
  matchesCurrent?: boolean;
}

export function discoverStashScope(
  options: { label?: string; projectId?: string } = {},
): Promise<StashScopeDiscoverResponse> {
  const body: { label?: string } = {};
  const label = options.label?.trim();
  if (label) body.label = label;
  return api<StashScopeDiscoverResponse>(withProjectId("/memory/stash/scope", options.projectId), {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Fetch global (user-level) settings from ~/.fusion/settings.json */
