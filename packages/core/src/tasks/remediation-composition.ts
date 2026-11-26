/*
FNXC:RemediationGrowth 2026-11-23-03:01 (RUFU-865):
A remediation card used to inherit BOTH dimensions of its predecessor, so a chain grew with every round.
Measured 2026-11-02 on project `stash`: STAS-296 -> STAS-352 -> STAS-354 -> STAS-355 -> STAS-356 ->
STAS-357 carried 3 -> 8 `Fix:` prefixes and 21,268 -> 56,257 characters (~7,000/round, linear), and the
round-eight card sat in `todo` about to be planned with a 56 KB spec.

Both growths were recursive by construction, not accidental:
  * title: `Fix: ${source.title}` — the next title is composed FROM the previous title, so the prefix
    count equals the generation count.
  * body: `[source.description, cause].join("\n\n")` — the predecessor's text first, the new cause after,
    which is exactly the measured `position(substr(body(N),1,150) in body(N+1)) = 1`.

This module is the single shared, pure composition path that removes the recursion at the seam:
  1. Strip before compose, so the marker is idempotent — an already-prefixed or re-rooted headline is
     reduced to one marker instead of gaining another.
  2. Name the source by IDENTIFIER and ROUND (`Fix #8 of STAS-356: …`) instead of nesting prefixes.
  3. Carry the round's DELTA plus a pointer to the predecessor by identifier. The predecessor's BODY is
     never an input to the output; the constant ROOT brief is, so per-round growth is constant, not linear.
  4. Bound the result with a code-owned horizon whose trimming is ANNOUNCED in the brief, never silent.

The caps live here, in code, so a chain cannot silently re-invent its own ceiling:
  * MAX_REMEDIATION_HEADLINE_CHARS bounds the composed title.
  * MAX_REMEDIATION_DETAIL_CHARS (8,000) is the same ceiling `task-comment-delivery.ts` already uses for
    delivered comment bodies, so a round's delta is never larger than a comment we already ship readably.
  * MAX_REMEDIATION_BODY_CHARS (20,000) bounds the whole generated brief. It is strictly below the measured
    56,257-character failure and strictly below `MAX_TASK_MESSAGE_LENGTH` (100,000), which governs
    operator-authored text and is deliberately NOT this module's concern.
*/

/** Hard ceiling on a composed remediation title. A card title must stay scannable in a list row. */
export const MAX_REMEDIATION_HEADLINE_CHARS = 160;

/**
 * Ceiling on one round's delta text. Deliberately equal to the shipped delivered-comment body cap
 * (`MAX_DELIVERED_COMMENT_CHARS` in `tasks/task-comment-delivery.ts`) so a remediation round never
 * carries more prose than a surface the product already renders readably.
 */
export const MAX_REMEDIATION_DETAIL_CHARS = 8_000;

/**
 * Ceiling on a whole generated remediation brief. 20,000 is below both the measured 56,257-character
 * failure that motivated this module and the 100,000-character operator-text limit, so a generated brief
 * is always smaller than what a human is allowed to paste.
 */
export const MAX_REMEDIATION_BODY_CHARS = 20_000;

/**
 * Legacy prefix (`Fix: …`) and composed prefix (`Fix #7 of STAS-356: …`), both anchored and case-insensitive.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:35 (RUFU-865 Step 2): the trailing run is `\s*`, not `\s+`, because a
 * marker is often all the text there is. Requiring a space after the colon left a terminal `Fix:` unstripped
 * and re-emitted it, so a name whose whole content was markers came back carrying one.
 */
