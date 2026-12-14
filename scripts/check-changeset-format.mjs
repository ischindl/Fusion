#!/usr/bin/env node
/*
 * FNXC:Changelog 2026-06-24-15:00:
 * Changeset format linter. Validates that all .changeset/*.md files follow
 * the structured schema (summary, category, dev labeled fields). During the
 * transition period, legacy freeform changesets produce warnings (exit 0).
 * Structurally invalid changesets (partial fields, bad category, over-length
 * summary) always produce errors (exit 1). Use --strict to fail on legacy
 * changesets.
 */

/*
 * FNXC:ChangesetDeltaGate 2026-12-14-05:14:
 * Delta mode (`--files <path...>` / scanChangesets(dir, { onlyFiles })) validates
 * exactly the named changeset paths instead of the whole directory. It exists
 * because the merge lane composes a test-file-narrowed vitest command for a
 * code card that also carries a changeset (measured on RUFU-1260: commit
 * 97dd507be8 introduced a 142-char summary whose validation never ran on the
 * card-to-main path), so the whole-repo composition was the only member of
 * pretest/test:gate:static that could catch it — and running that composition
 * at land time would refuse every later card for a violation already on main.
 * Delta mode charges each card only the changesets its own diff adds or
 * modifies. A named file missing from disk is an ERROR (a vacuous guard is
 * worse than a red one). Legacy freeform warning semantics are deliberately
 * untouched: warnings exit 0 unless --strict, byte-identical literal below.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseChangesetFile, validateChangeset, CATEGORIES } from "./lib/changeset-schema.mjs";

const STRICT = process.argv.includes("--strict");
const CHANGESET_DIR = ".changeset";

/**
 * Validate one changeset file and append its findings.
 * @param {string} label - path fragment shown in the finding message.
 * @param {string} filePath - path to read.
 * @returns {{errors: string[], warnings: string[]}}
 */
function validateOneFile(label, filePath) {
  const errors = [];
  const warnings = [];
  const raw = readFileSync(filePath, "utf8");
  const { parsed } = parseChangesetFile(raw);

  if (!parsed) {
    errors.push(`${label}: empty or unparseable body`);
    return { errors, warnings };
  }

  if (parsed.legacy && !STRICT) {
    warnings.push(
      `${label}: legacy freeform format (no labeled fields). Expected: summary, category, dev.`,
    );
    return { errors, warnings };
  }

  if (parsed.legacy && STRICT) {
    errors.push(
      `${label}: legacy freeform format not allowed in --strict mode. Migrate to labeled fields (summary, category, dev).`,
    );
    return { errors, warnings };
  }

  const validation = validateChangeset(parsed);
  if (!validation.valid) {
    for (const err of validation.errors) {
      errors.push(`${label}: ${err}`);
    }
  }
  return { errors, warnings };
}

/**
 * Scan changesets and return findings.
 * @param {string} [dir] - directory to scan in whole-repo mode (default `.changeset`).
 *   Ignored in delta mode.
 * @param {{onlyFiles?: string[]}} [options] - delta mode. When `onlyFiles` is
 *   present, each entry is a path resolved from the process working directory
 *   (the CLI passes repo-relative paths such as `.changeset/foo.md`); `dir` is
 *   ignored. README.md is skipped; a named file missing from disk is an error.
 * @returns {{errors: string[], warnings: string[]}}
 */
export function scanChangesets(dir = CHANGESET_DIR, options = {}) {
  const { onlyFiles } = options;

  if (onlyFiles) {
    const errors = [];
    const warnings = [];
    for (const entry of onlyFiles) {
      const rel = String(entry).replace(/^\.\//, "");
      // Delta mode invents no work for the README: skipping it keeps the
      // whole-repo exemption identical.
      if (basename(rel) === "README.md") continue;
      if (!existsSync(rel)) {
        // A vacuous guard is worse than a red one: a named file the caller
        // believes exists must never silently validate nothing.
        errors.push(`${rel}: file does not exist on disk`);
        continue;
      }
      const found = validateOneFile(rel, rel);
      errors.push(...found.errors);
      warnings.push(...found.warnings);
    }
    return { errors, warnings };
  }

  const errors = [];
  const warnings = [];

  if (!existsSync(dir)) {
    return { errors, warnings };
  }

  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".md") && f !== "README.md",
  );

  for (const file of files) {
    const found = validateOneFile(file, join(dir, file));
    errors.push(...found.errors);
    warnings.push(...found.warnings);
  }

  return { errors, warnings };
}

/**
 * Parse the `--files <path...>` CLI flag: everything after `--files` up to the
 * next `--flag` token. Returns null when the flag is absent.
 * @param {string[]} argv
 * @returns {string[] | null}
 */
export function parseFilesFlag(argv) {
  const idx = argv.indexOf("--files");
  if (idx === -1) return null;
  const files = [];
  for (let i = idx + 1; i < argv.length; i += 1) {
    if (argv[i].startsWith("--")) break;
    files.push(argv[i]);
  }
  return files;
}

export function main() {
  const onlyFiles = parseFilesFlag(process.argv);
  const { errors, warnings } = scanChangesets(undefined, onlyFiles ? { onlyFiles } : {});

  for (const w of warnings) {
    console.warn(`  WARN  ${w}`);
  }

  if (errors.length > 0) {
    for (const e of errors) {
      console.error(`  FAIL  ${e}`);
    }
    console.error(
      `\nChangeset format check failed. Valid categories: ${CATEGORIES.join(", ")}.`,
    );
    console.error(
      "Expected body format:\n  summary: One-line user-facing description.\n  category: <one of: " +
        CATEGORIES.join(", ") + ">\n  dev: Optional developer detail.",
    );
    return 1;
  }

  if (warnings.length > 0) {
    console.warn(
      `\nChangeset format check passed with ${warnings.length} legacy warning(s).`,
    );
  }

  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
