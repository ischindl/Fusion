/*
FNXC:ErrorThrowSite 2026-12-05-01:30 (RUFU-772):
RUFU-773 shipped `errorTextWithThrowSite()` and wired it into the node-failure publishers, but a
per-site edit is not an invariant: the fix left two frame-capable publishers with no test on their
published text, and nothing prevented the NEXT `node:<id>:error` writer from publishing a bare
`error.message` again. That is the regression class this ratchet closes, and it is the reason the
guard is a source scan rather than one more unit test — the failure mode is a site that does not
exist yet.

The scan answers two questions over production source only (no `__tests__`, no `*.test.ts`):

1. Does every WRITE of a node error context key either call the helper or declare an exemption?
   "Write" is a code shape, never a mention: an object-literal computed key
   (`[`node:${id}:error`]:`) or a hoisted key declaration (`const k = `node:${id}:error`;`).
   That shape deliberately excludes the readers that legitimately spell the same template —
   `graph-failure-pure.ts`'s keys-array literal and `keys.push(...)` identity ladder, and
   `workflow-graph-executor.ts`'s `contextPatch[...]` read — because a guard that flags a reader
   is a guard the next author will widen into uselessness.
2. Which modules may reach the enriched text at all? Exactly the two writer modules. Run-audit
   metadata is ids/counts/fixed-enums by repo rule, so a third importer — an audit emitter
   reaching for frames — is a leak vector, not a refactor.

Exemptions are declared, not invisible: six entries, one reason line each, and the two reason
CLASSES are different on purpose. A returned-string seam (`run-graph-custom-node.ts`, plus its
read-only-MCP refusal) has no `Error` in hand, so any frame written there would name a call stack
that never happened; a typed hold has an `Error` and still stays message-only because its remedy is
an operator-actionable git/dependency wait and frames would point at engine internals instead.
Both directions bite: an undeclared message-only writer fails, and an allowlist entry whose site has
disappeared fails, so a paid-off exemption cannot linger.
*/

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Keys are reported package-relative (`src/...`), the same address the allowlist and every other
// engine source-scan test uses, so an entry is copy-pasteable from a grep hit.
const PKG_ROOT = join(__dirname, "..", "..");
const SRC_ROOT = join(PKG_ROOT, "src");
/** The helper call that makes a write frame-bearing. Checked on the write line and the two lines
 *  after it, which is where a hoisted-key write composes its value. */
const HELPER_CALL = "errorTextWithThrowSite(";
const COMPLIANCE_WINDOW = 2;

/** Object-literal computed key: template, closing bracket, COLON. The colon is what separates a
 *  write from `const keys = [`node:${id}:error`];`, where the bracket closes an array. */
