/**
 * RUFU-938 / RUFU-1185 — engine presence for a dashboard process that owns no engine manager.
 *
 * `/api/health` and `/api/engine/status` used to answer "no engine" from one fact: this process has
 * no `ProjectEngineManager`. In the split deployment the operator measures (a UI-only host beside a
 * real engine host, one shared database) that answer is false, and it is not merely inaccurate — the
 * two panels it drives tell the operator to stop this server and run `pnpm local` / `fn dashboard`,
 * which would take down the engine that is currently serving the board.
 *
 * This module is the manager-free half of the liveness question. It reads only what other processes
 * published, from evidence BOTH processes can actually reach and agree on. Since RUFU-1185 there are
 * three arms, and a candidate is proven live when any of them proves it:
 *
 *   1. `socket` — a connect-only probe of the engine singleton's loopback address, computed the way
 *      the engine computes it (see `packages/engine/src/project/engine-singleton-lock.ts`);
 *   2. `published-address` — a connect-only probe of the address the engine ACTUALLY bound, as
 *      published in its heartbeat record. This is the arm that repairs the tmpdir-namespace
 *      divergence (M1): `os.tmpdir()` is env-derived, so a board and an engine can resolve or see
 *      DIFFERENT addresses for the same project, and a socket-only reader answers false forever;
 *   3. `heartbeat` — a fresh `<workingDir>/.fusion/engine-heartbeat.json` in a project directory both
 *      processes provably agree on (the same directory `.fusion/engine.lock` lives in), judged
 *      against `ENGINE_HEARTBEAT_STALE_MS` so the flag falls on its own when the engine dies.
 *
 * The rule that makes it safe to call from a 10-second status poll and a 20-second health refresh is
 * that every function here is read-only and fail-closed:
 *
 *   - it never acquires the singleton, never binds, never unlinks a stale socket, never writes the
 *     heartbeat, and never builds an engine, so the probe can never start the thing it is asking
 *     about;
 *   - a probe that throws, rejects, or names no project resolves `false`. "Cannot see an engine" and
 *     "engine is down" are the same answer to a fail-closed reader, and that is the direction this
 *     file must err in — claiming a live engine without evidence would suppress the one banner that
 *     tells an operator with a genuinely engine-less host what to do.
 *
 * What it cannot see is an engine on ANOTHER machine: no filesystem evidence is jointly reachable
 * there, and the honest answer is `no-evidence` (answered by the engine's own health endpoint, not
 * by this field). That is why `buildEngineStatusPayload` pairs this signal with the running-agent
 * count from already-open stores, which is shared-database evidence and covers a remote engine that
 * is actively working.
 */

import {
  probeEngineSingletonPresence,
  probeEngineSocketAddress,
  readEngineHeartbeatFile,
  type EngineHeartbeatRecord,
} from "@fusion/engine";

/** Ask whether one project's engine singleton is held by a live process. Injectable for tests. */
export type EnginePresenceProbe = (projectId: string) => Promise<boolean>;

/** The production probe: a connect-only read of the engine singleton's loopback address. */
export const singletonLockPresenceProbe: EnginePresenceProbe = (projectId) =>
  probeEngineSingletonPresence(projectId);

/**
 * Age past which a heartbeat proves nothing. Bounded by the existing stale semantics of the lock
 * module (`STALE_MS = 30_000` there, heartbeat refresh `UPDATE_MS = 10_000`): a live engine rewrites
 * its heartbeat every 10 s, so a record older than 30 s means the writer stopped — the engine died,
 * was killed, or lost its filesystem — and the flag must fall within one health refresh plus this
 * bound. It must stay above the refresh interval (a healthy engine would flap) and well below the
 * health stale ceiling (90 s), so the answer tracks the engine within a single refresh window.
 */
export const ENGINE_HEARTBEAT_STALE_MS = 30_000;

/**
 * A project identity a manager-free host may ask about, plus the project working directory the
 * engine publishes its heartbeat under when the host already knows it. The working directory is
 * sourced only from facts the process already holds (`TaskStore.getRootDir()` on the launch store
 * and on registered stores) — never from a database read, which the health evaluation forbids.
 */
export interface PresenceCandidate {
  projectId: string;
  /** Project working dir; absent when no already-open store names it. */
  workingDir?: string;
}

