/**
 * FNXC:TaskPrefix 2026-06-24-18:00:
 * Derive a task prefix from a project name. Strips non-alpha characters, uppercases,
 * and takes the first 2-4 characters. Falls back to "FN" for names with fewer than
 * 2 letters. Used during project onboarding (CLI and dashboard) so each project gets
 * a recognizable prefix for task IDs (e.g. "MYPR" for "my-project").
 *
 * Note: the result is the first 2-4 letters of the cleaned (alpha-only, uppercased)
 * name, NOT the initials of each word. For "my-project" the result is "MYPR"
 * (first 4 of "MYPROJECT"), not "MP".
 */
export function suggestTaskPrefix(projectName: string): string {
  const cleaned = projectName.replace(/[^a-zA-Z]/g, "").toUpperCase();
  if (cleaned.length >= 2 && cleaned.length <= 4) return cleaned;
  if (cleaned.length > 4) return cleaned.slice(0, 4);
  return "FN";
}

/**
 * The one accepted shape for a project's declared task-id prefix: 1-5 Latin letters.
 *
 * Every registration surface used to re-state this literal inline (`/^[A-Z]{1,5}$/` in the dashboard
 * route, a `length >= 1 && length <= 5` filter after stripping non-letters in the CLI), so the two
 * surfaces could disagree about what "a valid prefix" means while both looked correct. `normalizeTaskPrefix`
 * is the single spelling; the registration surfaces call it instead of hand-rolling the check.
 */
const TASK_PREFIX_PATTERN = /^[A-Z]{1,5}$/;

/**
 * Coerce an untrusted value (HTTP body field, interactive prompt answer, stored setting) into a valid
 * task-id prefix, or `undefined` when it is not one.
 *
 * Deliberately strict where the old inline checks were lax: the CLI used to `replace(/[^A-Z]/g, "")`,
 * which silently turned an answer like `SANE-BOARD` into `SANE` and `sane 6` into `SANE`, so an operator
 * who mistyped got a prefix they never typed rather than a refusal. Returning `undefined` lets the caller
 * refuse or fall back explicitly. Whitespace is trimmed and case is folded because both registration
 * surfaces already did that; nothing else is repaired.
 */
export function normalizeTaskPrefix(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const candidate = value.trim().toUpperCase();
  return TASK_PREFIX_PATTERN.test(candidate) ? candidate : undefined;
}

/**
 * What a project's own stored task ids say about its prefix namespace.
 *
 * Built from the same id corpus the integrity detector reads (`tasks` + `archived_tasks`, soft-deleted
 * rows included, ids that do not parse as `PREFIX-N` excluded), so the declaration and the metric can
 * never be argued from two different populations.
 */
export interface TaskIdPrefixCorpus {
  /** Total stored cards that parsed as `PREFIX-N`, across every prefix. */
  totalCards: number;
  /** Card count per parsed prefix. Unparsable ids contribute to no key. */
  countsByPrefix: Record<string, number>;
  /** Every prefix holding at least one card, sorted for stable rendering. */
  prefixesWithCards: string[];
}

/** An empty corpus: a brand-new project with no stored cards. */
export const EMPTY_TASK_ID_PREFIX_CORPUS: TaskIdPrefixCorpus = {
  totalCards: 0,
  countsByPrefix: {},
  prefixesWithCards: [],
};

/**
 * The id shape a task-id prefix corpus can be derived from: `PREFIX-N`.
 *
 * Deliberately the SAME pattern both integrity detectors already use (`tasks/task-id-integrity.ts` and
 * `postgres/async-task-id-integrity.ts`), because a corpus that counted a different population than the
 * metric would let the two disagree about the same project on purpose. An id that does not parse
 * contributes to no prefix, which is what keeps a hand-renamed or malformed id from manufacturing a
 * contradiction.
 */
const CORPUS_TASK_ID_PATTERN = /^([A-Z][A-Z0-9]*)-(\d+)$/;

/**
 * Count a project's prefix namespace from its own stored task ids.
 *
 * One implementation for both the PostgreSQL corpus read and the detector's own in-memory refactor, so
 * "what this project's cards actually use" is never computed two ways. Ids are trimmed and upper-cased
 * the same way the detectors parse them; anything that is not `PREFIX-N` is excluded rather than filed
 * under a synthetic `unknown` key, because a corpus entry has to name a prefix somebody could adopt.
 */
export function buildTaskIdPrefixCorpus(taskIds: Iterable<string>): TaskIdPrefixCorpus {
  const countsByPrefix: Record<string, number> = {};
  let totalCards = 0;

  for (const raw of taskIds) {
    if (typeof raw !== "string") continue;
    const match = raw.trim().toUpperCase().match(CORPUS_TASK_ID_PATTERN);
    if (!match) continue;
    const prefix = match[1];
    countsByPrefix[prefix] = (countsByPrefix[prefix] ?? 0) + 1;
    totalCards += 1;
  }

  return {
    totalCards,
    countsByPrefix,
    prefixesWithCards: Object.keys(countsByPrefix).sort((a, b) => a.localeCompare(b)),
  };
}