const REMEDIATION_PREFIX_RE = /^\s*fix(?:\s*#\d+\s+of\s+[A-Za-z0-9._:/-]+)?\s*:\s*/i;

/** Guard against a pathological input; a chain longer than this is already nonsense. */
const MAX_STRIP_PASSES = 64;

/**
 * Strip every leading remediation marker, legacy or composed, from a headline.
 *
 * Idempotent by construction: the result never begins with a marker, so re-applying it is a no-op. This is
 * what makes composition safe to re-run over an already-contaminated or re-rooted source — the requirement
 * behind stripping *before* composing rather than instead of composing.
 */
export function stripRemediationPrefixes(text: string | undefined): string {
  let remaining = text ?? "";
  for (let pass = 0; pass < MAX_STRIP_PASSES; pass++) {
    const next = remaining.replace(REMEDIATION_PREFIX_RE, "");
    if (next === remaining) break;
    remaining = next;
  }
  return remaining.trim();
}

const collapse = (value: string | undefined): string => (value ?? "").replace(/\s+/g, " ").trim();

/**
 * Bound text to `maxChars` on a word boundary, appending an ellipsis when it was shortened.
 * A `maxChars` at or below the ellipsis leaves no room for content, so the caller's cap is clamped to
 * something meaningful rather than returning pure punctuation.
 */
function boundToWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "";
  const window = text.slice(0, Math.max(1, maxChars - 1));
  const lastSpace = window.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.5 ? window.slice(0, lastSpace) : window.trimEnd();
  return `${cut.trimEnd()}…`;
}

/**
 * Collapse, strip, and word-bound a headline WITHOUT emitting a marker.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:20 (RUFU-865 Step 2): a step name owns its own prefix shape
 * (`Fix: …`, collision-free per the review-gate rule) and therefore cannot call
 * `composeRemediationTitle`. It still has to share this module's stripping and its headline horizon, or
 * the name seam would re-learn the recursion the title seam just lost.
 */
export function boundRemediationHeadline(text: string | undefined, maxChars: number = MAX_REMEDIATION_HEADLINE_CHARS): string {
  const stripped = collapse(stripRemediationPrefixes(collapse(text)));
  if (!stripped) return "";
  return boundToWordBoundary(stripped, Math.max(1, Math.floor(maxChars)));
}

export interface ComposeRemediationTitleInput {
  /** Identifier of the thing being repaired — a task id (`STAS-356`), else a feature id (`F-…`). Never a title. */
  sourceLabel: string | undefined;
  /** Round number, counted from lineage, clamped to >= 1. NEVER parsed out of text. */
  round: number;
  /** Human headline for this round; stripped of any inherited marker. */
  headline: string | undefined;
  maxChars?: number;
}

/** Fallback headline when a round carries no describable correction. Worded so it cannot collide with a gate name. */
const DEFAULT_HEADLINE = "unspecified correction";

/**
 * Compose a remediation title that names its source by identifier and round.
 *
 * The marker is emitted once and only once: `Fix #<round> of <sourceLabel>: <headline>`. The headline is
 * collapsed and prefix-stripped first, so feeding this function a title that this function produced
 * yesterday yields the same single marker rather than a nested chain.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:01: never compose a title from a *title*. The predecessor travels
 * as `sourceLabel`, which is why the STAS chain's eight markers collapse to one.
 */
export function composeRemediationTitle(input: ComposeRemediationTitleInput): string {
  const round = Number.isFinite(input.round) ? Math.max(1, Math.floor(input.round)) : 1;
  const sourceLabel = collapse(stripRemediationPrefixes(collapse(input.sourceLabel))) || "source";
  const headline = collapse(stripRemediationPrefixes(collapse(input.headline))) || DEFAULT_HEADLINE;
  const maxChars = Math.max(1, Math.floor(input.maxChars ?? MAX_REMEDIATION_HEADLINE_CHARS));
  const marker = `Fix #${round} of ${sourceLabel}: `;
  if (marker.length >= maxChars) return boundToWordBoundary(marker.trimEnd(), maxChars);
  return `${marker}${boundToWordBoundary(headline, maxChars - marker.length)}`;
}

/**
 * Count remediation MARKERS in a title — anchored, so an ordinary sentence that happens to contain the
 * word "fix" is not counted as a second marker.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:01: the invariant this task owns is "the marker never nests", and a
 * naive `/Fix/gi` count would report a false violation for a root headline like "Fix the lockfile drift"
 * that this module must not censor. Tests assert this count stays at one and, across rounds, never grows.
 */
