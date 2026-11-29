#!/usr/bin/env node
/**
 * Blocking structural guard: no bearer credential may reach a log sink unmasked.
 *
 * FNXC:BearerTokenSink 2026-11-23-10:15 (RUFU-687):
 * The credential that authenticates EVERY dashboard API route was found written in cleartext into a
 * `/tmp` watchdog log 175 times, and an operator replayed one occurrence successfully against the
 * operator-only bypass route (HTTP 200) -- a support bundle or log-shipping path containing that file
 * holds a full operator credential. It was not one careless line: five separate production sources
 * each built their own masking or none at all, so there was no single definition of the credential and
 * no place a reviewer could see the invariant. The class recurs because `req.originalUrl` is idiomatic
 * Express request logging and `?fn_token=` is an OFFICIAL authentication channel (`TOKEN_QUERY_PARAM`
 * in `auth-middleware.ts`, used by EventSource, WS handshakes and attachment/artifact-media loads
 * because those requests cannot carry headers), so a query-stripping lint could never cover it.
 *
 * The invariant is about the SINK, not the field: a credential may be printed raw only where the
 * destination stream is an interactive terminal. Three structural rules keep that true.
 *
 * R1  Raw credential material inside a log sink's call region: a credential-named identifier, the
 *     `auth.token` property access, or a hard-coded `?token=` / `?fn_token=` / `Bearer ${` value. A
 *     credential that reaches the sink as an argument of a sanctioned redaction call is compliant BY
 *     CONSTRUCTION and is not an allowlist entry.
 * R2  A hand-built token-bearing query string (`?token=${` / `?fn_token=${`) anywhere in production
 *     source. Exactly two producers may assemble one at all.
 * R3  `originalUrl`, or `.url` read off an HTTP message object, inside a log sink's call region. A
 *     route reaches a log as `req.path` (Express excludes the query string) plus `req.baseUrl`, never
 *     as the request URL. This rule has NO exemptions and must never acquire one: `originalUrl` is how
 *     the reported leak happened at the highest-volume producer.
 *
 * Deliberately NOT linted: hand-written redaction implementations. A regex masking this credential has
 * been written five times already and the duplication is itself the defect, so the shared helper
 * (`redactBearerTokenMaterial` in @fusion/core) is the one implementation. What is pinned instead is
 * that the sanctioned sites are CALLS into those helpers rather than new local regexes -- see the
 * regression test in `scripts/__tests__/check-bearer-token-sink.test.mjs`.
 *
 * Idiom notes (shared with `check-prompt-volatility.mjs`): tracked files come from
 * `spawnSync("git", ["ls-files"])`, the scan functions are exported so `node --test` can drive them
 * over fixtures, and `formatFailureMessage` renders machine-readable failures.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

/** Production source extensions this guard reads. */
const PRODUCTION_EXTENSIONS = /\.(?:ts|tsx|mjs|js)$/;

/**
 * Paths excluded from the scan, each for a stated reason.
 *
 * `packages/dashboard/app/**` is the BROWSER transport: it builds `fn_token=` into same-origin URLs the
 * dashboard legitimately needs, it is not a log sink, and it is outside this task's declared scope.
 * Tests and stories are excluded because they deliberately carry the pre-fix shapes to prove the
 * refusal. Markdown, changelogs and docs describe the defect in prose.
 */
const EXCLUDED_PATH_PATTERNS = [
  /(^|\/)__tests__\//,
  /(^|\/)__mocks__\//,
  /\.test\.[cm]?[jt]sx?$/,
  /\.spec\.[cm]?[jt]sx?$/,
  /\.stories\.[jt]sx?$/,
  /\.d\.ts$/,
  /(^|\/)packages\/dashboard\/app\//,
  /(^|\/)(CHANGELOG|README|CONTRIBUTING)\.md$/,
  /(^|\/)\.changeset\//,
  /(^|\/)docs\//,
];

/** Identifier spellings that name the global dashboard bearer credential. */
const CREDENTIAL_IDENTIFIERS = [
  "daemonToken",
  "dashboardAuthToken",
  "bearerToken",
  "rawToken",
  "authToken",
  "apiToken",
  "reportedToken",
  "rotatedToken",
  "token",
];