/** How a proposed prefix relates to the project's own id corpus. */
export interface TaskPrefixCorpusVerdict {
  /**
   * True when the project's own stored ids contradict the proposed prefix: it holds cards under some
   * other prefix while the proposed one holds none.
   */
  contradicted: boolean;
  /** The prefixes that actually hold cards, with counts, for the refusal sentence. Empty when not contradicted. */
  corpusPrefixes: Array<{ prefix: string; cardCount: number }>;
  /**
   * The only prefix to adopt when the corpus is unanimous (exactly one prefix holds every card), else
   * `undefined`. A mixed corpus is never guessed at, which is why this stays `undefined` there.
   */
  unanimousCorpusPrefix: string | undefined;
}

/**
 * Decide whether a project's declared task-id prefix is contradicted by its own stored card ids.
 *
 * The invariant: **a project's declared/effective prefix must not be contradicted by the ids already
 * stored for that project.** The prefix is the only thing separating two projects' id namespaces, so a
 * project that does not claim the prefix its own cards use turns every downstream id-integrity reading
 * into noise (its own fresh cards reported as foreign) and makes a genuine cross-project collision
 * invisible.
 *
 * Measured origin (RUFU-582): the `saneca` project was registered with `taskPrefix: RUFU` while all
 * 570+ of its cards were `SANE-*`. Its six fresh cards `SANE-576`..`SANE-581` were reported as
 * foreign prefixes, while `RUFU-576`..`RUFU-581` existed simultaneously in the fusion project, so the
 * one available signal could not tell a broken setting from a broken board.
 *
 * The rule this encodes, and the three dispositions it distinguishes:
 *  - a **contradicted prefix that was explicitly chosen** is refused. The operator asked for a
 *    namespace their own history disproves, and honoring it silently is what produced the incident;
 *  - a **contradicted prefix that was only derived or inherited** (name suggestion, global default) is
 *    replaced by the corpus prefix, but only when the corpus is `unanimousCorpusPrefix`. Nobody chose
 *    the contradicted value, and the cards are the better evidence of what the namespace is;
 *  - a **mixed corpus is never guessed at**. No single prefix is implied by the data, so adoption would
 *    invent a policy the corpus does not support; the contradiction is still reported (never ignored)
 *    and only an explicit choice may settle it.
 *
 * Two boundaries that are not this rule's to relax: a corpus read that cannot be taken must fail open
 * (keep today's behavior) because an unreadable database is not evidence of a contradiction, while a
 * *proven* contradiction must never fail open. And the metric side may not widen, allow-list, or skip
 * projects whose prefix disagrees with their corpus -- the operator's stated non-goal -- because that
 * is precisely the cross-project collision class the metric exists to catch.
 *
 * @param proposed The prefix about to be declared/persisted, already through `normalizeTaskPrefix`.
 *                 Pass `undefined` for "nobody chose one" (a derived or inherited candidate).
 */
export function evaluateTaskPrefixCorpusCoherence(
  proposed: string | undefined,
  corpus: TaskIdPrefixCorpus,
): TaskPrefixCorpusVerdict {
  const corpusPrefixes = corpus.prefixesWithCards
    .filter((prefix) => (corpus.countsByPrefix[prefix] ?? 0) > 0)
    .map((prefix) => ({ prefix, cardCount: corpus.countsByPrefix[prefix] ?? 0 }));

  const proposedHasCards = proposed !== undefined && (corpus.countsByPrefix[proposed] ?? 0) > 0;
  const contradicted = corpus.totalCards > 0 && !proposedHasCards && corpusPrefixes.length > 0;

  const unanimousCorpusPrefix =
    corpusPrefixes.length === 1 && corpusPrefixes[0].cardCount === corpus.totalCards
      ? corpusPrefixes[0].prefix
      : undefined;

  return {
    contradicted,
    corpusPrefixes: contradicted ? corpusPrefixes : [],
    unanimousCorpusPrefix,
  };
}

/**
 * Render the corpus side of a refusal/adoption sentence, e.g. `SANE (570 cards)`.
 * Shared so the dashboard 400, the CLI error, and the anomaly details state the same evidence.
 */
export function formatTaskIdPrefixCorpus(corpusPrefixes: TaskPrefixCorpusVerdict["corpusPrefixes"]): string {
  if (corpusPrefixes.length === 0) return "no stored cards";
  return corpusPrefixes
    .map(({ prefix, cardCount }) => `${prefix} (${cardCount} card${cardCount === 1 ? "" : "s"})`)
    .join(", ");
}