export function remediationMarkerCount(title: string | undefined): number {
  let text = title ?? "";
  let count = 0;
  while (REMEDIATION_PREFIX_RE.test(text)) {
    count += 1;
    text = text.replace(REMEDIATION_PREFIX_RE, "");
  }
  return count;
}

export interface ComposeRemediationBodyInput {
  round: number;
  /** Identifier label of the thing being repaired (same value the title uses). */
  sourceLabel: string | undefined;
  /**
   * The ROOT feature's brief — constant across every round of one lineage, therefore carried once.
   * This is deliberately the root, never the immediate predecessor: the predecessor's body is the
   * accumulating text that must stop being an input.
   */
  baseDescription?: string;
  /** What this round must change. This is the only per-round prose. */
  deltaText?: string;
  /** Identifier label of the immediate predecessor; omitted for round 1, which has none. */
  priorLabel?: string;
  maxDeltaChars?: number;
  maxBodyChars?: number;
}

export interface ComposedRemediationBody {
  body: string;
  /** True when either bound fired. A caller must announce this, never swallow it. */
  truncated: boolean;
  /**
   * Untruncated length of the surface that `capChars` bounds — the SAME number the visible notice quotes, so
   * an event row and the card text cannot report two different measurements of one trim.
   *
   * FNXC:RemediationGrowth 2026-11-23-04:20 (RUFU-865 Step 3): this field first reported the length of an
   * assembly that had ALREADY had its delta clipped, which made a 16,030-character delta look like an
   * 8,314-character one in the mission event. A pair that describes different surfaces is unauditable.
   */
  originalChars: number;
  /** Which bound fired, so an announcement can name the right cap. */
  truncatedSurface: "delta" | "brief" | "delta-and-brief" | "none";
  /** Cap that an announcement should quote (the tighter one when both fired). */
  capChars: number;
  /** Untruncated length of this round's delta. */
  deltaOriginalChars: number;
  /** Untruncated length of the whole brief, measured with NO bound applied to any surface. */
  briefOriginalChars: number;
}

