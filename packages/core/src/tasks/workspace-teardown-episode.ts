/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:05 (RUFU-537):
Both halves of one decision in one module — the stall register and the announcement record a workspace
worktree reclaim pass writes for one card — so the writer and the reader of each cannot drift apart. This is
the shape RUFU-273 established for `planAdmissionStall`, RUFU-393 for `wipAdmissionStall`, RUFU-1050 for
`unclaimedGraphWork` and RUFU-877 for `stallParkEpisode`: an episode that decides anything must be a store
record with its arithmetic in core, because core also owns the operator door (`buildManualRetryResetPatch`)
and core cannot import the engine.

WHAT THIS BOUNDS. The reclaim sweep (`reconcileOrphanedWorkspaceWorktrees`, FN-9056) tears down the worktrees
of cards whose every live continuation is terminal, and it had a bound: `orphanWorktreeRemovalFailures`, a
`Map` keyed `task::repo::path` on the `SelfHealingManager` instance. RUFU-476 documented it honestly —
"reclaimed entries are never re-examined" — and the guarantee held only within a process. The pass is
registered on the single `maintenanceIntervalMs` slot (default 15 min) AND run at startup recovery, so
every engine restart zeroed the Map and re-ran every card from attempt 1.

The failure that made that measurable: a project's `central.projects.path` was migrated to a new absolute
root, so the persisted `workspaceWorktrees[*].worktreePath` of its terminal cards pointed into a directory
that no longer exists. `hasWorkspaceTeardownWork` keeps such a card a candidate forever (a stale path is
still a non-blank pointer), the entry loop refused it for sitting outside the current root, and the
task-directory tail reported the refusal as `repo:"task-directory"`, `taskDirectoryOutcome:
"retained-legacy-layout"`, `success: true` — on every pass, forever, because `success: true` never blanks a
pointer, so the card is never skipped. That is the RUFU-1027 defect one layer down: a bound that is not
durable is not a bound.

THE UNIT IS CONSECUTIVE PASSES OVER ONE NAMED PATH, and the register says so (`stallCount`). A pass is
counted only when the SAME signature is measured again: `repoRel`, the canonical persisted path, and the
closed classifier code, joined by NUL. The path is IN the signature because two repositories of one card are
different failures; the re-measured facts are NOT, because RUFU-442's measured defect was a bound whose key
moved every cycle, which made every pass a first pass again. A code change therefore restarts `firstAt` and
the budget — a card that moved from `repo-root-missing` to `git-teardown-failed` is a different problem, and
charging the old one's history to it would park it before it had been retried at all.

FAIL-OPEN IS DELIBERATE, and asymmetrically so, exactly as RUFU-877 does it. A missing, malformed, or
hand-edited register means "no attempts recorded", i.e. keep trying: under-counting reproduces today's
behaviour, while over-counting parks a card that still had work an automated pass could finish — and the
repair RUFU-537 prefers (re-anchor a pointer onto the checkout the current root derives) deletes nothing, so
a card refused early loses only work nobody attempted. The announcement record fails the other way: an
unreadable record means ANNOUNCE, because a suppressed row is invisible and a repeated row is merely noise.

ONE EPISODE PER REPOSITORY, NOT PER CARD. The register is a map keyed by `repoRel` for the reason stated on
`TaskWorkspaceTeardownStallRegister`: the sweep charges it once per repository entry of the same card in one
pass, over a KEY-level patch, so a single per-card episode made a card's own entries erase one another's park
and re-announce forever. The same in-pass hazard is why the charge/clear/parked reads all accept an `overlay`
of episodes this pass already accepted — two entries charged in one pass must not both compute from the row
read at the top of the pass, which is the collision one level down from the one the map closes.

OPERATOR DOOR: `buildManualRetryResetPatch` nulls both keys, in the same statement, exactly as it nulls
RUFU-395's register and RUFU-1050's — a park that reads a number Retry cannot reset has no door.
*/
import {
  WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY,
  WORKSPACE_TEARDOWN_STALL_METADATA_KEY,
  type TaskWorkspaceTeardownNoticeRecord,
  type TaskWorkspaceTeardownStallEpisode,
  type TaskWorkspaceTeardownStallRegister,
} from "../types.js";

/**
 * How many consecutive passes over one path may measure the same refusal before the entry is parked.
 *
 * Code-owned, not a setting, for the reason RUFU-1050 gives for `UNCLAIMED_GRAPH_WORK_MAX_REDRIVES`: the
 * knob would only let a board lower a bound whose whole job is to stop an automated loop from consuming the
 * maintenance cadence, and the operator door (Retry) already exists. It is deliberately NOT
 * `MAX_STARVATION_DROPS`, which five starvation sweeps share — a shared budget across unrelated loops is how
 * one loop's retries silently spend another's.
 */
