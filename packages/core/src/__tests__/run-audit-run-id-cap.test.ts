import { describe, expect, it } from "vitest";

import {
  applyRunAuditRunIdCap,
  isRunAuditRunIdOverCap,
  normalizeRunAuditRunId,
  RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER,
  RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
  RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
  RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS,
  type RunAuditRunIdNormalisation,
} from "../run-audit/run-id-cap";

/*
FNXC:RunAuditRunIdCap 2026-11-24-19:06 (RUFU-881):
The cap on `run_audit_events.run_id` is the only thing standing between a producer bug and an unbounded
column: one FN-8869 accretion episode put 18,229 rows into the table, 17,833 of them carrying ids of 1,025 to
82,889 characters, and one read of that column left 0.92 GiB of run-id strings in the reader's heap. These
tests pin the three
properties the guarantee is made of — the cap holds, a legitimate id at the boundary is NOT shortened (a
normaliser that clips the widest legal value would silently destroy the correlation key it exists to
protect), and the length is counted in code points so a supplementary-plane character cannot be cut into a
lone surrogate.

The tests are written against the exported constant rather than a literal on purpose: a future change to the
cap must not require editing these assertions, and a change that makes the cap smaller than the widest
measured producer must be caught here, not by a comment.
*/

/** A run id of exactly `codePoints` code points, all in the BMP. */
const bmpId = (codePoints: number, seed = "a"): string => seed.repeat(codePoints);

describe("RUN_AUDIT_RUN_ID_MAX_CHARS", () => {
  it("is a code-owned constant at least as wide as the longest legitimate producer the census measured", () => {
    /*
    FNXC:RunAuditRunIdCap 2026-11-26-20:25 (RUFU-881):
    756 characters is the longest LEGITIMATE run id measured in the real `run_audit_events` column —
    `overlap-acquisition-park:<taskId>|<reason>|<episode hashes…>`, whose tail grows with the number of
    overlapping episodes its row names. A cap below the longest real producer would clip live correlation keys
    on every write, which is the one thing a cap must never do, so this assertion is the guard that outlives
    the comment that records the measurement.
    */
    const measuredLegitimateMax = 756;
    expect(RUN_AUDIT_RUN_ID_MAX_CHARS).toBeGreaterThanOrEqual(measuredLegitimateMax);
    // The derivation rule is "the next power of two above the measured maximum"; an arbitrary number would
    // make the choice unreproducible, and this is the only place the rule is expressed as a check.
    expect(Number.isInteger(RUN_AUDIT_RUN_ID_MAX_CHARS)).toBe(true);
    expect(RUN_AUDIT_RUN_ID_MAX_CHARS).toBeGreaterThan(0);
    expect(RUN_AUDIT_RUN_ID_MAX_CHARS & (RUN_AUDIT_RUN_ID_MAX_CHARS - 1)).toBe(0);
  });

  it("exports the probe cadence beside it as a positive interval", () => {
    expect(RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS).toBeGreaterThan(0);
    expect(Number.isFinite(RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS)).toBe(true);
  });
});

describe("normalizeRunAuditRunId", () => {
  it("truncates an over-long id to exactly the cap", () => {
    const out = { truncated: false };
    const stored = normalizeRunAuditRunId(bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS * 3), out);

    expect(Array.from(stored)).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(out.truncated).toBe(true);
  });

  it("preserves an id of exactly the cap, character for character", () => {
    const atCap = bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS, "b");
    const out = { truncated: false };

    expect(normalizeRunAuditRunId(atCap, out)).toBe(atCap);
    expect(out.truncated).toBe(false);
  });

  it("preserves a short id untouched, including its content", () => {
    const short = "RUFU-881:builtin:coding:steps#0:step-execute#0";
    expect(normalizeRunAuditRunId(short)).toBe(short);
  });

  it("counts code points, not UTF-16 units, so a non-BMP character is never split", () => {
    // 🔂 is one code point stored as two UTF-16 units. Build an id whose code-unit length exceeds the cap by
    // more than one unit while its code-point length also exceeds it, then require that the cut lands on a
    // code-point boundary — no lone surrogate may survive.
    const filler = bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS - 1, "c");
    const withNonBmp = `${filler}🔂🔂🔂`;
    expect(Array.from(withNonBmp)).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS + 2);
    expect(withNonBmp.length).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS + 5);

    const stored = normalizeRunAuditRunId(withNonBmp);
    expect(Array.from(stored)).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
    // A cut that lands inside a surrogate pair leaves an unpaired surrogate, which no reader can round-trip.
    // Array.from yields code points, so a lone surrogate appears as a length-1 entry holding a surrogate unit.
    const loneSurrogates = Array.from(stored).filter(
      (codePoint) => codePoint.length === 1 && codePoint.charCodeAt(0) >= 0xd800 && codePoint.charCodeAt(0) <= 0xdfff,
    );
    expect(loneSurrogates).toEqual([]);
    // The whole kept prefix must re-encode/decode without loss (TextEncoder replaces a lone surrogate with
    // U+FFFD, so this fails on the same defect from the other side).
    expect(new TextDecoder().decode(new TextEncoder().encode(stored))).toBe(stored);
  });

  it("truncates to the cap in code points even when code units overshoot it", () => {
    // Every character non-BMP: code units are 2x code points, so a code-unit-based cut would keep only
    // half the allowed id. The kept id must be the full cap in code points.
    const nonBmpOnly = "🔂".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS * 2);
    const stored = normalizeRunAuditRunId(nonBmpOnly);
    expect(Array.from(stored)).toHaveLength(RUN_AUDIT_RUN_ID_MAX_CHARS);
  });

  it.each([
    ["empty string", ""],
    ["whitespace only", "   \n\t "],
    ["undefined", undefined],
    ["null", null],
  ])("maps %s to the lane placeholder used for absent ids", (_label, value) => {
    expect(normalizeRunAuditRunId(value)).toBe(RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER);
  });

  it("does not report truncation for an absent id", () => {
    const out: RunAuditRunIdNormalisation = {};
    normalizeRunAuditRunId(undefined, out);
    expect(out.truncated).toBeUndefined();
  });

  it("leaves the out-flag untouched when no truncation happened", () => {
    const out: Record<string, never> = {};
    normalizeRunAuditRunId("short-id", out);
    expect(Object.keys(out)).toEqual([]);
  });

  it("trims surrounding whitespace before storing", () => {
    expect(normalizeRunAuditRunId("  padded-run-id  ")).toBe("padded-run-id");
  });

  it("is idempotent — normalising a stored value again changes nothing", () => {
    const once = normalizeRunAuditRunId(bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS * 2, "d"));
    expect(normalizeRunAuditRunId(once)).toBe(once);
  });
});

