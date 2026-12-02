#!/usr/bin/env node
/*
FNXC:PgTestNamingContract 2026-11-23-03:40 (RUFU-869):
A test file that opens a PostgreSQL connection must carry a PostgreSQL-bearing filename. The
contract is a NAMING contract, not a routing key: scripts/__tests__/engine-vitest-gate-policy.test.mjs
pins that the default core config "must discover PG tests" and "must not narrow discovery", and the
engine's `engine-default` project discovers every test under src with 40+ suffixed files already
inside it. Nothing may be excluded out of a lane by suffix, so the only enforceable remedy for a
mis-named file is to refuse it at the commit that introduces it.

Why the rule exists at all (measured, not theoretical): packages/engine/src/__tests__/
agent-activity-writers.test.ts mixed a database-free suite with a PostgreSQL suite under one plain
name, was quarantined 2026-09-29 as an assertion flake (register record 17), and reached the 14-day
deletion ratchet with `PostgresError: password authentication failed for user "schindler"` while
every assertion was intact. The ratchet cannot tell "mis-scheduled" from "flaky", so it destroys
working coverage. Masking a file's lane out would break the pinned discovery contract; refusing the
file at its introducing commit is the remedy that survives it.

Three independent ways a test reaches PostgreSQL, all caught:
  1. a bare-package import of `postgres` or `drizzle-orm/postgres-js`;
  2. an import of the shared harness through any real specifier spelling - relative
     (`../__test-utils__/pg-test-harness.js`), the `@fusion/test-utils/pg-test-harness` alias, or a
     plugin-local re-export file;
  3. code-position IDENTIFIER usage of the harness API - the only path that catches a re-export no
     specifier reveals: plugins/fusion-plugin-compound-engineering/src/__tests__/_harness.ts
     re-exports `pgDescribe`/`PG_AVAILABLE` and its consumers import `./_harness.js`.

Detection reads a masked copy - comments, string/template text, and regex sources blanked, quote
delimiters kept - never raw text, and an import specifier counts only when its `from`/`import`
keyword sits at code position. Both halves matter because meta-tests legitimately name these
literals as text and must not fire:
  packages/core/src/__tests__/pg-setup-participation.test.ts
    (`expect(source).not.toMatch(/postgres|pg-test-harness|node:net|node:fs/)`)
  packages/core/src/__tests__/vitest-setup-pg-inertness.test.ts
    (`expect(source).not.toMatch(/from\s+["'](?:postgres|\.\/pg-test-harness)/)`)
*/

/** Filename stems that already state their PostgreSQL dependency. */
const PG_BEARING_STEMS = [".pg", ".pipeline"];

/**
 * `.pg` is the naming contract itself. `.pipeline` qualifies because it is lane-identified rather
 * than name-only: packages/engine/vitest.config.ts defines an `engine-pipeline-smoke` project owning
 * a real disposable Git fixture and PostgreSQL store, excludes `src/__tests__/pipeline-smoke/**`
 * from `engine-default`, and packages/engine/package.json carries its own `test:pipeline-smoke`.
 */
export function isPgBearingName(filePath) {
  const base = String(filePath).split("/").pop() ?? String(filePath);
  const stem = base.replace(/\.test\.tsx?$/, "");
  if (stem === base) return false;
  return PG_BEARING_STEMS.some((suffix) => stem.endsWith(suffix));
}

export function isTestFileName(filePath) {
  return /\.test\.tsx?$/.test(String(filePath));
}

