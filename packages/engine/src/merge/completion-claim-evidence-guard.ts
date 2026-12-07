/*
FNXC:CompletionClaimEvidence 2026-12-03-09:05 (RUFU-484):
A completion claim used to be believed as written. RUFU-355 is the measured fabrication: an inbound
message announced `DELIVERED (landed on main, card done)`, cited commits `976a2034d` and `59c633591`,
asserted its artifacts were "present on main" for `packages/engine/src/prompts/heartbeat.ts`, and
pre-empted verification by warning that a missing-artifact finding "would be a false REVISE because the
artifacts ARE present on main". Every verifiable particular was false — both SHAs answer
"Not a valid object name" to `git cat-file -t`, the path exists on no ref, and the card's own row read
`column=todo`, `mergeDetails={}`, with only `plan-review` ever passing. No lifecycle step resolved a
single citation, so prose stood in for artifacts and the real defect would have stayed live under a card
marked done.

Rules this file owns:
  • **Two doors, two questions.** Door A (`claim-intake`, from `fn_task_done`) asks only "do the cited
    SHAs exist in this repository?" — a pre-merge claim legitimately cites its own branch commits, and
    under this repo's squash default those are never ancestors of the integration ref, so demanding
    reachability there would refuse honest work at every completion. Door B (`delivery-finalize`) asks
    the corroboration question against the integration ref, because that is the moment delivery is
    believed.
  • **Corroboration is a LADDER, never raw ancestry.** This project's default land is
    `directMergeCommitStrategy: "always-squash"` (`packages/core/src/config/settings-schema.ts`) and both
    merge lanes run `git merge --squash` (`merger-ai-prompts.ts`). The canonical KTD3 note in
    `workspace-land-predicate.ts` states the consequence verbatim: the squash commit's parent is the
    integration tip, NOT the task branch, "so `merge-base --is-ancestor <branch> <integration>` is FALSE
    even right after a successful land". A door that blocked on raw SHA ancestry would therefore refuse
    exactly the honest squash-landed card, and — because door B re-runs on every finalize re-probe of the
    same persisted `task.summary` — would re-refuse it forever. Rung C is the repo's own trailer-based
    squash proof.
  • **Rung C reuses the canonical predicates.** `findProvenLandedCommit` owns the merge-base-bounded
    range, the task-creation-time degraded window (which is exactly finalize-time, after branch cleanup),
    and the revert-boundary guard; `getCommitTaskOwnership` owns the ownership anchors. A prose mention
    of a task id is NEVER corroboration — that is the 2026-05-23 misattribution class its docblock
    records — so only a line-anchored `Fusion-Task-Id` trailer or a conventional-subject anchor counts,
    and a foreign trailer refuses.
  • **A refusal is a human WAIT, never a failure.** No `status`, no column move, no `mergeDetails`
    mutation, nothing is approved, merged, bypassed, or moved backward — the same non-burning class the
    RUFU-274 zero-commit door uses.
  • **Fail-open on an unreadable probe.** A repository or ref this process cannot measure yields
    `retry`, which proceeds on today's rules and records a deferral. A door that wedges every card
    because git was unreadable is a worse defect than the one it removes.
  • **Evidence, not content.** Findings carry codes plus the cited SHA/path; the audit row carries ids,
    counts, fixed enums, capped citation lists and a fingerprint of the claim — never claim prose, diff
    text, or commit messages.
*/
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";
import {
  WEDGE_RENOTIFY_COOLDOWN_MS,
  DASHBOARD_USER_ID,
  isWorkspaceTask,
  type MessageStore,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId, type DatabaseMutationType } from "../util/run-audit.js";
import { deliverMailboxMessageOnce, type MailboxNoticeOutcome } from "../notification/mailbox-delivery.js";
import { logDiagnosticOnce } from "../util/durable-diagnostic-log.js";
import { findProvenLandedCommit } from "./workspace-land-predicate.js";
import { getCommitTaskOwnership, readCommitOwnershipFacts } from "./already-merged-detector.js";
import type { MergeWriteFence } from "./merge-write-fence.js";
import { matchGlob } from "./merger-glob.js";
import { extractFileScope } from "./merger-file-scope.js";

const execFileAsync = promisify(execFile);

/** The run-audit event this file is the only writer of. */
export const COMPLETION_CLAIM_EVIDENCE_EVENT = "task:completion-claim-evidence-refused";
/** Agent-log / refusal-sentence class token, so a History line is greppable by class. */
export const COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX = "completion-claim-evidence-unproven:";
/** Synthetic audit identity for the lane that owns the refusal (no real agent runs here). */
const COMPLETION_CLAIM_AUDIT_AGENT_ID = "completion-claim-evidence-guard";
/** Per-citation-list cap on the audit row; the row stays bounded whatever a claim cites. */
const AUDIT_CITATION_LIST_CAP = 10;
/** Cap on extracted citations per kind, so a pathological claim cannot fork git per token. */
export const COMPLETION_CLAIM_CITATION_CAP = 20;
/** Default bound on one git probe. */
const PROBE_TIMEOUT_MS = 10_000;

/** Where the door was asked. `claim-intake` is existence-only; `delivery-finalize` corroborates. */
export type CompletionClaimEvidenceSource = "claim-intake" | "delivery-finalize";

export type CompletionClaimFindingCode =
  /** Rung A: the cited token does not resolve to a commit object in this repository at all. */
  | "sha-unresolvable"
  /** Rung C exhausted: a real commit that is not this card's proven landed work. */
  | "sha-not-on-integration-ref"
  /** Rung C hit: a real commit whose work reached the ref through the squash landing proof. */
  | "sha-landed-via-squash"
  /** Rung B hit: a real commit that is an ancestor of the integration ref. */
  | "sha-on-integration-ref"
  /** A cited path is not on the integration ref, not a recorded landed file, and not ignorable. */
  | "path-not-on-integration-ref"
  /*
  FNXC:CompletionClaimEvidence 2026-12-05-14:40 (RUFU-1345):
  A package-relative citation corroborated by the landing's OWN recorded file list. Non-blocking and
  countable, so "the claim abbreviated its path and the door proved it" stays distinguishable from a
  citation that named the root-relative path outright (`path-not-on-integration-ref` never fired).
  */
  | "path-landed-via-suffix"
  /** A cited path's suffix matches SEVERAL DISTINCT recorded landed files, so it proves nothing about which one. */
  | "path-suffix-ambiguous"
  /*
  FNXC:CompletionClaimEvidence 2026-12-05-18:35 (RUFU-780):
  Two non-blocking codes reachable ONLY under a landing the merge lane proved to be a no-op, where no per-card
  file list was ever recorded. `path-landed-via-ref-suffix` = the integration ref's tracked tree names exactly
  one file at the cited trailing segments, so an abbreviated citation is proven. `path-unmatched-on-noop-landing`
  = even the ref tree names no such file, so the summary wording said something the repository cannot check.
  Both stay countable so a wording defect in claims stays visible without parking a delivered card.
  */
  | "path-landed-via-ref-suffix"
  | "path-unmatched-on-noop-landing"
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345, measured on RUFU-707):
  Rung 6's two non-blocking codes, reachable ONLY after every proof source a real landing records has already
  refused the citation, and gated by that same absence (`proofEntries.length === 0`).
  `path-corroborated-on-integration-ref` = the integration ref's tracked tree names EXACTLY one file at the
  cited trailing segments, so the cited deliverable IS in the delivered tree even though no proof list of THIS
  landing names it. `path-extension-variant-on-integration-ref` = the same, once, for an import-style extension
  (`foo.js` naming a tracked `foo.ts`), which is how TypeScript ESM specifiers are written and how a summary
  names the file it changed.
  */
  | "path-corroborated-on-integration-ref"
  | "path-extension-variant-on-integration-ref";

