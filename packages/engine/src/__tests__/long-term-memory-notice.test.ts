import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEMORY_ARCHIVE_FILENAME_SHAPE,
  buildLongTermMemoryNoticeBody,
  buildLongTermMemoryNoticeId,
  notifyLongTermMemoryNonConvergence,
  type LongTermMemoryNoticeFinding,
} from "../memory/long-term-memory-notice.js";
import {
  LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS,
  runLongTermMemoryMaintenance,
} from "../memory/long-term-consolidation.js";
import { MEMORY_LONG_TERM_HOT_TARGET_BYTES } from "../memory/memory-budget.js";

/**
 * RUFU-965: the maintenance sweep already computed "no automated remedy can converge this file" and sent
 * that verdict exactly one place — the `memory:long-term-over-budget` run-audit row, which no board
 * surface can read. Measured consequence on this checkout: three files (19 MB at 581 % of budget; 172 KB
 * in ONE `## ` section; 429 KB with ZERO sections) had been reporting their own un-fixability for weeks
 * with nobody told. This file owns the other half: what the verdict DOES.
 *
 * The findings handed to the notifier come from the real maintenance pass wherever a case needs them,
 * because "both remedies are false" is a fact about a file, not a value a fixture may declare.
 */

const tempDirs: string[] = [];

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fusion-memory-notice-"));
  tempDirs.push(root);
  await mkdir(join(root, ".fusion"), { recursive: true });
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A prose token unique enough that its ABSENCE proves no memory content leaked into a notice. */
const SECRET_BODY = "NEVER-QUOTE-THIS-MEMORY-BODY-9c1a7d";

/** A file with no `## ` sections at all — a shape retirement can never reach. */
function preambleOnlyMemory(): string {
  const bullets = "- a bullet that is not under any heading\n";
  return `# Project Memory\n\n${SECRET_BODY} 0\n\n${bullets.repeat(1_200)}\n`;
}

function projectMemoryPath(root: string): string {
  return join(root, ".fusion", "memory", "MEMORY.md");
}

async function writeMemory(root: string, content: string): Promise<string> {
  const path = projectMemoryPath(root);
  await mkdir(join(root, ".fusion", "memory"), { recursive: true });
  await writeFile(path, content, "utf8");
  return path;
}

/**
 * Run the real maintenance pass over one project-scope file. `createBackup` throws on purpose: the two
 * convergence booleans are computed from the PLAN, before any write, so the classification is measurable
 * without a working backup manager — and the pass therefore rewrites nothing here, which keeps every
 * "the file is untouched" assertion honest.
 */
async function maintain(root: string): Promise<Awaited<ReturnType<typeof runLongTermMemoryMaintenance>>> {
  return runLongTermMemoryMaintenance({
    rootDir: root,
    audit: async () => {},
    createBackup: async () => { throw new Error("backup intentionally unavailable in this test"); },
  } as never);
}

/** The `sendMessageOnce` argument pair the notice must produce: (message input, idempotency key). */
type SentNotice = { input: { content: string; metadata?: Record<string, unknown> }; key: string };

function fakeMailbox(insert = true) {
  const sent: SentNotice[] = [];
  return {
    sent,
    messageStore: {
      sendMessageOnce: vi.fn(async (input: SentNotice["input"], key: string) => {
        sent.push({ input, key });
        // The real store collapses a repeated dedupe id in its conflict handling and reports the row was
        // NOT inserted, which is what bounds the cadence.
        return { inserted: insert };
      }),
    },
  };
}

