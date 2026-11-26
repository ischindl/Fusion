#!/usr/bin/env node
/*
FNXC:TestFixtureDuplicateKeys 2026-11-24-22:09 (RUFU-932):
An object literal resolves duplicate keys last-one-wins, so a test fixture that declares one key twice
silently runs the second double while the first reads as configuration. Measured origin: RUFU-522 read the
esbuild `Duplicate key ... in object literal` warnings for `packages/engine/src/__tests__/unrun-pre-merge-gate-wedge.test.ts`
while checking its own edit and found THREE keys doubled in one fake - `workflowDefinitionEpoch`,
`getStaleReviewCallbackWaiverReceipts` and `getProjectId` - in a file whose 27 cases were green, so no test
reported it and the surviving `getProjectId` returned `fn-9243` while the note beside the dead line still
described `test-project`. RUFU-686 collapsed that instance on 2026-11-18; two earlier cards had each added
only the seam they believed missing (RUFU-318 the epoch, RUFU-452 the waiver pair) after an `is not a
function` crash, and nobody checked whether the key already existed. This guard owns the class, not the repro.

Why a dedicated script and not ESLint: `eslint.config.mjs` global-ignores the dashboard-excluded test and
spec patterns plus every `__tests__` directory outside `packages/dashboard` (lines 295-299) deliberately, so
`no-dupe-keys` can never fire on the very files where the doubles live, and `no-dupe-keys` is not configured
anywhere in this repository. The only signal that ever existed was an esbuild warning scrolled past during
vitest collection.

`tsc` is no substitute either, and that is measured, not assumed: TypeScript diagnoses this class as TS1117
("An object literal cannot have multiple properties with the same name") and names the SAME surviving line
esbuild does. Proven by re-running the packages' own tsconfigs with only `exclude` cleared: 30 TS1117 errors
appear across the 9 files this card collapsed (13 dashboard, 12 cli, 5 engine) and all 30 vanish on collapse,
while the surrounding error signature set stays identical. No shipped program reads these files: engine's
tsconfig excludes everything under `src/__tests__`, and cli and dashboard exclude every `.test.ts`/`.test.tsx`
file plus everything under a `__tests__` directory. RUFU-825 is building a changed-files typecheck overlay that
would bring `.test.ts` files under TS1117, but the non-test fixture helpers under `__tests__` (such as
`executor-test-helpers.ts`, where this class is just as deadly) stay excluded there too, so this guard stays
the only reader of those. (tsconfig patterns are spelled in prose here on purpose: this block comment closes
at the first star-slash pair, and every double-star glob separator embeds exactly that pair - which is the
same class of silent-corruption bug this file exists to catch.)

Mechanism chosen by measurement, not assumption (RUFU-932 Step 2, this worktree, HEAD 6f3ea62c1b): the scan
set is 4951 tracked files under `packages/` and `plugins/` (63 MB). esbuild `transform` found 30 findings in
the Step 2 bench at 7.42 s sequential and 2.26 s at concurrency 8 (that bench times the transform phase
alone; the whole check self-reports its own wall clock in its ok line - 2.1-2.5 s repeated, 3.5-4.4 s on a
cold process), and the gate baseline `pnpm test:gate:static` moved 16.76 s -> 18.7 s with this member wired
in, so the chain pays under two seconds. A hand-written TypeScript `ObjectLiteralExpression` walk over the
same set agreed on exactly the same 30 findings but cost 6.55 s, so it stayed the documented fallback. esbuild
is also the exact channel the finding was filed from, and vitest transforms these files with esbuild anyway,
which is why a file this check cannot parse is REPORTED (`parse-error`) and never swallowed into a pass. The
per-file loader matters for that branch: reading a `.test.tsx` with the `ts` loader fails on its first JSX
`>`, so `loaderFor` must stay JSX-aware.

Blind spots this guard provably does not cover, stated so nobody reads coverage into it:
- Spread shadowing. `{ projectId: "a", ...CONST }` where `CONST` also carries `projectId` emits no parser
  warning at all, so whichever value wins is invisible statically. This is precisely the shape
  `verdictless-pre-merge-gate-rerun.test.ts` used to carry before RUFU-686 moved the pair into
  `WORKFLOW_PASS_CACHE_EPOCH`; that refactor is the right repair, not this guard.
- Keys merged at runtime through `Object.assign(store, fake)`, `Object.define*`, or a prototype: no static
  read of a single literal can see them.
- Computed keys are only compared when the parser can evaluate both expressions to the same literal, which
  is esbuild's behaviour and is why distinct dynamic keys stay silent (a negative control, not a gap).
*/
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";

