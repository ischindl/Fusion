import { describe, expect, it } from "vitest";
import {
  MEMORY_LONG_TERM_BYTE_BUDGET,
  MEMORY_LONG_TERM_HOT_TARGET_BYTES,
  MEMORY_LONG_TERM_WRITE_CEILING_BYTES,
  evaluateLongTermMemoryWrite,
  formatLongTermMemoryWriteRefusal,
} from "../memory-budget.js";
import { MAX_MEMORY_LENGTH } from "../../agents/memory-limits.js";

/**
 * RUFU-965: the long-term byte budget had a report (`fn_memory_append`), a sweep
 * (`reconcile-long-term-memory-budget`), and a cold tier, but no number on the WRITE seam — both branches
 * of `createMemoryAppendTool` called `appendFile` unconditionally, so a lane's `MEMORY.md` reached
 * 19,037,757 B against a 32,768 B budget while the separate 50,000-character injection clamp dropped
 * ~98 % of it out of every wake prompt. These tests pin the ceiling itself and the two inequalities that
 * make it mean something, rather than trusting the comment above the constant.
 */

describe("MEMORY_LONG_TERM_WRITE_CEILING_BYTES", () => {
  it("sits strictly between the convergence target and the budget, and at or below the injection clamp in bytes", () => {
    expect(MEMORY_LONG_TERM_HOT_TARGET_BYTES)
      .toBeLessThan(MEMORY_LONG_TERM_BYTE_BUDGET);
    expect(MEMORY_LONG_TERM_BYTE_BUDGET)
      .toBeLessThan(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
    // Ceiling above the hot target == every accepted file is still inside the population
    // planLongTermMemoryRollup can retire from (the band between budget and ceiling is append headroom).
    expect(MEMORY_LONG_TERM_WRITE_CEILING_BYTES).toBe(49_152);
  });

  it("keeps every accepted file inside the injection clamp, because UTF-8 bytes are never fewer than UTF-16 code units", () => {
    // The inequality that makes "accepted" mean "injected whole at wake".
    expect(MEMORY_LONG_TERM_WRITE_CEILING_BYTES).toBeLessThanOrEqual(MAX_MEMORY_LENGTH);

    // Proved by construction, not asserted: for each encoding shape, build the LONGEST string that fits
    // the byte ceiling and check its decoded length can never exceed the clamp. A 4-byte code point is
    // the worst case for bytes-per-character (it decodes to 2 UTF-16 code units), ASCII the worst case
    // for bytes-per-unit (1:1), so the ASCII row is the binding one.
    const shapes: Array<{ label: string; unit: string }> = [
      { label: "ascii (1 byte -> 1 code unit)", unit: "a" },
      { label: "slovak diacritics (2 bytes -> 1 code unit)", unit: "\u00e4" },
      { label: "cjk-adjacent 3-byte form (3 bytes -> 1 code unit)", unit: String.fromCodePoint(0x4e00) },
      { label: "astral emoji (4 bytes -> 2 code units)", unit: String.fromCodePoint(0x1f600) },
    ];
    for (const shape of shapes) {
      const perUnit = Buffer.byteLength(shape.unit, "utf8");
      const units = Math.floor(MEMORY_LONG_TERM_WRITE_CEILING_BYTES / perUnit);
      const content = shape.unit.repeat(units);
      expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
      expect(content.length, shape.label).toBeLessThanOrEqual(MAX_MEMORY_LENGTH);
    }
  });
});

describe("evaluateLongTermMemoryWrite", () => {
  it("accepts an append that keeps the file at or below the ceiling, including the over-budget band", () => {
    const withinBudget = evaluateLongTermMemoryWrite({
      currentBytes: 1_000,
      incomingBytes: 500,
    });
    expect(withinBudget.accepted).toBe(true);
    expect(withinBudget.refusal).toBeUndefined();

    // Over budget but under the ceiling is the band RUFU-279's report owns; it must still be accepted.
    const overBudgetUnderCeiling = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_BYTE_BUDGET + 1_000,
      incomingBytes: 120,
    });
    expect(overBudgetUnderCeiling.accepted).toBe(true);
    expect(overBudgetUnderCeiling.budgetPercent).toBeGreaterThan(100);
  });

  it("accepts an absent file measured at zero bytes", () => {
    expect(evaluateLongTermMemoryWrite({ currentBytes: 0, incomingBytes: 64 }).accepted).toBe(true);
  });

  it("refuses when the resulting file would exceed the ceiling", () => {
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES - 10,
      incomingBytes: 11,
    });
    expect(decision.accepted).toBe(false);
    expect(decision.refusal).toBe("file-over-ceiling");
    expect(decision.resultingBytes).toBe(MEMORY_LONG_TERM_WRITE_CEILING_BYTES + 1);
  });

  it("accepts a file sitting exactly at the ceiling with no room, and refuses the next byte", () => {
    const exact = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES,
      incomingBytes: 0,
    });
    expect(exact.accepted).toBe(true);
    expect(exact.resultingBytes).toBe(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);

    const oneByteMore = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES,
      incomingBytes: 1,
    });
    expect(oneByteMore.accepted).toBe(false);
    expect(oneByteMore.refusal).toBe("file-over-ceiling");
  });

  it("refuses a file that is already past the ceiling even for one small note", () => {
    // The 69x-over shape from the card: the file alone decides, the note's size is irrelevant.
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES * 3,
      incomingBytes: 40,
    });
    expect(decision.accepted).toBe(false);
    expect(decision.refusal).toBe("file-over-ceiling");
    expect(decision.budgetPercent).toBeGreaterThan(100);
  });

  it("refuses an incoming section larger than the convergence target from a nearly empty file", () => {
    // The bypass the file-size condition alone cannot stop: one 40 KB section is under the ceiling but
    // is the exact shape planLongTermMemoryRollup refuses to retire, so accepting it would make the file
    // permanently un-convergent.
    const oversized = `\n## One huge note\n${"u".repeat(MEMORY_LONG_TERM_HOT_TARGET_BYTES + 1)}\n`;
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: 12,
      incomingBytes: Buffer.byteLength(oversized, "utf8"),
    });
    expect(decision.accepted).toBe(false);
    expect(decision.refusal).toBe("single-entry-over-convergence-target");
    expect(decision.convergenceTargetBytes).toBe(MEMORY_LONG_TERM_HOT_TARGET_BYTES);
  });

  it("treats multi-byte content by its UTF-8 bytes, not its characters", () => {
    // Six 2-byte Slovak letters: 12 bytes in 6 characters. A guard that measured characters would
    // ACCEPT this append (it stays under the ceiling); the byte guard is what refuses it.
    const content = "\u010d\u00edslo\u00e1\u010d\u00e4v\u00e9";
    const bytes = Buffer.byteLength(content, "utf8");
    expect(bytes).toBeGreaterThan(content.length);

    const headroom = 10;
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES - headroom,
      incomingBytes: bytes,
    });
    expect(decision.accepted).toBe(false);
    expect(decision.refusal).toBe("file-over-ceiling");
    expect(decision.incomingBytes).toBe(bytes);
    expect(MEMORY_LONG_TERM_WRITE_CEILING_BYTES - headroom + content.length)
      .toBeLessThanOrEqual(MEMORY_LONG_TERM_WRITE_CEILING_BYTES);
  });

  it("reports a refusal for the file before the oversized-entry condition when both fire", () => {
    const decision = evaluateLongTermMemoryWrite({
      currentBytes: MEMORY_LONG_TERM_WRITE_CEILING_BYTES * 2,
      incomingBytes: MEMORY_LONG_TERM_HOT_TARGET_BYTES + 1,
    });
    expect(decision.refusal).toBe("file-over-ceiling");
  });

  it("is pure: the same two numbers decide the same way twice", () => {
    const params = { currentBytes: 40_000, incomingBytes: 9_200 };
    expect(evaluateLongTermMemoryWrite(params)).toEqual(evaluateLongTermMemoryWrite(params));
  });
});

