/*
FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
Contract tests for the stored-text guard's REPORT half: every REPORT surface writes exactly what
would have been written (the guard never writes at all — it cannot), emits its `-observed` row,
announces on both operator surfaces, and a hostile sink changes none of it. The offenders are `\u`
escapes so this file stays inside the tracked-file gate's self-clean rule.
*/

import { describe, it, expect } from "vitest";

import {
  observeStoredText,
  type StoredTextGuardHost,
  type StoredTextMessageSink,
} from "../text-integrity/stored-text-charset.js";

const OFFENDER = "\u043D"; // Cyrillic en, the RUFU-266 contamination class.

interface FakeHost extends StoredTextGuardHost {
  auditRows: Array<Record<string, unknown>>;
  historyLines: Array<{ id: string; input: { action: string; outcome?: string; dedupeKey: string; windowMs: number } }>;
  notices: Array<{ input: Record<string, unknown>; key: string }>;
}

function makeHost(options: { auditMode?: "ok" | "throwing" | "rejecting" } = {}): FakeHost {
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

describe("observeStoredText (report surfaces)", () => {
  it("reports a contaminated title without throwing, emits -observed, and announces on both surfaces", async () => {
    const host = makeHost();
    const text = `nazov karty ${OFFENDER} uprostred`;
    const findings = await observeStoredText(host, {
      taskId: "RUFU-1072",
      surface: "task-title",
      field: "title",
      text,
    });

    expect(findings).toHaveLength(1);
    expect(findings[0].codePoint).toBe("U+043D");
    expect(findings[0].script).toBe("Cyrillic");

    // The guard itself never writes: the caller's byte-identical write is untouched by construction.
    expect(host.auditRows).toHaveLength(1);
    const row = host.auditRows[0];
    expect(row.mutationType).toBe("task:stored-text-charset-observed");
    const meta = row.metadata as Record<string, unknown>;
    expect(meta.mode).toBe("report");
    expect(meta.surface).toBe("task-title");
    expect(meta.disallowedCodePointCount).toBe(1);
    expect(meta.disallowedCodePoints).toEqual(["U+043D"]);
    expect(JSON.stringify(row)).not.toContain(OFFENDER);

    expect(host.historyLines).toHaveLength(1);
    expect(host.historyLines[0].input.dedupeKey).toContain("stored-text-charset:task-title:title:U+043D");
    expect(host.notices).toHaveLength(1);
    expect(host.notices[0].key).toMatch(/^system:stored-text-charset:RUFU-1072:task-title:title:\d+$/);
    expect(host.notices[0].input.content).not.toContain(OFFENDER);
    // The notice tells the operator the text WAS stored: report mode is visibility, not a gate.
    expect(String(host.notices[0].input.content)).toContain("stored unchanged");
  });

  it("reports description, engine-lifecycle, external-origin and memory-rewrite surfaces the same way", async () => {
    const surfaces = [
      { surface: "task-description", field: "description", origin: undefined },
      { surface: "engine-lifecycle-text", field: "text", origin: "engine-automation" as const },
      { surface: "external-origin-text", field: "text", origin: "external-import" as const },
      { surface: "memory-whole-file-rewrite", field: "content", origin: "engine-automation" as const },
    ];
    for (const entry of surfaces) {
      const host = makeHost();
      const findings = await observeStoredText(host, {
        taskId: "RUFU-269",
        surface: entry.surface,
        field: entry.field,
        text: `obsah ${OFFENDER}`,
        origin: entry.origin,
      });
      expect(findings, entry.surface).toHaveLength(1);
      expect(host.auditRows, entry.surface).toHaveLength(1);
      expect((host.auditRows[0].metadata as Record<string, unknown>).mode).toBe("report");
      expect(host.notices, entry.surface).toHaveLength(1);
    }
  });

  it("an engine-automation origin on a comment seam resolves to the engine row (report), not the authored refusal", async () => {
    // classifyStoredSurface resolves the origin FIRST: the engine-automation caller is governed by
    // engine-lifecycle-text (report), which is what keeps lifecycle-critical engine notices unwedged.
    const { classifyStoredSurface } = await import("../text-integrity/stored-text-charset.js");
    const classified = classifyStoredSurface({ surface: "task-comment-text", origin: "engine-automation" });
    expect(classified.mode).toBe("report");
    expect(classified.policy.id).toBe("engine-lifecycle-text");
  });

  it("clean text produces no event, no History line, no notice", async () => {
    const host = makeHost();
    const findings = await observeStoredText(host, {
      taskId: "RUFU-269",
      surface: "task-description",
      field: "description",
      text: "Príliš príšerné — ✓ →",
    });
    expect(findings).toEqual([]);
    expect(host.auditRows).toHaveLength(0);
    expect(host.historyLines).toHaveLength(0);
    expect(host.notices).toHaveLength(0);
  });

  it("a census-only surface has no runtime hook: no event, no announcement", async () => {
    const host = makeHost();
    const findings = await observeStoredText(host, {
      taskId: "RUFU-268",
      surface: "task-history-lines",
      field: "action",
      text: `historia ${OFFENDER}`,
    });
    expect(findings).toHaveLength(1); // the probe still answers; the policy says no runtime action
    expect(host.auditRows).toHaveLength(0);
    expect(host.historyLines).toHaveLength(0);
    expect(host.notices).toHaveLength(0);
  });

  it("a hostile audit sink changes neither the findings nor the announcements", async () => {
    for (const auditMode of ["throwing", "rejecting"] as const) {
      const host = makeHost({ auditMode });
      const findings = await observeStoredText(host, {
        taskId: "RUFU-270",
        surface: "task-description",
        field: "description",
        text: `popis ${OFFENDER}`,
      });
      expect(findings).toHaveLength(1);
      expect(host.historyLines).toHaveLength(1);
      expect(host.notices).toHaveLength(1);
    }
  });

  it("the external-origin classification also resolves from the github: author prefix", async () => {
    const host = makeHost();
    const findings = await observeStoredText(host, {
      taskId: "RUFU-266",
      surface: "task-comment-text",
      field: "text",
      text: `review ${OFFENDER}`,
      author: "github:octocat",
    });
    expect(findings).toHaveLength(1);
    // github: author origin resolves to external-import, which the table governs as report: the
    // third-party text is stored and announced, never refused.
    expect(host.auditRows).toHaveLength(1);
    const meta = host.auditRows[0].metadata as Record<string, unknown>;
    expect(meta.mode).toBe("report");
    expect(meta.authorKind).toBe("external-import");
    const { resolveStoredTextOrigin } = await import("../text-integrity/stored-text-charset.js");
    expect(resolveStoredTextOrigin({ author: "github:octocat" })).toBe("external-import");
  });
});