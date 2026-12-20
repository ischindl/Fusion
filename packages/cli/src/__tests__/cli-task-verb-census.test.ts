import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
FNXC:CliTaskVerbCensus 2026-12-20-02:28:
RUFU-1171 makes the command strings shown to operators a census surface, not a collection of isolated
sentences. The registered verbs come from the task dispatcher; the references come from production CLI
source (comments stripped), the reference guide, and the guides shipped in the package. The waiver stays
off the shell surface an agent can reach, so bypass-review and pr-create are negative controls, not verbs
to add to the dispatcher.
*/

const REPO_ROOT = resolve(__dirname, "../../../..");
const DEPENDENCY_OPERATION_WORDS = ["add", "remove", "replace", "set"] as const;
const MEASURED_TASK_VERB_COUNT = 35;
const TOTAL_OCCURRENCE_FLOOR = 20;
const SYNTHETIC_VERB = "probe-not-a-verb";

type SurfaceId = "cli-source" | "reference-guide" | "shipped-guides";

type SourceFile = {
  path: string;
  text: string;
};

type Surface = {
  id: SurfaceId;
  files: SourceFile[];
};

type VerbReference = {
  file: string;
  line: number;
  verb: string;
  excerpt: string;
};

/*
FNXC:CliTaskVerbCensusAllowlist 2026-12-20-02:28:
These are prose, not commands: the extension describes linking a feature to a task. The two skill rows
are generated copies of that same description and must remain readable without becoming command names.
*/
const PROSE_EXCEPTIONS: ReadonlyArray<{ file: string; verb: string; reason: string }> = [
  {
    file: "packages/cli/src/extension.ts",
    verb: "for",
    reason: "prose: 'Link a feature to a fn task for implementation' is not a command",
  },
  {
    file: "packages/cli/skill/fusion/references/extension-tools.md",
    verb: "for",
    reason: "generated prose copy of the extension description, not a command",
  },
  {
    file: "packages/cli/skill/fusion/references/fusion-capabilities.md",
    verb: "for",
    reason: "generated prose copy of the extension description, not a command",
  },
];

/*
FNXC:CliTaskVerbCensusDeferred 2026-12-20-02:28:
D10 keeps repo-local narrative documents outside the enforced surface. Each row names the deferred verb,
the card that owns the deferral, and the editorial reason; Step 6 records the follow-up owner on the card.
The rows are never used to suppress a finding inside one of the three enforced surfaces.
*/
const DEFERRED_DOC_HITS: ReadonlyArray<{
  file: string;
  verb: string;
  owningTaskId: string;
  reason: string;
}> = [
  {
    file: "docs/task-management.md",
    verb: "pr-create",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: retired PR verb in a narrative example; editorial follow-up owns the rewrite",
  },
  {
    file: "docs/task-management.md",
    verb: "add",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: legacy task-creation spelling needs an editorial decision",
  },
  {
    file: "docs/task-management.md",
    verb: "archive",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: archive names a retired feature and needs its own editorial decision",
  },
  {
    file: "docs/task-management.md",
    verb: "promote",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: promote and its fn_task_promote sibling need an editorial decision",
  },
  {
    file: "docs/architecture.md",
    verb: "add",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: narrative architecture reference is outside the shipped surface",
  },
  {
    file: "docs/run-audit.md",
    verb: "promote",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: narrative audit reference is outside the shipped surface",
  },
  {
    file: "packages/cli/STANDALONE.md",
    verb: "pr-create",
    owningTaskId: "RUFU-1171",
    reason: "D10 deferral: STANDALONE.md is not in the package files list and needs an editorial decision",
  },
];

const SURFACE_COVERAGE_FLOORS: Record<SurfaceId, number> = {
  "cli-source": 80,
  "reference-guide": 140,
  "shipped-guides": 50,
};

/** Strip comments while retaining line numbers for violation locations. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

function collectSourceFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
  }
}

function collectMarkdownFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectMarkdownFiles(full, out);
      continue;
    }
    if (entry.endsWith(".md")) out.push(full);
  }
}

function repoPath(file: string): string {
  return relative(REPO_ROOT, file).replace(/\\/g, "/");
}

function readSourceFile(file: string, strip = false): SourceFile {
  const text = readFileSync(file, "utf8");
  return { path: repoPath(file), text: strip ? stripComments(text) : text };
}

/**
 * Read only the task dispatcher's own switch. The outer case is excluded; labels at the switch's
 * indentation are verbs, and any deeper case label is a nested-switch guard failure.
 */