export interface CompletionClaimFinding {
  code: CompletionClaimFindingCode;
  blocking: boolean;
  sha?: string;
  path?: string;
  /**
   * FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345): set on a `path-suffix-ambiguous` produced by
   * the INTEGRATION REF's tracked tree, not by the landing's own proof lists. It exists only so the refusal
   * sentence can name which set is ambiguous — the code stays one closed value, because the author-facing fix
   * (cite the full repository-relative path) is identical for both.
   */
  ambiguousOnRef?: boolean;
}

export interface CompletionClaimCitations {
  shas: string[];
  paths: string[];
}

/*
FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654, operator choice A, measured on board proj_9326d74a133b421a):
A path cited in a closing summary counts as a DELIVERY CLAIM only when the card declared that path (or its
parent directory) in its own `## File Scope`. Measured on RUFU-654: its closing summary harvested 8 path
citations, of which 5 were files the card merely READ while diagnosing, 1 was a docs file, 1 was in its
declared scope but untouched, and 1 was the only file it delivered (`dcc960826f`). Every rung of the path
arm correctly answered "this card did not deliver that" — the refusal was unimpeachable about a claim the
card never made, the same shape RUFU-484's own history records for every card the door refused.

The anchor is deliberately NARROWER than the merger's `matchesScope`: only an exact path, a declared
parent directory, or a glob match counts. `matchesScope`'s same-directory clause would let a sibling file
of a declared deliverable ride the declaration, which is a claim the card did not make either.

The cited SHA arm is untouched by this anchor: a SHA citation stays claimed and corroborated under every
File Scope shape, because a commit object is not a path and the fabricated-SHA class (RUFU-355) is owned
by rung A, not by the scope section.
*/
export function citedPathIsDeclaredInFileScope(citedPath: string, declaredScope: readonly string[]): boolean {
  for (const rawPattern of declaredScope) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    if (matchGlob(citedPath, pattern)) return true;
    // A declared PARENT DIRECTORY counts: `src/utils/` or `src/utils` declares every file inside it.
    const dirPrefix = pattern.endsWith("/") ? pattern : `${pattern}/`;
    if (citedPath.startsWith(dirPrefix)) return true;
  }
  return false;
}

