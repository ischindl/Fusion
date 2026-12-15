/*
FNXC:StoredTextCharset 2026-12-15-14:20 (RUFU-1098):
The report-only stored-text census. The tracked-file sentinel cannot see the class it guards:
`.fusion/` is gitignored (.gitignore:45) and stored task rows never live in a tracked file, so the
already-stored contaminated backlog (intake measurement: 56 cards over 1054 mirrors) had no probe at
all. This module answers "which cards on THIS board, without SQL" by reading only local filesystem
truth — the task mirrors and the memory files — through INJECTED readers, so a unit test never
touches `.fusion/` and the module has no database, no mutation and no lifecycle authority.

The census is REPORT ONLY and never mutates, per the locked intake decision: no new path may
mutate or delete an existing record. Remediation stays a human or agent action (the RUFU-294
shape: an appended corrective comment), because task text is evidence and rewriting stored records
is the operator's decision. It consumes the SAME rule file as the repository gate and the runtime
guard (text-integrity/non-latin-script.ts) so the three surfaces cannot drift, and it never prints
or returns an offending character: findings carry the U+XXXX label, index and script only.
*/

import { join } from "node:path";

import { findNonLatinLetters } from "./non-latin-script.js";

/** The filesystem capabilities the census reads through. Nothing else touches disk. */
export interface StoredTextCensusReaders {
  /** Resolve one file's text, or null when it is missing/unreadable (a read miss is never a throw). */
  readFile: (path: string) => Promise<string | null>;
  /** List one directory's entry names, or [] when it is missing/unreadable. */
  listDir: (path: string) => Promise<string[]>;
}

/** One finding. Carries ONLY the card or file id, field, code-point label, index and script. */
export interface StoredTextCensusFinding {
  id: string;
  field: string;
  codePoint: string;
  index: number;
  script: string;
}

/** The census-shaped aggregate: counts first, findings last and capped. */
export interface StoredTextCensusResult {
  /** Mirrors plus memory files scanned (parse failures excluded, counted in unreadable). */
  scanned: number;
  /** Distinct cards with at least one finding (memory files are not cards). */
  cardsWithFindings: number;
  /** Finding counts per field: title | description | comment | steering | memory. */
  byField: Record<string, number>;
  /** Distinct U+XXXX labels across ALL findings, before the report cap. */
  distinctCodePoints: number;
  /** Capped finding list (CENSUS_MAX_REPORTED_FINDINGS); never an offending character. */
  findings: StoredTextCensusFinding[];
  /** True when findings were capped: the aggregate counts stay complete. */
  truncated: boolean;
  /** Mirrors/memory files that could not be read or parsed (a miss, never a throw). */
  unreadable: number;
}

/** The report cap. Aggregate counts stay complete; only the enumerated list is bounded. */
export const CENSUS_MAX_REPORTED_FINDINGS = 500;

/**
 * Allowlist entries mirror the sentinel's ALLOWLIST shape: a pattern and a one-line reason.
 * Legitimacy is expressed ONLY through this table; no script is ever banned outright. The census's
 * default table is empty — the sentinel's entries name TRACKED files (locale catalogs, READMEs),
 * which the census never reads — but the shape is pinned by test so a future legitimate
 * stored-text source (e.g. a translated template mirror) can be admitted with a reason.
 */
export interface CensusAllowlistEntry {
  pattern: string;
  reason: string;
}

export const STORED_TEXT_CENSUS_ALLOWLIST: readonly CensusAllowlistEntry[] = [];

/** Does `id` match an allowlist pattern? Exact, `dir/**` prefix, or basename-glob — the sentinel's matcher, narrowed. */
function isCensusAllowlisted(id: string, allowlist: readonly CensusAllowlistEntry[]): boolean {
  return allowlist.some((entry) => {
    if (entry.pattern === id) return true;
    if (entry.pattern.endsWith("/**")) {
      const prefix = entry.pattern.slice(0, -3);
      return id.startsWith(`${prefix}/`);
    }
    return id.split("/").pop() === entry.pattern;
  });
}

