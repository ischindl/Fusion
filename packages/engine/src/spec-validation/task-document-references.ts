import { access } from "node:fs/promises";
import { join } from "node:path";
import { matchStepHeadings, declaresNewArtifactMarker, ARTIFACT_MARKER_GRAMMAR } from "@fusion/core";
import { extractSection } from "../execution/step-session-executor.js";

export interface DanglingTaskDocReference {
  path: string;
  sections: string[];
}

export interface DetectDanglingOptions {
  rootDir: string;
  taskId: string;
  existsImpl?: (absPath: string) => Promise<boolean>;
}

const TASK_PATH_REGEX = /\.fusion\/tasks\/[A-Z0-9]+(?:-[A-Z0-9]+)*\/[^\s`'"\]]+/g;

/*
FNXC:SpecValidationPathTail 2026-11-08-03:06 (RUFU-485):
The tail class is terminal punctuation, not part of the cited file name. It already carried the ASCII
spread (backtick, brackets, parens, braces, quotes, comma, dot, semicolon, colon, bang, question mark)
because a spec sentence writes `` `…/notes.md`, `` and the trailing `.` of the sentence is not the file's.

It did not carry U+2026, the single-character ellipsis, and that omission cost three identical planning
refusals on RUFU-482: the planner wrote a scanned-section note pointing at the card's own task folder as
`.fusion/tasks/RUFU-482/…`, the capture class accepts any non-space character after the last slash, so
the "file part" of the token was the ellipsis itself — a token that cannot be read as a file name at all.
It is not a whitelisted sibling artifact, it does not exist on disk, so the checker REVISEd a spec whose
only sin was prose. Every planner regeneration produced the same sentence from the same input, so each of
the three attempts burned a session and failed on the same diagnostic.

The fix is the tail, exactly like the ASCII `...` that was always tolerated: strip a run of U+2026 and the
token normalizes to its containing directory, which exists, so a directory note stops being a reference to
a file. Deliberately NOT changed: `TASK_PATH_REGEX`, the sibling-name whitelist, the `(new)` artifact
exception, and the two-section scan scope. An ellipsis INSIDE a path segment (`notes…list.md`) stays
flagged — that token still claims to name a file, which is exactly what this checker exists to prove.
*/
const TERMINAL_PUNCTUATION_TAIL = /[`),.;:!?\]}'"\u2026]+$/;