/** Harness API whose mere use proves a real database is required, whoever re-exported it. */
const HARNESS_IDENTIFIERS = [
  "pgDescribe",
  "createTaskStoreForTest",
  "createSharedPgTaskStoreTestHarness",
  "PG_AVAILABLE",
  "PG_TEST_URL_BASE",
];
const IDENTIFIER_PATTERN = new RegExp(`\\b(${HARNESS_IDENTIFIERS.join("|")})\\b`, "g");
/*
FNXC:PgTestNamingContract 2026-11-30-01:42 (RUFU-869):
Fourth detection path: the engine's reliability-fixture family. `packages/engine/src/__tests__/reliability-interactions/_helpers.ts`
re-exports PostgreSQL construction (`createPgLayer`, `makePgTaskStore`, `makePgAgentStore`) behind its own
names and publishes `hasPg` as its availability gate, so a test that reaches the database through a fixture
helper never writes a `pg-test-harness` specifier or a harness identifier at all and was therefore invisible
to the first three paths. Measured before this existed: 32 test files imported that helper and 27 of them
produced zero evidence, including `packages/engine/src/__tests__/merger-cwd-fallback-removed.test.ts`, the
case the spec names as discovered live by `engine-default`. The Git-tier exports of the same file (`hasGit`,
`git`, `reliabilityTestTempParent`) are deliberately NOT in the set: a file that only shells out to Git does
not reach PostgreSQL, and widening the set past its measured population would quarantine Git-only suites.
Identifiers, not specifiers, because the helper reaches tests under several relative spellings and one
re-export.
*/
const RELIABILITY_IDENTIFIERS = [
  "hasPg",
  "createPgLayer",
  "makePgTaskStore",
  "makePgAgentStore",
  "makeReliabilityFixture",
];
const RELIABILITY_PATTERN = new RegExp(`\\b(${RELIABILITY_IDENTIFIERS.join("|")})\\b`, "g");
const POSTGRES_CALL_PATTERN = /\bpostgres\s*\(/g;
/*
FNXC:PgTestNamingContract 2026-11-23-04:38 (RUFU-869):
An import SITE is matched, not a whole `from "..."` expression. The specifier operand of a real import
is a string, so a scan that reads specifiers out of a masked copy must keep the operand bytes while
blanking every other string's bytes - impossible in one view. Instead the site pattern finds the
`from` / `import` / `import(` keyword that survived masking (therefore code-position) and
`readStringLiteral` lifts its operand out of the RAW source at that offset. A `from "drizzle-orm/postgres-js"`
embedded in a fixture string never reaches here because its keyword is interior text and was blanked.
*/
const IMPORT_SITE_PATTERN = /\b(?:from|import)\s*(?:\(\s*)?(["'`])/g;

/** Blank comment bytes while preserving every byte offset. */
function maskComments(source) {
  const out = source.split("");
  const blank = (start, end) => {
    for (let i = start; i < end; i += 1) if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  for (let i = 0; i < source.length;) {
    if (source.startsWith("//", i)) {
      const close = source.indexOf("\n", i + 2);
      blank(i, close < 0 ? source.length : close);
      i = close < 0 ? source.length : close;
      continue;
    }
    if (source.startsWith("/*", i)) {
      const close = source.indexOf("*/", i + 2);
      const until = close < 0 ? source.length : close + 2;
      blank(i, until);
      i = until;
      continue;
    }
    i += 1;
  }
  return out.join("");
}

const REGEX_OPEN_PRECEDERS = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "%", "+", "*", "<", ">"]);
const REGEX_KEYWORD_PRECEDERS = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "instanceof", "do", "else", "yield", "await"]);

/**
 * Blank the body of each regex literal, keeping its delimiters. A `/` opens a literal only where a
 * value is expected - decided by the previous significant byte - so `a / b` division is never
 * mistaken for one. This is what keeps a meta-test's `/pg-test-harness/` invisible to the
 * identifier scan while a real `it(/pgDescribe/)`-shaped string stays visible as code.
 */
function maskRegexBodies(text) {
  const out = text.split("");
  const blank = (start, end) => {
    for (let i = start; i < end; i += 1) if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  let previousSignificant = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] !== "/" && text[i + 1] !== "*") {
      const mayOpen = previousSignificant === null
        || REGEX_OPEN_PRECEDERS.has(previousSignificant)
        || isAfterKeywordPreceder(text, i);
      if (mayOpen) {
        const close = regexLiteralEnd(text, i);
        if (close > i) {
          blank(i + 1, close);
          i = close;
          previousSignificant = "/";
          continue;
        }
      }
    }
    if (!/\s/.test(ch)) previousSignificant = ch;
  }
  return out.join("");
}

function isAfterKeywordPreceder(text, index) {
  let j = index - 1;
  while (j >= 0 && /\s/.test(text[j])) j -= 1;
  const wordEnd = j + 1;
  while (j >= 0 && /[A-Za-z]/.test(text[j])) j -= 1;
  const word = text.slice(j + 1, wordEnd);
  if (!word || !REGEX_KEYWORD_PRECEDERS.has(word)) return false;
  const beforeWord = text[j];
  return beforeWord === undefined || !/[A-Za-z0-9_$]/.test(beforeWord);
}