/** The closed reason vocabulary the health payload publishes beside `available`. */
export type EnginePresenceEvidenceReason =
  | "socket"
  | "published-address"
  | "heartbeat"
  | "no-evidence"
  | "no-candidates";

/** The manager-free availability answer together with the evidence arm that proved it. */
export interface EnginePresenceEvidence {
  available: boolean;
  reason: EnginePresenceEvidenceReason;
}

/** Injectable evidence seams for the heartbeat/address arms; defaults are the production readers. */
export interface EnginePresenceEvidenceDeps {
  /** Socket arm: connect-probe of the computed loopback address. Defaults to the singleton probe. */
  probe?: EnginePresenceProbe;
  /** Heartbeat arm: read the published record from a project working directory. */
  readHeartbeat?: (workingDir: string) => EngineHeartbeatRecord | null;
  /** Published-address arm: connect-probe the address a heartbeat record names. */
  probeAddress?: (address: string) => Promise<boolean>;
  /** Clock for the freshness judgment; defaults to `Date.now`. */
  now?: () => number;
  /** Freshness bound; defaults to {@link ENGINE_HEARTBEAT_STALE_MS}. */
  heartbeatStaleMs?: number;
}

/** The arm that proved ONE candidate live, or null when nothing proved it. */
async function evaluatePresenceCandidate(
  candidate: PresenceCandidate,
  deps: EnginePresenceEvidenceDeps,
): Promise<"socket" | "published-address" | "heartbeat" | null> {
  const probe = deps.probe ?? singletonLockPresenceProbe;
  // Arm 1: the computed singleton address (pre-RUFU-1185 evidence, kept).
  try {
    if ((await probe(candidate.projectId)) === true) return "socket";
  } catch {
    // A throwing probe proves nothing; fall through to the published evidence.
  }

  // Arms 2 and 3 need the jointly reachable directory.
  const workingDir = candidate.workingDir?.trim();
  if (!workingDir) return null;
  const readHeartbeat = deps.readHeartbeat ?? readEngineHeartbeatFile;
  let record: EngineHeartbeatRecord | null;
  try {
    record = readHeartbeat(workingDir);
  } catch {
    return null;
  }
  if (!record) return null;

  // A record without a usable instant proves nothing (the reader's mtime fallback normally prevents
  // this shape; the fail-closed direction survives it anyway).
  const atMs = Date.parse(record.at);
  if (!Number.isFinite(atMs)) return null;
  const staleMs = deps.heartbeatStaleMs ?? ENGINE_HEARTBEAT_STALE_MS;
  const now = deps.now ?? Date.now;
  if (now() - atMs > staleMs) return null;

  // Arm 2: the address the owner ACTUALLY bound is the stronger proof when it accepts a connection —
  // it disproves the M1 divergence directly. Arm 3: a fresh record with no connectable address still
  // proves a live holder (the socket may be unreachable from this process's namespace).
  const probeAddress = deps.probeAddress ?? probeEngineSocketAddress;
  if (record.socketPath) {
    try {
      if ((await probeAddress(record.socketPath)) === true) return "published-address";
    } catch {
      // A hostile address probe falls through to the freshness judgment, never to a live claim.
    }
  }
  return "heartbeat";
}

/**
 * Whether THIS project's engine is held by a live process on this machine.
 *
 * A missing id, a throwing probe, and a rejected probe all resolve `false` — the reader is
 * fail-closed by contract, so a liveness answer never becomes a request failure.
 */
export async function isEngineSingletonLive(
  projectId: string | undefined,
  probe: EnginePresenceProbe = singletonLockPresenceProbe,
): Promise<boolean> {
  if (!projectId) return false;
  try {
    return (await probe(projectId)) === true;
  } catch {
    return false;
  }
}

/**
 * Whether ANY of the candidate projects has a live engine on this machine, judged across all three
 * evidence arms.
 *
 * Backs the machine-scoped `engine.available` health field, which names no project. Candidates run
 * concurrently and each result is judged on its own (`allSettled`), so one unreadable address cannot
 * erase another project's positive proof, and a host with no candidates answers `false` without
 * touching the network or the filesystem at all.
 */
