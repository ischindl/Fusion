import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * RUFU-886 registers `task:agent-text-charset-warned` — the one guarded agent-text surface (the
 * PROMPT.md write lane) that SAVES with a warning instead of refusing, because a refusing guard there
 * dead-locks any card whose stored description carries disallowed code points.
 *
 * This contract test keeps the four artifacts of that registration from drifting apart: the union
 * declaration in `src/util/run-audit.ts`, the prose in `docs/run-audit.md`, the deliberate ABSENCE from
 * the curated delivery-pipeline catalogue (which `run-audit-catalogue.test.ts` locks table-for-table
 * against the doc's table rows — a catalogue row here would demand a doc table row the other test then
 * enforces), and the emit site's use of the FN-9175 bounded seam instead of a direct store write.
 * Mirrors `memory-long-term-audit-contract.test.ts` (RUFU-279).
 *
 * Assertions are code constructs and the doc contract. No assertion names a comment, a stamp, or any
 * prose in a source file — comments document, they are never the test subject.
 */

const EVENT = "task:agent-text-charset-warned";

const read = (relative: string) => readFile(join(process.cwd(), ...relative.split("/")), "utf8");

describe("task:agent-text-charset-warned audit contract", () => {
  it("declares the event in the engine run-audit event union", async () => {
    const source = await read("src/util/run-audit.ts");
    // A declared union member is a literal on its own union arm, not a mention inside prose.
    expect(source, `${EVENT} must be a declared DatabaseMutationType member`).toMatch(
      new RegExp(`\\|\\s*"${EVENT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
    );
    // The declaration must sit inside the DatabaseMutationType union itself.
    const unionStart = source.indexOf("export type DatabaseMutationType =");
    expect(unionStart, "DatabaseMutationType union must exist").toBeGreaterThan(-1);
    const unionBody = source.slice(unionStart, source.indexOf(";", unionStart));
    expect(unionBody).toContain(`"${EVENT}"`);
  });

  it("documents the event as prose in docs/run-audit.md", async () => {
    const doc = await read("../../docs/run-audit.md");
    expect(doc, `${EVENT} must be documented`).toContain(EVENT);
    /*
     * The doc contract has two halves: the event IS mentioned, and it is NOT a curated-catalogue table
     * row. The lock-step test matches `| ... |` rows against the catalogue module, so a table row for
     * this event would be a registration this card deliberately does not make.
     */
    const tableRows = doc
      .split("\n")
      .filter((line) => line.trimStart().startsWith("|") && line.includes(EVENT));
    expect(tableRows, `${EVENT} must stay out of every table row in docs/run-audit.md`).toEqual([]);
    // The metadata key set the emit site writes must be findable in the doc, so an operator reading
    // the row can decode it without opening source.
    expect(doc).toContain("disallowedCodePointCount");
    expect(doc).toContain("disallowedCodePoints");
    expect(doc).toContain("fn_task_prompt_write");
  });

  it("keeps the event out of the curated delivery-pipeline catalogue", async () => {
    const catalogue = await read("src/run-audit/run-audit-catalogue.ts");
    expect(catalogue).not.toContain(EVENT);
  });

  it("emits through the bounded audit seam at the PROMPT.md warn site, never a direct store write", async () => {
    /*
     * The emit site is the fn_task_prompt_write warn-mode block in agent-tools.ts. Two constructs are
     * asserted: the event name is emitted through emitBoundedRunAudit with this mutation type, and the
     * file performs no direct recordRunAuditEvent call (the FN-9175 anti-pattern) — a bounded seam
     * absorbs absent, throwing, hanging, and late-settling sinks so telemetry cannot alter the plan
     * that was already published.
     */
    const agentTools = await read("src/agent-tools.ts");
    expect(agentTools, "the warn site must emit the event through the bounded seam").toMatch(
      /emitBoundedRunAudit\([\s\S]{0,2000}?mutationType:\s*"task:agent-text-charset-warned"/,
    );
    expect(agentTools, "agent-tools.ts must not call recordRunAuditEvent directly").not.toMatch(
      /\.recordRunAuditEvent\(/,
    );
    // The metadata shape is asserted as code, not prose: the warn block writes the documented keys.
    const metadataBlock = agentTools.slice(
      agentTools.indexOf(`mutationType: "${EVENT}"`),
      agentTools.indexOf(`mutationType: "${EVENT}"`) + 1200,
    );
    expect(metadataBlock).toContain('source: "fn_task_prompt_write"');
    expect(metadataBlock).toContain('field: "content"');
    expect(metadataBlock).toContain("disallowedCodePointCount");
    expect(metadataBlock).toContain("disallowedCodePoints");
    expect(metadataBlock).toContain("persisted: true");
    // Code points are capped at 20 and mapped through the U+XXXX formatter, never the raw characters.
    expect(metadataBlock).toContain(".slice(0, 20)");
    expect(metadataBlock).toContain("f.codePoint");
  });
});