/** Index of the closing delimiter, or -1 when this `/` does not open a well-formed literal. */
function regexLiteralEnd(text, open) {
  let inClass = false;
  for (let i = open + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i;
  }
  return -1;
}

/**
 * Blank string and template literal INTERIORS - offsets preserved - keeping the quote/backtick
 * delimiters visible and every `${...}` expression interior as code. Derived from the mask
 * scripts/check-no-getdatabase.mjs documents, with the delimiter kept for the reason below.
 */
/*
FNXC:PgTestNamingContract 2026-11-23-04:38 (RUFU-869):
The quote delimiter stays VISIBLE while the string's interior is blanked. An earlier copy of the
check-no-getdatabase mask blanked the delimiter too, and the two views it produced then disagreed
about what an import specifier is: the specifier scan ran over a view that kept every string, so a
`from "drizzle-orm/postgres-js"` sitting inside an ordinary fixture string was read as an import.
packages/cli/src/__tests__/plugin-sdk-export.test.ts:196 asserts a published `.d.ts` fragment in a
plain string literal and was classified as a PostgreSQL-backed suite because of it, which its
shrink-only allowlist entry could never retire - the file keeps asserting that text forever. Keeping
the delimiter is what lets ONE masked view answer both questions: the interior is non-code for the
identifier scan, and a `from`/`import` keyword that survives masking is at code position, so its
quoted operand is read from the raw source at that offset.
*/
function maskStringText(text) {
  const out = text.split("");
  const blank = (start, end) => {
    for (let i = start; i < end; i += 1) if (out[i] !== "\n" && out[i] !== "\r") out[i] = " ";
  };
  const scan = (start, end) => {
    for (let i = start; i < end;) {
      const quote = text[i];
      if (quote === "'" || quote === '"') {
        let j = i + 1;
        while (j < end) {
          if (text[j] === "\\") { j += 2; continue; }
          if (text[j] === quote) { j += 1; break; }
          j += 1;
        }
        // Interior only: the opening quote at i and the closing quote at j - 1 stay visible.
        blank(i + 1, j - 1 > i + 1 ? j - 1 : i + 1);
        i = j;
        continue;
      }
      if (quote === "`") {
        let j = i + 1;
        while (j < end) {
          if (text[j] === "\\") { blank(j, Math.min(j + 2, end)); j += 2; continue; }
          if (text[j] === "`") { j += 1; break; }
          if (text[j] === "$" && text[j + 1] === "{") {
            blank(j, j + 2);
            let depth = 1;
            const exprStart = j + 2;
            j += 2;
            while (j < end && depth) { if (text[j] === "{") depth += 1; else if (text[j] === "}") depth -= 1; j += 1; }
            const exprEnd = depth === 0 ? j - 1 : end;
            scan(exprStart, exprEnd);
            if (depth === 0) blank(j - 1, j);
            continue;
          }
          blank(j, j + 1);
          j += 1;
        }
        i = j;
        continue;
      }
      i += 1;
    }
  };
  scan(0, text.length);
  return out.join("");
}

/**
 * One masked view over one source, byte-for-byte offset-preserving: comments and regex bodies
 * blanked, then string/template interiors blanked while their delimiters stay visible. This is the
 * only surface any detection path reads, and the visible delimiter is what makes an import site
 * identifiable in it. `check-no-getdatabase`'s mask is the same shape except that it blanks
 * delimiters too; copied rather than shared so that validator stays byte-identical.
 */
export function maskPgSource(source) {
  return maskStringText(maskRegexBodies(maskComments(source)));
}

function lineAt(content, index) {
  const line = content.slice(0, index).split("\n").length;
  const start = content.lastIndexOf("\n", index - 1) + 1;
  const end = content.indexOf("\n", index);
  return { line, snippet: content.slice(start, end < 0 ? content.length : end).trim() };
}

function classifySpecifier(specifier) {
  if (specifier === "postgres" || specifier.startsWith("postgres/")) return "postgres-package-import";
  if (specifier === "drizzle-orm/postgres-js" || specifier.startsWith("drizzle-orm/postgres-js/")) return "postgres-package-import";
  const base = specifier.split("/").pop() ?? "";
  if (base.replace(/\.[cm]?[jt]s$/, "") === "pg-test-harness") return "pg-harness-import";
  return null;
}