describe("the operator notice body", () => {
  const finding: LongTermMemoryNoticeFinding = {
    scope: "agent",
    agentId: "agent-ce645ede",
    path: ".fusion/agent-memory/agent-ce645ede/MEMORY.md",
    bytes: 19_037_757,
    budgetBytes: 32_768,
    entryCount: 0,
    tooLarge: true,
  };

  it("names the scope, the file, the size, the budget multiple, and the entry count", () => {
    const text = buildLongTermMemoryNoticeBody(finding);
    expect(text).toContain("agent-ce645ede");
    expect(text).toContain(finding.path);
    expect(text).toContain("18.16 MB");
    expect(text).toContain("32 KB");
    expect(text).toContain("580x over budget");
  });

  it("names all three operator remedies and the archive filename shape", () => {
    const text = buildLongTermMemoryNoticeBody(finding);
    expect(text).toContain("Consolidate");
    expect(text).toContain("Split");
    expect(text).toContain("Archive");
    expect(text).toContain(MEMORY_ARCHIVE_FILENAME_SHAPE);
    // Derived from the shared shape authority, so the notice cannot advertise a file nothing reads back.
    expect(MEMORY_ARCHIVE_FILENAME_SHAPE).toBe("ARCHIVE-YYYY-MM-DD.md");
  });

  it("explains why no automated remedy applies and promises no silent loss", () => {
    const text = buildLongTermMemoryNoticeBody(finding);
    /*
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * The old assertion named the retired eligibility-skip sentence ("above the size maintenance will
     * even open"). A too-large finding is now a MEASUREMENT: the bounded scan opened the file and
     * proved no whole section fits the per-pass bound.
     */
    expect(text).toContain("measured above the per-pass retirement bound");
    expect(text).toContain("will not shorten or drop entries it did not move");
  });

  it("reports the measured entry count for both finding kinds, never an 'unproven' claim", () => {
    /*
     * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
     * The old body separated "a file maintenance could not open" (Entries: not parsed / section count
     * is unproven) from an evaluated one. That separation encoded the eligibility skip: above-bound
     * files are scanned now, so BOTH kinds report a measured entry count and neither can claim the
     * count is unproven. The two kinds still differ in WHY no remedy applies.
     */
    const evaluated: LongTermMemoryNoticeFinding = {
      ...finding,
      path: ".fusion/agent-memory/agent-ed4e02dd/MEMORY.md",
      bytes: 440_000,
      tooLarge: false,
      entryCount: 0,
    };
    const tooLargeText = buildLongTermMemoryNoticeBody(finding);
    const evaluatedText = buildLongTermMemoryNoticeBody(evaluated);
    // Both report the measured count; neither claims an unproven one.
    expect(tooLargeText).toContain("Entries: 0");
    expect(evaluatedText).toContain("Entries: 0");
    expect(tooLargeText).not.toContain("not parsed");
    expect(tooLargeText).not.toContain("unproven");
    expect(evaluatedText).not.toContain("not parsed");
    expect(evaluatedText).not.toContain("unproven");
    // The evaluated kind keeps its own reason: retiring would empty the file.
    expect(evaluatedText).toContain("which the roll-up deliberately refuses");
    expect(tooLargeText).toContain("measured above the per-pass retirement bound");
  });

  it("names the one writer the write ceiling does not gate", () => {
    const text = buildLongTermMemoryNoticeBody(finding);
    expect(text).toContain("## Dream Updates YYYY-MM-DD");
    expect(text).toContain("memory-dreams.ts");
    expect(text).toContain("fn_memory_append");
  });
});

describe("the notice idempotency window", () => {
  const finding: LongTermMemoryNoticeFinding = {
    scope: "agent",
    agentId: "agent-ce645ede",
    path: ".fusion/agent-memory/agent-ce645ede/MEMORY.md",
    bytes: 19_037_757,
    budgetBytes: 32_768,
    entryCount: 0,
    tooLarge: true,
  };
  const NOW = Date.UTC(2026, 10, 23, 9, 0);

  it("keys one window once and re-announces on the next", () => {
    const thisWindow = buildLongTermMemoryNoticeId(finding, NOW);
    expect(buildLongTermMemoryNoticeId(finding, NOW + 60_000)).toBe(thisWindow);
    expect(buildLongTermMemoryNoticeId(finding, NOW + LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS))
      .not.toBe(thisWindow);
  });

  it("re-keys per scope and per agent, so one stuck file never silences another", () => {
    const base = buildLongTermMemoryNoticeId(finding, NOW);
    expect(buildLongTermMemoryNoticeId({ ...finding, agentId: "agent-5683bf15" }, NOW)).not.toBe(base);
    expect(buildLongTermMemoryNoticeId({ ...finding, scope: "project", agentId: undefined }, NOW)).not.toBe(base);
    // The path is never part of the key: the owner identity is, so a moved file is the same episode.
    expect(buildLongTermMemoryNoticeId({ ...finding, path: "/somewhere/else/MEMORY.md" }, NOW)).toBe(base);
  });

  it("ignores growth inside a window, and imports the shared cooldown rather than copying it", () => {
    // RUFU-442's measured failure was a bound whose key changed every cycle: growth must not re-key.
    expect(buildLongTermMemoryNoticeId({ ...finding, bytes: finding.bytes + 5_000_000 }, NOW))
      .toBe(buildLongTermMemoryNoticeId(finding, NOW));
    // The window edge IS the imported constant, so the boundary test above means something.
    expect(buildLongTermMemoryNoticeId(finding, LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS - 1))
      .not.toBe(buildLongTermMemoryNoticeId(finding, LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS));
  });
});