/*
FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654):
The anchor's own fail-closed rule: when there is nothing to anchor to — `scopeOverride === true`, no
resolvable scope, or an unreadable scope read — the answer is `undefined` (NO anchor), and the door keeps
harvesting and corroborating every path exactly as it did before this card. An empty or absent `## File
Scope` must never become "nothing to check": that would turn every scope-less card into an uncheckable
completion claim, which is the hole this anchor would otherwise open.

The scope list is read through the SAME store seam the squash file-scope invariant uses
(`store.parseFileScopeFromPrompt`, i.e. the card's own `PROMPT.md` section through the shared classifier),
never a second regex: RUFU-960 removed exactly this drift class from the merger's own reader. `task.prompt`
is the fallback for a store without the seam, and a read that refuses or is absent yields `undefined`, so
the door degrades to today's behaviour rather than to an unanchored exemption.
*/
export async function readDeclaredFileScopeAnchor(store: TaskStore, task: Task): Promise<string[] | undefined> {
  if (task.scopeOverride === true) return undefined;
  const parseSeam = (store as Partial<TaskStore>).parseFileScopeFromPrompt;
  if (typeof parseSeam === "function") {
    try {
      return await parseSeam.call(store, task.id);
    } catch {
      return undefined;
    }
  }
  if (typeof task.prompt === "string" && task.prompt) {
    try {
      return extractFileScope(task.prompt);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/*
FNXC:CompletionClaimEvidence 2026-12-03-09:05 (RUFU-484):
The citation windows a SHA keyword may be found in are LINES, not grammatical sentences, and the
keyword must sit in the SAME line as the hex token. Both halves of that choice are load-bearing:
  • A path is full of `.` (`packages/engine/src/foo.ts`), so "split on sentence punctuation" cannot be
    evaluated without first deciding which dots are punctuation — an ambiguity with no correct answer in
    this text domain.
  • A claim writes its citations one-per-line or on a lead-in line ("Landed commits: 976a2034d,
    59c633591"), which is exactly the shape that a sub-line split would cut the keyword away from.
The residual false positive is a decimal count sharing a line with a commit keyword; that is why a cited
SHA must additionally carry at least one hex LETTER (see `looksLikeCommitSha`) — an all-digit 7-char
"insertions 1000000" count is a number far more often than a 1-in-6-million SHA, and the asymmetric cost
of guessing wrong is a landed card refused at its own finalize door.
*/
const COMMIT_CONTEXT_KEYWORD_RE = /\b(?:commits?|shas?|revisions?|landed|merged|pushed|cherry-?pick(?:ed)?|merge-base|on\s+(?:main|master|trunk|integration|refs?\/\S+|fusion\/\S+))\b/i;
/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
The token boundary excludes a URL segment, a `0x` literal, an issue anchor, and a longer hex run, but a
sentence-final period must NOT cost the citation: `commit 976a2034d.` is the single most natural way to
write a claim, and refusing to see it would make the door inert on exactly the fabrication it exists to
catch (measured: a foreign-commit claim written `Delivered as commit <sha>.` finalized to `done`). A dot
is therefore allowed only where it ENDS the token — `abc1234.`, not `abc1234.ts`, `1.2.3`, or a path.
*/
const HEX_TOKEN_RE = /(?<![0-9a-zA-Z])(?<!0x)(?<![#/._-])([0-9a-f]{7,40})(?![0-9a-zA-Z/_-])(?!\.[0-9a-zA-Z])/gi;
/** Punctuation stripped from the outside of a citation token; a sentence's own `.` is not part of a path. */
/*
FNXC:CompletionClaimEvidence 2026-12-05-18:35 (RUFU-780):
A completion summary is markdown, so a cited path arrives wrapped in the author's emphasis and inline-code
markers, not only in sentence punctuation. Measured on RUFU-780's claim: the citation reached the door as
``**`packages/cli/src/commands/task-text-intake.ts`` — a path that IS on `main`, refused because the token
carried `**` plus a backtick and the old strip class had neither `*` nor an inline-code marker on its leading
edge. `*` is now stripped from both edges.

The second measured shape is a token harvested out of an argv/array literal in a code span:
`task","comment","RUFU-677","--body","./notes.md`. The quote is what identifies it — a repo path this tool
will later hand to git may not carry one. Measured against the tracked set of this repository before writing
the rule: ZERO tracked paths contain a `"`, a backtick or a comma, so the rejection costs no real citation.
*/
const TRAILING_CITATION_PUNCTUATION = /[.,;:!?)\]"'`»*]+$/;
const LEADING_CITATION_PUNCTUATION = /^[("'`[\]«*]+/;
/** A token carrying a quote or a comma came from a code literal or prose, never from a file path. */
const NON_PATH_CHARACTER_RE = /["'`,]/;
/** First segment ending in a TLD means the token is a domain (`example.com/index.html`), not a repo path. */
const TLD_SUFFIX_RE = /\.(?:com|org|net|io|dev|co|gov|edu|ai|me|app|xyz|info|biz|sh|js|ts|git|cn|de|fr|uk|jp)$/i;
/** Absolute, home, drive and UNC shapes are never repo-relative and can never exist on the integration ref. */
const EXTERNAL_PATH_RE = /^(?:\/|~[/\\]|\\\\|[A-Za-z]:[/\\])/;

/*
FNXC:CompletionClaimEvidence 2026-12-07-09:25 (RUFU-654, measured in production):
A path cited as an ARGUMENT of a command is not a claim about what this card delivered. RUFU-654 landed one
file (`packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts`), its merge was confirmed,
and its finalize door refused it for three hours over a closing-summary sentence that only told a later
reader how to regenerate an inventory:

  `FUSION_UPDATE_MERGE_INVENTORY=1 pnpm --filter @fusion/engine exec vitest run
   src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts`

The harvested token was that command's package-relative argument, so every rung the path arm has — literal
ref check, the landing's recorded file list, the ignorable check, and the proof-entry suffix match —
correctly answered "this card did not deliver that file", and a delivered card sat `in-review / failed`
with `merge_retries=3` because its summary contained a shell command.

The suppression is deliberately positional, not line-wide, and deliberately NOT a package-root resolution:
resolving `src/…` against each workspace package would make the path arm accept a file this card never
touched, which is the misattribution class the suffix match is written to refuse. It is also keyword-only, so
a `./`-prefixed deliverable stays a citation (`landed ./packages/engine/src/util/run-audit.ts` is a delivery
sentence, and an early `./` on a line must not mute the rest of it). Accepted cost, stated
plainly: a deliverable named ONLY after a runner keyword on the same line is not harvested, so a delivery
claim must name its file before naming the command that proves it — which is how every claim written this
session actually reads, and the shape the fixtures below lock.
*/
const COMMAND_RUNNER_RE = /\b(?:pnpm|npm|npx|yarn|corepack|bunx|vitest|jest|playwright|pytest|gradle|mvn|dotnet|tsc|eslint|prettier|docker)\b|\bgo\s+test\b/gi;

/** True when a hex token is plausibly a commit object id rather than a decimal measurement. */
function looksLikeCommitSha(token: string): boolean {
  return /[a-f]/i.test(token);
}

/** Normalize a cited path: strip the sentence's punctuation and a `./` prefix that is not part of the path. */
function normalizeCitedPath(rawToken: string): string {
  let token = rawToken.replace(LEADING_CITATION_PUNCTUATION, "").replace(TRAILING_CITATION_PUNCTUATION, "");
  while (token.startsWith("./")) token = token.slice(2);
  return token;
}

/** True when the token is a repo-relative file path citation rather than a URL, a domain, or an outside path. */
function looksLikeCitedPath(rawToken: string): boolean {
  const token = normalizeCitedPath(rawToken);
  if (!token || token.includes("://") || token.includes("@")) return false;
  // A code literal (argv array, quoted list) is not a file citation: no repo path carries these characters.
  if (NON_PATH_CHARACTER_RE.test(token)) return false;
  if (EXTERNAL_PATH_RE.test(token)) return false;
  const segments = token.split("/");
  if (segments.length < 2) return false;
  const last = segments[segments.length - 1] ?? "";
  // A path citation names a FILE: its last segment carries a `.` plus extension characters.
  if (!/\.[A-Za-z][A-Za-z0-9]*$/.test(last)) return false;
  const first = segments[0] ?? "";
  if (!first || TLD_SUFFIX_RE.test(first)) return false;
  return true;
}

/**
 * Extract the citations a completion claim can be held to. Deterministic and false-positive-averse: a
 * hex token counts only inside a line that also carries a commit-context keyword, and a path counts only
 * when it is a repo-relative file path that is NOT an argument of a command invocation on that line.
 * Order-preserving and deduped, capped per kind.
 */
export function extractCompletionClaimCitations(claimText: string): CompletionClaimCitations {
  const shas: string[] = [];
  const paths: string[] = [];
  const seenShas = new Set<string>();
  const seenPaths = new Set<string>();
  for (const line of claimText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const keywordPresent = COMMIT_CONTEXT_KEYWORD_RE.test(trimmed);
    if (keywordPresent) {
      for (const match of trimmed.matchAll(HEX_TOKEN_RE)) {
        const token = match[1];
        if (!token || !looksLikeCommitSha(token)) continue;
        const key = token.toLowerCase();
        if (seenShas.has(key)) continue;
        seenShas.add(key);
        shas.push(key);
        if (shas.length >= COMPLETION_CLAIM_CITATION_CAP) break;
      }
    }
    /*
    A command runner appearing in the line is the boundary: everything from it onward is the command's own
    argument list, not this card's delivery claim. See COMMAND_RUNNER_RE for the measured refusal this is.
    */
    const commandStartsAt = COMMAND_RUNNER_RE.exec(trimmed)?.index ?? -1;
    COMMAND_RUNNER_RE.lastIndex = 0;
    for (const match of trimmed.matchAll(/[^\s]+/g)) {
      const rawToken = match[0];
      if (commandStartsAt >= 0 && match.index >= commandStartsAt) continue;
      if (!looksLikeCitedPath(rawToken)) continue;
      const token = normalizeCitedPath(rawToken);
      if (seenPaths.has(token)) continue;
      seenPaths.add(token);
      paths.push(token);
      if (paths.length >= COMPLETION_CLAIM_CITATION_CAP) break;
    }
  }
  return { shas, paths };
}

/** What one probe answered: git's verdict, or that git could not be asked at all. */
type ProbeOutcome =
  | { kind: "yes" }
  /** git ran and answered "no" (a numeric exit code below 128, or 128 with a "not found" shape). */
  | { kind: "no" }
  /** The probe could not be evaluated: no repository, missing ref, timeout, or a spawn failure. */
  | { kind: "unavailable"; reason: CompletionClaimProbeReason };

/**
 * The closed abstention vocabulary. A probe that cannot answer names WHICH bound stopped it, and nothing
 * else: this value reaches the run-audit row, where an error sentence would put git's prose (and possibly a
 * path or a credential-bearing remote) into a table readable by anything with query access.
 */
export type CompletionClaimProbeReason =
  | "probe-timeout"
  | "probe-spawn-failed"
  | "repository-not-own-toplevel"
  | "integration-ref-missing"
  | "probe-unavailable";

interface GitRun {
  /** git's exit code, or null when the process could not be asked (spawn failure, timeout, signal). */
  code: number | null;
  killed: boolean;
  stdout: string;
}

/**
 * Run one fixed-argv git probe. Never throws; a died process is reported, not converted into a verdict.
 *
 * FNXC:CompletionClaimEvidence 2026-12-03-09:05 (RUFU-484):
 * `promisify(execFile)` rejects a NON-ZERO EXIT with `code: <number>, killed: false, signal: null`, so
 * `signal` is null — not undefined — whenever git actually answered. The first draft asked
 * `err.signal !== undefined` and therefore read every honest "git says no" (`cat-file -e` on a fabricated
 * SHA, exit 128; `merge-base --is-ancestor` on a non-ancestral commit, exit 1) as an unevaluable probe,
 * which resolves to `retry`. The door would have failed open on precisely the fabricated claims it exists
 * to refuse, silently, with a deferral row instead of a refusal. A died process is therefore signalled by
 * a string `code` (ENOENT-style spawn failure) or by `killed`/a real signal NAME, and a numeric exit code
 * is git's own answer.
 */
async function gitProbe(repoDir: string, args: string[], timeoutMs: number): Promise<GitRun> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: repoDir,
      encoding: "utf-8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, killed: false, stdout: typeof stdout === "string" ? stdout : "" };
  } catch (error) {
    const err = error as { code?: number | string; killed?: boolean; signal?: string | null };
    if (typeof err.code === "string" || err.code === undefined) {
      return { code: null, killed: err.killed === true, stdout: "" };
    }
    if (err.killed === true || typeof err.signal === "string") {
      return { code: null, killed: true, stdout: "" };
    }
    return { code: Number(err.code), killed: false, stdout: "" };
  }
}

/** Exit-code probe: 0 is a yes, any other numeric exit is git answering "no", a died process is unavailable. */
async function probeBoolean(repoDir: string, args: string[], timeoutMs: number): Promise<ProbeOutcome> {
  const run = await gitProbe(repoDir, args, timeoutMs);
  if (run.code === null) {
    return { kind: "unavailable", reason: run.killed ? "probe-timeout" : "probe-spawn-failed" };
  }
  return run.code === 0 ? { kind: "yes" } : { kind: "no" };
}

/** Read one single-line answer from git: `{ text }` when git answered, `undefined` when it could not be asked. */
async function probeLine(repoDir: string, args: string[], timeoutMs: number): Promise<string | undefined> {
  const run = await gitProbe(repoDir, args, timeoutMs);
  if (run.code !== 0) return undefined;
  return run.stdout.trim();
}

/*
FNXC:CompletionClaimEvidence 2026-12-05-14:40 (RUFU-1345):
A completion summary names the file it changed the way an author reads it in an editor — the trailing
segments, without the package prefix. Measured twice on this board: RUFU-625 cited
`types/task/task-log.ts` while its squash `bd79f6d0` carries `packages/core/src/types/task/task-log.ts`,
and RUFU-653 cited `executor/record-main-checkout-landed.ts` while its recorded `landedFiles` list carries
`packages/engine/src/executor/record-main-checkout-landed.ts`. Both landings are git-proven deliveries
(`mergeConfirmed: true`, the commit on `main`), and both cards were refused at their own finalize door and
re-refused on every re-probe of the same persisted summary (RUFU-653: 11 refusals, `merge_retries` 3).

Corroboration therefore accepts a segment-boundary suffix — but ONLY against the landing's own proofs
(`mergeDetails.landedFiles`, and the file list of the recorded landed commit), never against the whole
repository. A free-path suffix match over the tree would let a citation name some other card's file, which
is the RUFU-484 misattribution class in a new costume. Uniqueness is the whole safety property: exactly one
proof entry may end with the cited segments, and two matches refuse because the claim then names no file.
*/
/** Segment-boundary suffix match: `executor/foo.ts` names `packages/engine/src/executor/foo.ts`, never `myexecutor/foo.ts`. */
function suffixMatchesIn(citedPath: string, candidates: readonly string[]): string[] {
  const needle = `/${citedPath}`;
  return candidates.filter((entry) => entry === citedPath || entry.endsWith(needle));
}

/*
FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345, measured on RUFU-707):
A claim written from a TypeScript ESM source tree names the module specifier, not the file on disk: source
imports carry `.js` while the tree carries `.ts`. RUFU-707's summary named
`execution/step-session-executor.js` for the tracked `packages/engine/src/execution/step-session-executor.ts`
and the door answered "not present on the integration ref", which is a sentence about a WRITING convention
being read as a statement about delivery. These are the only aliases the language's own resolution rules
license, in one direction only (a specifier resolving to a source file). A `.js` path that is genuinely
tracked stays satisfied by rung 1's literal `cat-file` check, so an alias never overrides what the repository
actually contains, and a path with no source sibling at all keeps its refusal.
*/
const IMPORT_EXTENSION_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/** Import-specifier → tracked-source variants of a cited path, in the order they should be tried. */
function importExtensionVariants(citedPath: string): string[] {
  const match = /\.(js|jsx|mjs|cjs)$/.exec(citedPath);
  if (!match) return [];
  const stem = citedPath.slice(0, citedPath.length - match[0].length);
  return (IMPORT_EXTENSION_ALIASES[`.${match[1]}`] ?? []).map((variant) => `${stem}${variant}`);
}

/*
FNXC:CompletionClaimEvidence 2026-12-05-18:35 (RUFU-780):
Rung 5's proof source, asked lazily and at most once per finalize: it runs only after a citation failed the
literal ref check, `landedFiles`, the ignorable check and rung 4, and only for a landing the merge lane proved
into a no-op. A died read reports WHICH bound stopped it, from the existing closed vocabulary, so the caller
defers instead of refusing; git's prose never travels.
*/
async function listTrackedFilesOnRef(
  repoDir: string,
  integrationRef: string,
  timeoutMs: number,
): Promise<{ files: string[]; unavailable?: CompletionClaimProbeReason }> {
  const run = await gitProbe(
    repoDir,
    ["ls-tree", "-r", "--name-only", "--", `refs/heads/${integrationRef}`],
    timeoutMs,
  );
  if (run.code === null) {
    return { files: [], unavailable: run.killed ? "probe-timeout" : "probe-spawn-failed" };
  }
  if (run.code !== 0) return { files: [], unavailable: "integration-ref-missing" };
  return { files: run.stdout.split("\n").map((line) => line.trim()).filter(Boolean) };
}

/** Prefix-tolerant SHA comparison: a claim may cite 9 chars while the row records 40. */function sameSha(a: string | undefined, b: string | undefined): boolean {
  const left = a?.trim().toLowerCase();
  const right = b?.trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

export interface CompletionClaimEvidenceResolution {
  /** `retry` = a probe could not be evaluated, so nothing was learned and nothing may be refused. */
  disposition: "resolved" | "retry";
  findings: CompletionClaimFinding[];
  /** Why a retry happened; a fixed token, never git stderr. */
  reason?: CompletionClaimProbeReason;
  /** Count of cited SHAs corroborated directly on the ref (rung A + rung B). */
  shaOnIntegrationRefCount: number;
  /** Count of cited SHAs corroborated only through the squash landing proof (rung C). */
  squashCorroboratedCount: number;
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654): path citations the File Scope anchor set aside
  as NOT claims. Zero whenever no anchor applied, so a suppression stays countable instead of silent — the
  same discipline every corroboration arm follows.
  */
  outOfScopePathCount: number;
}

export interface CompletionClaimEvidenceResolveInput {
  /** Repository root to resolve citations in. For a workspace card this is a SUB-repo root. */
  repoDir: string;
  /**
   * Integration ref to corroborate against. ABSENT means existence-only (door A): a pre-merge claim
   * legitimately cites its own branch commits, which a squash land never makes ancestral to the ref.
   */
  integrationRef?: string;
  shas: string[];
  paths: string[];
  /** Files this card's landing recorded as delivered (satisfies a path the ref listing cannot see). */
  landedFiles?: string[];
  taskId?: string;
  taskBranch?: string;
  lineageId?: string;
  /** The recorded landed commit (`mergeDetails.commitSha`) — rung C's primary proof candidate. */
  landedSha?: string;
  /*
  FNXC:CompletionClaimEvidence 2026-12-05-18:35 (RUFU-780):
  Set ONLY when the merge lane itself proved the landing to be a no-op: `mergeDetails.noOpMerge === true`
together with `mergeConfirmed === true`, i.e. git measured the branch's net delta against the integration ref
as EMPTY. That is already a containment proof — every byte the card would have landed is on the ref — and a
no-op records neither `commitSha` nor `landedFiles`, so rung 4 has zero proof entries and could corroborate
nothing for any citation.

  Measured on RUFU-780: landing `{ noOpMerge: true, noOpReason: "no-net-changes", mergeConfirmed: true }`, the
deliverable `packages/cli/src/commands/task-text-intake.ts` and `.changeset/rufu-780-cli-text-intake.md` both
on `main`, and the door still refused NINE citations (`merge_retries` 3, re-refused at 17:16Z AFTER the
RUFU-1345 suffix rung was deployed at 17:07Z). Under this flag the path question resolves against the ref's
tracked tree (rung 5) and every remaining answer is a non-blocking, countable note; the summary is persisted
at completion and re-read byte-for-byte on every re-probe, so a blocking refusal over its wording is a wait
that nobody in the loop can discharge.

  Unreachable for a card that landed nothing: the RUFU-355 fabrication shape (`mergeDetails` absent) is not a
proven no-op, so an unmatched path there keeps its full blocking force.
  */
  landingIsProvenNoOp?: boolean;
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654, operator choice A): the card's declared `## File
  Scope` patterns, read through `readDeclaredFileScopeAnchor`. ABSENT or EMPTY means no anchor: every
  harvested path stays a claim and the corroboration ladder runs exactly as before this card. A non-empty
  anchor restricts WHICH paths are claims (declared path, declared parent directory, or glob match); it
  never weakens the ladder for the claims the card did make, and it never touches the SHA arm.
  */
  declaredScopePatterns?: string[];
  /** Card birth, forwarded to the trailer scan so a recycled id cannot borrow an old landing. */
  taskCreatedAt?: string | number;
  timeoutMs?: number;
}

/**
 * Resolve every citation in a claim against the repository. Findings name only what failed; an
 * unresolvable SHA and a path that is nowhere on the ref are blocking, while a SHA corroborated through
 * the squash landing proof is a non-blocking note.
 */
export async function resolveCompletionClaimEvidence(
  input: CompletionClaimEvidenceResolveInput,
): Promise<CompletionClaimEvidenceResolution> {
  const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS;
  const findings: CompletionClaimFinding[] = [];
  let shaOnIntegrationRefCount = 0;
  let squashCorroboratedCount = 0;
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654, operator choice A): the File Scope anchor. An
  empty or absent list means NO anchor — every harvested path stays a claim and the ladder below runs
  byte-identically to the pre-anchor guard. A non-empty anchor decides only WHICH cited paths are claims;
  the corroboration of a claim never consults the scope, so nothing the card did claim is weakened.
  */
  const anchorScope = (input.declaredScopePatterns ?? []).map((pattern) => pattern.trim()).filter(Boolean);
  let outOfScopePathCount = 0;

  /*
  FNXC:LaneLegHonesty 2026-12-03-09:05 (RUFU-484, after RUFU-425):
  Measure the repository, do not assume it. `git` resolves upward, so a probe run at a folder that is not
  itself a repository still SUCCEEDS and describes the enclosing checkout — the shape that once made a
  verification gate report a green suite run in an empty directory. A claim-evidence door that inherited
  that read would answer findings about some other repository, so the ownership of `repoDir` is proven
  (and the integration ref proven to exist) before a single citation is asked about. Anything the probe
  cannot answer is `retry`, which proceeds on today's rules instead of refusing over an unmeasurable tree.
  */
  const declaredToplevel = await probeLine(input.repoDir, ["rev-parse", "--show-toplevel"], timeoutMs);
  if (declaredToplevel === undefined) {
    return {
      disposition: "retry",
      findings,
      reason: "probe-spawn-failed",
      shaOnIntegrationRefCount,
      squashCorroboratedCount,
      outOfScopePathCount,
    };
  }
  const [toplevel, toplevelCanonical] = await Promise.all([
    realpath(input.repoDir).catch(() => null),
    realpath(declaredToplevel).catch(() => declaredToplevel),
  ]);
  if (toplevel === null || toplevelCanonical !== toplevel) {
    return {
      disposition: "retry",
      findings,
      reason: "repository-not-own-toplevel",
      shaOnIntegrationRefCount,
      squashCorroboratedCount,
      outOfScopePathCount,
    };
  }

  const intRef = input.integrationRef?.trim();
  if (intRef) {
    const refReadable = await probeBoolean(input.repoDir, ["rev-parse", "--verify", `refs/heads/${intRef}`], timeoutMs);
    if (refReadable.kind === "unavailable") {
      return {
        disposition: "retry",
        findings,
        reason: refReadable.reason,
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
    if (refReadable.kind === "no") {
      return {
        disposition: "retry",
        findings,
        reason: "integration-ref-missing",
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
  }

  const landedFileSet = new Set((input.landedFiles ?? []).map((file) => file.trim()).filter(Boolean));

  /*
  FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345, measured on RUFU-707):
  The ref's tracked tree becomes a SECOND, independent read of the same fact — does the cited deliverable exist
  in the delivered tree — so it is hoisted to one lazy, shared read asked at most once per finalize (rung 5 for
  a proven no-op, rung 6 for a citation no real landing's proof list can name). A died read defers through the
  existing closed vocabulary; git's prose never travels.
  */
  let refTreeFiles: Promise<{ files: string[]; unavailable?: CompletionClaimProbeReason }> | undefined;
  const readRefTree = (): Promise<{ files: string[]; unavailable?: CompletionClaimProbeReason }> => {
    if (!intRef) return Promise.resolve({ files: [] });
    if (!refTreeFiles) refTreeFiles = listTrackedFilesOnRef(input.repoDir, intRef, timeoutMs);
    return refTreeFiles;
  };

  /*
  FNXC:CompletionClaimEvidence 2026-12-05-14:40 (RUFU-1345):
  The second proof source is the recorded landed commit's OWN file list, so a recovery pass that calls the
  door with `landedFiles: []` but a real `mergeDetails.commitSha` can still corroborate a package-relative
  citation. Lazy and asked once per resolution: a pass whose citations all match literally never pays the
  subprocess, and an absent `landedSha` never forks one at all.
  */
  let landedCommitFiles: Promise<string[]> | undefined;
  const readLandedCommitFiles = (): Promise<string[]> => {
    if (!input.landedSha) return Promise.resolve([]);
    if (!landedCommitFiles) {
      landedCommitFiles = probeLine(
        input.repoDir,
        ["show", "--name-only", "--format=", input.landedSha],
        timeoutMs,
      ).then((out) => (out ? out.split("\n").map((line) => line.trim()).filter(Boolean) : []));
    }
    return landedCommitFiles;
  };

  /*
  Rung C is computed ONCE per call: the card's proven landed commit. `findProvenLandedCommit` is the
  repo's canonical squash landing proof and already owns the merge-base-bounded scan range, the
  task-creation-time window the scan degrades to once the branch is cleaned up (which is exactly
  finalize-time), and the revert-boundary guard. Re-implementing a trailer scan here would be a second
  opinion about the same git fact, which is the disagreement this codebase keeps paying for.
  */
  const landedCommit = intRef && input.taskId
    ? await findProvenLandedCommit(
        input.repoDir,
        intRef,
        input.landedSha,
        input.taskId,
        input.taskBranch,
        undefined,
        input.taskCreatedAt,
      ).catch(() => undefined)
    : undefined;

  for (const sha of input.shas) {
    // Rung A — existence. A token that names no commit object is a fabricated citation, blocking at both doors.
    const exists = await probeBoolean(input.repoDir, ["cat-file", "-e", `${sha}^{commit}`], timeoutMs);
    if (exists.kind === "unavailable") {
      return {
        disposition: "retry",
        findings,
        reason: exists.reason,
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
    if (exists.kind === "no") {
      findings.push({ code: "sha-unresolvable", blocking: true, sha });
      continue;
    }
    if (!intRef) {
      // Door A's question stops at existence; reachability is door B's, with the corroboration ladder.
      shaOnIntegrationRefCount += 1;
      continue;
    }
    // Rung B — direct reachability. FALSE for an honest squash-landed card's own pre-squash commits.
    const ancestor = await probeBoolean(
      input.repoDir,
      ["merge-base", "--is-ancestor", sha, `refs/heads/${intRef}`],
      timeoutMs,
    );
    if (ancestor.kind === "unavailable") {
      return {
        disposition: "retry",
        findings,
        reason: ancestor.reason,
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
    if (ancestor.kind === "yes") {
      shaOnIntegrationRefCount += 1;
      findings.push({ code: "sha-on-integration-ref", blocking: false, sha });
      continue;
    }
    // Rung C — the squash landing proof, then this card's ownership of the cited commit.
    if (!landedCommit) {
      findings.push({ code: "sha-not-on-integration-ref", blocking: true, sha });
      continue;
    }
    if (sameSha(sha, landedCommit) || sameSha(sha, input.landedSha)) {
      squashCorroboratedCount += 1;
      findings.push({ code: "sha-landed-via-squash", blocking: false, sha });
      continue;
    }
    const facts = await readCommitOwnershipFacts(input.repoDir, sha).catch(() => null);
    if (!facts) {
      // The commit exists (rung A) but its identity cannot be read: nothing was learned, so refuse nothing.
      return {
        disposition: "retry",
        findings,
        reason: "probe-spawn-failed",
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
    const taskCreatedAtMs = input.taskCreatedAt === undefined
      ? null
      : Number(new Date(input.taskCreatedAt).getTime()) || null;
    const ownership = getCommitTaskOwnership(
      input.taskId ?? "",
      input.lineageId,
      facts.subject,
      facts.body,
      { taskCreatedAtMs, committerEpochMs: facts.committerEpochMs },
    );
    if (ownership.owned) {
      squashCorroboratedCount += 1;
      findings.push({ code: "sha-landed-via-squash", blocking: false, sha });
    } else {
      // A foreign trailer or a prose-only mention is NOT corroboration (the 2026-05-23 misattribution class).
      findings.push({ code: "sha-not-on-integration-ref", blocking: true, sha });
    }
  }

  for (const citedPath of input.paths) {
    /*
    FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
    Paths are door B's question. Without an integration ref there is nothing to check a path AGAINST — the
    probe would literally ask git for `refs/heads/undefined:<path>`, fail, and refuse an honest
    `fn_task_done` for naming a file it really did write. Intake therefore answers only "do the cited
    commits exist?" and leaves the path question to the finalize door, which re-reads the persisted claim.
    */
    if (!intRef) continue;
    /*
    FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654): the anchor gate. A path outside the card's
    declared `## File Scope` is not a delivery claim — it is skipped before any rung runs, so it is neither
    corroborated nor refused. Only the count moves: a suppression that is invisible is the RUFU-372 silence
    class this codebase keeps refusing to ship.
    */
    if (anchorScope.length > 0 && !citedPathIsDeclaredInFileScope(citedPath, anchorScope)) {
      outOfScopePathCount += 1;
      continue;
    }
    const onRef = await probeBoolean(input.repoDir, ["cat-file", "-e", `refs/heads/${intRef}:${citedPath}`], timeoutMs);
    if (onRef.kind === "unavailable") {
      return {
        disposition: "retry",
        findings,
        reason: onRef.reason,
        shaOnIntegrationRefCount,
        squashCorroboratedCount,
        outOfScopePathCount,
      };
    }
    if (onRef.kind === "yes") continue;
    // A landed-then-deleted deliverable is corroborated by the landing's own recorded file list.
    if (landedFileSet.has(citedPath)) continue;
    /*
    A forensic deliverable the repository can never carry (`.fusion/tasks/**` evidence files, worktrees,
    generated dist) cannot be checked on a ref, so the ignore index is asked instead of the ref. Demanding
    one on `main` would refuse honest claims about exactly the artifacts a card is told to produce.
    */
    const ignored = await probeBoolean(input.repoDir, ["check-ignore", "-q", citedPath], timeoutMs);
    if (ignored.kind === "yes") continue;
    /*
    Rung 4 (RUFU-1345): the landing's own recorded proof, matched by segment-boundary suffix. `landedFiles`
    and the landed commit's file list are both statements about THIS card's delivery, so a unique match here
    corroborates without ever asking the repository what files it happens to contain.

    FNXC:CompletionClaimEvidence 2026-12-06-12:33 (RUFU-1345):
    The union is DEDUPLICATED, and the count it feeds is a count of DISTINCT files. The finalize door always
    forwards both sources (`mergeDetails.landedFiles` and `mergeDetails.commitSha`), and for a real land those
    two lists are the same paths — measured on RUFU-528 after its 11:08Z squash (`git show --name-only
    7910a3ca3a` vs the recorded `landedFiles`: 28 paths, byte-identical). A concatenated list therefore held
    every deliverable exactly twice, `matches.length > 1` fired for a citation naming exactly one file, and
    rung 4's own excuse became the blocking `path-suffix-ambiguous` refusal it was authored to remove — six
    of RUFU-528's ten refused citations were that shape. Ambiguity means two different files, so set
    semantics are the fix, never a widened threshold.
    */
    const proofEntries = Array.from(new Set([...landedFileSet, ...await readLandedCommitFiles()]));
    if (proofEntries.length > 0) {
      const matches = suffixMatchesIn(citedPath, proofEntries);
      if (matches.length === 1) {
        findings.push({ code: "path-landed-via-suffix", blocking: false, path: citedPath });
        continue;
      }
      if (matches.length > 1) {
        findings.push({ code: "path-suffix-ambiguous", blocking: true, path: citedPath });
        continue;
      }
    }
    /*
    Rung 5 (RUFU-780): the integration ref's OWN tracked tree, consulted only for a landing the merge lane
    proved into a no-op. Rung 4's ban on a free-path match over the repository stands for every real landing:
    there the card's own `landedFiles` is the bound, and a free match would let a citation name another card's
    file (the RUFU-484 misattribution class). A no-op landing records no such bound while git has already
    stated the containment verdict, so the only question git can still answer is whether the ref names the
    cited trailing segments — and whatever it answers is recorded, never refused.
    */
    if (input.landingIsProvenNoOp) {
      const refTree = await readRefTree();
      if (refTree.unavailable) {
        return {
          disposition: "retry",
          findings,
          reason: refTree.unavailable,
          shaOnIntegrationRefCount,
          squashCorroboratedCount,
          outOfScopePathCount,
        };
      }
      findings.push({
        code: suffixMatchesIn(citedPath, refTree.files).length === 1
          ? "path-landed-via-ref-suffix"
          : "path-unmatched-on-noop-landing",
        blocking: false,
        path: citedPath,
      });
      continue;
    }
    /*
    Rung 6 (RUFU-1345): a citation the ladder could not corroborate from the landing's own recorded proof.
    Reached only after rung 1's literal ref check, `landedFiles`, the ignore index, and rung 4's proof-entry
    suffix have all refused it, and gated by ONE further condition that is not the wording of the claim:
    the card's OWN landing must be proven on this ref — `landedCommit`, rung C's canonical squash proof, REUSED
    rather than re-derived. That is RUFU-1345's "bound the match to evidence, never to a free path", and the
    bound is git's containment verdict: without a proven landing the ref's tree would be somebody ELSE's
    delivery, and a card could corroborate a citation with work it never did — the RUFU-484 misattribution
    class verbatim. With it, the remaining question is only whether the claim names something the delivered
    tree actually contains, which is a wording question, not a delivery question.
    The two citation shapes it fixes were both measured on this board within three days:
      • A package-relative citation (`__tests__/executor-test-helpers.ts`, `types/task/task-log.ts`) that no
        root-relative literal check and no recorded list can name, while the ref tracks exactly one file there.
      • A DELTA landing. `landedFiles` is the squash's net delta against an integration ref that may ALREADY
        carry this card's earlier work — RUFU-707 landed 3 files on 2026-12-07 while its own `e80a71c3d4`
        (2026-10-22) had already put the six production sites and both guard tests on `main`. A summary that
        truthfully describes the whole delivery then cites real, delivered files that no proof list of THIS
        landing can name. RUFU-1345's own text does not name this shape; a fix restricted to suffix matching
        over `landedFiles` would still refuse it.
    Uniqueness carries the remaining safety property: exactly one tracked file may end with the cited segments,
    so the citation names a deliverable the repository itself places in the delivered tree. Two distinct matches
    refuse, and a basename-only claim is never weaker than it was — ambiguity from the ref is ADDED to the
    landing's own ambiguity and refuses through the same code.
    */
    if (landedCommit !== undefined) {
      const refTree = await readRefTree();
      if (refTree.unavailable) {
        return {
          disposition: "retry",
          findings,
          reason: refTree.unavailable,
          shaOnIntegrationRefCount,
          squashCorroboratedCount,
          outOfScopePathCount,
        };
      }
      const exact = suffixMatchesIn(citedPath, refTree.files);
      if (exact.length === 1) {
        findings.push({ code: "path-corroborated-on-integration-ref", blocking: false, path: citedPath });
        continue;
      }
      const variants = importExtensionVariants(citedPath).flatMap((variant) => suffixMatchesIn(variant, refTree.files));
      if (variants.length === 1) {
        findings.push({ code: "path-extension-variant-on-integration-ref", blocking: false, path: citedPath });
        continue;
      }
      if (exact.length > 1 || variants.length > 1) {
        findings.push({ code: "path-suffix-ambiguous", blocking: true, path: citedPath, ambiguousOnRef: true });
        continue;
      }
    }
    findings.push({ code: "path-not-on-integration-ref", blocking: true, path: citedPath });
  }

  return {
    disposition: "resolved",
    findings,
    shaOnIntegrationRefCount,
    squashCorroboratedCount,
    outOfScopePathCount,
  };
}

export type CompletionClaimEvidenceGuardOutcome =
  /** The claim cites nothing checkable: zero git, zero writes, byte-identical to today. */
  | { disposition: "inert" }
  /** Every citation corroborated. Safe to record delivery. */
  | { disposition: "allow"; findings: CompletionClaimFinding[]; squashCorroboratedCount: number }
  /** A probe could not be evaluated: proceed on today's rules and record the abstention. */
  | { disposition: "retry"; reason: CompletionClaimProbeReason }
  /** A citation failed corroboration. The refusal is recorded; the caller stops and says nothing else. */
  | { disposition: "held"; findings: CompletionClaimFinding[]; refusal: string; claimFingerprint: string };

export interface CompletionClaimEvidenceGuardInput {
  store: TaskStore;
  task: Task;
  /** The claim text under test: `fn_task_done`'s `params.summary`, or the persisted `task.summary`. */
  claimText: string | undefined;
  repoDir: string;
  /** Absent = existence-only (door A). */
  integrationRef?: string;
  landedFiles?: string[];
  /** `mergeDetails.commitSha` — the landing's own recorded commit, rung C's primary candidate. */
  landedSha?: string;
  /** Proven no-op landing (`mergeDetails.noOpMerge` with `mergeConfirmed`) — the only gate on rung 5. */
  landingIsProvenNoOp?: boolean;
  source: CompletionClaimEvidenceSource;
  /** The lane's merge-generation fence; a refusal's History row is a row write like any other. */
  fence?: MergeWriteFence;
  /** Optional mailbox. A missing or stalling store reports `unavailable` and cannot change the refusal. */
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
  timeoutMs?: number;
  /** Injectable clock so the notice cooldown bucket is testable. */
  now?: number;
}

/** First 12 hex chars of the claim's sha256 — the citation-free identity of one claim. */
export function completionClaimFingerprint(claimText: string): string {
  return createHash("sha256").update(claimText).digest("hex").slice(0, 12);
}

/** Count findings per code, with only the nonzero arms written so the audit object is bounded by construction. */
function countFindingsByCode(findings: CompletionClaimFinding[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const finding of findings) {
    counts[finding.code] = (counts[finding.code] ?? 0) + 1;
  }
  return counts;
}

/** The refusal sentence: blocking items only, each naming the rung that failed, so a reader can tell "does not exist" from "exists but is not this card's landed work". */
export function buildCompletionClaimRefusalSentence(findings: CompletionClaimFinding[]): string {
  const blocking = findings.filter((finding) => finding.blocking);
  const items = blocking.map((finding) => {
    if (finding.code === "sha-unresolvable") return `commit ${finding.sha} (does not resolve in this repository)`;
    if (finding.code === "sha-not-on-integration-ref") {
      return `commit ${finding.sha} (a real commit, but not on the integration ref and not this card's proven landed work)`;
    }
    if (finding.code === "path-suffix-ambiguous") {
      // Two ambiguities, two honest sentences: WHICH set holds the several files is what the reader must learn.
      return finding.ambiguousOnRef
        ? `path ${finding.path} (several distinct files that the integration ref tracks end with these segments, so the claim names no single file — cite the full repository-relative path)`
        : `path ${finding.path} (its trailing segments match several files this card landed, so the claim names no single file — cite the full repository-relative path)`;
    }
    return `path ${finding.path} (not present on the integration ref, not a recorded landed file, and not an ignorable artifact)`;
  });
  return `${COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX} ${items.join("; ")}`;
}

/*
FNXC:CompletionClaimEvidence 2026-12-05-18:40 (RUFU-780):
Read from the task row rather than passed by each lane: the verdict is a fact about the landing, and a lane
that forgot to forward it would put a delivered card back into the refusal loop this rung removes. BOTH keys
are required — `noOpMerge` alone is a claim that the merge found nothing to do, and `mergeConfirmed` alone is
a claim that a merge finished; only the pair is git's statement that the card's content is contained on the
integration ref. `mergeTargetBranch` is the ref the caller corroborates against, so the pair is never read as
containment in some ref the door is not checking.
*/
export function hasProvenNoOpLanding(task: Task): boolean {
  const details = task.mergeDetails;
  return details?.noOpMerge === true && details.mergeConfirmed === true;
}

/** The mailbox key: one notice per (card, claim, cooldown window) — an unchanged refusal is not re-announced per probe. */
export function completionClaimNoticeKey(taskId: string, claimFingerprint: string, now: number): string {
  const bucket = Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS);
  return `system:completion-claim-evidence:${taskId}:${claimFingerprint}:${bucket}`;
}

/**
 * Validate a completion claim's citations, and make a refusal durable and legible where a human reads it.
 * Writes NO task status, NO column move, and NO `mergeDetails` mutation on any disposition.
 */
export async function enforceCompletionClaimEvidence(
  input: CompletionClaimEvidenceGuardInput,
): Promise<CompletionClaimEvidenceGuardOutcome> {
  const claimText = input.claimText?.trim() ?? "";
  if (!claimText) return { disposition: "inert" };
  const { shas, paths } = extractCompletionClaimCitations(claimText);
  if (shas.length === 0 && paths.length === 0) return { disposition: "inert" };

  /*
  FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654): resolve the anchor ONCE per claim, from the
  card's own declared scope. A door that forgot to forward it would anchor nothing and refuse read-only
  citations again; `readDeclaredFileScopeAnchor` owns the fail-closed rule (no scope, scopeOverride, or an
  unreadable read = no anchor = today's behaviour).
  */
  const declaredScopePatterns = await readDeclaredFileScopeAnchor(input.store, input.task);

  const resolution = await resolveCompletionClaimEvidence({
    repoDir: input.repoDir,
    ...(input.integrationRef ? { integrationRef: input.integrationRef } : {}),
    shas,
    paths,
    landedFiles: input.landedFiles,
    taskId: input.task.id,
    ...(input.task.branch ? { taskBranch: input.task.branch } : {}),
    ...(input.task.lineageId ? { lineageId: input.task.lineageId } : {}),
    ...(input.landedSha ? { landedSha: input.landedSha } : {}),
    landingIsProvenNoOp: input.landingIsProvenNoOp ?? hasProvenNoOpLanding(input.task),
    ...(declaredScopePatterns && declaredScopePatterns.length > 0
      ? { declaredScopePatterns }
      : {}),
    taskCreatedAt: input.task.createdAt,
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });

  if (resolution.disposition === "retry") {
    emitCompletionClaimAudit(input.store, input, {
      outcome: "deferred",
      findingCounts: {},
      resolution,
      citationCounts: { shas: shas.length, paths: paths.length },
      claimFingerprint: completionClaimFingerprint(claimText),
      notice: "unavailable",
    });
    return { disposition: "retry", reason: resolution.reason ?? "probe-unavailable" };
  }

  const claimFingerprint = completionClaimFingerprint(claimText);
  const blocking = resolution.findings.filter((finding) => finding.blocking);
  if (blocking.length === 0) {
    return {
      disposition: "allow",
      findings: resolution.findings,
      squashCorroboratedCount: resolution.squashCorroboratedCount,
    };
  }

  const refusal = buildCompletionClaimRefusalSentence(resolution.findings);
  /*
  FNXC:DiagnosticLogDedupe 2026-12-03-09:23 (RUFU-484):
  The card's own History is the surface an operator actually reads and the ONLY evidence the stranded-completed
  provenance reader scans (it reads log actions, never `task.error`), so a refusal that exists solely on an
  audit row is as unreadable as no refusal — but the card-facing half is window-deduped per (card, claim) while
  the audit row records EVERY refused attempt. An auto-merge retry loop finalizes on a schedule, and an
  undeduped sentence per attempt is the RUFU-372 shape (~3/min/card) landing in the card's own history; the
  aggregate stays countable from the rows. The key carries the claim fingerprint, so a corrected claim that is
  refused again is a NEW episode and announces itself rather than being swallowed by the previous one.
  */
  const writeHistory = () => logDiagnosticOnce(input.store, input.task.id, {
    action: refusal,
    dedupeKey: `completion-claim-evidence:${input.task.id}:${claimFingerprint}`,
    windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
    onWarn: () => undefined,
  }).then(() => undefined);
  if (input.fence) await input.fence.write("log", writeHistory);
  else await writeHistory();

  let notice: MailboxNoticeOutcome = "unavailable";
  if (input.source === "delivery-finalize") {
    notice = await deliverMailboxMessageOnce(
      input.messageStore ?? undefined,
      {
        fromId: "system",
        fromType: "system",
        toId: DASHBOARD_USER_ID,
        toType: "user",
        type: "system",
        content: `A completion claim for ${input.task.id} cites evidence this repository cannot corroborate.`
          + ` ${refusal.replace(COMPLETION_CLAIM_EVIDENCE_REFUSAL_PREFIX, "The claim states:")}.`
          + ` The card is held where it is — nothing was merged, closed, or failed — and needs a human decision.`,
        metadata: {
          kind: "completion-claim-evidence",
          taskId: input.task.id,
          source: input.source,
          claimFingerprint,
        },
      },
      completionClaimNoticeKey(input.task.id, claimFingerprint, input.now ?? Date.now()),
    );
  }

  emitCompletionClaimAudit(input.store, input, {
    outcome: "refused",
    findingCounts: countFindingsByCode(resolution.findings),
    resolution,
    citationCounts: { shas: shas.length, paths: paths.length },
    claimFingerprint,
    notice,
  });

  return { disposition: "held", findings: resolution.findings, refusal, claimFingerprint };
}

/** Bounded, ids/counts/enums-only audit row. A hostile or absent sink cannot change the refusal. */
function emitCompletionClaimAudit(
  store: TaskStore,
  input: CompletionClaimEvidenceGuardInput,
  args: {
    outcome: "refused" | "deferred";
    findingCounts: Record<string, number>;
    resolution: CompletionClaimEvidenceResolution;
    citationCounts: { shas: number; paths: number };
    claimFingerprint: string;
    notice: MailboxNoticeOutcome;
  },
): void {
  const blocking = args.resolution.findings.filter((finding) => finding.blocking);
  void emitBoundedRunAudit(store, {
    taskId: input.task.id,
    agentId: COMPLETION_CLAIM_AUDIT_AGENT_ID,
    runId: generateSyntheticRunId("completion-claim-evidence", input.task.id),
    domain: "database",
    mutationType: COMPLETION_CLAIM_EVIDENCE_EVENT as DatabaseMutationType,
    target: input.task.id,
    metadata: {
      taskId: input.task.id,
      source: input.source,
      outcome: args.outcome,
      claimFingerprint: args.claimFingerprint,
      citedShaCount: args.citationCounts.shas,
      citedPathCount: args.citationCounts.paths,
      shaUnresolvableCount: args.findingCounts["sha-unresolvable"] ?? 0,
      shaNotOnIntegrationRefCount: args.findingCounts["sha-not-on-integration-ref"] ?? 0,
      shaLandedViaSquashCount: args.findingCounts["sha-landed-via-squash"] ?? 0,
      pathNotOnIntegrationRefCount: args.findingCounts["path-not-on-integration-ref"] ?? 0,
      // FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345): every corroboration arm is countable, so a
      // loosened rung is measurable — the honest success metric is the blocking count FALLING, never silence.
      pathLandedViaSuffixCount: args.findingCounts["path-landed-via-suffix"] ?? 0,
      pathSuffixAmbiguousCount: args.findingCounts["path-suffix-ambiguous"] ?? 0,
      pathLandedViaRefSuffixCount: args.findingCounts["path-landed-via-ref-suffix"] ?? 0,
      pathUnmatchedOnNoOpLandingCount: args.findingCounts["path-unmatched-on-noop-landing"] ?? 0,
      pathCorroboratedOnIntegrationRefCount: args.findingCounts["path-corroborated-on-integration-ref"] ?? 0,
      pathExtensionVariantOnIntegrationRefCount: args.findingCounts["path-extension-variant-on-integration-ref"] ?? 0,
      shaOnIntegrationRefCount: args.resolution.shaOnIntegrationRefCount,
      squashCorroboratedCount: args.resolution.squashCorroboratedCount,
      // FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654): suppressed non-claims are countable, never silent.
      pathOutsideDeclaredScopeCount: args.resolution.outOfScopePathCount,
      blockingFindingCount: blocking.length,
      refusedShas: blocking.filter((finding) => finding.sha).map((finding) => finding.sha!).slice(0, AUDIT_CITATION_LIST_CAP),
      refusedPaths: blocking.filter((finding) => finding.path).map((finding) => finding.path!).slice(0, AUDIT_CITATION_LIST_CAP),
      ...(input.integrationRef ? { integrationRef: input.integrationRef } : {}),
      ...(args.outcome === "deferred" ? { reason: args.resolution.reason ?? "probe-unavailable" } : {}),
      notice: args.notice,
    },
  });
}

/**
 * Door B's precondition, stated in one place so every finalize lane asks the same question about the same
 * three facts: a repository root, an integration ref, and a card whose claims are single-repository.
 *
 * Workspace cards are skipped deliberately: the workspace ROOT is not a git repository, so a probe there
 * is the RUFU-425 shape that measures the enclosing checkout, and per-sub-repo claim evidence is named
 * follow-up work rather than silently guessed at here.
 */
export function completionClaimDoorApplies(task: Task, rootDir: string | undefined, integrationRef: string | undefined): boolean {
  return Boolean(rootDir?.trim() && integrationRef?.trim()) && !isWorkspaceTask(task);
}
