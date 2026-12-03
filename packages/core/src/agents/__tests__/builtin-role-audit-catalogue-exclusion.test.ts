import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE,
  BUILTIN_PROVISIONED_MUTATION_TYPE,
  BUILTIN_PROVISIONING_AUDIT_AGENT_ID,
} from "../agent-store.js";

/*
FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
Contract test for the two run-audit events that make built-in role provisioning answerable.

The bug this card removes was an evidence gap, not only a data gap: saneca created ~80 duplicate agent rows in
14 batches over eight weeks, and a run-audit query over that window for agent creation returned NOTHING while
no log line mentioned it. So the durable record is a deliverable in its own right, and this file pins the four
ways it could silently stop existing:

1. an event name drifting away from the closed `RunAuditMutationType` union (a row the writer invents and the
   reader cannot query, or a domain mistake that silently destroys every row — RUFU-430);
2. someone "finishing" the registration by adding these events to the curated delivery-pipeline catalogue,
   which `run-audit-catalogue.test.ts` locks table-for-table against `docs/run-audit.md` — adding them to one
   side without the other breaks the engine gate;
3. documentation arriving as a TABLE ROW instead of prose, which trips that same lock-step from the doc side;
4. the emit moving inside the provisioning advisory-xact transaction, which reproduces the pool exhaustion
   FN-8764 fixed.

Follows the RUFU-279 precedent (`memory-long-term-audit-contract.test.ts`): the exclusion from a curated
surface is recorded as a test, because an unrecorded deliberate omission reads as unfinished work to the next
author and gets "fixed" into a broken gate.
*/

const EVENTS = [BUILTIN_PROVISIONED_MUTATION_TYPE, BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE] as const;

/*
Resolved against this file's own URL, NOT `process.cwd()`. Core's vitest setup runs each worker from a
freshly created temp directory (`/tmp/fusion-test-workers-*`), so a cwd-relative source read resolves to a
directory that has no `src/` in it — measured as five ENOENTs here. This is the same reason the engine's
`run-audit-catalogue.test.ts` resolves via `fileURLToPath(new URL(...))`.
*/
const read = async (relative: string) => readFile(fileURLToPath(new URL(relative, import.meta.url)), "utf8");

describe("agent:builtin-* audit contract", () => {
  it("exports the two event literals as named consts typed against the closed union", async () => {
    // The consts are the emitting module's export, so a caller cannot invent a third spelling.
    expect(BUILTIN_PROVISIONED_MUTATION_TYPE).toBe("agent:builtin-provisioned");
    expect(BUILTIN_OWNERSHIP_REPAIR_MUTATION_TYPE).toBe("agent:builtin-ownership-repair");
    // Namespaced like every other run-audit event; an unnamespaced value is not a valid mutation type.
    for (const event of EVENTS) expect(event).toMatch(/^agent:[a-z0-9:-]+$/);

    const union = await read("../../types/audit/run-audit.ts");
    for (const event of EVENTS) {
      expect(union, `${event} must be declared in core's RunAuditMutationType`).toContain(`"${event}"`);
    }
  });

  it("attributes the rows to a synthetic id, never to a real agent or to 'system'", () => {
    // "system" authenticates real mutations elsewhere; an existing agent id would misattribute the decision.
    expect(BUILTIN_PROVISIONING_AUDIT_AGENT_ID).toBe("builtin-provisioning");
    expect(BUILTIN_PROVISIONING_AUDIT_AGENT_ID).not.toBe("system");
  });

  it("stays out of the curated delivery-pipeline catalogue", async () => {
    const catalogue = await read("../../../../engine/src/run-audit/run-audit-catalogue.ts");
    for (const event of EVENTS) {
      expect(catalogue, `${event} belongs in prose, not the delivery catalogue`).not.toContain(event);
    }
  });

  it("is documented as prose, never as a catalogue table row", async () => {
    const doc = await read("../../../../../docs/run-audit.md");
    for (const event of EVENTS) {
      expect(doc, `${event} must be documented`).toContain(event);
      /*
      `run-audit-catalogue.test.ts` harvests documented events with /^\| `event` \|/ on every line. A row
      added here for these two would make the doc claim an event the catalogue does not hold and fail the
      engine's lock-step assertion, so the prose-only shape is itself the contract. Scanned with the SAME
      predicate the engine gate uses, rather than a re-spelled regex that could drift from it.
      */
      const tableRows = doc.split("\n").filter((line) => /^\| `([a-z]+:[^`]+)` \|/.test(line.trim()));
      const documentedAsTableRow = tableRows.filter((line) => line.includes(`\`${event}\``));
      expect(documentedAsTableRow, `${event} must NOT appear as a docs/run-audit.md table row`).toEqual([]);
    }
  });

  it("emits through the bounded seam after the transaction, never inside it", async () => {
    const source = await read("../agent-store.ts");
    expect(source).toContain("emitBoundedRunAudit");
    /*
    Stripped of block and line comments before matching: this file's own JSDoc NAMES both forbidden writers
    while explaining why they are forbidden, and a guard that reads prose as code would fail on the
    explanation of its own rule. Same reason `legacy-tombstones.test.ts` strips comments first.
    */
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace( /^\/\/.*$/gm, "");
    expect(code, "provisioning must not reach for the pool-opening or in-transaction audit writers")
      .not.toMatch(/recordRunAuditEvent\w*\s*\(/);

    /*
    Structural proof of the placement rule: every emit on the PostgreSQL path must appear AFTER the
    `transactionImmediate(...)` await, because emitting while `pg_advisory_xact_lock` is held asks the pool for
    a second connection and self-deadlocks a 3-connection pool. Each method has one emit per branch (the
    non-PostgreSQL branch has no transaction to wait for), so this reads the LAST occurrence — the one on the
    branch that does hold the lock.
    */
    for (const method of ["provisionBuiltinWorkflowRoleAgents", "provisionBuiltinMemoryAgent"]) {
      const start = source.indexOf(`async ${method}(`);
      expect(start, `${method} must exist`).toBeGreaterThan(-1);
      const end = source.indexOf("\n  /**", start);
      const body = source.slice(start, end > start ? end : undefined);
      const transactionAt = body.lastIndexOf("transactionImmediate(");
      const emitAt = body.lastIndexOf("emitBuiltinOwnershipAudit(records)");
      expect(transactionAt, `${method} must keep its advisory-xact transaction`).toBeGreaterThan(-1);
      expect(emitAt, `${method} must emit the collected outcomes`).toBeGreaterThan(-1);
      expect(emitAt, `${method} must emit only after the transaction settles`)
        .toBeGreaterThan(transactionAt);
      /*
      No emit may sit inside the transaction callback itself — the callback body is the text between
      `transactionImmediate(` and the matching `});`, and it must end in the `return provision(tx)` handoff.
      */
      const callbackBody = body.slice(transactionAt, emitAt);
      expect(callbackBody, `${method} must not emit while the advisory lock is held`)
        .not.toContain("emitBuiltinOwnershipAudit");
    }
  });

  it("pairs every emitted outcome with a log line so the non-PostgreSQL branch is not silent", async () => {
    const source = await read("../agent-store.ts");
    expect(source).toContain("logBuiltinOwnershipAudit");
    // The classifier predicate that makes refusal visible: refusals are warns, not debug noise.
    expect(source).toMatch(/outcome === "refused-operator-owned"[\s\S]{0,200}agentStoreLog\.warn/);
  });
});