/**
 * Credential text inside a sink region.
 *
 * FNXC:BearerTokenSink 2026-11-23-10:30 (RUFU-687):
 * Each pattern is anchored on the shape that ASSEMBLES a value, not on the scheme or parameter NAME:
 * a log line that mentions `?token=` or the `Bearer` scheme in prose carries no credential, while
 * `?token=${...}` and `Bearer ${key}` carry one. Naming the words alone would push authors toward an
 * allowlist entry, which is the outcome this guard must never reach.
 */
const CREDENTIAL_LITERALS = [
  { label: "token query parameter value", pattern: /[?&](?:fn_)?token=(?![\s`<),\].])/g },
  { label: "assembled Authorization value", pattern: /Bearer\s*\$\{|Bearer\s*"\s*\+/g },
  // `auth.token` / `reported.token`: the property access names the credential even though the bare
  // name is preceded by a dot and so falls outside the identifier rule above.
  { label: "credential property access", pattern: /\.\s*token\b(?![A-Za-z0-9_$])/g },
];

/**
 * Calls that already apply the sink rule. A credential inside one of these calls' own argument range is
 * compliant by construction, which is why such sites are NOT allowlist entries.
 */
const SANCTIONED_REDACTION_CALLS = [
  "secretForDisplay",
  "maskSecret",
  "maskSecretForBanner",
  "maskToken",
  "maskApiKey",
  "launchUrl",
  "redactBearerTokenMaterial",
  "redactBearerTokenArgs",
];

/** A sink callee: `console`, or any identifier ending in log/log/Log/Logger (engine's pre-built ones). */
const SINK_CALLEE_PATTERN = /^(?:console|[A-Za-z0-9_$]*[Ll]og(?:ger)?)$/;
const SINK_METHODS = new Set(["log", "info", "warn", "error", "debug", "trace", "child", "verbose", "write"]);

/**
 * The complete allowlist. Every entry names a path AND a line pattern, because an exemption that is not
 * line-anchored silently hides every future violation in that file. Three reasoned entries: a fourth
 * needs a reason as strong as these and a reviewer's agreement.
 */
export const ALLOWLIST = [
  {
    path: "packages/cli/src/commands/startup-secret.ts",
    pattern: /(\?fn?_?token=|\btoken\b)/,
    reason:
      "The sanctioned display helper itself: `secretForDisplay`/`launchUrl` are the ONE place the raw value may be assembled, and both branches follow the sink rule (raw at an interactive terminal, last-4 mask otherwise). Exempting the helper is what keeps every other producer from re-implementing it.",
  },
  {
    path: "packages/cli/src/commands/daemon.ts",
    pattern: /console\.log\(token\)/,
    reason:
      "The `fn daemon --token-only` retrieval branch: an explicit operator command whose entire purpose is to print the current credential so the operator can retrieve it. Printing it masked would defeat the command.",
  },
  {
    path: "scripts/lib/dev-tunnel.mjs",
    pattern: /auth\.token/,
    reason:
      "The dev-tunnel banner's `kind: \"token\"` branch, guarded by `isInteractiveTerminal()`: the tunnel link is handed to a human at a terminal to open, and the non-TTY branch below it prints only the last-4 mask.",
  },
];

/** True when a violating line is covered by an allowlist entry for its file. */
export function isAllowlisted(file, line) {
  return ALLOWLIST.some((entry) => entry.path === file && entry.pattern.test(line));
}

/** Heuristic: is a `/` here a regex literal rather than a division operator? */
function regexCanStartHere(lastCodeChar) {
  if (lastCodeChar === "") return true;
  return "=([{,:;!&|?+-%*^~<>".includes(lastCodeChar);
}

function blankRange(out, from, to) {
  for (let k = from; k < to; k += 1) {
    if (out[k] !== "\n" && out[k] !== "\r") out[k] = " ";
  }
}

/** Skip a string/template/regex literal body, returning the index just past it. */
function skipLiteral(text, start, quote) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    if (quote !== "`" && text[i] === "\n") return i + 1;
    if (quote === "`" && text[i] === "$" && text[i + 1] === "{") {
      i = skipInterpolation(text, i + 1);
      continue;
    }
    i += 1;
  }
  return i;
}