export const ALLOWLIST_PATH = "scripts/lib/duplicate-test-object-keys-allowlist.json";
export const DUPLICATE_FINDING = "duplicate";
export const PARSE_ERROR_FINDING = "parse-error";

const SCAN_ROOTS = ["packages", "plugins"];
const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
const FIXTURE_DIR_PATTERN = /(?:^|\/)__tests__\//;
const PARSABLE_PATTERN = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
const DUPLICATE_MESSAGE_ID = "duplicate-object-key";
const DUPLICATE_TEXT_PATTERN = /^Duplicate key "([^"]*)" in object literal$/;
/**
 * esbuild multiplexes concurrent transform calls over one service process, so the scan is I/O- and
 * Go-parallel rather than CPU-serial: measured 7.42 s sequential against 2.26 s at this bound.
 */
const SCAN_CONCURRENCY = 8;

/**
 * A scan target is a test/spec file or any parsable file inside a `__tests__` directory, so shared fixture
 * helpers such as `executor-test-helpers.ts` are read and not only the case files that import them.
 */
export function isScanTarget(filePath) {
  return PARSABLE_PATTERN.test(filePath) && (TEST_FILE_PATTERN.test(filePath) || FIXTURE_DIR_PATTERN.test(filePath));
}

function loaderFor(filePath) {
  if (filePath.endsWith(".tsx") || filePath.endsWith(".jsx")) {
    return filePath.endsWith(".tsx") ? "tsx" : "jsx";
  }
  if (filePath.endsWith(".mjs") || filePath.endsWith(".cjs") || filePath.endsWith(".js")) {
    return "js";
  }
  return "ts";
}

export function listTrackedTargets() {
  const result = spawnSync("git", ["ls-files", "--", ...SCAN_ROOTS], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || "git ls-files failed");
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .filter(isScanTarget);
}

/**
 * A missing allowlist is an honest absence: zero waivers, and the guard still runs. A file that exists but
 * cannot be read or parsed refuses instead, because a silently unread waiver file is how a guard starts
 * disagreeing with itself about what it permits (RUFU-932 Step 3).
 */
