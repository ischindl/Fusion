import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FUSION_PROJECT_BYPASS_GUC,
  FUSION_PROJECT_ID_GUC,
} from "../../postgres/connection.js";

/*
FNXC:ProjectIsolationGucContract 2026-11-23-06:04 (RUFU-930):
Locks the operator-facing isolation contract to the shipped code so neither half can drift alone.

Why these literals and nothing else: forced row-level security answers a session that names no project
with ZERO rows, no error, and no hint, so a stale document does not produce a failing query for anyone
— it produces an operator who reads an empty board, concludes the data is missing, and restores over
it. The documentation string IS the interface an external reader (psql, BI, Grafana, a second node)
types into a database, which puts it in the same class as a CLI flag name: assertable, and the accepted
shape of the existing documentation tests (`sync-workflow-ir-second-blocker.test.ts` asserting the
runbook heading it depends on for its own reasoning).

The constants are IMPORTED, never retyped. A scratch edit changing `FUSION_PROJECT_ID_GUC`'s value
turns this file red on the doc assertions, which is the drift this test exists to catch: the shipped
session parameter and the parameter an operator is told to set would otherwise disagree silently.

Deliberately NOT asserted: prose, sentence fragments, `FNXC:` stamps, dates, or the existence of a
role-name sentence. Comments and prose are never a test subject (repo rule; the measured failure was a
test that went red when a function was legitimately rewritten, and the fix applied was restoring the
comment). The superuser-exemption fact is a BEHAVIOR and is asserted by the `is_superuser` leg of
`project-isolation-guc-binding.pg.test.ts` against a real backend, not by a string match here.
*/

/* Five levels up: postgres -> __tests__ -> src -> core -> packages -> repository root. */
const REPO_ROOT = resolve(__dirname, "../../../../../");

function doc(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

describe("project-isolation GUC contract: docs cannot drift from the shipped parameter names", () => {
  const MULTI_PROJECT = "docs/multi-project.md";
  const STORAGE = "docs/storage.md";

  it("names both shipped session parameters in the authority doc and in the storage summary", () => {
    for (const relPath of [MULTI_PROJECT, STORAGE]) {
      const text = doc(relPath);
      expect(text, `${relPath} must name the parameter a single-project reader sets`).toContain(
        FUSION_PROJECT_ID_GUC,
      );
      expect(text, `${relPath} must name the parameter that widens across every tenant`).toContain(
        FUSION_PROJECT_BYPASS_GUC,
      );
    }
  });

  it("names the policy every project table carries in the authority doc", () => {
    // The operator runs `... FROM pg_policies WHERE policyname = 'fusion_project_isolation'`-style
    // checks with this name; it is an interface string, and it is the same one the migrations emit.
    expect(doc(MULTI_PROJECT)).toContain("fusion_project_isolation");
  });

  it("keeps the runbook heading the multi-node reasoning is pinned to", () => {
    /*
    Asserted rather than renamed by this card on purpose: `sync-workflow-ir-second-blocker.test.ts`
    reads the SAME heading, and the new isolation section sits directly beneath it. Renaming it here
    would silently break a second card's contract.
    */
    expect(doc(MULTI_PROJECT)).toContain("Shared Postgres multi-node runbook");
  });

  it("keeps the shipped parameter names in the shape a SQL session actually accepts", () => {
    /*
    A structural guard, not prose: `current_setting()` and `SET` address a custom parameter by its
    dotted name, so a value missing the `fusion.` prefix or the dot would make every documented query
    and the shipped start parameter disagree about which parameter exists.
    */
    expect(FUSION_PROJECT_ID_GUC).toMatch(/^fusion\.[a-z_]+$/);
    expect(FUSION_PROJECT_BYPASS_GUC).toMatch(/^fusion\.[a-z_]+$/);
    expect(FUSION_PROJECT_ID_GUC).not.toBe(FUSION_PROJECT_BYPASS_GUC);
  });
});
