/**
 * FNXC:CodeOrganization 2026-07-15-16:00:
 * Dashboard health/engine/update client API peeled from legacy.ts.
 */
import type { TaskIdIntegrityReport } from "@fusion/core";
import { api } from "./client.js";

export function withProjectId(path: string, projectId?: string): string {
  if (!projectId) return path;
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}projectId=${encodeURIComponent(projectId)}`;
}


export interface UpdateCheckResponse {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  /** Process-local successful install that remains actionable until host replacement. */
  pendingInstall?: {
    currentVersion: string;
    latestVersion: string | null;
    updated: boolean;
    outcome?: "installed" | "no-update-available" | "check-failed" | "unsupported-install-method" | "failed";
    message?: string;
    error?: string;
    restartAttempted?: boolean;
    restartScheduled?: boolean;
    priorPid?: number;
  };
  lastChecked?: number;
  disabled?: boolean;
  /** Deployment owns update release management, so install surfaces are suppressed. */
  externallyManaged?: boolean;
  message?: string;
  error?: string;
}


export interface DashboardHealthResponse {
  status: string;
  version: string;
  uptime: number;
  /*
  FNXC:MigrationHoldingPage 2026-07-17-12:35:
  While the CLI's boot-window holding server owns the dashboard port (real
  server not yet listening), /api/health answers with status "migrating" (or
  "starting") and this progress snapshot — and OMITS engine/database/
  taskIdIntegrity. Consumers of those fields must optional-chain (the
  DashboardBanners gates already do) so boot-window polls don't fire the
  engine/db-corruption banners. After real listen, durable incomplete migration
  status is attached so the cutover banner remains visible while degraded.
  */
  holding?: boolean;
  migration?: {
    active: boolean;
    phase?: string;
    label?: string;
    table?: string;
    tableIndex?: number;
    tableCount?: number;
    processedRows?: number;
    sourceRows?: number;
    durableStatus?: "running" | "failed";
    lastError?: string | null;
    migrationKey?: string;
    updatedAt?: string;
  };
  engine?: {
    available: boolean;
  };
  database: {
    healthy: boolean;
    /*
    FNXC:TaskIdIntegrityCanary 2026-09-26-01:53 (RUFU-301):
    Pair invariant: `corruptionDetected` is never published true-clean next to a
    MEASURED blocking error — a non-empty `corruptionErrors` or `healthy: false`
    always travels with `true`.

    FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
    The second half of RUFU-301's rule is corrected here: a probe that could not
    finish no longer fails closed to `true`. Three outcomes, three states —
    corruption (`true`, loud), clean (`false` with no `probeMiss`), and NOT-MEASURED
    (`false` plus `probeMiss`). `corruptionDetected` stays a boolean because every
    consumer truthiness-checks it; the third state is its own field, and it is what
    tells `if (corruptionDetected)` readers that the false they just saw is an
    unmeasured canary rather than a verified-clean one. Never treat `false` alone as
    "checked and fine": read `probeMiss` and `taskIdIntegrity.status` too.
    */
    corruptionDetected: boolean;
    corruptionErrors: string[];
    /**
     * The probe stage that produced no verdict, with the numbers that show it
     * (`elapsedMs` against `budgetMs`, within `probeBudgetMs`). Optional so a
     * consumer must optional-chain, like every other non-boot-window field; the
     * server publishes it on every measured payload, `null` when nothing missed.
     */
    probeMiss?: {
      stage: "connectivity" | "server-health" | "task-id-integrity";
      reason: "stage-budget" | "probe-aborted";
      elapsedMs: number;
      budgetMs: number;
      probeBudgetMs?: number;
    } | null;
    lastCheckedAt: string | null;
    /*
    FNXC:PostgresHealth 2026-10-15-13:28 (RUFU-302):
    This shape previously carried `isRunning: boolean`, which was not a health
    measurement — it mirrored a store-internal "a probe is in flight" transient that
    every published producer hardcoded to `false`. It was read as DB-liveness proof
    (RUFU-301) and proved nothing, so it is removed rather than replaced. Liveness is
    already `healthy` (a real `SELECT 1` round-trip); no replacement field is added.
    */
  };
  /*
  FNXC:PostgresHealth 2026-07-14-23:45:
  Health cannot label an unavailable PostgreSQL integrity detector as "ok". Preserve the existing report fields while exposing a distinct error state and diagnostic for the dashboard response contract.
  */
  taskIdIntegrity:
    | (TaskIdIntegrityReport & { recommendedAction: string | null })
    | {
        status: "error";
        checkedAt: string;
        anomalies: [];
        error: string;
        /** Evidence class for why the measurement stopped (drives server-owned action text). */
        failure?: "unconfigured" | "unreachable" | "incomplete";
        recommendedAction: string | null;
      };
}

export function fetchDashboardHealth(): Promise<DashboardHealthResponse> {
  return api<DashboardHealthResponse>("/health");
}

export function refreshDashboardHealth(): Promise<DashboardHealthResponse> {
  return api<DashboardHealthResponse>("/health/refresh", { method: "POST" });
}

/*
 * FNXC:EngineStatusTruth 2026-11-07-13:55 (RUFU-496):
 * Mirrors the server payload field-for-field. `connected` is now true when this process holds the
 * engine handle OR the project's lanes are proven running from already-open stores, so a project
 * driven by another process no longer renders as an outage. `runningAgentCount` is ABSENT (not 0)
 * when no store is open for the project, which is how "unknown" stays distinct from "idle".
 * Every field beyond the original four is additive.
 */
export interface EngineStatusResponse {
  connected: boolean;
  starting: boolean;
  canStart: boolean;
  reason?:
    | "dashboard-only"
    | "no-project"
    | "not-started"
    | "starting"
    | "start-failed"
    | "externally-owned"
    | "live-without-handle"
    | "paused"
    | "unreachable"
    | string;
  projectId?: string;
  /** This process holds the engine handle for the project. */
  engineHandle?: boolean;
  /** Another fusion process on this machine owns this project's engine. */
  externallyOwned?: boolean;
  /** Absent when no store is open for the project; never a fabricated 0. */
  runningAgentCount?: number;
  startingSince?: string;
  startingAgeMs?: number;
  startingStage?: string;
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-17:55 (RUFU-1309):
  In-flight phase attribution and the closed-cause failure classification. The wire mirror keeps
  the cause as a plain string (this mirror never imports the engine's union type); absence stays
  absence - a field is present only where the engine actually observed it.
  */
  startingPhase?: string;
  startingPhaseAgeMs?: number;
  lastStartFailure?: {
    at: string;
    stage: string;
    message: string;
    timedOut: boolean;
    cause?: string;
    lockKey?: string;
    phase?: string;
    phaseAgeMs?: number;
  };
  /** Consecutive failed starts and the next reconciliation eligibility, when known. */
  failureCount?: number;
  nextAttemptAt?: string;
  /** A degraded live-capacity read, including the leg that did not settle. */
  capacityProbe?: {
    at: string;
    failures: number;
    message: string;
    fellBackTo: "registry-snapshot";
    boundary?: "shared-store-settings" | "store-boot" | "settings-read" | "store-shutdown";
    timedOut?: boolean;
  };
  /** A deliberately paused project whose lanes are down can be resumed (distinct from starting). */
  canResume?: boolean;
}

/*
 * FNXC:EngineStatusBanner 2026-06-22-00:00:
 * Engine status is project-scoped because a multi-project dashboard can have one running engine while the current project is paused, failed, or not yet started. Thread `projectId` through the existing query helper so the server resolves the same project context as task and settings routes.
 */
export function fetchEngineStatus(projectId?: string): Promise<EngineStatusResponse> {
  return api<EngineStatusResponse>(withProjectId("/engine/status", projectId));
}

/*
 * FNXC:BuildIdentity 2026-12-10-20:15:
 * Mirrors the server payload field-for-field. `server.buildVersion` is the stamp of the artifact tree
 * the SERVING process loaded at startup (a redeploy that rebuilt dist/ under a running process does
 * not change it — that drift is the point of the chip). `engine.mode` is evidence-shaped:
 * "embedded" means this process holds the engine, "external" means another process on this machine
 * proved live via its singleton, and `buildVersion: null` there means the engine never published a
 * stamp (an older build) — "unknown", never a fabricated match.
 */
export interface BuildInfoResponse {
  server: {
    buildVersion: string | null;
    pid: number;
    startedAt: string;
  };
  engine: {
    mode: "embedded" | "external" | "none";
    buildVersion: string | null;
    pid: number | null;
    startedAt: string | null;
    projectId: string | null;
    checkedAt: string;
  };
}

export function fetchBuildInfo(projectId?: string): Promise<BuildInfoResponse> {
  return api<BuildInfoResponse>(withProjectId("/build-info", projectId));
}

export function startEngine(projectId?: string): Promise<EngineStatusResponse> {
  return api<EngineStatusResponse>(withProjectId("/engine/start", projectId), { method: "POST" });
}

/*
 * FNXC:UpdateChannels 2026-07-21-20:33:
 * Settings footer "Check for updates" used to call GET /updates/check, which
 * always resolved npm dist-tag `latest` and ignored GlobalSettings.updateChannel.
 * Force-refresh through the channel-aware /update-check/refresh route so beta
 * users discover X.Y.Z-beta.N targets (and so a deliberate click always
 * re-queries the registry instead of serving a stale TTL cache).
 */
export function checkForUpdates(): Promise<UpdateCheckResponse> {
  return api<UpdateCheckResponse>("/update-check/refresh", { method: "POST" });
}


