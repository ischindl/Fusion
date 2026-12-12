/*
FNXC:AIMergeTipAdvance 2026-12-12-21:56 (RUFU-1403):
The tip-advance carry (RUFU-1100) made a moving trunk STOP DISCARDING the episode; it did not make the
rebuild CHEAP. Measured on RUFU-516 (2026-12-08): one episode spent 4 rebuilds × ~30-50 min, every one
of them the full clean-room pipeline (pnpm install, merge-agent LLM pass, whole gate suite, whole
post-squash audit) even though in most of those rebuilds the upstream delta did not touch a single file
the candidate patch modifies. This module is the discriminator that decides, from CONTENT, when a
rebuild can be a git-level re-application instead.

The discriminator is the OVERLAP between the upstream delta (priorTip..liveTip) and the candidate's own
changed files (priorTip..priorCandidate) — files, never ancestry and never tree equality. Ancestry is
the rejected class (RUFU-598/RUFU-656: a branch can be "behind" while its content is untouched, and a
tree can never match across a base move). An empty intersection means the upstream commits could not
have semantically touched anything the reviewer approved, so replaying the candidate onto the new tip
via git preserves the reviewed content — and `stablePatchIdBetween` (merger-ai.ts) is the fidelity
proof the CALLER still owes before any approval credit may ride along.

Fail-safe direction: every unreadable read answers "full rebuild", never "cheap". A probe that could
not answer is the same shape as an overlap: the safe answer spends compute, the unsafe one lands
unreviewed content.
*/
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { LOCKFILE_CANDIDATES } from "./merge-dependency-sync.js";

const execFileAsync = promisify(execFile);

/** `git diff --name-only from..to`; `null` means the read FAILED, which is never an empty list. */
export async function readChangedFiles(cwd: string, fromSha: string, toSha: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync("git", ["diff", "--name-only", `${fromSha}..${toSha}`], {
      cwd,
      encoding: "utf-8",
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * The cheap-rebuild decision. `cheap` is granted ONLY on a proven empty overlap between a readable
 * upstream delta and a readable candidate delta; every other answer — including both unreadable reads
 * and a missing prior pair — is the full rebuild, with a fixed reason the caller records as the named
 * skip decision (a silent skip is forbidden: the card owes one audit row + one History sentence per
 * decision).
 */
export type CheapRebuildDecision =
  | { kind: "cheap"; reason: "overlap-empty"; overlapFileCount: 0 }
  | {
      kind: "full-rebuild";
      reason: "overlap-nonempty" | "upstream-unreadable" | "candidate-unreadable" | "missing-prior-pair";
      overlapFileCount?: number;
    };

export function decideCheapRebuild(input: {
  priorTipSha: string | undefined;
  priorCandidateSha: string | undefined;
  upstreamFiles: string[] | null;
  candidateFiles: string[] | null;
}): CheapRebuildDecision {
  if (input.priorTipSha === undefined || input.priorCandidateSha === undefined) {
    return { kind: "full-rebuild", reason: "missing-prior-pair" };
  }
  if (input.upstreamFiles === null) return { kind: "full-rebuild", reason: "upstream-unreadable" };
  if (input.candidateFiles === null) return { kind: "full-rebuild", reason: "candidate-unreadable" };
  const candidateSet = new Set(input.candidateFiles);
  const overlap = input.upstreamFiles.filter((file) => candidateSet.has(file));
  if (overlap.length > 0) return { kind: "full-rebuild", reason: "overlap-nonempty", overlapFileCount: overlap.length };
  return { kind: "cheap", reason: "overlap-empty", overlapFileCount: 0 };
}

/**
 * The lockfile-gated dependency skip (RUFU-1403 Step 4): the retained clean room's node_modules stays
 * valid only when NEITHER delta touched a manifest or a lockfile. Basename matching mirrors the
 * existing no-commits dependency guard in merger-ai.ts (`package.json` or any LOCKFILE_CANDIDATES
 * name at any depth), so the two dependency-skip arms can never disagree about what a dependency
 * file is.
 */
export function deltaTouchesDependencyFiles(files: readonly string[]): boolean {
  return files.some((file) => {
    const name = file.split("/").pop() ?? file;
    return name === "package.json" || LOCKFILE_CANDIDATES.includes(name);
  });
}