/** Skip a `${ ... }` interpolation (which may nest templates), returning the index past its `}`. */
function skipInterpolation(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipLiteral(text, i, ch);
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    i += 1;
  }
  return i;
}

/**
 * Blank comments only, preserving every character offset and line break.
 *
 * R1's literal rules and R2 must read template-literal and string TEXT -- that is exactly where the
 * reported leak lived -- so prose removal stops at comments. A doc comment explaining the leak is not
 * itself a violation, which is why comments are blanked rather than stripped.
 */
export function maskComments(text) {
  const out = text.split("");
  const N = text.length;
  let i = 0;
  let lastCodeChar = "";

  while (i < N) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      let end = i;
      while (end < N && text[end] !== "\n") end += 1;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let end = i + 2;
      while (end < N && !(text[end] === "*" && text[end + 1] === "/")) end += 1;
      blankRange(out, i, Math.min(end + 2, N));
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      lastCodeChar = ch;
      i = skipLiteral(text, i, ch);
      continue;
    }
    if (ch === "/" && regexCanStartHere(lastCodeChar)) {
      lastCodeChar = "/";
      i = skipLiteral(text, i, "/");
      continue;
    }
    if (!/\s/.test(ch)) lastCodeChar = ch;
    i += 1;
  }

  return out.join("");
}

/**
 * Blank comments AND every string/template/regex body, preserving offsets and line breaks.
 *
 * This is the structural mask: paren balancing must not be fooled by a `(` inside a message, and an
 * identifier rule must not fire on a word inside a sentence. Interpolation interiors stay scannable,
 * because `${daemonToken}` inside a template is live code.
 */
