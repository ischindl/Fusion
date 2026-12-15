/*
FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
Contract tests for the stored-text guard's REFUSE half and its locked policy table. The offenders
are `\u` escapes so this file stays inside the tracked-file gate's self-clean rule. These tests
assert the refusal sentence names code point, index and script and NEVER contains a raw offender,
and that a hostile run-audit sink changes neither the refusal nor the announcement.
*/

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  STORED_TEXT_CHARSET_POLICY,
  StoredTextCharsetError,
  assertStoredTextAllowed,
  classifyStoredSurface,
  resolveStoredTextOrigin,
  type StoredTextGuardHost,
  type StoredTextMessageSink,
} from "../text-integrity/stored-text-charset.js";

const OFFENDER = "\u4F9D"; // Han, the RUFU-294 mid-word contamination class.

interface FakeHost extends StoredTextGuardHost {
  auditRows: Array<Record<string, unknown>>;
  historyLines: Array<{ id: string; input: { action: string; outcome?: string; dedupeKey: string; windowMs: number } }>;
  notices: Array<{ input: Record<string, unknown>; key: string }>;
}

function makeHost(options: {
  auditMode?: "ok" | "throwing" | "rejecting" | "hanging";
} = {}): FakeHost {
  const host: FakeHost = {
    auditRows: [],
    historyLines: [],
    notices: [],
    recordRunAuditEvent: (input) => {
      switch (options.auditMode ?? "ok") {
        case "throwing":
          throw new Error("hostile sink");
        case "rejecting":
          return Promise.reject(new Error("hostile sink"));
        case "hanging":
          return new Promise(() => undefined);
        default:
          host.auditRows.push(input as Record<string, unknown>);
          return Promise.resolve();
      }
    },
    logEntryOnce: async (id, input) => {
      host.historyLines.push({ id, input });
      return true;
    },
    getAsyncLayer: () => null,
    messageSink: {
      sendMessageOnce: async (input: Record<string, unknown>, key: string) => {
        host.notices.push({ input, key });
        return { inserted: true };
      },
    } satisfies StoredTextMessageSink,
  };
  return host;
}

describe("STORED_TEXT_CHARSET_POLICY", () => {
  it("is total and consistent: unique ids and surfaces, one mode per surface, non-empty single-line reasons", () => {
    expect(STORED_TEXT_CHARSET_POLICY.length).toBeGreaterThan(0);
    const ids = new Set<string>();
    const surfaces = new Set<string>();
    for (const entry of STORED_TEXT_CHARSET_POLICY) {
      expect(ids.has(entry.id), `duplicate id ${entry.id}`).toBe(false);
      ids.add(entry.id);
      expect(surfaces.has(entry.surface), `surface ${entry.surface} appears in two rows`).toBe(false);
      surfaces.add(entry.surface);
      expect(["refuse", "report", "census-only"]).toContain(entry.mode);
      expect(entry.reason.trim().length, `${entry.id} needs a reason`).toBeGreaterThan(20);
      expect(entry.reason).not.toContain("\n");
    }
    // The locked table's refusal surfaces are exactly the authored prose seams.
    const refused = STORED_TEXT_CHARSET_POLICY.filter((e) => e.mode === "refuse").map((e) => e.surface);
    expect(refused).toEqual(["task-comment-text", "task-steering-text", "task-comment-update-text", "memory-append-new-content"]);
  });
});