export const WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS = 3;

/** The surface key for the task-directory row, the one teardown row that is not about a named repository. */
export const WORKSPACE_TEARDOWN_DIRECTORY_SURFACE = "directory" as const;

/**
 * One refusal signature: which repository, which canonical path, which closed code. Written by the deciding
 * seam and compared verbatim by the bound; no reader rebuilds it.
 */
export function workspaceTeardownSignature(repoRel: string, path: string, code: string): string {
  return `${repoRel}\u0000${path}\u0000${code}`;
}

/**
 * Read and validate the stall register, returning the per-repository episode map.
 *
 * Validation is PER ENTRY and fail-open: a malformed entry is dropped while its valid siblings are kept, so
 * one hand-edited or half-written repository entry cannot erase the accumulated budget of the other members
 * of the same card. An absent register, a register whose `repos` map is missing, or one the reader cannot
 * type at all reads as "no attempts recorded", which is the under-counting direction this family documents.
 */
export function readWorkspaceTeardownStallRepos(sourceMetadata: unknown): Record<string, TaskWorkspaceTeardownStallEpisode> {
  if (typeof sourceMetadata !== "object" || sourceMetadata === null) return {};
  const raw = (sourceMetadata as Record<string, unknown>)[WORKSPACE_TEARDOWN_STALL_METADATA_KEY];
  if (typeof raw !== "object" || raw === null) return {};
  const repos = (raw as Record<string, unknown>).repos;
  if (typeof repos !== "object" || repos === null) return {};
  const out: Record<string, TaskWorkspaceTeardownStallEpisode> = {};
  for (const [repoRel, value] of Object.entries(repos as Record<string, unknown>)) {
    if (typeof repoRel !== "string" || !repoRel || typeof value !== "object" || value === null) continue;
    const r = value as Record<string, unknown>;
    if (typeof r.code !== "string" || typeof r.repoRel !== "string" || typeof r.path !== "string") continue;
    if (typeof r.signature !== "string" || typeof r.firstAt !== "string" || typeof r.lastAt !== "string") continue;
    if (typeof r.stallCount !== "number" || !Number.isFinite(r.stallCount) || r.stallCount < 1) continue;
    out[repoRel] = {
      code: r.code,
      repoRel: r.repoRel,
      path: r.path,
      signature: r.signature,
      stallCount: Math.floor(r.stallCount),
      firstAt: r.firstAt,
      lastAt: r.lastAt,
      parked: r.parked === true,
    };
  }
  return out;
}

/** The one episode this register holds for one repository, if any. */
export function readWorkspaceTeardownStallEpisode(sourceMetadata: unknown, repoRel: string): TaskWorkspaceTeardownStallEpisode | undefined {
  return readWorkspaceTeardownStallRepos(sourceMetadata)[repoRel];
}

/**
 * One measured pass over a path that could not be torn down, charged to that repository's episode.
 *
 * Same signature → the count grows and `firstAt` is preserved, which is what keeps the age of the refusal
 * readable (RUFU-273: a refreshed episode that re-stamps the clock reports the age of the last observation).
 * New signature → a fresh episode at 1 for THAT repository. Once the bound is reached the episode is marked
 * `parked` and stays parked at that signature until an operator Retry nulls the key.
 *
 * The returned patch carries EVERY repository's episode, not just the charged one, because the write is a
 * key-level replace: a patch that named only the charged repository would silently delete a sibling member's
 * accumulated budget, which is the multi-repo defect this register exists to close. `overlay` is what makes
 * that true WITHIN one pass, where two entries of the same card are charged against the row read at its head.
 *
 * Pure: no I/O, no clock read, no prose parsing. `now` is passed in so a test can pin the instants.
 */