function collectRegisteredTaskSubcommands(source: string): Set<string> {
  const lines = stripComments(source).split("\n");
  const start = lines.findIndex((line) => line.trim() === 'case "task": {');
  if (start < 0) throw new Error("task dispatcher block not found");

  const outerIndent = lines[start].match(/^ */)?.[0].length ?? 0;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const match = lines[index].match(/^(\s*)case "[^"]+":/);
    if (match && match[1].length === outerIndent) {
      end = index;
      break;
    }
  }

  const verbs = new Set<string>();
  for (let index = start + 1; index < end; index += 1) {
    const match = lines[index].match(/^(\s*)case "([^"]+)":/);
    if (!match) continue;
    if (match[1].length !== outerIndent + 4) {
      throw new Error(`nested case label in task dispatcher at line ${index + 1}`);
    }
    verbs.add(match[2]);
  }

  // These words belong to the deps operation array, not to the task verb registry.
  for (const word of DEPENDENCY_OPERATION_WORDS) verbs.delete(word);
  return verbs;
}

/** Extract every command-shaped reference, retaining a one-line excerpt for diagnostics. */
function extractTaskVerbReferences(text: string, file = "<memory>"): VerbReference[] {
  const references: VerbReference[] = [];
  const pattern = /fn task ([a-z][a-z0-9-]*)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const lineStart = text.lastIndexOf("\n", match.index - 1) + 1;
    const nextNewline = text.indexOf("\n", match.index);
    const lineEnd = nextNewline < 0 ? text.length : nextNewline;
    references.push({
      file,
      line: text.slice(0, match.index).split("\n").length,
      verb: match[1],
      excerpt: text.slice(lineStart, lineEnd).trim().slice(0, 240),
    });
  }
  return references;
}

function isProseException(file: string, verb: string): boolean {
  return PROSE_EXCEPTIONS.some((row) => row.file === file && row.verb === verb);
}

function scanFiles(files: ReadonlyArray<SourceFile>, registered: ReadonlySet<string>) {
  const references: VerbReference[] = [];
  const allowedReferences: VerbReference[] = [];
  const violations: string[] = [];
  for (const file of files) {
    for (const reference of extractTaskVerbReferences(file.text, file.path)) {
      references.push(reference);
      if (registered.has(reference.verb) || isProseException(reference.file, reference.verb)) {
        allowedReferences.push(reference);
        continue;
      }
      violations.push(`${reference.file}:${reference.line} verb=${reference.verb} :: ${reference.excerpt}`);
    }
  }
  return { references, allowedReferences, violations };
}

function loadCensus(): { registered: Set<string>; surfaces: Surface[] } {
  const registered = collectRegisteredTaskSubcommands(
    readFileSync(join(REPO_ROOT, "packages/cli/src/bin.ts"), "utf8"),
  );

  const sourcePaths: string[] = [];
  collectSourceFiles(join(REPO_ROOT, "packages/cli/src"), sourcePaths);
  const cliFiles = sourcePaths.map((file) => readSourceFile(file, true));

  const referenceGuide = readSourceFile(join(REPO_ROOT, "docs/cli-reference.md"));
  const skillPaths: string[] = [];
  collectMarkdownFiles(join(REPO_ROOT, "packages/cli/skill"), skillPaths);
  const skillFiles = skillPaths.map((file) => readSourceFile(file));

  return {
    registered,
    surfaces: [
      { id: "cli-source", files: cliFiles },
      { id: "reference-guide", files: [referenceGuide] },
      { id: "shipped-guides", files: skillFiles },
    ],
  };
}

function withSyntheticProbe(files: ReadonlyArray<SourceFile>): SourceFile[] {
  if (files.length === 0) return [];
  return files.map((file, index) =>
    index === 0 ? { ...file, text: `${file.text}\nfn task ${SYNTHETIC_VERB} xyz\n` } : file,
  );
}