export function loadAllowlistEntries(allowlistPath = ALLOWLIST_PATH) {
  let raw;
  try {
    raw = readFileSync(allowlistPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw new Error(`Failed to read ${allowlistPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${allowlistPath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!Array.isArray(parsed.entries)) {
    throw new Error(`${allowlistPath} must contain an entries array`);
  }
  return parsed.entries;
}

/**
 * A waiver entry is `{ file, reason, allowlistedAt, key? }`. With `key` it waives exactly that one key in
 * that one file, which is the honest shape: a new duplicate added beside a waived one still fails. Without
 * `key` it waives the whole file, which only makes sense for a file this parser cannot read at all.
 */
export function buildAllowlist(entries = []) {
  const files = new Set();
  const keys = new Map();
  const waivers = [];
  for (const [index, entry] of entries.entries()) {
    if (!entry || typeof entry.file !== "string" || entry.file.trim() === "") {
      throw new Error(`${ALLOWLIST_PATH} entries[${index}] must include a non-empty file`);
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      throw new Error(`${ALLOWLIST_PATH} entries[${index}] for ${entry.file} must include a non-empty reason`);
    }
    if (entry.key !== undefined && (typeof entry.key !== "string" || entry.key.trim() === "")) {
      throw new Error(`${ALLOWLIST_PATH} entries[${index}] for ${entry.file} must use a non-empty key or omit it`);
    }
    if (entry.key === undefined) {
      files.add(entry.file);
      waivers.push({ file: entry.file, key: null, reason: entry.reason });
      continue;
    }
    if (!keys.has(entry.file)) keys.set(entry.file, new Set());
    keys.get(entry.file).add(entry.key);
    waivers.push({ file: entry.file, key: entry.key, reason: entry.reason });
  }
  return { files, keys, waivers };
}

/** The reason a waiver was granted, so the guard prints it on every run instead of hiding a silent pass. */
function waiverReasonFor(allowlist, filePath, finding) {
  const wholeFile = allowlist.files.has(filePath) && finding.type === PARSE_ERROR_FINDING;
  const match = allowlist.waivers.find(
    (waiver) => waiver.file === filePath && (waiver.key === null ? wholeFile : waiver.key === finding.key),
  );
  return match?.reason ?? "(no reason recorded)";
}

function waivesFinding(allowlist, filePath, finding) {
  if (allowlist.files.has(filePath)) {
    return finding.type === PARSE_ERROR_FINDING;
  }
  const waivedKeys = allowlist.keys.get(filePath);
  if (!waivedKeys || finding.type !== DUPLICATE_FINDING) return false;
  return finding.key !== null && waivedKeys.has(finding.key);
}

/**
 * One parser pass over one source, before any waiver. Kept separate from `scanFileContent` so the tree scan
 * can count waived findings without paying for a second parse of every file.
 */
async function parseFindings(source, filePath) {
  let result;
  try {
    result = await transform(source, {
      loader: loaderFor(filePath),
      format: "esm",
      target: "esnext",
      sourcefile: filePath,
      logOverride: { [DUPLICATE_MESSAGE_ID]: "warning" },
    });
  } catch (error) {
    const first = Array.isArray(error?.errors) ? error.errors[0] : undefined;
    return [
      {
        filePath,
        type: PARSE_ERROR_FINDING,
        key: null,
        lineNumber: first?.location?.line ?? 1,
        text: first?.text ?? String(error?.message ?? error).split("\n")[0],
      },
    ];
  }

  const findings = [];
  for (const warning of result.warnings ?? []) {
    if (warning.id !== DUPLICATE_MESSAGE_ID) continue;
    const text = String(warning.text ?? "");
    const keyMatch = DUPLICATE_TEXT_PATTERN.exec(text);
    if (!keyMatch) continue;
    findings.push({
      filePath,
      type: DUPLICATE_FINDING,
      key: keyMatch[1],
      lineNumber: warning.location?.line ?? 0,
      text: warning.location?.lineText ? String(warning.location.lineText).trim() : text,
    });
  }
  return findings;
}

/**
 * In-memory seam: the whole decision table is driven from fixture strings through this function, so no test
 * needs a scratch repository. Returns the findings a source still carries after waivers; an empty array means
 * the source is clean, waived, or outside the scan set. Waiver semantics are shared with `scanFiles` through
 * `waivesFinding`, so a whole-file waiver suppresses parse errors there and here alike - it can never become a
 * per-file lint-off switch that hides real duplicates.
 */
export async function scanFileContent(source, filePath, options = {}) {
  if (!isScanTarget(filePath)) return [];
  const allowlist = options.allowlist ?? buildAllowlist(options.allowlistEntries ?? []);
  const findings = await parseFindings(source, filePath);
  return findings.filter((finding) => !waivesFinding(allowlist, filePath, finding));
}
/** Bounded-concurrency scan over tracked files; never evaluates a module, only parses it. */
export async function scanFiles(files = listTrackedTargets(), options = {}) {
  const allowlist = options.allowlist ?? buildAllowlist(options.allowlistEntries ?? loadAllowlistEntries());
  const findings = [];
  const waivedFindings = [];
  let scanned = 0;
  let cursor = 0;

  async function worker() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= files.length) return;
      const filePath = files[index];
      if (!isScanTarget(filePath)) continue;
      let source;
      try {
        source = readFileSync(filePath, "utf8");
      } catch (error) {
        findings.push({
          filePath,
          type: PARSE_ERROR_FINDING,
          key: null,
          lineNumber: 1,
          text: `unreadable: ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }
      scanned += 1;
      const parsed = await parseFindings(source, filePath);
      const kept = [];
      for (const finding of parsed) {
        if (waivesFinding(allowlist, filePath, finding)) {
          waivedFindings.push({ ...finding, reason: waiverReasonFor(allowlist, filePath, finding) });
          continue;
        }
        kept.push(finding);
      }
      findings.push(...kept);
    }
  }

  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, Math.max(1, files.length)) }, () => worker()));
  return { findings, waivedFindings, scanned };
}

