#!/usr/bin/env node
/*
FNXC:StoredTextCharset 2026-12-15-14:25 (RUFU-1098):
The report-only stored-text census CLI. The tracked-file sentinel cannot see stored card text:
`.fusion/` is gitignored and stored rows never live in a tracked file, so the already-stored
contaminated backlog had no probe. This script answers "which cards on THIS board, without SQL" by
reading local filesystem truth (task mirrors + memory files) through the pure `censusStoredText`
from the built core, or — with `--board` — stored rows through the sanctioned `importCore()`/
`openBackend` seam from scripts/lib/backend-db.mjs.

It reports and writes NOTHING: no mutation, no rewrite, no database write, no lifecycle action.
It never prints an offending character — findings carry the U+XXXX label, index and script only.
A zero-finding run exits 0; a read failure exits non-zero with a named reason.
*/

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { importCore, openBackend } from "./lib/backend-db.mjs";

/*
FNXC:StoredTextCharset 2026-12-15-14:25 (RUFU-1098):
Readers for the pure census. A missing directory answers [] and a missing file answers null — a
read miss is a measurement, never a throw; only an unexpected failure (permission, I/O error other
than ENOENT) aborts the run with a named reason.
*/
function makeFsReaders() {
  return {
    readFile: async (path) => {
      try {
        return await readFile(path, "utf-8");
      } catch (error) {
        if (error && error.code === "ENOENT") return null;
        throw error;
      }
    },
    listDir: async (path) => {
      try {
        const entries = await readdir(path);
        return entries;
      } catch (error) {
        if (error && error.code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

function parseArgs(argv) {
  const options = { json: false, top: 20, memoryOnly: false, tasksOnly: false, board: false, root: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--memory-only") options.memoryOnly = true;
    else if (arg === "--tasks-only") options.tasksOnly = true;
    else if (arg === "--board") options.board = true;
    else if (arg === "--top") {
      const value = Number(argv[i + 1]);
      if (!Number.isInteger(value) || value < 1) {
        throw new Error("census-read-failure: --top requires a positive integer");
      }
      options.top = value;
      i += 1;
    } else if (arg === "--root") {
      options.root = argv[i + 1];
      if (!options.root) throw new Error("census-read-failure: --root requires a path");
      i += 1;
    } else {
      throw new Error(`census-read-failure: unknown argument ${arg}`);
    }
  }
  return options;
}

/* Board mode: read stored rows through the sanctioned backend seam and aggregate the same shape. */
async function boardCensus(options) {
  let backend;
  try {
    backend = await openBackend(options.root);
  } catch (error) {
    throw new Error(`board-unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const core = backend.core;
    const tasks = await backend.store.listTasks({ includeArchived: false });
    const findings = [];
    const byField = {};
    const codePointSet = new Set();
    const cardsWithFindings = new Set();
    let scanned = 0;
    for (const task of tasks) {
      scanned += 1;
      const fields = [
        { field: "title", text: typeof task.title === "string" ? task.title : "" },
        { field: "description", text: typeof task.description === "string" ? task.description : "" },
      ];
      for (const comment of Array.isArray(task.comments) ? task.comments : []) {
        if (comment && typeof comment.text === "string") fields.push({ field: "comment", text: comment.text });
      }
      for (const comment of Array.isArray(task.steeringComments) ? task.steeringComments : []) {
        if (comment && typeof comment.text === "string") fields.push({ field: "steering", text: comment.text });
      }
      for (const { field, text } of fields) {
        for (const finding of core.findNonLatinLetters(text)) {
          codePointSet.add(finding.codePoint);
          byField[field] = (byField[field] ?? 0) + 1;
          cardsWithFindings.add(task.id);
          if (findings.length < core.CENSUS_MAX_REPORTED_FINDINGS) {
            findings.push({ id: task.id, field, codePoint: finding.codePoint, index: finding.index, script: finding.script });
          }
        }
      }
    }
    const totalFindings = Object.values(byField).reduce((sum, count) => sum + count, 0);
    return {
      scanned,
      cardsWithFindings: cardsWithFindings.size,
      byField,
      distinctCodePoints: codePointSet.size,
      findings: findings.slice(0, options.top),
      truncated: totalFindings > findings.length,
      unreadable: 0,
      source: "board",
    };
  } finally {
    await backend.shutdown().catch(() => undefined);
  }
}

function renderHumanReport(result, options) {
  const lines = [];
  lines.push("Stored-text non-Latin census (report-only; nothing was mutated).");
  lines.push(`Source: ${options.board ? "board rows" : "local mirrors + memory files"} under ${options.root}`);
  lines.push(`Scanned: ${result.scanned}  Unreadable: ${result.unreadable}`);
  lines.push(`Cards with findings: ${result.cardsWithFindings}`);
  lines.push(`Distinct code points: ${result.distinctCodePoints}`);
  const fields = Object.entries(result.byField);
  lines.push(`By field: ${fields.length === 0 ? "(none)" : fields.map(([field, count]) => `${field}=${count}`).join(", ")}`);
  if (result.findings.length > 0) {
    lines.push(`Top ${result.findings.length}${result.truncated ? " (capped)" : ""} findings (code point labels, never the characters):`);
    for (const finding of result.findings) {
      lines.push(`  ${finding.id} [${finding.field}] ${finding.codePoint} at index ${finding.index} (${finding.script})`);
    }
  } else {
    lines.push("No findings.");
  }
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  const core = await importCore();
  let result;
  try {
    if (options.board) {
      result = await boardCensus(options);
    } else {
      result = await core.censusStoredText(
        { rootDir: options.root, tasksOnly: options.tasksOnly, memoryOnly: options.memoryOnly },
        makeFsReaders(),
      );
      result.source = "filesystem";
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`census-read-failure: ${message}`);
    process.exit(1);
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderHumanReport(result, options)}\n`);
  }
  // A zero-finding run exits 0; findings are a measurement, not a gate failure.
  process.exit(0);
}

await main();