describe("formatLongTermMemoryWriteRefusal", () => {
  const decision = evaluateLongTermMemoryWrite({
    currentBytes: 60_000,
    incomingBytes: 200,
  });

  it("names the measured state, the ceiling, the destination, and all three operator remedies", () => {
    expect(decision.accepted).toBe(false);
    const text = formatLongTermMemoryWriteRefusal({
      decision,
      scopeLabel: "agent",
      destinationPath: ".fusion/agent-memory/agent-x/2026-11-22.md",
    });
    expect(text).toContain("58.59 KB");
    expect(text).toContain("48 KB");
    expect(text).toContain(".fusion/agent-memory/agent-x/2026-11-22.md");
    expect(text).toContain("consolidate");
    expect(text).toContain("split");
    expect(text).toContain("archive");
  });

  it("states the budgeted file was not modified and that the note survived, never 'nothing was persisted'", () => {
    const text = formatLongTermMemoryWriteRefusal({
      decision,
      scopeLabel: "project",
      destinationPath: ".fusion/memory/2026-11-22.md",
    });
    expect(text).toContain("The budgeted MEMORY.md was NOT modified.");
    expect(text).toContain("saved verbatim");
    // The charset refusal owns `Nothing was persisted.`; here content lands, so that wording would lie.
    expect(text).not.toContain("Nothing was persisted");
  });

  it("explains the oversized-entry condition as a retirement limit, not a file-size limit", () => {
    const oversized = evaluateLongTermMemoryWrite({
      currentBytes: 20,
      incomingBytes: MEMORY_LONG_TERM_HOT_TARGET_BYTES + 1,
    });
    const text = formatLongTermMemoryWriteRefusal({
      decision: oversized,
      scopeLabel: "agent",
      destinationPath: ".fusion/agent-memory/agent-x/2026-11-22.md",
    });
    expect(text).toContain("larger than the 24 KB convergence target");
    expect(text).toContain("without emptying the file");
  });
});