export async function anyEngineSingletonLive(
  candidateProjectIds: readonly (string | PresenceCandidate)[],
  deps: EnginePresenceEvidenceDeps = {},
): Promise<boolean> {
  const evidence = await resolveEnginePresenceEvidence(candidateProjectIds, deps);
  return evidence.available;
}

/**
 * The richer machine-scoped answer: `available` plus the CLOSED reason vocabulary naming which arm
 * proved it. "no-candidates" (nothing to ask) is deliberately distinct from "no-evidence" (asked,
 * got nothing), because the health payload's reason enum must tell an operator whether the board
 * knows any projects at all.
 */
export async function resolveEnginePresenceEvidence(
  candidates: readonly (string | PresenceCandidate)[],
  deps: EnginePresenceEvidenceDeps = {},
): Promise<EnginePresenceEvidence> {
  const list = dedupePresenceCandidates(candidates);
  if (list.length === 0) return { available: false, reason: "no-candidates" };
  const results = await Promise.allSettled(
    list.map((candidate) => evaluatePresenceCandidate(candidate, deps)),
  );
  for (const result of results) {
    if (result.status === "fulfilled" && result.value !== null) {
      return { available: true, reason: result.value };
    }
  }
  return { available: false, reason: "no-evidence" };
}

/**
 * The project identities a manager-free host may ask about, from facts it already holds.
 *
 * Deliberately narrow: registered (already-open) project stores plus the central default project id.
 * An unregistered project is never opened to answer a liveness question — that is the same discipline
 * `resolveRunningAgentCountFromOpenStores` states for the count, and here it also keeps a health
 * refresh from turning into project initialization. A resolver that throws contributes nothing rather
 * than failing the caller.
 */
export function dedupePresenceCandidates(
  candidates: readonly (PresenceCandidate | string | undefined | null)[],
): PresenceCandidate[] {
  const byId = new Map<string, PresenceCandidate>();
  for (const candidate of candidates) {
    let projectId: unknown;
    let workingDir: unknown;
    if (typeof candidate === "string") {
      projectId = candidate;
    } else if (candidate !== null && typeof candidate === "object") {
      projectId = candidate.projectId;
      workingDir = candidate.workingDir;
    } else {
      continue;
    }
    if (typeof projectId !== "string") continue;
    const trimmed = projectId.trim();
    if (trimmed.length === 0) continue;
    const existing = byId.get(trimmed);
    if (!existing) {
      byId.set(trimmed, {
        projectId: trimmed,
        ...(typeof workingDir === "string" && workingDir.trim().length > 0
          ? { workingDir: workingDir.trim() }
          : {}),
      });
      continue;
    }
    if (!existing.workingDir && typeof workingDir === "string" && workingDir.trim().length > 0) {
      existing.workingDir = workingDir.trim();
    }
  }
  return [...byId.values()];
}

/** Build the candidate reader over the host's already-known project identities. */
export function createPresenceCandidateReader(deps: {
  /** Registered (already-open) project stores; entries may carry the store's working dir. */
  listRegisteredCandidates?: () => readonly (PresenceCandidate | string)[];
  /** The central default project id; the launch store's working dir rides on it when known. */
  resolveDefaultProjectId?: () => Promise<string | null | undefined>;
  /** The launch store's working directory, attached to the default-project candidate. */
  resolveLaunchWorkingDir?: () => string | undefined;
}): () => Promise<PresenceCandidate[]> {
  return async (): Promise<PresenceCandidate[]> => {
    const candidates: Array<PresenceCandidate | string | undefined | null> = [];
    try {
      candidates.push(...(deps.listRegisteredCandidates?.() ?? []));
    } catch {
      // A registry read that fails only narrows the candidate set; it is never a liveness claim.
    }
    try {
      const defaultProjectId = await deps.resolveDefaultProjectId?.();
      if (typeof defaultProjectId === "string" && defaultProjectId.trim().length > 0) {
        const launchWorkingDir = deps.resolveLaunchWorkingDir?.();
        candidates.push(
          typeof launchWorkingDir === "string" && launchWorkingDir.trim().length > 0
            ? { projectId: defaultProjectId, workingDir: launchWorkingDir }
            : defaultProjectId,
        );
      }
    } catch {
      // Same: an unreadable default contributes no candidate.
    }
    return dedupePresenceCandidates(candidates);
  };
}