function normalizePathToken(token: string): string {
  return token.replace(/^[`([{"']+/, "").replace(TERMINAL_PUNCTUATION_TAIL, "");
}

function collectTaskPaths(text: string): string[] {
  const matches = text.match(TASK_PATH_REGEX) ?? [];
  return matches.map(normalizePathToken);
}

function collectStepSections(stepsSection: string): Array<{ name: string; body: string }> {
  const sections: Array<{ name: string; body: string }> = [];
  /* FNXC:WorkflowSteps 2026-09-05-22:06: FN-9260 keeps dangling-reference attribution aligned with annotated step headings. */
  const headingMatches = matchStepHeadings(stepsSection);
  for (let i = 0; i < headingMatches.length; i += 1) {
    const heading = headingMatches[i];
    const end = i + 1 < headingMatches.length ? headingMatches[i + 1].index : stepsSection.length;
    sections.push({ name: `Step ${heading.headingNumber}`, body: stepsSection.slice(heading.headingLineEnd, end).trim() });
  }
  return sections;
}

/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
The exemption's RECOGNITION moved to the shared core definition; its SCOPE is deliberately untouched.
Unchanged on purpose, each named: `TASK_PATH_REGEX` and its capture class (widening it to reach a
bare gap-less marker changes what every citation token is - that spelling stays out of domain, verdict
unchanged), `TERMINAL_PUNCTUATION_TAIL`, `isSiblingArtifactName`, the two scanned sections, the
"an Artifacts block is only harvested inside a `### Step` body" block scope, the literal-string File
Scope set membership, `shouldSkipCandidate`, and the two-identical-verdict terminal bound downstream.
What changed: the whole-line `line.includes("(new)")` test is gone. It over-refused (the template's
`(new | modified)` and any qualified marker forfeited the exemption - the live RUFU-696 park) and
under-refused (every OTHER task-document path sharing the line was added to the produced set even
though nothing declared it new). Each path occurrence on an Artifacts line is now asked about the text
following THAT occurrence, so only the path the marker is anchored to is exempted.
The inline `**Artifacts:**` trigger line is now evaluated too: the board's own fast-template form
puts the declaration ON the trigger line (`**Artifacts:** \`file\` (new|modified)`), which the old
`continue` skipped before any marker could be read.
*/
function collectMarkerExemptPaths(line: string): string[] {
  const exempt: string[] = [];
  for (const match of line.matchAll(TASK_PATH_REGEX)) {
    const remainder = line.slice(match.index! + match[0].length);
    if (declaresNewArtifactMarker(remainder)) {
      exempt.push(normalizePathToken(match[0]));
    }
  }
  return exempt;
}

function collectProducedArtifacts(stepsSection: string): Set<string> {
  const produced = new Set<string>();
  for (const step of collectStepSections(stepsSection)) {
    let inArtifacts = false;
    for (const line of step.body.split("\n")) {
      const isArtifactsTrigger = line.trim().startsWith("**Artifacts:**");
      if (isArtifactsTrigger) {
        inArtifacts = true;
      } else if (inArtifacts && /^##|^###/.test(line.trim())) {
        inArtifacts = false;
      }
      if (!inArtifacts && !isArtifactsTrigger) continue;
      for (const token of collectMarkerExemptPaths(line)) {
        produced.add(token);
      }
    }
  }
  return produced;
}

function collectFileScopePaths(promptContent: string): Set<string> {
  const section = extractSection(promptContent, "File Scope");
  const paths = new Set<string>();
  for (const token of collectTaskPaths(section)) {
    paths.add(token);
  }
  return paths;
}

/*
FNXC:SpecValidationPathTail 2026-11-08-03:06 (RUFU-485):
The name list below (own PROMPT.md, own task.json, anything under attachments/) is what AGENTS.md
"Spec Generation Hygiene" tolerates without an existence proof, because those three forms are the ones a
spec legitimately re-reads from its OWN task folder.

FNXC:SpecValidationOwnership 2026-12-03-07:31 (RUFU-1320):
It used to tolerate those names in ANY card's folder, and that name-only match is what let a plan be
approved whose Step 0 commanded the executor to stop until a card that does not exist answered. Measured:
RUFU-1154's spec cited RUFU-1153's PROMPT.md as a hard preflight gate while GET /api/tasks/RUFU-1153
answers 404 and the card carries dependencies: [], so no structural edge explained the wait. The cited
name was whitelisted, so the path was never existence-checked at all — the whitelist short-circuited the
one check that could have caught it, and three planner passes reproduced the same dead gate because the
approved spec is the input to the next one.

A file name is not evidence that a path exists, and never was. Every exemption in `shouldSkipCandidate`
below is now behind ONE ownership gate, so a foreign task folder is settled by `existsImpl` like any
other citation: a reference to a real sibling card still passes (its directory is on disk) while a
reference to an absent one is refused by the existing REVISE diagnostic before plan review can approve
it. Deliberately unchanged: `TASK_PATH_REGEX`, the tail normalization, the `(new)` artifact exception
and the File Scope exception.

FNXC:SpecValidationOwnership 2026-12-04-00:52 (RUFU-1320):
The predicate used to be called `isWhitelistedSiblingArtifact` and took only a path — a scoping predicate
that never received the identity it claimed to scope by, which is the tell of this whole defect class.
The ownership test now lives in the caller, ahead of every exemption, and this function proves only the
file-name shape. It is deliberately NOT named `isOwnSiblingArtifact`: a name carrying "Own" would
re-commit the same sin by claiming a fact the function does not check. The doc comment states the
precondition instead. Behaviour is identical to the ownership-scoped guard it replaces: the `(new)` and
File Scope exemptions were already behind the same own-folder test, so the ONLY paths whose verdict
changes are foreign-folder `PROMPT.md`, `task.json`, and `attachments/*` paths, which become
existence-checked. No board read, task-id resolution, or store call belongs here — `existsImpl` is the
single source of truth for whether a path is there.
*/

/**
 * True when the path has one of the three task-artifact NAME shapes a spec re-reads from its own folder.
 * Proves nothing about existence and nothing about ownership: it is meaningful only behind the
 * own-folder gate in {@link shouldSkipCandidate}.
 */
function isSiblingArtifactName(path: string): boolean {
  return path.endsWith("/PROMPT.md") || path.endsWith("/task.json") || path.includes("/attachments/");
}

function shouldSkipCandidate(path: string, taskId: string, producedArtifacts: Set<string>, fileScopePaths: Set<string>): boolean {
  const thisTaskPrefix = `.fusion/tasks/${taskId}/`;
  // Ownership gate first: no exemption below reaches a path that is not in the citing card's own folder.
  if (!path.startsWith(thisTaskPrefix)) return false;
  if (isSiblingArtifactName(path)) return true;
  if (producedArtifacts.has(path)) return true;
  if (fileScopePaths.has(path)) return true;
  return false;
}

export async function detectDanglingTaskDocReferences(
  promptContent: string,
  opts: DetectDanglingOptions,
): Promise<DanglingTaskDocReference[]> {
  const existsImpl = opts.existsImpl ?? (async (absPath: string) => {
    try {
      await access(absPath);
      return true;
    } catch {
      return false;
    }
  });

  const contextSection = extractSection(promptContent, "Context to Read First");
  const stepsSection = extractSection(promptContent, "Steps");
  const producedArtifacts = collectProducedArtifacts(stepsSection);
  const fileScopePaths = collectFileScopePaths(promptContent);

  const references = new Map<string, Set<string>>();
  const addReferences = (sectionName: string, text: string) => {
    for (const path of collectTaskPaths(text)) {
      if (shouldSkipCandidate(path, opts.taskId, producedArtifacts, fileScopePaths)) continue;
      const sectionSet = references.get(path) ?? new Set<string>();
      sectionSet.add(sectionName);
      references.set(path, sectionSet);
    }
  };

  addReferences("Context to Read First", contextSection);
  addReferences("Steps", stepsSection);
  for (const step of collectStepSections(stepsSection)) {
    addReferences(step.name, step.body);
  }

  const dangling: DanglingTaskDocReference[] = [];
  for (const [path, sections] of references.entries()) {
    const absPath = join(opts.rootDir, path);
    if (await existsImpl(absPath)) continue;
    dangling.push({ path, sections: Array.from(sections).sort() });
  }

  return dangling.sort((a, b) => a.path.localeCompare(b.path));
}

export function formatDanglingDiagnostic(refs: DanglingTaskDocReference[]): string {
  if (refs.length === 0) return "REVISE — Dangling task-document references in PROMPT.md: none.";
  const lines = ["REVISE — Dangling task-document references in PROMPT.md:"];
  for (const ref of refs) {
    lines.push(`  - ${ref.path} (cited in: ${ref.sections.join(", ")})`);
    /*
    FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
    The Fix hint renders the shared grammar sentence instead of the bare `(new)` literal, so the
    remedy the diagnostic teaches is the same definition the checker applies.
    */
    lines.push(`    Fix: either remove these references, declare the file as a new artifact under an **Artifacts:** line with ${ARTIFACT_MARKER_GRAMMAR} (or list it under File Scope), or add a step that creates it before it is read.`);
  }
  return lines.join("\n");
}