export function formatFailureMessage(findings, waivedFindings = []) {
  const duplicates = findings.filter((finding) => finding.type === DUPLICATE_FINDING);
  const parseErrors = findings.filter((finding) => finding.type === PARSE_ERROR_FINDING);
  const header = [
    "[check-no-duplicate-test-object-keys] a test fixture declares the same object key twice.",
    "In an object literal the LAST declaration wins, so the earlier double is dead code that reads as",
    "configuration: RUFU-686 measured exactly this in unrun-pre-merge-gate-wedge.test.ts, where a dead",
    '`getProjectId: vi.fn().mockReturnValue("test-project")` sat above the live `vi.fn(() => "fn-9243")`.',
    "Collapse each pair to ONE key, keep the value production observes today, and keep both causal notes.",
    "ESLint global-ignores packages/!(dashboard) test files and __tests__/** on purpose, so no-dupe-keys",
    "cannot fire here; this check is the only machine that reads these literals.",
    "Blind spot it cannot see: a key overridden by a later `...CONST` spread emits no parser warning.",
  ];

  const lines = [];
  if (duplicates.length > 0) {
    lines.push("", "Duplicate keys:");
    for (const finding of duplicates) {
      lines.push(`  ${finding.filePath}:${finding.lineNumber} [${finding.key}] ${finding.text}`);
    }
  }
  if (parseErrors.length > 0) {
    lines.push("", "Files this check could not parse (a file it cannot read is a finding, never a pass):");
    for (const finding of parseErrors) {
      lines.push(`  ${finding.filePath}:${finding.lineNumber} ${finding.text}`);
    }
  }
  lines.push(
    "",
    `A legitimately deferred case gets a dated entry in ${ALLOWLIST_PATH}: one non-empty reason per finding,`,
    "key-level waiver preferred; a whole-file waiver (no key) is only for a file that cannot be parsed at all.",
  );

  if (waivedFindings.length > 0) {
    lines.push("", "Waived by the allowlist (printed on every run so a waiver cannot age into invisibility):");
    lines.push(...formatWaivedFindings(waivedFindings));
  }

  return [...header, ...lines].join("\n");
}

/** @param {Array<{filePath: string, key: string|null, reason: string}>} waivedFindings */
export function formatWaivedFindings(waivedFindings) {
  return waivedFindings.map(
    (finding) => `  ${finding.filePath}${finding.key === null ? "" : ` [${finding.key}]`} - ${finding.reason}`,
  );
}

export async function main() {
  // Self-reports its own wall clock: this check is a member of a blocking chain, so its cost must be
  // readable from the gate log without anyone re-measuring it by hand (RUFU-932 Step 4 budget).
  const startedAt = Date.now();
  let files;
  try {
    files = listTrackedTargets();
  } catch (error) {
    console.error(`[check-no-duplicate-test-object-keys] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const { findings, waivedFindings, scanned } = await scanFiles(files);
  if (findings.length > 0) {
    console.error(formatFailureMessage(findings, waivedFindings));
    return 1;
  }

  console.log(`[check-no-duplicate-test-object-keys] ok (${scanned} files inspected, 0 findings in ${Date.now() - startedAt}ms)`);
  if (waivedFindings.length > 0) {
    console.log(`  ${waivedFindings.length} waived by ${ALLOWLIST_PATH}:`);
    for (const line of formatWaivedFindings(waivedFindings)) console.log(line);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