/**
 * Read the string literal that OPENS at `index` in the raw source, or null when that offset does not
 * open one. Offset-preserving masking means an index found in the masked view addresses the same
 * byte here, so the specifier text - which masking deliberately blanks - is recovered without ever
 * treating a non-operand string as an import.
 */
function readStringLiteral(source, index) {
  const quote = source[index];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let value = "";
  for (let i = index + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") { value += source[i + 1] ?? ""; i += 1; continue; }
    if (ch === quote) return value;
    if (ch === "\n" && quote !== "`") return null;
    if (ch === "$" && quote === "`" && source[i + 1] === "{") return null;
    value += ch;
  }
  return null;
}

/**
 * Raw-text prefilter for the gate's cost bound. Masking only ever REMOVES bytes, so a file whose
 * unmasked text contains none of these tokens cannot produce a hit - and skipping the mask for such
 * a file is exact, not an approximation. Without it the scan masks ~4800 tracked test files to
 * report on ~150; with it the blocking gate stays in its siblings' seconds scale.
 */
const PG_TOKENS = [
  "postgres",
  "pg-test-harness",
  "pgDescribe",
  "createTaskStoreForTest",
  "createSharedPgTaskStoreTestHarness",
  "PG_AVAILABLE",
  "PG_TEST_URL_BASE",
  // The reliability-fixture family reaches the database without naming the harness (see RELIABILITY_IDENTIFIERS),
  // so a file that uses only it must not be dropped by this prefilter.
  ...RELIABILITY_IDENTIFIERS,
];

/**
 * One pass over one file: mask it once, then read the three detection paths off the masked views.
 * Returns typed `{ kind, line, snippet }` records; never throws on hostile content.
 */
export function findPgEvidence(source) {
  if (typeof source !== "string" || source.length === 0) return [];
  if (!PG_TOKENS.some((token) => source.includes(token))) return [];
  const code = maskPgSource(source);
  const found = [];
  const push = (kind, index) => found.push({ kind, ...lineAt(source, index) });

  IMPORT_SITE_PATTERN.lastIndex = 0;
  let site;
  while ((site = IMPORT_SITE_PATTERN.exec(code)) !== null) {
    const specifier = readStringLiteral(source, site.index + site[0].length - 1);
    const kind = specifier === null ? null : classifySpecifier(specifier);
    if (kind) push(kind, site.index);
  }
  IDENTIFIER_PATTERN.lastIndex = 0;
  let idHit;
  while ((idHit = IDENTIFIER_PATTERN.exec(code)) !== null) push("pg-harness-identifier", idHit.index);
  RELIABILITY_PATTERN.lastIndex = 0;
  let relHit;
  while ((relHit = RELIABILITY_PATTERN.exec(code)) !== null) push("pg-reliability-fixture-identifier", relHit.index);
  POSTGRES_CALL_PATTERN.lastIndex = 0;
  let callHit;
  while ((callHit = POSTGRES_CALL_PATTERN.exec(code)) !== null) push("postgres-construction", callHit.index);

  return found.sort((a, b) => a.line - b.line);
}

/** Yes/no form for callers that report nothing per-file (the quarantine ledger guard). */
export function hasPgEvidence(source) {
  return findPgEvidence(source).length > 0;
}

/**
 * The predicate the blocking validator and the quarantine ledger guard share. Of `files`, which are
 * test files carrying PostgreSQL evidence under a name that does not declare it. `readFile` is
 * injectable so neither caller needs a real tree, and the cost is one read plus one masked scan per
 * file - no per-file subprocess, because this backs a blocking gate check whose siblings scan
 * ~1950 tracked files in ~2 s.
 */
export function findMisScheduledTestFiles({ files, readFile }) {
  const violations = [];
  for (const file of files) {
    if (!isTestFileName(file) || isPgBearingName(file)) continue;
    let source;
    try {
      source = readFile(file);
    } catch {
      continue;
    }
    const evidences = findPgEvidence(source);
    if (evidences.length > 0) violations.push({ file, evidences });
  }
  return violations;
}