const OBJECT_LITERAL_WRITE = /`node:[^`]*:error`\s*\]\s*:/;
/** Hoisted key identity: an EQUALS SIGN immediately before the template (nothing between them but
 *  whitespace). That is what separates it from `const exact = contextPatch[`node:${id}:error`];`,
 *  where the template sits inside an index access. */
const HOISTED_KEY_WRITE = /(?:const|let)\s+[\w$]+\s*=\s*`node:[^`]*:error`/;

type WriteShape = "object-literal-key" | "hoisted-key";
type WriteSite = {
  /** Project-relative path, e.g. `src/workflows/workflow-graph-executor.ts`. */
  file: string;
  line: number;
  text: string;
  shape: WriteShape;
  /** True when the helper composes the published value at this site. */
  usesHelper: boolean;
};
type Exemption = { file: string; marker: string; reason: string };

/** Whole-line comments are dropped before scanning: prose spelling the key is documentation, not a
 *  write, and repo rules forbid testing prose at all. Only whole-line comments are stripped so a
 *  code line that legitimately contains `//` inside a string can never be truncated. */
function toScannableLines(source: string): Array<{ line: number; text: string }> {
  return source.split("\n").map((raw, index) => {
    const trimmed = raw.trimStart();
    const isCommentLine =
      trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
    return { line: index + 1, text: isCommentLine ? "" : raw };
  });
}

/** Pure scan predicate: source text in, write sites out. Also exercised against inline synthetic
 *  snippets below so the guard's biting is asserted, not assumed. */
function findNodeErrorWrites(file: string, source: string): WriteSite[] {
  const lines = toScannableLines(source);
  const sites: WriteSite[] = [];
  lines.forEach((entry, index) => {
    const objectLiteral = OBJECT_LITERAL_WRITE.test(entry.text);
    const hoisted = !objectLiteral && HOISTED_KEY_WRITE.test(entry.text);
    if (!objectLiteral && !hoisted) return;
    const window = lines.slice(index, index + 1 + COMPLIANCE_WINDOW);
    sites.push({
      file,
      line: entry.line,
      text: entry.text.trim(),
      shape: objectLiteral ? "object-literal-key" : "hoisted-key",
      usesHelper: window.some((row) => row.text.includes(HELPER_CALL)),
    });
  });
  return sites;
}

function listProductionSources(dir: string): Array<{ file: string; source: string }> {
  const found: Array<{ file: string; source: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      found.push(...listProductionSources(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      found.push({ file: full.slice(PKG_ROOT.length + 1).split(/[\\/]/).join("/"), source: readFileSync(full, "utf8") });
    }
  }
  return found;
}

/*
FNXC:ErrorThrowSite 2026-12-05-01:30 (RUFU-772):
The census as MEASURED in this checkout (Step 0 re-derived it independently; the spec's eight predates
two sites landed after its 2026-11-12 measurement — the read-only-MCP refusal from RUFU-771 and the
overlap-wait hold from RUFU-1040). Six entries, six distinct sites, two reason classes plus the
constructed-refusal variant of the first class.
*/
const NO_ERROR_IN_HAND = "returned error string; no Error instance exists, so no stack can be appended";
const CONSTRUCTED_REFUSAL = "constructed operator-facing refusal; no Error instance exists, so no stack can be appended";
const TYPED_REFUSAL = "typed operator-actionable refusal; frames would name engine internals";

const EXEMPTIONS: Exemption[] = [
  { file: "src/executor/run-graph-custom-node.ts", marker: "]: cliErrorText", reason: NO_ERROR_IN_HAND },
  { file: "src/executor/run-graph-custom-node.ts", marker: "const nodeErrorKey =", reason: NO_ERROR_IN_HAND },
  { file: "src/executor/run-graph-custom-node.ts", marker: "refused: metadata field", reason: CONSTRUCTED_REFUSAL },
  { file: "src/workflows/workflow-graph-executor.ts", marker: "]: error.message,", reason: TYPED_REFUSAL },
  { file: "src/workflows/workflow-graph-executor.ts", marker: "]: error.artifacts.blockerTaskIds.length", reason: TYPED_REFUSAL },
  { file: "src/workflows/workflow-graph-executor.ts", marker: "]: error.refresh.detail ?", reason: TYPED_REFUSAL },
];

describe("node error publisher ratchet (RUFU-772)", () => {
  const sites = listProductionSources(SRC_ROOT).flatMap((entry) =>
    findNodeErrorWrites(entry.file, entry.source),
  );

  it("finds the measured write census in the three writer files", () => {
    // Falsification guard: the scan must not answer from an empty match set.
    expect(sites.length).toBeGreaterThanOrEqual(EXEMPTIONS.length + 4);
    expect(new Set(sites.map((site) => site.file))).toEqual(
      new Set(["src/executor/run-graph-custom-node.ts", "src/workflows/workflow-graph-executor.ts", "src/execution/code-node-runner.ts"]),
    );
  });

  it("requires every message-only writer to be declared, and every declaration to be live", () => {
    const offenders = sites.filter((site) => !site.usesHelper);
    const declared = EXEMPTIONS.map((exemption) => ({
      exemption,
      matches: offenders.filter(
        (site) => site.file === exemption.file && site.text.includes(exemption.marker),
      ),
    }));

    const stale = declared.filter((entry) => entry.matches.length === 0).map((entry) => entry.exemption.marker);
    const ambiguous = declared.filter((entry) => entry.matches.length > 1).map((entry) => entry.exemption.marker);
    const covered = new Set(declared.flatMap((entry) => entry.matches.map((site) => `${site.file}:${site.line}`)));
    const undeclared = offenders.filter((site) => !covered.has(`${site.file}:${site.line}`));

    // A stale entry is a paid-off exemption still claiming an exception; an ambiguous marker is an
    // exemption broad enough to absorb the next offender for free. Both are declared failures.
    expect(stale, `stale allowlist entries (no matching site): ${stale.join(", ")}`).toEqual([]);
    expect(ambiguous, `ambiguous allowlist markers (match >1 site): ${ambiguous.join(", ")}`).toEqual([]);
    expect(
      undeclared.map((site) => `${site.file}:${site.line} -> ${site.text}`),
      "undeclared message-only node error writers: a new writer must call errorTextWithThrowSite() or be declared with its reason class",
    ).toEqual([]);
    expect(EXEMPTIONS).toHaveLength(6);
  });

  it("pins the helper's importer set to the writer modules only", () => {
    const importers = listProductionSources(SRC_ROOT)
      .filter((entry) => /["'][^"']*error-throw-site(?:\.js)?["']/.test(entry.source))
      .map((entry) => entry.file);

    // A third importer is the smuggling path for frame text into run-audit metadata, which is
    // ids/counts/fixed-enums by repo rule.
    expect(importers.sort()).toEqual(["src/execution/code-node-runner.ts", "src/workflows/workflow-graph-executor.ts"]);
    expect(importers.some((file) => /run-audit|audit-sink|emit-bounded/.test(file))).toBe(false);
  });
});

describe("node error write predicate bites both ways (synthetic)", () => {
  const scan = (source: string) => findNodeErrorWrites("src/synthetic.ts", source);

  it("matches a compliant object-literal write and reads it as frame-bearing", () => {
    const sites = scan(
      "const r = { outcome: \"failure\", contextPatch: { [`node:${node.id}:error`]: errorTextWithThrowSite(message, err) } };",
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].shape).toBe("object-literal-key");
    expect(sites[0].usesHelper).toBe(true);
  });

  it("rejects a message-only object-literal write", () => {
    const sites = scan("return { contextPatch: { [`node:${node.id}:error`]: error.message } };");
    expect(sites).toHaveLength(1);
    expect(sites[0].usesHelper).toBe(false);
  });

  it("rejects a hoisted-key write that publishes the bare message", () => {
    const sites = scan([
      "const nodeErrorKey = `node:${node.id}:error`;",
      "contextPatch[nodeErrorKey] = outcome.error.trim();",
    ].join("\n"));
    expect(sites).toHaveLength(1);
    expect(sites[0].shape).toBe("hoisted-key");
    expect(sites[0].usesHelper).toBe(false);
  });

  it("never matches a reader-shaped or comment-shaped mention of the key", () => {
    const readers = [
      "const keys = [`node:${nodeId}:error`];",
      "keys.push(`node:${nodeId.slice(0, delimiter)}:error`);",
      "const exact = contextPatch[`node:${templateNodeId}:error`];",
      "const wanted = key.endsWith(\":error\");",
      "// the carrier `node:<id>:error` is classifier input, not display text",
      "/* writes `node:<id>:error` onto the contextPatch */",
    ];
    for (const snippet of readers) {
      expect(scan(snippet), `reader shape must not match: ${snippet}`).toEqual([]);
    }
  });
});