interface MirrorTaskShape {
  title?: unknown;
  description?: unknown;
  comments?: unknown;
  steeringComments?: unknown;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function fieldTexts(task: MirrorTaskShape): Array<{ field: string; text: string }> {
  const out: Array<{ field: string; text: string }> = [
    { field: "title", text: textOf(task.title) },
    { field: "description", text: textOf(task.description) },
  ];
  if (Array.isArray(task.comments)) {
    for (const comment of task.comments) {
      if (comment && typeof comment === "object" && typeof (comment as { text?: unknown }).text === "string") {
        out.push({ field: "comment", text: (comment as { text: string }).text });
      }
    }
  }
  if (Array.isArray(task.steeringComments)) {
    for (const comment of task.steeringComments) {
      if (comment && typeof comment === "object" && typeof (comment as { text?: unknown }).text === "string") {
        out.push({ field: "steering", text: (comment as { text: string }).text });
      }
    }
  }
  return out;
}

export interface CensusStoredTextOptions {
  /** Project root; `.fusion/tasks` and `.fusion/memory` hang off it. */
  rootDir: string;
  /** Allowlist entries; defaults to the module's (empty) table. */
  allowlist?: readonly CensusAllowlistEntry[];
  /** Scan mirrors only (skip memory files). */
  tasksOnly?: boolean;
  /** Scan memory files only (skip mirrors). */
  memoryOnly?: boolean;
  /** Report cap; defaults to CENSUS_MAX_REPORTED_FINDINGS. */
  maxFindings?: number;
}

/**
 * The census proper: pure, injected readers, zero mutation, zero database. Every path it builds is
 * passed to the injected readers and never opened here. A missing directory or an unparseable
 * mirror is counted in `unreadable`, never thrown: a census run is a measurement, not a gate.
 */
export async function censusStoredText(options: CensusStoredTextOptions, readers: StoredTextCensusReaders): Promise<StoredTextCensusResult> {
  const allowlist = options.allowlist ?? STORED_TEXT_CENSUS_ALLOWLIST;
  const maxFindings = options.maxFindings ?? CENSUS_MAX_REPORTED_FINDINGS;
  const findings: StoredTextCensusFinding[] = [];
  const byField: Record<string, number> = {};
  const codePointSet = new Set<string>();
  const cardsWithFindings = new Set<string>();
  let scanned = 0;
  let unreadable = 0;

  const record = (id: string, field: string, findingList: ReturnType<typeof findNonLatinLetters>, isCard: boolean): void => {
    if (findingList.length === 0) return;
    if (isCensusAllowlisted(id, allowlist)) return;
    for (const finding of findingList) {
      codePointSet.add(finding.codePoint);
      byField[field] = (byField[field] ?? 0) + 1;
      if (isCard) {
        cardsWithFindings.add(id);
      }
      if (findings.length < maxFindings) {
        findings.push({ id, field, codePoint: finding.codePoint, index: finding.index, script: finding.script });
      }
    }
  };

  if (!options.memoryOnly) {
    const tasksDir = join(options.rootDir, ".fusion", "tasks");
    const ids = await readers.listDir(tasksDir);
    for (const id of ids) {
      const raw = await readers.readFile(join(tasksDir, id, "task.json"));
      if (raw === null) {
        unreadable += 1;
        continue;
      }
      let parsed: MirrorTaskShape;
      try {
        parsed = JSON.parse(raw) as MirrorTaskShape;
      } catch {
        unreadable += 1;
        continue;
      }
      scanned += 1;
      for (const { field, text } of fieldTexts(parsed)) {
        record(id, field, findNonLatinLetters(text), true);
      }
    }
  }

  if (!options.tasksOnly) {
    const memoryDir = join(options.rootDir, ".fusion", "memory");
    for (const name of await readers.listDir(memoryDir)) {
      if (!name.endsWith(".md")) continue; // ARCHIVE-*.md is a .md name; the daily files too.
      const raw = await readers.readFile(join(memoryDir, name));
      if (raw === null) {
        unreadable += 1;
        continue;
      }
      scanned += 1;
      record(join(".fusion", "memory", name), "memory", findNonLatinLetters(raw), false);
    }
    const agentDir = join(options.rootDir, ".fusion", "agent-memory");
    for (const agentId of await readers.listDir(agentDir)) {
      const raw = await readers.readFile(join(agentDir, agentId, "MEMORY.md"));
      if (raw === null) {
        unreadable += 1;
        continue;
      }
      scanned += 1;
      record(join(".fusion", "agent-memory", agentId, "MEMORY.md"), "memory", findNonLatinLetters(raw), false);
    }
  }

  return {
    scanned,
    cardsWithFindings: cardsWithFindings.size,
    byField,
    distinctCodePoints: codePointSet.size,
    findings,
    truncated: findings.length >= maxFindings && (Object.values(byField).reduce((a, b) => a + b, 0) > findings.length),
    unreadable,
  };
}