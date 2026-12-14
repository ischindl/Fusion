import { describe, expect, it } from "vitest";
import {
  EMPTY_TASK_ID_PREFIX_CORPUS,
  buildTaskIdPrefixCorpus,
  evaluateTaskPrefixCorpusCoherence,
  formatTaskIdPrefixCorpus,
  normalizeTaskPrefix,
  suggestTaskPrefix,
  type TaskIdPrefixCorpus,
} from "../task-prefix.js";

/*
FNXC:TaskPrefixCorpusCoherence 2026-12-06-11:33 (RUFU-582):
Origin measurement: the `saneca` project carried `taskPrefix: RUFU` while all 570+ of its cards were
`SANE-*`, so its six fresh cards `SANE-576`..`SANE-581` were counted as foreign prefixes while
`RUFU-576`..`RUFU-581` existed at the same time in the fusion project. Registration had only ever
validated the *shape* of a prefix, never its agreement with the project's own ids. These cases pin the
data states the shared rule must be correct for, including the two that must NOT be guessed at (a mixed
corpus) and the one that must not refuse (a brand-new project with no corpus).
*/

function corpusOf(taskIds: string[]): TaskIdPrefixCorpus {
  return buildTaskIdPrefixCorpus(taskIds);
}

function repeated(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
}

describe("normalizeTaskPrefix", () => {
  it("accepts a 1-5 letter prefix and folds case and surrounding whitespace", () => {
    expect(normalizeTaskPrefix("SANE")).toBe("SANE");
    expect(normalizeTaskPrefix("sane")).toBe("SANE");
    expect(normalizeTaskPrefix("  SANE  ")).toBe("SANE");
    expect(normalizeTaskPrefix("A")).toBe("A");
    expect(normalizeTaskPrefix("abcde")).toBe("ABCDE");
  });

  it("rejects shapes that merely look prefix-like instead of repairing them into one", () => {
    // The CLI used to `replace(/[^A-Z]/g, "")` its prompt answer, so both of these silently became
    // `SANE` -- a prefix the operator never typed. They are refusals now, not repairs.
    expect(normalizeTaskPrefix("SANE-BOARD")).toBeUndefined();
    expect(normalizeTaskPrefix("sane 6")).toBeUndefined();
    expect(normalizeTaskPrefix("SAN-E")).toBeUndefined();
    expect(normalizeTaskPrefix("SANE1")).toBeUndefined();
    expect(normalizeTaskPrefix("")).toBeUndefined();
    expect(normalizeTaskPrefix("   ")).toBeUndefined();
    expect(normalizeTaskPrefix("SIXCHAR")).toBeUndefined();
  });

  it("rejects non-strings rather than coercing them", () => {
    expect(normalizeTaskPrefix(undefined)).toBeUndefined();
    expect(normalizeTaskPrefix(null)).toBeUndefined();
    expect(normalizeTaskPrefix(42)).toBeUndefined();
    expect(normalizeTaskPrefix(["SANE"])).toBeUndefined();
  });
});

describe("buildTaskIdPrefixCorpus", () => {
  it("excludes ids that do not parse as PREFIX-N", () => {
    // Ids are upper-cased before matching, exactly as both detectors' `parseTaskId` already do, so
    // `lowercase-3` is a real id under prefix LOWERCASE while genuine garbage is excluded. Asserting the
    // upper-case fold here is what pins the corpus to the SAME population the metric counts.
    const corpus = corpusOf(["SANE-1", "SANE-2", "not-an-id", "lowercase-3", "NOPE", "", "  "]);
    expect(corpus.totalCards).toBe(3);
    expect(corpus.countsByPrefix).toEqual({ SANE: 2, LOWERCASE: 1 });
    expect(corpus.prefixesWithCards).toEqual(["LOWERCASE", "SANE"]);
  });

  it("excludes ids with a non-numeric or empty sequence", () => {
    const corpus = corpusOf(["SANE-", "SANE-abc", "1SANE-1", "SANE-1-2"]);
    expect(corpus.totalCards).toBe(0);
    expect(corpus.countsByPrefix).toEqual({});
    expect(corpus.prefixesWithCards).toEqual([]);
  });

  it("counts every prefix present, so a mixed corpus is visible rather than averaged", () => {
    const corpus = corpusOf(["ERR-1", "ERR-2", "SANE-1"]);
    expect(corpus.totalCards).toBe(3);
    expect(corpus.countsByPrefix).toEqual({ ERR: 2, SANE: 1 });
    expect(corpus.prefixesWithCards).toEqual(["ERR", "SANE"]);
  });
});