describe("RUFU-1171 — every advertised fn task verb resolves to the dispatcher", () => {
  it("derives only the task block and protects its slice boundary", () => {
    const { registered } = loadCensus();
    expect(registered.size, "the measured task verb count").toBe(MEASURED_TASK_VERB_COUNT);
    expect([...registered]).toEqual(expect.arrayContaining(["import-gitlab", "rename", "ls"]));
    for (const word of DEPENDENCY_OPERATION_WORDS) {
      expect(registered.has(word), `${word} is a deps operation, not a task verb`).toBe(false);
    }
    for (const verb of ["bypass-review", "pr-create", "finalize", "pair-start", "automerge-cleanup", "promote"]) {
      expect(registered.has(verb), `${verb} must not be credited to task`).toBe(false);
    }

    const syntheticDispatcher = [
      '      case "task": {',
      '        switch (args[1]) {',
      '          case "create": {',
      '            break;',
      '          }',
      '          default: {',
      '            break;',
      '          }',
      '        }',
      '      }',
      '      case "pr": {',
      '        switch (args[1]) {',
      '          case "retry": {',
      '          case "pause": {',
      '          case "unpause": {',
      '          case "comment": {',
      '          case "comments": {',
      '          case "steer": {',
      '          case "promote": {',
      '          case "archive": {',
      '        }',
      '      }',
    ].join("\n");
    const syntheticRegistered = collectRegisteredTaskSubcommands(syntheticDispatcher);
    expect(syntheticRegistered).toEqual(new Set(["create"]));
    for (const verb of ["retry", "pause", "unpause", "comment", "comments", "steer", "promote", "archive"]) {
      expect(syntheticRegistered.has(verb), `sibling ${verb} must not leak into task`).toBe(false);
    }
  });

  it("scans all three enforced surfaces with non-vacuous coverage and no violations", () => {
    const { registered, surfaces } = loadCensus();
    const scans = surfaces.map((surface) => ({ surface, ...scanFiles(surface.files, registered) }));

    for (const { surface, allowedReferences } of scans) {
      expect(surface.files.length, `${surface.id} must read files`).toBeGreaterThan(0);
      expect(
        allowedReferences.length,
        `${surface.id} must retain its measured clean-reference coverage`,
      ).toBeGreaterThanOrEqual(SURFACE_COVERAGE_FLOORS[surface.id]);

      const probe = scanFiles(withSyntheticProbe(surface.files), registered);
      expect(
        probe.violations.some((violation) => violation.includes(`verb=${SYNTHETIC_VERB}`)),
        `${surface.id} synthetic control must be reported`,
      ).toBe(true);
    }

    const allReferences = scans.flatMap((scan) => scan.references);
    expect(allReferences.length, "total occurrence floor").toBeGreaterThanOrEqual(TOTAL_OCCURRENCE_FLOOR);
    const violations = scans.flatMap((scan) => scan.violations);
    expect(violations, "every extracted verb must be registered or explicitly allowlisted").toEqual([]);
  });

  it("reports an in-memory synthetic verb through the same extractor", () => {
    const { registered } = loadCensus();
    const text = `fn task ${SYNTHETIC_VERB} xyz`;
    expect(extractTaskVerbReferences(text)).toHaveLength(1);
    const violations = scanFiles([{ path: "memory", text }], registered).violations;
    expect(violations).toEqual([expect.stringContaining(`verb=${SYNTHETIC_VERB}`)]);
  });

  it("keeps prose exceptions and deferred rows explicit and non-enforced", () => {
    const { surfaces } = loadCensus();
    const allFiles = surfaces.flatMap((surface) => surface.files);
    const allReferences = allFiles.flatMap((file) => extractTaskVerbReferences(file.text, file.path));
    for (const row of PROSE_EXCEPTIONS) {
      expect(
        allReferences.some((reference) => reference.file === row.file && reference.verb === row.verb),
        `allowlist row must still have a measured hit: ${row.file}`,
      ).toBe(true);
      if (row.file.startsWith("packages/cli/skill/")) {
        expect(row.reason).toContain("generated");
      }
    }

    const enforcedFiles = new Set(allFiles.map((file) => file.path));
    expect(DEFERRED_DOC_HITS.length).toBeGreaterThan(0);
    for (const row of DEFERRED_DOC_HITS) {
      expect(enforcedFiles.has(row.file), `deferred row must not name an enforced file: ${row.file}`).toBe(false);
      expect(existsSync(resolve(REPO_ROOT, row.file)), `deferred file must exist: ${row.file}`).toBe(true);
      expect(row.owningTaskId.length).toBeGreaterThan(0);
      expect(row.reason.length).toBeGreaterThan(0);
      const deferredText = readFileSync(resolve(REPO_ROOT, row.file), "utf8");
      expect(deferredText).toContain(`fn task ${row.verb}`);
    }
  });
});