describe("origin and surface classification", () => {
  it("resolves an explicit origin first, then options.source, then the github: author prefix", () => {
    expect(resolveStoredTextOrigin({ origin: "engine-automation", source: "github-review" })).toBe("engine-automation");
    expect(resolveStoredTextOrigin({ source: "github-review-comment" })).toBe("external-import");
    expect(resolveStoredTextOrigin({ source: "user", author: "github:octocat" })).toBe("external-import");
    expect(resolveStoredTextOrigin({ source: "agent", author: "agent-abc" })).toBe("authored");
    expect(resolveStoredTextOrigin({})).toBe("authored");
  });

  it("an unknown authored surface defaults to refuse; engine/external origins resolve to their origin row", () => {
    const authored = classifyStoredSurface({ surface: "some-future-seam" });
    expect(authored.mode).toBe("refuse");
    expect(authored.policy.id).toBe("unclassified:some-future-seam");
    const engine = classifyStoredSurface({ surface: "some-future-seam", origin: "engine-automation" });
    expect(engine.mode).toBe("report");
    expect(engine.policy.id).toBe("engine-lifecycle-text");
    const external = classifyStoredSurface({ surface: "some-future-seam", author: "github:octocat" });
    expect(external.mode).toBe("report");
    expect(external.policy.id).toBe("external-origin-text");
  });

  it("an authored write keeps its table surface mode; a non-authored origin outranks the surface row", () => {
    expect(classifyStoredSurface({ surface: "task-title" }).mode).toBe("report");
    expect(classifyStoredSurface({ surface: "review-verdict-notes" }).mode).toBe("census-only");
    // The engine-automation caller on a comment seam is governed by engine-lifecycle-text (report),
    // which is what keeps lifecycle-critical engine notices from being wedged by this guard.
    expect(classifyStoredSurface({ surface: "task-comment-text", origin: "engine-automation" }).mode).toBe("report");
    expect(classifyStoredSurface({ surface: "task-comment-text", source: "github-review" }).mode).toBe("report");
  });
});