export function maskNonCode(text) {
  const out = text.split("");
  const N = text.length;
  let i = 0;
  let lastCodeChar = "";

  const blankLiteral = (start, quote) => {
    // Blank the opening delimiter, then the body up to and including the closing one. A template's
    // `${ ... }` interiors stay visible because they are live code, not text.
    blankRange(out, start, Math.min(start + 1, N));
    let cursor = start + 1;
    while (cursor < N) {
      const ch = text[cursor];
      if (ch === "\\") {
        blankRange(out, cursor, Math.min(cursor + 2, N));
        cursor += 2;
        continue;
      }
      if (ch === quote) {
        blankRange(out, cursor, Math.min(cursor + 1, N));
        return cursor + 1;
      }
      if (quote !== "`" && ch === "\n") return cursor;
      if (quote === "`" && ch === "$" && text[cursor + 1] === "{") {
        // An interpolation interior is live code: `${daemonToken}` and `${req.originalUrl}` are
        // exactly what the identifier and URL rules must see, so the whole `${ ... }` stays intact.
        cursor = skipInterpolation(text, cursor + 1);
        continue;
      }
      blankRange(out, cursor, Math.min(cursor + 1, N));
      cursor += 1;
    }
    return cursor;
  };

  while (i < N) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      let end = i;
      while (end < N && text[end] !== "\n") end += 1;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let end = i + 2;
      while (end < N && !(text[end] === "*" && text[end + 1] === "/")) end += 1;
      blankRange(out, i, Math.min(end + 2, N));
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`" || (ch === "/" && regexCanStartHere(lastCodeChar))) {
      const quote = ch === "/" ? "/" : ch;
      lastCodeChar = quote === "/" ? "/" : quote;
      i = blankLiteral(i, quote);
      continue;
    }
    if (!/\s/.test(ch)) lastCodeChar = ch;
    i += 1;
  }

  return out.join("");
}

/**
 * Every log-sink call region as [start, end] pairs spanning the call's parentheses inclusive.
 *
 * The region -- not the line -- is the unit of analysis because the reported leak was an object-literal
 * argument: `{ path: req.originalUrl }` sat on its own line two lines below the call that opened it,
 * and a line-scoped rule passed it.
 */
export function findSinkRegions(masked) {
  const regions = [];
  const callPattern = /([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$]*))?\s*\(/g;
  let match;
  while ((match = callPattern.exec(masked)) !== null) {
    const target = match[1];
    const method = match[2];
    if (!SINK_CALLEE_PATTERN.test(target)) continue;
    if (method && !SINK_METHODS.has(method)) continue;
    const openIndex = match.index + match[0].length - 1;
    const closeIndex = matchClosingParen(masked, openIndex);
    if (closeIndex === -1) continue;
    regions.push([match.index, closeIndex]);
  }
  return mergeRegions(regions);
}

/** Find the matching `)` for the `(` at `open`, over structurally masked text. */
export function matchClosingParen(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Merge overlapping regions so a nested sink call cannot double-report. */
function mergeRegions(regions) {
  const sorted = [...regions].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const region of sorted) {
    const last = merged[merged.length - 1];
    if (last && region[0] <= last[1]) last[1] = Math.max(last[1], region[1]);
    else merged.push([region[0], region[1]]);
  }
  return merged;
}

/** Argument ranges of sanctioned redaction calls, so a wrapped credential reads as compliant. */
export function findSanctionedRanges(masked) {
  const ranges = [];
  for (const name of SANCTIONED_REDACTION_CALLS) {
    const pattern = new RegExp(`\\b${name}\\s*\\(`, "g");
    let match;
    while ((match = pattern.exec(masked)) !== null) {
      const open = match.index + match[0].length - 1;
      const close = matchClosingParen(masked, open);
      ranges.push([match.index, close === -1 ? masked.length - 1 : close]);
    }
  }
  return ranges;
}

function offsetToLine(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) if (text[i] === "\n") line += 1;
  return line;
}

function lineAt(text, offset) {
  const start = text.lastIndexOf("\n", offset) + 1;
  let end = text.indexOf("\n", offset);
  if (end === -1) end = text.length;
  return text.slice(start, end).trim();
}

function insideRanges(ranges, offset) {
  return ranges.some(([start, end]) => offset >= start && offset <= end);
}

/**
 * R1 and R3 over one file. `masked` is the structural mask, `commentsMasked` keeps literal text, and
 * `original` supplies real text for the report.
 */
export function scanSinkRegions(file, masked, commentsMasked, original) {
  const violations = [];
  const sanctioned = findSanctionedRanges(masked);

  for (const [start, end] of findSinkRegions(masked)) {
    const regionCode = masked.slice(start, end + 1);
    const regionText = commentsMasked.slice(start, end + 1);

    for (const identifier of CREDENTIAL_IDENTIFIERS) {
      const pattern = new RegExp(`(?<![A-Za-z0-9_$.])${identifier}(?![A-Za-z0-9_$])`, "g");
      let match;
      while ((match = pattern.exec(regionCode)) !== null) {
        const absolute = start + match.index;
        if (insideRanges(sanctioned, absolute)) continue;
        violations.push({
          file,
          line: offsetToLine(original, absolute),
          rule: "R1",
          snippet: lineAt(original, absolute),
          why: `\`${identifier}\` reaches a log sink without passing through a sanctioned redaction call`,
        });
      }
    }

    for (const { label, pattern } of CREDENTIAL_LITERALS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(regionText)) !== null) {
        const absolute = start + match.index;
        if (insideRanges(sanctioned, absolute)) continue;
        violations.push({
          file,
          line: offsetToLine(original, absolute),
          rule: "R1",
          snippet: lineAt(original, absolute),
          why: `hard-coded ${label} in a log sink is credential material`,
        });
      }
    }

    // R3: `originalUrl` exists only on an Express request, so any mention is a request URL. `.url`
    // is restricted to HTTP message receivers -- a module path or an entity field cannot carry this
    // credential, and flagging those would only teach authors to reach for an allowlist.
    const urlRules = [
      { label: "originalUrl", pattern: /\boriginalUrl\b/g },
      {
        label: "request .url",
        pattern:
          /\b(?:req|request|res|response|ctx|context|socket|upgrade|clientRequest|proxyReq|incomingMessage|serverResponse|httpRequest|httpsRequest)\s*(?:\?\.|\.)\s*url(?![A-Za-z0-9_$])/g,
      },
    ];
    for (const { label, pattern } of urlRules) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(regionCode)) !== null) {
        violations.push({
          file,
          line: offsetToLine(original, start + match.index),
          rule: "R3",
          snippet: lineAt(original, start + match.index),
          why: `${label} reaches a log sink; log \`req.path\` (query-free) plus \`req.baseUrl\` instead`,
        });
      }
    }
  }

  return violations;
}