describe("evaluateTaskPrefixCorpusCoherence", () => {
  it("an empty corpus never refuses and never adopts", () => {
    const verdict = evaluateTaskPrefixCorpusCoherence("RUFU", EMPTY_TASK_ID_PREFIX_CORPUS);
    expect(verdict.contradicted).toBe(false);
    expect(verdict.corpusPrefixes).toEqual([]);
    expect(verdict.unanimousCorpusPrefix).toBeUndefined();

    // A brand-new project also has nothing to adopt when nobody chose a prefix.
    const unchosen = evaluateTaskPrefixCorpusCoherence(undefined, EMPTY_TASK_ID_PREFIX_CORPUS);
    expect(unchosen.contradicted).toBe(false);
    expect(unchosen.unanimousCorpusPrefix).toBeUndefined();
  });

  it("a unanimous corpus that matches the proposed prefix is not contradicted", () => {
    const corpus = corpusOf(repeated("SANE", 570));
    const verdict = evaluateTaskPrefixCorpusCoherence("SANE", corpus);
    expect(verdict.contradicted).toBe(false);
    expect(verdict.corpusPrefixes).toEqual([]);
    // The prefix is still reported as unanimous so a caller can confirm an adoption it is about to make.
    expect(verdict.unanimousCorpusPrefix).toBe("SANE");
  });

  it("the reported bug: a unanimous SANE corpus contradicts a proposed RUFU and names SANE with its count", () => {
    const corpus = corpusOf([...repeated("SANE", 570), "SANE-571", "SANE-572"]);
    const verdict = evaluateTaskPrefixCorpusCoherence("RUFU", corpus);

    expect(verdict.contradicted).toBe(true);
    expect(verdict.corpusPrefixes).toEqual([{ prefix: "SANE", cardCount: 572 }]);
    // Adoption is available because every card agrees, and it is the corpus value, not the default.
    expect(verdict.unanimousCorpusPrefix).toBe("SANE");
    expect(formatTaskIdPrefixCorpus(verdict.corpusPrefixes)).toBe("SANE (572 cards)");
  });

  it("treats an unchosen (derived or inherited) prefix over a unanimous corpus as contradicted", () => {
    const corpus = corpusOf(repeated("SANE", 570));
    const verdict = evaluateTaskPrefixCorpusCoherence(undefined, corpus);
    expect(verdict.contradicted).toBe(true);
    expect(verdict.unanimousCorpusPrefix).toBe("SANE");
  });

  it("a mixed corpus is contradicted but never guessed at", () => {
    // All cards came from per-mission taskPrefix overrides: no single prefix is implied by the data.
    const corpus = corpusOf([...repeated("ERR", 4), ...repeated("SANE", 3)]);
    const verdict = evaluateTaskPrefixCorpusCoherence("RUFU", corpus);

    expect(verdict.contradicted).toBe(true);
    expect(verdict.unanimousCorpusPrefix).toBeUndefined();
    expect(verdict.corpusPrefixes).toEqual([
      { prefix: "ERR", cardCount: 4 },
      { prefix: "SANE", cardCount: 3 },
    ]);
  });

  it("a minority prefix holding some cards is not contradicted", () => {
    // The declaration is only wrong when the proposed namespace holds NOTHING. A project that has
    // legitimately started using its newly chosen prefix must not be refused out from under itself.
    const corpus = corpusOf([...repeated("SANE", 10), "FN-1"]);
    const verdict = evaluateTaskPrefixCorpusCoherence("FN", corpus);
    expect(verdict.contradicted).toBe(false);
    expect(verdict.unanimousCorpusPrefix).toBeUndefined();
  });

  it("a corpus of unparsable ids alone cannot manufacture a contradiction", () => {
    const corpus = corpusOf(["garbage", "also not an id"]);
    expect(corpus.totalCards).toBe(0);
    const verdict = evaluateTaskPrefixCorpusCoherence("RUFU", corpus);
    expect(verdict.contradicted).toBe(false);
    expect(verdict.unanimousCorpusPrefix).toBeUndefined();
  });
});

describe("suggestTaskPrefix is untouched by the corpus rule", () => {
  it("still derives a suggestion from the name alone (precedence and output unchanged)", () => {
    expect(suggestTaskPrefix("my-project")).toBe("MYPR");
    expect(suggestTaskPrefix("saneca")).toBe("SANE");
    expect(suggestTaskPrefix("x")).toBe("FN");
  });
});