describe("isRunAuditRunIdOverCap", () => {
  it("agrees with the normaliser on the boundary", () => {
    expect(isRunAuditRunIdOverCap(bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS))).toBe(false);
    expect(isRunAuditRunIdOverCap(bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS + 1))).toBe(true);
    expect(isRunAuditRunIdOverCap(null)).toBe(false);
    expect(isRunAuditRunIdOverCap(undefined)).toBe(false);
  });

  it("counts non-BMP characters as one, matching PostgreSQL char_length", () => {
    expect(isRunAuditRunIdOverCap("🔂".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS))).toBe(false);
    expect(isRunAuditRunIdOverCap("🔂".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS + 1))).toBe(true);
  });

  it("every value the normaliser accepts is within the cap", () => {
    for (const candidate of ["", "   ", undefined, null, "x", bmpId(99_000), "🔂".repeat(900)]) {
      const stored = normalizeRunAuditRunId(candidate);
      expect(isRunAuditRunIdOverCap(stored)).toBe(false);
    }
  });
});

/*
FNXC:RunAuditRunIdCap 2026-11-24-19:26 (RUFU-881):
The durable half of the cap: an insert that shortens an id must also record what it dropped, because the tail
of an accreted id is exactly where its distinguishing segments lived. These cases pin the three properties an
investigator depends on - the evidence keys exist ONLY on a row that was actually shortened (so a reader can
never see truncation evidence on a row that fits), the recorded length is the pre-truncation count and never
the cap, and re-inserting an already-neutralised row cannot re-date that measurement - which is what makes the
sink buffer, its spill file, and a replay of either one safe to run more than once.
*/
describe("applyRunAuditRunIdCap", () => {
  it("returns an in-cap input untouched, adding no evidence keys", () => {
    const input = { runId: "agent-heartbeat:agent-abc:1764000000000", metadata: { taskId: "RUFU-881" } };
    const out = applyRunAuditRunIdCap(input);

    expect(out).toBe(input);
    expect(out.metadata).toEqual({ taskId: "RUFU-881" });
  });

  it("records the original character count and fingerprint only when it shortened the id", () => {
    const original = bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS + 40, "e");
    const out = applyRunAuditRunIdCap({ runId: original, metadata: null });
    const metadata = out.metadata as Record<string, unknown>;

    expect(Array.from(out.runId).length).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS);
    expect(metadata[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS + 40);
    expect(String(metadata[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY])).toMatch(/^[0-9a-f]{16}$/);
  });

  it("counts the original length in code points, not UTF-16 units", () => {
    const original = "🔂".repeat(RUN_AUDIT_RUN_ID_MAX_CHARS + 5);
    const metadata = applyRunAuditRunIdCap({ runId: original }).metadata as Record<string, unknown>;

    expect(metadata[RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY]).toBe(RUN_AUDIT_RUN_ID_MAX_CHARS + 5);
  });

  it("keeps every pre-existing metadata key and never overwrites one", () => {
    const out = applyRunAuditRunIdCap({
      runId: bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS * 2, "f"),
      metadata: { taskId: "RUFU-881", runIdChars: 99_999 },
    });

    expect(out.metadata).toMatchObject({ taskId: "RUFU-881", runIdChars: 99_999 });
  });

  it("is a byte-identical no-op on an already-neutralised row", () => {
    const first = applyRunAuditRunIdCap({ runId: bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS * 2, "g"), metadata: null });

    expect(applyRunAuditRunIdCap(first)).toBe(first);
  });

  it("produces a stable fingerprint that differs between two distinct over-long ids", () => {
    const digest = (seed: string) => {
      const metadata = applyRunAuditRunIdCap({
        runId: bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS + 1, seed),
      }).metadata as Record<string, unknown>;
      return String(metadata[RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY]);
    };

    expect(digest("h")).toBe(digest("h"));
    expect(digest("h")).not.toBe(digest("i"));
  });

  it("creates the evidence bag when the input carried none", () => {
    const out = applyRunAuditRunIdCap({ runId: bmpId(RUN_AUDIT_RUN_ID_MAX_CHARS + 1, "j") });

    expect(Object.keys(out.metadata ?? {}).sort()).toEqual([
      RUN_AUDIT_RUN_ID_CHARS_METADATA_KEY,
      RUN_AUDIT_RUN_ID_FINGERPRINT_METADATA_KEY,
    ]);
  });
});
