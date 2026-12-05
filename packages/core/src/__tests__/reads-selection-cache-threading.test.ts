import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const path = resolve(__dirname, "../task-store/reads.ts");
const sourceFile = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

function calls(name: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

describe("multi-row reads selection-cache threading", () => {
  /*
  FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — the guard had drifted from the file it scans):
  These counts were written on 2026-09-07 (`8b3b974147`, `fea6031740`) and the readers have grown since, so
  both were red on an untouched `main`: the scan finds 4 selection prefetches and 3 IR prefetches while the
  assertions said 3 and 2. Nothing here added a call site; RUFU-803 batches selections inside the ENGINE
  resolver (`agent-tools.ts`), which this file does not scan. The honest repair is the true number, not a
  loosened comparison — an exact count is what makes DELETING a prefetch fail, and it still does.

  The four selection passes, by enclosing reader:
    `buildListDeriveFeed` · `listTasksModifiedSinceImpl` · `hydrateSearchTaskRows` · `searchTasksImpl`
  The three IR passes:
    `buildListDeriveFeed` · `hydrateSearchTaskRows` · `searchTasksImpl`
  `listTasksModifiedSinceImpl` prefetches selections but not IRs, which is why the two totals differ.
  */
  it("prefetches selections before each list, incremental, and search hydration pass", () => {
    expect(calls("prefetchWorkflowSelections")).toHaveLength(4);
  });

  it("prefetches workflow IRs for concurrent list and search hydration only", () => {
    expect(calls("prefetchWorkflowIrs")).toHaveLength(3);
  });

  it("threads the list definition tally through prefetch and row resolution", () => {
    const listCall = calls("prefetchWorkflowIrs").find((call) => call.arguments.some((argument) => argument.getText(sourceFile).includes("options?.definitionReadTally")));
    expect(listCall).toBeDefined();
    const rowCalls = calls("resolveReviewColumnsForTask");
    expect(rowCalls.some((call) => call.arguments.some((argument) => argument.getText(sourceFile).includes("options?.definitionReadTally")))).toBe(true);
  });

  it("passes selection caches to every multi-row workflow resolver", () => {
    for (const name of ["resolveReviewColumnsForTask", "resolveHoldColumnForTask", "resolveTaskLifecycleColumns"]) {
      const multiRowCalls = calls(name).filter((call) => call.arguments.length > 2);
      expect(multiRowCalls.length).toBeGreaterThan(0);
      expect(multiRowCalls.every((call) => call.arguments.length >= 4)).toBe(true);
    }
  });
});