/**
 * R2: a token-bearing query string assembled by hand. Only two producers may do this at all, so every
 * other site is either a duplicate of the sink rule or a leak. Read over the comment-masked source
 * because the assembly is template-literal text, which the structural mask blanks.
 */
export function scanHandBuiltTokenQuery(file, commentsMasked, original) {
  const violations = [];
  const pattern = /[?&](?:fn_)?token=\$\{/g;
  let match;
  while ((match = pattern.exec(commentsMasked)) !== null) {
    violations.push({
      file,
      line: offsetToLine(original, match.index),
      rule: "R2",
      snippet: lineAt(original, match.index),
      why: "hand-built token-bearing query string; use the sanctioned `launchUrl` helper",
    });
  }
  return violations;
}

/** Tracked production sources this guard reads (package `src` trees plus the scripts directory). */
export function listProductionFiles(repoRoot) {
  const listed = spawnSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  if (listed.status !== 0) {
    throw new Error(`git ls-files failed: ${listed.stderr?.trim() || "unknown error"}`);
  }
  return listed.stdout
    .split("\0")
    .filter(Boolean)
    .filter((file) => PRODUCTION_EXTENSIONS.test(file))
    .filter((file) => file.startsWith("packages/") || file.startsWith("scripts/"))
    .filter((file) => !EXCLUDED_PATH_PATTERNS.some((pattern) => pattern.test(file)))
    .sort();
}

/** Apply every rule to one file's text. Exported so fixture tests can drive it directly. */
export function scanSource(file, text) {
  const masked = maskNonCode(text);
  const commentsMasked = maskComments(text);
  const violations = [
    ...scanSinkRegions(file, masked, commentsMasked, text),
    ...scanHandBuiltTokenQuery(file, commentsMasked, text),
  ];
  // R3 is exempt from the allowlist BY CONSTRUCTION: a request URL reaching a log has never had a
  // legitimate reason, and an entry added later must not be able to waive it quietly.
  return violations.filter((violation) => violation.rule === "R3" || !isAllowlisted(violation.file, violation.snippet));
}

/** Run every rule over the repository; an empty violation list is the pass. */
export function scanRepository(repoRoot = process.cwd()) {
  const violations = [];
  for (const file of listProductionFiles(repoRoot)) {
    let text;
    try {
      text = readFileSync(resolve(repoRoot, file), "utf8");
    } catch {
      continue;
    }
    violations.push(...scanSource(file, text));
  }
  return violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

export function formatFailureMessage(violations) {
  const lines = ["", `Bearer-token sink rule violated in ${violations.length} place(s):`, ""];
  for (const violation of violations) {
    lines.push(`  ${violation.file}:${violation.line}  [${violation.rule}]`);
    lines.push(`    ${violation.why}`);
    lines.push(`    > ${violation.snippet}`);
    lines.push("");
  }
  lines.push(
    "The credential that authenticates every dashboard route may reach a log stream only masked; it may",
    "be printed raw ONLY at an interactive terminal. Fix by (a) logging `req.path` plus `req.baseUrl`",
    "instead of any request URL, (b) printing a secret through `secretForDisplay` / `launchUrl` (CLI) or",
    "`redactBearerTokenMaterial` (any logger call site), or (c) `fn daemon --rotate-token` when a",
    "credential already reached a file. An allowlist entry needs a reason as strong as the three there.",
  );
  return lines.join("\n");
}

function main() {
  const violations = scanRepository(process.cwd());
  if (violations.length > 0) {
    console.error(formatFailureMessage(violations));
    process.exit(1);
  }
  console.log(`✔ bearer-token sink rule: ${listProductionFiles(process.cwd()).length} production files clean (R1/R2/R3)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