export function computeWorkspaceTeardownStall(input: {
  /** The card's live `sourceMetadata` map, read fresh before the write, never a cached episode. */
  previousSourceMetadata: unknown;
  /** Episodes this pass already accepted for this card, keyed by `repoRel`; they win over the stored row. */
  overlay?: Record<string, TaskWorkspaceTeardownStallEpisode>;
  repoRel: string;
  path: string;
  code: string;
  now: number;
}): Record<typeof WORKSPACE_TEARDOWN_STALL_METADATA_KEY, TaskWorkspaceTeardownStallRegister> & {
  /** The charged episode, so the caller can read `parked`/`stallCount` without re-deriving them. */
  episode: TaskWorkspaceTeardownStallEpisode;
} {
  const signature = workspaceTeardownSignature(input.repoRel, input.path, input.code);
  const at = new Date(input.now).toISOString();
  const repos = { ...readWorkspaceTeardownStallRepos(input.previousSourceMetadata), ...(input.overlay ?? {}) };
  const previous = repos[input.repoRel];
  const same = previous !== undefined && previous.signature === signature;
  const stallCount = same ? previous.stallCount + 1 : 1;
  const episode: TaskWorkspaceTeardownStallEpisode = {
    code: input.code,
    repoRel: input.repoRel,
    path: input.path,
    signature,
    stallCount,
    firstAt: same ? previous.firstAt : at,
    lastAt: at,
    parked: stallCount >= WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS,
  };
  return {
    [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: { repos: { ...repos, [input.repoRel]: episode } },
    episode,
  };
}

/**
 * Whether this pass may skip the entry entirely. Only a park bound to the signature the sweep is currently
 * measuring suppresses work: a different code is a different problem and gets examined from attempt 1.
 *
 * `overlay` is read as well as the stored register, because the pass that authored a park must not examine
 * the same entry again in that same pass just because its own read of the row predates its own write.
 */
export function workspaceTeardownStallIsParked(sourceMetadata: unknown, input: {
  overlay?: Record<string, TaskWorkspaceTeardownStallEpisode>;
  repoRel: string;
  path: string;
  code: string;
}): boolean {
  const episode = { ...readWorkspaceTeardownStallRepos(sourceMetadata), ...(input.overlay ?? {}) }[input.repoRel];
  if (!episode?.parked) return false;
  return episode.signature === workspaceTeardownSignature(input.repoRel, input.path, input.code);
}

/**
 * Drop one repository's episode, leaving every sibling's budget intact.
 *
 * Returns `patch: null` when that repository held nothing, so the caller performs no write at all rather than
 * replacing the register with a map that lost an entry nobody was entitled to clear. When the cleared
 * repository was the last one, the whole key is nulled (null-as-delete) rather than stored as an empty map.
 */
export function computeWorkspaceTeardownStallClear(input: {
  previousSourceMetadata: unknown;
  overlay?: Record<string, TaskWorkspaceTeardownStallEpisode>;
  repoRel: string;
}): {
  changed: boolean;
  patch: Record<typeof WORKSPACE_TEARDOWN_STALL_METADATA_KEY, TaskWorkspaceTeardownStallRegister | null> | null;
} {
  const repos = { ...readWorkspaceTeardownStallRepos(input.previousSourceMetadata), ...(input.overlay ?? {}) };
  if (!repos[input.repoRel]) return { changed: false, patch: null };
  delete repos[input.repoRel];
  const rest = Object.keys(repos).length ? repos : null;
  return {
    changed: true,
    patch: { [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: rest === null ? null : { repos } },
  };
}

/** Read and validate the announcement record. An unreadable record means "nothing was announced". */
export function readWorkspaceTeardownNotice(sourceMetadata: unknown): TaskWorkspaceTeardownNoticeRecord | undefined {
  if (typeof sourceMetadata !== "object" || sourceMetadata === null) return undefined;
  const raw = (sourceMetadata as Record<string, unknown>)[WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY];
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.at !== "string" || typeof r.surfaces !== "object" || r.surfaces === null) return undefined;
  const surfaces: Record<string, string> = {};
  for (const [surface, signature] of Object.entries(r.surfaces as Record<string, unknown>)) {
    if (typeof signature === "string") surfaces[surface] = signature;
  }
  return { surfaces, at: r.at };
}

/**
 * Decide whether one disposition may be announced for one surface, and produce the replacement record.
 *
 * Emitting on change is the whole deliverable: `task:reconcile-orphaned-workspace-worktree` must state the
 * retained state it is in when that state CHANGES and then stay quiet. A signature is per-surface, so the
 * task-directory row and an entry row on the same card cannot overwrite one another's memory and re-announce
 * each other every pass — which is what a single per-card signature would have done.
 *
 * Returns `record: null` when nothing may be said, so a caller cannot write a record that claims an
 * announcement it did not make.
 */
export function computeWorkspaceTeardownNotice(input: {
  /** The card's live `sourceMetadata` map. */
  previousSourceMetadata: unknown;
  surface: string;
  signature: string;
  now: number;
}): { shouldEmit: boolean; record: Record<typeof WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY, TaskWorkspaceTeardownNoticeRecord> | null } {
  const previous = readWorkspaceTeardownNotice(input.previousSourceMetadata);
  if (previous?.surfaces[input.surface] === input.signature) {
    return { shouldEmit: false, record: null };
  }
  return {
    shouldEmit: true,
    record: {
      [WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY]: {
        surfaces: { ...(previous?.surfaces ?? {}), [input.surface]: input.signature },
        at: new Date(input.now).toISOString(),
      },
    },
  };
}