describe("the notice is best-effort", () => {
  const finding: LongTermMemoryNoticeFinding = {
    scope: "project",
    path: ".fusion/memory/MEMORY.md",
    bytes: 40_000,
    budgetBytes: 32_768,
    entryCount: 1,
    tooLarge: false,
  };

  it("sends nothing when the pass found no exhausted file", async () => {
    const { sent, messageStore } = fakeMailbox();
    expect(await notifyLongTermMemoryNonConvergence({ messageStore, findings: [] }))
      .toEqual({ notified: 0, suppressed: 0 });
    expect(sent).toEqual([]);
  });

  it("stays silent with no mailbox registered, which is the shape a one-shot CLI host has", async () => {
    const warnings: string[] = [];
    expect(await notifyLongTermMemoryNonConvergence({
      messageStore: undefined,
      findings: [finding],
      log: (message) => warnings.push(message),
    })).toEqual({ notified: 0, suppressed: 0 });
    expect(warnings).toEqual([]);
  });

  it("survives a mailbox that throws and reports the finding as not delivered", async () => {
    const warnings: string[] = [];
    expect(await notifyLongTermMemoryNonConvergence({
      messageStore: { sendMessageOnce: async () => { throw new Error("mailbox down"); } },
      findings: [finding],
      log: (message) => warnings.push(message),
    })).toEqual({ notified: 0, suppressed: 1 });
    // The log names the owner, never the file's contents.
    expect(warnings[0]).toContain("project");
    expect(warnings[0]).not.toContain(SECRET_BODY);
  });

  it("reports a suppressed write when the store collapsed the duplicate key", async () => {
    const { sent, messageStore } = fakeMailbox(false);
    expect(await notifyLongTermMemoryNonConvergence({ messageStore, findings: [finding] }))
      .toEqual({ notified: 0, suppressed: 1 });
    expect(sent).toHaveLength(1);
  });

  it("delivers once per finding, addressed to the dashboard user on the system lane", async () => {
    const { sent, messageStore } = fakeMailbox();
    expect(await notifyLongTermMemoryNonConvergence({
      messageStore,
      findings: [finding, { ...finding, scope: "agent", agentId: "agent-5683bf15" }],
    })).toEqual({ notified: 2, suppressed: 0 });
    expect(sent).toHaveLength(2);
    for (const notice of sent) {
      expect(notice.input.metadata).toMatchObject({ kind: "memory-long-term-notice" });
      // Ids/counts/fixed enums in metadata: no path and no author text ever rides along.
      expect(JSON.stringify(notice.input.metadata)).not.toContain(".fusion/");
      /*
      FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
      The key gained a kind segment when the write-ceiling finding joined the union, so the two findings
      never share an idempotency lane. The invariant this regex guards is unchanged: owner identity only,
      no path and no author text.
      */
      expect(notice.key).toMatch(/^system:memory-long-term-notice:(non-convergent|write-ceiling):(project|agent):[a-z0-9-]+:w\d+$/);
    }
    // The destination is the dashboard operator's inbox, same as every other system notice.
    expect(sent[0].input.metadata?.scope).toBe("project");
    expect(sent[1].input.metadata?.agentId).toBe("agent-5683bf15");
  });
});

describe("the notice carries no memory content", () => {
  it("omits the file's prose and headings from the body and the title", async () => {
    const root = await tempRoot();
    await writeMemory(root, preambleOnlyMemory());
    const { sent, messageStore } = fakeMailbox();

    const result = await maintain(root);
    expect(result.nonConvergentFindings).toHaveLength(1);
    await notifyLongTermMemoryNonConvergence({ messageStore, findings: result.nonConvergentFindings });

    expect(sent).toHaveLength(1);
    const notice = sent[0].input.content;
    expect(notice).not.toContain(SECRET_BODY);
    expect(notice).not.toContain("a bullet that is not under any heading");
    // The measured file is named in the body, where an operator can act on it.
    expect(notice).toContain(projectMemoryPath(root));
  });

  it("leaves the memory file byte-identical whichever way the mailbox behaved", async () => {
    const root = await tempRoot();
    await writeMemory(root, preambleOnlyMemory());
    const before = await readFile(projectMemoryPath(root), "utf8");
    const result = await maintain(root);
    expect(result.nonConvergentFindings).toHaveLength(1);

    for (const messageStore of [
      undefined,
      { sendMessageOnce: async () => { throw new Error("mailbox down"); } },
      { sendMessageOnce: async () => ({ inserted: true }) },
    ]) {
      await notifyLongTermMemoryNonConvergence({
        messageStore: messageStore as never,
        findings: result.nonConvergentFindings,
      });
    }

    // A notice that failed must never take its frustration out on the memory file.
    expect(await readFile(projectMemoryPath(root), "utf8")).toBe(before);
    expect(before).toContain(SECRET_BODY);
  });
});

describe("the exhausted population is measured, not asserted", () => {
  /** One section, bigger on its own than the convergence target: retiring it would empty the file. */
  function singleOversizedSection(): string {
    // Past the BUDGET as well as past the convergence target — a within-budget file emits no finding at all.
    return `# Project Memory\n\n## The only note\n${"u".repeat(MEMORY_LONG_TERM_HOT_TARGET_BYTES + 12_000)}\n`;
  }

  it("notifies about a file the sweep proved it cannot converge, from the sweep's own measurement", async () => {
    const root = await tempRoot();
    const path = await writeMemory(root, singleOversizedSection());
    const { sent, messageStore } = fakeMailbox();

    const result = await maintain(root);
    await notifyLongTermMemoryNonConvergence({ messageStore, findings: result.nonConvergentFindings });

    expect(result.nonConvergentFindings[0]).toMatchObject({ scope: "project", path, tooLarge: false });
    expect(sent).toHaveLength(1);
    expect(sent[0].input.content).toContain(path);
  });
});