/*
FNXC:RemediationGrowth 2026-11-23-03:01 (RUFU-865):
Trimming may never be silent. The notice reuses the shape already shipped for delivered comment bodies
(`… (body clipped at ${cap} of ${length} characters)` in `tasks/task-comment-delivery.ts`) and adds where
the full text lives, because a reader who sees a clipped brief's first question is "what did I lose?".
*/
const TRUNCATION_NOTICE_RE = /\(\s*(?:remediation\s+)?round\s+delta\s+clipped\s+at\s+(\d+)\s+of\s+(\d+)\s+characters|\(\s*(?:remediation\s+)?brief\s+clipped\s+at\s+(\d+)\s+of\s+(\d+)\s+characters/gi;

/** True when the body carries a visible truncation notice. Tests assert structure, never prose quality. */
export function containsRemediationTruncationNotice(text: string | undefined): boolean {
  if (!text) return false;
  TRUNCATION_NOTICE_RE.lastIndex = 0;
  return TRUNCATION_NOTICE_RE.test(text);
}

/** Parse the notices a body carries, so a test can name the cap and the original length it announced. */
export function remediationTruncationNotices(text: string | undefined): Array<{ surface: "delta" | "brief"; capChars: number; originalChars: number }> {
  if (!text) return [];
  const found: Array<{ surface: "delta" | "brief"; capChars: number; originalChars: number }> = [];
  TRUNCATION_NOTICE_RE.lastIndex = 0;
  for (let match = TRUNCATION_NOTICE_RE.exec(text); match !== null; match = TRUNCATION_NOTICE_RE.exec(text)) {
    const isDelta = match[1] !== undefined;
    found.push({
      surface: isDelta ? "delta" : "brief",
      capChars: Number(isDelta ? match[1] : match[3]),
      originalChars: Number(isDelta ? match[2] : match[4]),
    });
  }
  return found;
}

/**
 * Compose a remediation brief from THIS round's delta plus a pointer to the predecessor.
 *
 * Ordering is deliberate: the round's delta comes first because that is the work an executor must do,
 * the predecessor pointer second, and the constant root brief last. The immediate predecessor's body is
 * never an argument here, which is the structural reason `body(N+1).startsWith(body(N))` stops being true.
 *
 * FNXC:RemediationGrowth 2026-11-23-03:01: context travels by IDENTIFIER, not by concatenated bodies. A
 * reader who needs round seven reads round seven's card; they are not forced to carry it in round eight.
 */
export function composeRemediationBody(input: ComposeRemediationBodyInput): ComposedRemediationBody {
  const round = Number.isFinite(input.round) ? Math.max(1, Math.floor(input.round)) : 1;
  const sourceLabel = collapse(stripRemediationPrefixes(collapse(input.sourceLabel))) || "source";
  const priorLabel = collapse(stripRemediationPrefixes(collapse(input.priorLabel))) || sourceLabel;
  const deltaCap = Math.max(1, Math.floor(input.maxDeltaChars ?? MAX_REMEDIATION_DETAIL_CHARS));
  const bodyCap = Math.max(1, Math.floor(input.maxBodyChars ?? MAX_REMEDIATION_BODY_CHARS));

  const deltaOriginal = collapse(input.deltaText) || "No structured failure detail was recorded for this round.";
  const deltaTruncated = deltaOriginal.length > deltaCap;
  const deltaText = deltaTruncated
    ? `${boundToWordBoundary(deltaOriginal, deltaCap)}\n\n… (round delta clipped at ${deltaCap} of ${deltaOriginal.length} characters; the full text lives on ${priorLabel})`
    : deltaOriginal;

  const pointerSections: string[] = [];
  if (round === 1) {
    pointerSections.push(`## Predecessor\nThis is remediation round 1 for ${sourceLabel}; there is no earlier remediation round to inherit from.`);
  } else {
    pointerSections.push(`## Previous round\nThis is remediation round ${round} for ${sourceLabel}. Round ${round - 1} was ${priorLabel}; its full text is deliberately not repeated here, so this brief carries only what changed in this round.`);
  }

  const rootBrief = collapse(input.baseDescription);
  if (rootBrief) pointerSections.push(`## Root brief\n${rootBrief}`);

  /*
  FNXC:RemediationGrowth 2026-11-23-04:20 (RUFU-865 Step 3): the brief's unbounded length is measured over
  the UNCLIPPED delta. Measuring it over the clipped one reports a number no reader ever lost, which is the
  defect that made the mission event understate a dropped delta by half.
  */
  const briefOriginalChars = [`## Round ${round} delta`, deltaOriginal, ...pointerSections].join("\n\n").length;
  const composed = [`## Round ${round} delta`, deltaText, ...pointerSections].join("\n\n");
  const briefTruncated = composed.length > bodyCap;
  const body = briefTruncated
    ? `${boundToWordBoundary(composed, bodyCap)}\n\n… (brief clipped at ${bodyCap} of ${composed.length} characters; ${sourceLabel} holds the original brief)`
    : composed;

  const truncatedSurface: ComposedRemediationBody["truncatedSurface"] =
    deltaTruncated && briefTruncated ? "delta-and-brief" : deltaTruncated ? "delta" : briefTruncated ? "brief" : "none";

  return {
    body,
    truncated: deltaTruncated || briefTruncated,
    // Paired with `capChars` above: name the delta's own length whenever the delta cap is the reported bound.
    originalChars: deltaTruncated ? deltaOriginal.length : briefOriginalChars,
    truncatedSurface,
    capChars: deltaTruncated ? deltaCap : bodyCap,
    deltaOriginalChars: deltaOriginal.length,
    briefOriginalChars,
  };
}
