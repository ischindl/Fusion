import { execFile as nodeExecFile } from "node:child_process";
import { createLogger } from "./logger.js";
import { isCwdAttributedTo, readProcessCwds } from "./proc-cwd.js";

const log = createLogger("vitest-processes");

/**
 * Locate running vitest processes safely.
 *
 * `pgrep -f vitest` matches FULL command lines, so a bare pattern also matches
 * innocent bystanders whose argv merely mentions vitest:
 *   - wrapper shells (`zsh -c '... npx vitest run ...'`) — killing these
 *     strands the `$?` handler so failures look like silent truncation,
 *   - monitoring/grep one-liners that mention vitest,
 *   - editors or tools opened on `vitest.config.ts`.
 * Root cause of the 2026-06-03 incident where the memory-pressure auto-kill
 * SIGKILLed unrelated process trees every 30s.
 *
 * That incident was fixed by filtering candidates to processes whose executable
 * (`comm`) is actually node, so only the vitest runner and its workers remain.
 *
 * FNXC:ProcessProbeAttribution 2026-11-21-01:37 (RUFU-760):
 * The executable filter answers "is this the right KIND of process?" and says nothing about
 * "whose process is this?". `pgrep -f` scans every checkout on the host, so a vitest worker started
 * from another repository is a perfect candidate, and both callers of this probe — Command Center's
 * `POST /api/kill-vitest` and the terminal dashboard's memory-pressure auto-kill — send SIGKILL.
 * The requirement now: a candidate may be counted or signalled only once its working directory has
 * been attributed to the caller's own checkout. `scopeRoots` carries that checkout (project root +
 * its managed worktree roots); a candidate is dropped ONLY on positive proof of foreignness (its cwd
 * resolved and lies outside every root). An unreadable cwd is never treated as foreign — macOS,
 * other-uid, and exited-mid-scan processes stay killable exactly as before.
 */

export interface FindVitestProcessIdsOptions {
  /** PIDs to exclude in addition to the calling process. */
  excludePids?: number[];
  /** Test seam — injected execFile. */
  execFileImpl?: typeof nodeExecFile;
  /**
   * Directories whose cwd proves a candidate belongs to this project: the project root plus every
   * managed task-worktree root. Omitted → today's machine-wide candidate set (`scoped: false`).
   * Supplied but empty (a misconfiguration, never an intent) → also unscoped, plus a warn: an
   * operator's kill must never silently become a no-op.
   */
  scopeRoots?: readonly string[];
  /**
   * Explicit proc-table override for tests that inject `execFileImpl`. Omit it in every production
   * caller so `resolveProcRoot()` stays the single decider of where the process table is read.
   */
  procRoot?: string;
}

/**
 * Why scoping did not apply to a scan, or `null` when it did. A closed vocabulary: every producer
 * in {@link findVitestProcessInventory} names one of these two reasons or reports `null`.
 *
 * FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
 * RUFU-760 gave the scan a boolean `scoped` flag, which says THAT attribution did not apply but not
 * WHY, and "why" is what an operator needs: a host with no proc table cannot attribute anything for
 * any project, while a caller that passed no scope roots is a configuration the operator can fix.
 * Collapsing the two into one flag is how a fixable misconfiguration gets reported as a platform
 * limitation, which is the same two-states-that-read-the-same defect this card exists to remove.
 */
export type VitestUnscopedReason = "proc-table-unavailable" | "scope-roots-unset" | null;

/**
 * The operator-facing attribution state of one inventory: the one name every surface renders.
 *
 * - `"attributed"` — scoping applied and every candidate's cwd resolved: the set is this project's.
 * - `"partial"` — scoping applied, but some candidates' cwds could not be read. Those stay killable,
 *   so the set is this project's plus a handful of unknowns.
 * - `"unavailable"` — attribution is impossible on this host (no proc table, or the Windows
 *   early return that never attempted it). The set is the machine-wide set.
 * - `"unscoped"` — attribution was possible but the caller supplied no scope roots, so the scan
 *   deliberately ran machine-wide. The set is the machine-wide set.
 */
export type VitestAttributionState = "attributed" | "partial" | "unavailable" | "unscoped";

/** One scoped scan's result: what may be killed, what was proved foreign, and what stayed unknown. */
export interface VitestProcessInventory {
  /** Candidates that may be counted and signalled: in-scope plus every UNATTRIBUTABLE candidate. */
  pids: number[];
  /** Candidates proved to belong to another checkout — reported, never signalled. */
  foreignPids: number[];
  /** Candidates whose cwd could not be read; they remain in `pids`. */
  unattributedPids: number[];
  /** False when the scan ran machine-wide (no usable scope roots, or no attribution possible). */
  scoped: boolean;
  /** Why `scoped` is false, or `null` when scoping applied. See {@link VitestUnscopedReason}. */
  unscopedReason: VitestUnscopedReason;
}

/**
 * The single derivation of the attribution state from an inventory.
 *
 * FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
 * Every surface that renders the vitest count or performs a kill reads its verdict through THIS
 * function. A surface that re-derived it from `scoped` alone could not tell `partial` (a few
 * unknowns inside a scoped scan) from `unavailable` (nothing on the host is attributable), and the
 * two carry different operator remedies. Total over every inventory shape: no throwing path, no
 * input the four states cannot describe.
 *
 * The final arm is the one that makes this total rather than merely exhaustive. Every inventory
 * `findVitestProcessInventory` produces pairs `scoped` and `unscopedReason` consistently, so a
 * `scoped:false` shape carrying no reason cannot come from core — it comes from a hand-built or
 * stubbed object, and treating that as `attributed` would let an incomplete fixture advertise a
 * cross-project isolation guarantee nobody measured. An inconsistent shape therefore reports the
 * degraded end of the vocabulary, never the safe one.
 */