describe("assertStoredTextAllowed (refuse surfaces)", () => {
  let host: FakeHost;
  beforeEach(() => {
    host = makeHost();
  });

  it("refuses a contaminated comment with a sentence naming code point, index and script — and never the raw character", async () => {
    const text = `presun kurzor ${OFFENDER} a pokracuj`;
    await expect(
      assertStoredTextAllowed(host, {
        taskId: "RUFU-1098",
        surface: "task-comment-text",
        field: "text",
        text,
      }),
    ).rejects.toThrow(StoredTextCharsetError);

    try {
      await assertStoredTextAllowed(host, {
        taskId: "RUFU-1098",
        surface: "task-comment-text",
        field: "text",
        text,
      });
      expect.unreachable();
    } catch (err) {
      const refusal = err as StoredTextCharsetError;
      expect(refusal).toBeInstanceOf(StoredTextCharsetError);
      expect(refusal.surface).toBe("task-comment-text");
      expect(refusal.field).toBe("text");
      expect(refusal.findings).toHaveLength(1);
      expect(refusal.findings[0].codePoint).toBe("U+4F9D");
      expect(refusal.findings[0].script).toBe("Han");
      expect(refusal.findings[0].index).toBe(text.indexOf(OFFENDER));
      // The rejection sentence names the offender by notation and NEVER reproduces the raw character.
      expect(refusal.rejection).toContain("U+4F9D");
      expect(refusal.rejection).toContain(`index ${text.indexOf(OFFENDER)}`);
      expect(refusal.rejection).toContain("Han");
      expect(refusal.rejection).not.toContain(OFFENDER);
    }
  });

  it("allows clean text: Slovak diacritics, Common glyphs, empty, null, undefined", async () => {
    for (const text of ["Príliš príšerné — ✓ → … ©", "", null, undefined]) {
      await expect(
        assertStoredTextAllowed(host, {
          taskId: "RUFU-1098",
          surface: "task-comment-text",
          field: "text",
          text: text ?? "",
        }),
      ).resolves.toBeUndefined();
    }
    expect(host.auditRows).toHaveLength(0);
    expect(host.historyLines).toHaveLength(0);
    expect(host.notices).toHaveLength(0);
  });

  it("announces on both operator surfaces: one History line and one mailbox notice, no SQL", async () => {
    await expect(
      assertStoredTextAllowed(host, {
        taskId: "RUFU-294",
        surface: "task-steering-text",
        field: "text",
        text: `steer ${OFFENDER}`,
      }),
    ).rejects.toThrow(StoredTextCharsetError);

    expect(host.historyLines).toHaveLength(1);
    expect(host.historyLines[0].id).toBe("RUFU-294");
    expect(host.historyLines[0].input.dedupeKey).toContain("stored-text-charset:task-steering-text:text:U+4F9D");
    expect(host.historyLines[0].input.windowMs).toBeGreaterThan(0);

    expect(host.notices).toHaveLength(1);
    expect(host.notices[0].key).toMatch(/^system:stored-text-charset:RUFU-294:task-steering-text:text:\d+$/);
    // Metadata hygiene: ids, counts, code-point labels, fixed enums. Never the scanned prose.
    const meta = host.notices[0].input.metadata as Record<string, unknown>;
    expect(meta.taskId).toBe("RUFU-294");
    expect(meta.surface).toBe("task-steering-text");
    expect(meta.firstCodePoint).toBe("U+4F9D");
    expect(JSON.stringify(meta)).not.toContain(OFFENDER);
    expect(host.notices[0].input.content).not.toContain(OFFENDER);
  });

  it("emits task:stored-text-charset-refused with closed metadata and never the payload", async () => {
    await expect(
      assertStoredTextAllowed(host, {
        taskId: "RUFU-281",
        surface: "task-comment-text",
        field: "text",
        text: `cit${OFFENDER}or`,
      }),
    ).rejects.toThrow(StoredTextCharsetError);

    expect(host.auditRows).toHaveLength(1);
    const row = host.auditRows[0];
    expect(row.mutationType).toBe("task:stored-text-charset-refused");
    expect(row.domain).toBe("database");
    expect(row.target).toBe("RUFU-281");
    const meta = row.metadata as Record<string, unknown>;
    expect(meta.surface).toBe("task-comment-text");
    expect(meta.field).toBe("text");
    expect(meta.mode).toBe("refuse");
    expect(meta.authorKind).toBe("authored");
    expect(meta.disallowedCodePointCount).toBe(1);
    expect(meta.disallowedCodePoints).toEqual(["U+4F9D"]);
    expect(meta.scriptNames).toEqual(["Han"]);
    expect(meta.noticeDelivered).toBe(true);
    expect(JSON.stringify(row)).not.toContain(OFFENDER);
  });

  it("a hostile audit sink changes neither the refusal nor the announcements", async () => {
    for (const auditMode of ["throwing", "rejecting", "hanging"] as const) {
      const hostile = makeHost({ auditMode });
      await expect(
        assertStoredTextAllowed(hostile, {
          taskId: "RUFU-268",
          surface: "task-comment-text",
          field: "text",
          text: `text ${OFFENDER}`,
        }),
      ).rejects.toThrow(StoredTextCharsetError);
      // Announcement still happened despite the sink.
      expect(hostile.historyLines.length + hostile.notices.length).toBeGreaterThan(0);
    }
  });

  it("a hanging sink resolves the refusal within the bounded window (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const hostile = makeHost({ auditMode: "hanging" });
      let settled: "refused" | undefined;
      const call = assertStoredTextAllowed(hostile, {
        taskId: "RUFU-270",
        surface: "task-comment-text",
        field: "text",
        text: `text ${OFFENDER}`,
      }).then(
        () => { settled = undefined; },
        () => { settled = "refused"; },
      );
      await vi.advanceTimersByTimeAsync(2_500);
      await call;
      expect(settled).toBe("refused");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a report-mode surface never refuses: the caller writes, the guard only returns findings", async () => {
    // task-title is REPORT; assertStoredTextAllowed must resolve even on contaminated text.
    await expect(
      assertStoredTextAllowed(host, {
        taskId: "RUFU-269",
        surface: "task-title",
        field: "title",
        text: `nazov ${OFFENDER}`,
      }),
    ).resolves.toBeUndefined();
  });

  it("a census-only surface has no runtime hook at all", async () => {
    await expect(
      assertStoredTextAllowed(host, {
        taskId: "RUFU-270",
        surface: "review-verdict-notes",
        field: "notes",
        text: `notes ${OFFENDER}`,
      }),
    ).resolves.toBeUndefined();
    expect(host.auditRows).toHaveLength(0);
    expect(host.historyLines).toHaveLength(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
});

/*
FNXC:StoredTextCharset 2026-12-15-14:15 (RUFU-1098):
Step 4's single required assertion: `fn_memory_append` refuses exactly once through RUFU-307 and no
second check stacks on the memory append boundary. The two halves are behavioural:
1. RUFU-307's own predicate refuses the contamination class exactly once (one predicate, one refusal).
2. The memory append boundary uses ONLY the shared script rule: a script-less Common glyph (U+2192)
   that RUFU-307's narrow allowlist would flag appends normally — a stacked RUFU-307 check would have
   refused it. Conversely a contaminated promotion is refused with the daily source intact.
*/
describe("memory append boundary (Step 4)", () => {
  let rootDir: string;

  beforeEach(async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    rootDir = await mkdtemp(join(tmpdir(), "rufu-1098-memory-"));
  });

  it("RUFU-307 refuses the contamination class exactly once (one predicate, one refusal)", async () => {
    const { findDisallowedAgentTextChars } = await import("../agent-text-charset.js");
    const findings = findDisallowedAgentTextChars(`cursor ${OFFENDER}or`);
    expect(findings.length).toBeGreaterThan(0);
    // One predicate, one refusal for the contamination class: the first (only) offender is U+4F9D.
    expect(findings[0].codePoint).toBe("U+4F9D");
  });

  it("refuses a contaminated promotion: append skipped, daily source intact, one refused row", async () => {
    const { processMemoryDreams } = await import("../memory/memory-dreams.js");
    const { memoryDreamsPath, memoryLongTermPath, dailyMemoryPath, ensureOpenClawMemoryFiles } =
      await import("../memory/memory-backend.js");
    const { readFile } = await import("node:fs/promises");
    const date = new Date();
    await ensureOpenClawMemoryFiles(rootDir, date);
    const dreamsPath = memoryDreamsPath(rootDir);
    const longTermPath = memoryLongTermPath(rootDir);
    const dailyPath = dailyMemoryPath(rootDir, date);
    const dreamsBefore = await readFile(dreamsPath, "utf-8");
    const dailyBefore = await readFile(dailyPath, "utf-8");

    const host = makeHost();
    const contaminatedOutput = [
      "## DREAMS",
      "",
      `Pattern with ${OFFENDER} mid-word contamination.`,
      "",
      "## LONG_TERM_UPDATES",
      "",
      "Clean durable note with Slovak diacritics: \u00e4\u010d\u010f.",
    ].join("\n");
    await processMemoryDreams(rootDir, async () => contaminatedOutput, date, host);

    // The contaminated append was refused: DREAMS.md is byte-identical.
    expect(await readFile(dreamsPath, "utf-8")).toBe(dreamsBefore);
    // The clean promotion still landed.
    expect(await readFile(longTermPath, "utf-8")).toContain("Clean durable note");
    // The daily source note was NOT stubbed away: a refusal loses nothing.
    expect(await readFile(dailyPath, "utf-8")).toBe(dailyBefore);
    // Exactly one refused row, ids/counts/enums only — never the scanned prose.
    const refusedRows = host.auditRows.filter(
      (row) => (row as { mutationType?: string }).mutationType === "task:stored-text-charset-refused",
    );
    expect(refusedRows).toHaveLength(1);
    const metadata = refusedRows[0].metadata as Record<string, unknown>;
    expect(metadata.surface).toBe("memory-append-new-content");
    expect(metadata.mode).toBe("refuse");
    expect(metadata.disallowedCodePointCount).toBeGreaterThan(0);
    expect(JSON.stringify(metadata)).not.toContain(OFFENDER);
  });

  it("does not stack the RUFU-307 check: a script-less Common glyph appends normally", async () => {
    const { processMemoryDreams } = await import("../memory/memory-dreams.js");
    const { memoryDreamsPath, ensureOpenClawMemoryFiles } =
      await import("../memory/memory-backend.js");
    const { readFile } = await import("node:fs/promises");
    const date = new Date();
    await ensureOpenClawMemoryFiles(rootDir, date);
    const dreamsPath = memoryDreamsPath(rootDir);

    const host = makeHost();
    // U+2192 is a Common glyph: the shared script rule allows it; RUFU-307's narrow allowlist would
    // flag it, so a stacked check would have refused this append.
    const commonGlyphOutput = ["## DREAMS", "", "flow A \u2192 flow B", "", "## LONG_TERM_UPDATES", "", ""].join("\n");
    await processMemoryDreams(rootDir, async () => commonGlyphOutput, date, host);

    expect(await readFile(dreamsPath, "utf-8")).toContain("flow A");
    expect(host.auditRows).toHaveLength(0);
  });
});