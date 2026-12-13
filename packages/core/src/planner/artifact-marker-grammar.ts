/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
One definition of "declared as a new artifact" for the whole planning lane. Before this module the
recognition lived as three disagreeing readers over the same authored markup:
- `packages/engine/src/spec-validation/task-document-references.ts` (the dangling-reference checker)
  tested the WHOLE line with `line.includes("(new)")`, so the exact five characters had to appear:
  the planner's canonical template form `- \`path/to/file\` (new | modified)` and any qualified marker
  such as `(new, gitignored task artifact, never staged)` forfeited the exemption, two identical
  refusals then terminalized the card as DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED (the live RUFU-696
  park). The same whole-line test over-exempted in the other direction: every other task-document
  path sharing that Artifacts line was added to the produced set even though nothing declared it new.
- `packages/engine/src/spec-validation/plan-premise-shape.ts` (harvestDeclaredNewArtifacts) demanded
  `\(new\)` immediately before END OF LINE, so a qualified or template declaration was not harvested
  and a `file-absent` premise over a path the plan itself creates passed the gate - the exact
  self-consuming shape that module exists to refuse. Its failure runs opposite to the checker's:
  unrecognising is the unsafe direction there.
- the planner prompt renderings taught yet another shape (bare `(new)`), which is how a card could
  follow its own instructions and still be refused.

Both halves of the invariant close here, with ONE case policy and ONE anchoring rule:
1) over-refuse: a marker parenthetical anchored to the path token it declares - optional run of
   closing delimiters (backtick, quote, closing bracket/brace) and whitespace between token and
   parenthetical, parenthetical opening immediately after that gap - qualifies with comma/pipe
   separated fields, so `(new)`, `(new | modified)`, `(new|modified)` and `(new, <qualifier>)` all
   declare their OWN path new.
2) under-refuse: the declaration holds iff one WHOLE field equals the token `new`, case-folded -
   never a substring. `modified`, `not new`, `newish`, `see new docs` and `NEW FILE` do not qualify,
   and a marker elsewhere on the line declares nothing, so a second path sharing a marker-bearing
   line is no longer silently exempted.
A looser test (`includes("new")`, a permissive regex over the line) would close half 1 and reopen
half 2; a per-call-site case policy would let the two gates disagree. One exact whole-field match,
one case fold, serves both.

Readers this definition serves: the dangling checker's produced-artifact set (and its inline
`**Artifacts:**` trigger line), the premise-shape gate's write-target harvest, the planner prompt,
the fast-triage safety rule, the Plan Review criterion, both shipped `**Artifacts:**` template
renderings, the dangling diagnostic hint, and the per-step scope parser's vocabulary (that parser
stays permissive ON PURPOSE - a modified file belongs in a write scope exactly as a new one does;
it names this grammar in its docs and never narrows what parses).

Out-of-domain shape, recorded by measurement (RUFU-1057 Step 0), NOT an acceptance target: a BARE
path (no backticks, no quotes) with the parenthetical attached gap-lessly - `.fusion/tasks/<ID>/x.md(new, gitignored)` -
never reaches a predicate, because the frozen TASK_PATH_REGEX capture class does not exclude `(`,
so the capture swallows the marker into the token itself. That verdict is unchanged by this card
(pre-fix whole-line `includes` refused it too) and is pinned as unchanged, never as exempt. Reaching
it would mean widening the frozen capture class, which changes what every citation token is.
*/

/** The whole marker field a parenthetical must carry to declare a path newly authored. */
export const ARTIFACT_MARKER_TOKEN = "new";

/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
The gap is closing delimiters and whitespace ONLY - never an opening delimiter, never a letter. A
parenthetical that opens after anything else (a second path, prose, another marker) declares nothing:
anchoring to "the text that follows THIS occurrence" is what lets one Artifacts line carry two paths
with only the adjacent one exempted. The content class excludes nested parens, so an unbalanced or
nested parenthetical never qualifies.
*/
const CLOSING_DELIMITER_GAP = /^[\s`'")\]}]*/;
const PARENTHETICAL_CONTENT = /^\(([^()]*)\)/;

/**
 * Decide whether the text following ONE path occurrence within a line declares THAT path as a newly
 * authored artifact.
 *
 * Contract: an optional run of closing delimiters (backtick, single/double quote, closing bracket or
 * brace) and whitespace may sit between the path token and the parenthetical; the parenthetical must
 * open immediately after that gap; its content is split on `,` and `|`, each field trimmed, and the
 * declaration holds iff one whole field equals `new` case-folded. Callers pass the remainder of the
 * line after the occurrence they are asking about - never the whole line - so a marker anywhere else
 * on the line declares nothing.
 */
export function declaresNewArtifactMarker(remainder: string): boolean {
  const afterGap = remainder.replace(CLOSING_DELIMITER_GAP, "");
  const parenthetical = PARENTHETICAL_CONTENT.exec(afterGap);
  if (!parenthetical) return false;
  return parenthetical[1]
    .split(/[,|]/)
    .some((field) => field.trim().toLowerCase() === ARTIFACT_MARKER_TOKEN);
}

/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
The compact rendering is sized for the fast-triage safety bullet, whose resolved prompt lives under a
hard character cap (RUFU-564 moved it to 7600; the guard test compresses wording rather than raising
a cap). The full sentence embeds the compact rendering verbatim, so every site that interpolates the
full sentence also carries the compact one - the drift guard can assert ONE string across all three
prompt sites and stay byte-true for both renderings.
*/
/** Compact rendering of the marker grammar, sized for the fast-triage safety bullet. */
export const ARTIFACT_MARKER_COMPACT = "a `(new...)` marker after the path";

/** Full sentence stating the marker grammar, shared by the planner prompt, the Plan Review criterion, and the diagnostic hint. */
export const ARTIFACT_MARKER_GRAMMAR =
  `${ARTIFACT_MARKER_COMPACT}: its fields, split on commas or pipes, must include the whole token \`${ARTIFACT_MARKER_TOKEN}\` case-insensitively, so \`(new)\`, \`(new | modified)\`, and \`(new, gitignored task artifact)\` all declare the path new while \`(modified)\`, \`(newish)\`, and \`(not new)\` do not; a marker anywhere else on the line declares nothing.`;