export function classifyVitestAttribution(inventory: VitestProcessInventory): VitestAttributionState {
  if (inventory.unscopedReason === "proc-table-unavailable") return "unavailable";
  if (inventory.unscopedReason === "scope-roots-unset") return "unscoped";
  if (!inventory.scoped) return "unavailable";
  return inventory.unattributedPids.length > 0 ? "partial" : "attributed";
}

function execToStdout(
  execFileImpl: typeof nodeExecFile,
  cmd: string,
  args: string[],
): Promise<string> {
  return new Promise((resolve) => {
    execFileImpl(cmd, args, { encoding: "utf8" }, (err, out) => {
      // pgrep/ps exit non-zero when nothing matches — treat as empty result.
      resolve(err ? "" : (typeof out === "string" ? out : ""));
    });
  });
}

function parsePids(stdout: string): number[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isFinite(pid) && pid > 0);
}

/** Keep only pids whose executable is node (vitest runner + pool workers). */
async function filterToNodeProcesses(
  execFileImpl: typeof nodeExecFile,
  pids: number[],
): Promise<number[]> {
  if (pids.length === 0) return [];
  const stdout = await execToStdout(execFileImpl, "ps", [
    "-o",
    "pid=,comm=",
    "-p",
    pids.join(","),
  ]);
  const nodePids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const spaceIdx = trimmed.indexOf(" ");
    if (spaceIdx <= 0) continue;
    const pid = Number.parseInt(trimmed.slice(0, spaceIdx), 10);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const comm = trimmed.slice(spaceIdx + 1).trim();
    const executable = comm.split("/").pop() ?? comm;
    if (executable === "node" || executable === "node.exe" || executable === "nodejs") {
      nodePids.push(pid);
    }
  }
  return nodePids;
}

/**
 * Scan for vitest processes and attribute every candidate to a checkout.
 *
 * Dropping a candidate is the only destructive decision here, and it is taken on positive proof
 * only: `cwd` resolved AND outside every scope root. Everything else — no proc table, another uid,
 * a process that exited between `pgrep` and `readlink` — stays in `pids` so a host without `/proc`
 * (macOS) keeps the behavior it had before attribution existed.
 */
export async function findVitestProcessInventory(
  options: FindVitestProcessIdsOptions = {},
): Promise<VitestProcessInventory> {
  // pgrep/ps are POSIX-only; Windows callers treat this as a no-op.
  if (process.platform === "win32") {
    /*
    FNXC:VitestKillScopeAttribution 2026-12-04-00:11 (RUFU-1136):
    The empty Windows result is `pids: []`, and an empty set is trivially "nothing foreign", so a
    reader could mistake it for a scan that attributed everything. It attributed NOTHING — the probe
    returned before any cwd read — so it reports the same reason a host without procfs does. The set
    itself is unchanged; only its label becomes true.
    */
    return { pids: [], foreignPids: [], unattributedPids: [], scoped: false, unscopedReason: "proc-table-unavailable" };
  }

  const execFileImpl = options.execFileImpl ?? nodeExecFile;
  const excluded = new Set<number>([process.pid, ...(options.excludePids ?? [])]);

  const candidates = parsePids(await execToStdout(execFileImpl, "pgrep", ["-f", "vitest"]));
  const nodePids = await filterToNodeProcesses(execFileImpl, candidates);
  const killable = nodePids.filter((pid) => !excluded.has(pid));

  const requested = options.scopeRoots;
  const scopeRoots = (requested ?? []).filter((root) => typeof root === "string" && root.trim().length > 0);
  if (scopeRoots.length === 0) {
    if (requested !== undefined) {
      // Every supplied root was blank: a caller misconfiguration. Warn rather than obey, because
      // obeying would answer an operator's "Kill vitest" with `killed: 0` and no explanation.
      log.warn(
        `Vitest probe received ${requested.length} scope root(s) but none was usable; running unscoped (machine-wide) rather than silently killing nothing.`,
      );
    }
    return { pids: killable, foreignPids: [], unattributedPids: [], scoped: false, unscopedReason: "scope-roots-unset" };
  }

  const table = readProcessCwds(killable, { procRoot: options.procRoot });
  if (!table.procTableAvailable) {
    /*
    FNXC:ProcessProbeAttribution 2026-11-21-01:37 (RUFU-760):
    No proc table (macOS, Windows-without-procfs, an unrelocatable host) means attribution is
    impossible for EVERY candidate, so reporting the scan as "scoped" would claim a guarantee the
    platform cannot give. The candidate set stays exactly what it was before attribution existed.
    */
    return { pids: killable, foreignPids: [], unattributedPids: table.unattributedPids, scoped: false, unscopedReason: "proc-table-unavailable" };
  }
  const pids: number[] = [];
  const foreignPids: number[] = [];
  for (const pid of killable) {
    const cwd = table.cwds.get(pid);
    if (cwd === undefined) {
      // Unattributable: unknown is not foreign.
      pids.push(pid);
      continue;
    }
    if (isCwdAttributedTo(cwd, scopeRoots)) pids.push(pid);
    else foreignPids.push(pid);
  }
  return { pids, foreignPids, unattributedPids: table.unattributedPids, scoped: true, unscopedReason: null };
}

export async function findVitestProcessIds(
  options: FindVitestProcessIdsOptions = {},
): Promise<number[]> {
  return (await findVitestProcessInventory(options)).pids;
}
