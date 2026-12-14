/*
FNXC:MemoryBudget 2026-11-23 (RUFU-965):
The sweep already computes "no automated remedy can converge this file" - `collapseCanConverge: false`
beside `retirementCanConverge: false` - and until this module that verdict travelled exactly one place:
the `memory:long-term-over-budget` run-audit row. No board surface reads run-audit, so an operator only
learned a file was unrecoverable by querying the audit table by hand. This module is the missing handoff
to the human, built on the one-shot mailbox idiom already used by the dashboard retention-pressure notice
and by RUFU-371's unrun-gate-park-withheld notice.
*/
import { DASHBOARD_USER_ID } from "@fusion/core";
import type { MessageCreateInput, MessageStore } from "@fusion/core";
import { MEMORY_ARCHIVE_FILENAME_PREFIX } from "@fusion/core";
import { LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS } from "./long-term-consolidation.js";
import type {
  LongTermMemoryNonConvergentFinding,
  LongTermMemoryWriteCeilingFinding,
} from "./long-term-consolidation.js";

/**
 * The mailbox surface this notice needs, narrowed to the one method it calls — the same seam
 * `core/task-delete-notice.ts` and `dashboard/retention-pressure-notice.ts` declare, so `MessageStore`
 * structurally satisfies it and a test fake is two lines. `sendMessageOnce` is the durable idempotent
 * write: the store derives one message id from the key and collapses a repeat in its conflict handling,
 * reporting `inserted: false`. That report is what bounds the cadence, so a notice may be re-attempted by
 * every maintenance pass without ever becoming two messages in one window.
 */
export interface LongTermMemoryNoticeMailbox {
  sendMessageOnce(
    input: MessageCreateInput,
    idempotencyKey: string,
  ): Promise<{ inserted?: boolean } | unknown>;
}

/**
 * One file the maintenance pass proved it cannot converge, OR one file the production write predicate
 * refuses to accept even the smallest append into (RUFU-1162 AC9). The union is the ONLY extension point:
 * a second notice module would fork the one-shot idiom, the window bucket, and the best-effort contract.
 * The write-ceiling arm carries its own `kind` discriminator so callers and the idempotency key can
 * tell the two findings apart without a parallel byte comparison that could drift from the predicate.
 */
export type LongTermMemoryNoticeFinding =
  | LongTermMemoryNonConvergentFinding
  | LongTermMemoryWriteCeilingFinding;

/** Narrowing helper: the discriminator exists only on the write-ceiling arm, by construction. */
function isWriteCeilingFinding(finding: LongTermMemoryNoticeFinding): finding is LongTermMemoryWriteCeilingFinding {
  return "kind" in finding && finding.kind === "write-ceiling";
}

/** Prefix on the idempotency id; the stable first segment the one-shot reader filters by. */
const NOTICE_ID_PREFIX = "system:memory-long-term-notice";

/** The archive filename shape is named in the notice body as a literal, not as a derived example. */
export const MEMORY_ARCHIVE_FILENAME_SHAPE = `${MEMORY_ARCHIVE_FILENAME_PREFIX}YYYY-MM-DD.md`;

/** A size for a human reading a Mailbox row: MB at or above a MiB, KB below it. */
function humanBytes(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;
}

/** The whole-number budget multiple the intake reports as a percentage: 2,224,223 B / 32 KiB = 68x. */
function budgetMultiple(bytes: number, budgetBytes: number): string {
  return `${Math.max(1, Math.floor(bytes / budgetBytes))}x`;
}

/**
 * The window-bucketed idempotency key: one notice per scope per bucket, so a file that stays stuck
 * re-announces once per window and never per pass. The width reuses the audit row's own 6 h constant
 * rather than copying a literal; the two rate limiters stay independent because the keys differ — the
 * audit signature deliberately excludes the convergence booleans (see its own comment) and must not be
 * folded together with this one.
 */
export function buildLongTermMemoryNoticeId(
  finding: LongTermMemoryNoticeFinding,
  nowMs: number,
  bucketMs = LONG_TERM_MEMORY_OVER_BUDGET_AUDIT_COOLDOWN_MS,
): string {
  const bucket = Math.floor(nowMs / bucketMs);
  const owner = finding.scope === "agent" ? finding.agentId ?? "unknown-agent" : "project";
  /*
  FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
  The kind segment keeps the two findings in separate idempotency lanes: a non-convergent notice for an
  owner must never suppress a write-ceiling notice for the same owner in the same window (and vice
  versa), because they name different remedies for different conditions.
  */
  const kind = isWriteCeilingFinding(finding) ? "write-ceiling" : "non-convergent";
  return `${NOTICE_ID_PREFIX}:${kind}:${finding.scope}:${owner}:w${bucket}`;
}

/** The message body: which file, how far over, why nothing automatic applies, what would work. */
export function buildLongTermMemoryNoticeBody(finding: LongTermMemoryNoticeFinding): string {
  if (isWriteCeilingFinding(finding)) return buildWriteCeilingNoticeBody(finding);
  const owner = finding.scope === "agent" ? `agent \`${finding.agentId ?? "unknown-agent"}\`` : "the project";
  /*
   * FNXC:MemoryBudget 2026-12-14-00:34 (RUFU-1163):
   * The too-large body used to claim the file was never opened ("above the size maintenance will even
   * open", "Entries: not parsed"). The bounded streaming scan opens every above-bound file now, so a
   * too-large finding is a MEASUREMENT: the scan proved no whole section can be retired inside the
   * per-pass bound. The entry count is reported like any other, because it is one.
   */
  const why = finding.tooLarge
    ? "It was measured above the per-pass retirement bound: the bounded scan opened it, and no whole "
      + "section can be retired inside the bound without emptying the file, so the automatic retirement "
      + "has nothing it may legally move. The write-side ceiling cannot help a file that is already past "
      + "that ceiling."
    : "No automated remedy can converge it: collapsing leaves nothing to collapse, and retiring the "
      + "oldest sections would empty the file, which the roll-up deliberately refuses. The write-side "
      + "ceiling cannot help a file that is already past it.";
  return [
    `**Long-term memory needs an operator: ${owner}**`,
    "",
    `- File: \`${finding.path}\``,
    `- Size: ${humanBytes(finding.bytes)} of a ${humanBytes(finding.budgetBytes)} budget (${budgetMultiple(finding.bytes, finding.budgetBytes)} over budget)`,
    `- Entries: ${finding.entryCount}`,
    "",
    why,
    "",
    "What would actually fix it, in the order that keeps the most history in the prompt:",
    "1. **Consolidate** - rewrite the retained sections into a shorter set that fits the budget.",
    "2. **Split** - move whole sections into the dated daily layer or into a per-topic file that `fn_memory_search` can still reach.",
    `3. **Archive** - move whole sections verbatim into \`${MEMORY_ARCHIVE_FILENAME_SHAPE}\` beside the file. The `
      + "automatic pass does exactly this when it can; it is only refusing here because it would have to "
      + "move every section to get under budget.",
    "",
    `Archived sections stay searchable through \`fn_memory_search\` and \`fn_memory_get\`; they are simply no `
      + "longer injected into the wake prompt. The automatic pass never rewrites the archive and will not "
      + "shorten or drop entries it did not move; an operator edit is the one action with no automatic guarantee, so keep a backup.",
    "",
    "One writer is outside this fix by design: the dreams pass appends `## Dream Updates YYYY-MM-DD` "
      + "sections into the same file with no cap, and it is a different owner "
      + "(`packages/engine/src/memory/memory-dreams.ts`). A file re-breached within one pass of a "
      + "consolidation was refilled by that writer or by `fn_memory_append` after a refusal, not by this verdict.",
  ].join("\n");
}

/*
FNXC:MemoryBackupShape 2026-12-12-06:05 (RUFU-1162, AC9):
The write-ceiling body says exactly what the intake requires and nothing more: the durable layer is
unwritable, the refused append landed in the dated daily file which the wake prompt does not inject, and
the named remedy is consolidate-under-ceiling or accept the daily layer as the source of truth. It must
NOT tell the operator to raise the ceiling — the ceiling is code-owned by the same rule that protects
the budget (invariant 7, docs/memory-plugin-contract.md), and a notice that taught raising it would
undermine the bound it reports.
*/
function buildWriteCeilingNoticeBody(finding: LongTermMemoryWriteCeilingFinding): string {
  const owner = finding.scope === "agent" ? `agent \`${finding.agentId ?? "unknown-agent"}\`` : "the project";
  const pastCeiling = finding.headroomBytes < 0;
  return [
    `**The durable memory layer is unwritable for appends: ${owner}**`,
    "",
    `- File: \`${finding.path}\``,
    `- Size: ${humanBytes(finding.bytes)} against a ${humanBytes(finding.budgetBytes)} working budget; ` +
      `the write ceiling is ${humanBytes(finding.ceilingBytes)} and the file has ` +
      `${pastCeiling ? `${humanBytes(-finding.headroomBytes)} of headroom used` : `${humanBytes(finding.headroomBytes)} of headroom left`}.`,
    "",
    "The write guard refuses even the smallest append into this file. A refused note does not vanish — it "
      + "lands in the PREVIOUS calendar day's dated daily file — but that file is NOT injected into the "
      + "agent's wake prompt; it is only findable through `fn_memory_search`. Durable rules recorded here "
      + "stop behaving as durable rules: the same mistake repeats because the next session never sees them.",
    "",
    "What this needs — both moves are operator decisions; the automatic pass cannot take either:",
    "1. **Consolidate** - rewrite the retained sections (or move whole sections into an "
      + `\`${MEMORY_ARCHIVE_FILENAME_SHAPE}\` sibling) until the file is back under the write ceiling.`,
    "2. **Accept the daily layer** - decide explicitly that for the rules this file was holding, the "
      + "dated daily file (search-reachable, not prompt-injected) is the source of truth, and stop "
      + "appending to this file.",
    "",
    "Do NOT raise the ceiling: it is a code-owned constant that exists to protect the budget, and the "
      + "sweep's own convergence is the intended remedy.",
  ].join("\n");
}

/** What one maintenance pass did about the non-convergent findings it measured. */
export interface LongTermMemoryNoticeSummary {
  /** Findings that received a Mailbox message in this pass. */
  notified: number;
  /** Findings whose message the store declined as already sent in the current window. */
  suppressed: number;
}

/**
 * Send one Mailbox notice per exhausted finding to the dashboard user. The mailbox is handed in as a
 * parameter, never resolved through a duck-typed store read - the RUFU-349 defect. A missing or
 * throwing mailbox changes nothing about the sweep: the notice is the only new consumer of an already
 * computed verdict, and a verdict the mailbox refused to carry is still reported by the audit row.
 */
export async function notifyLongTermMemoryNonConvergence(input: {
  messageStore: LongTermMemoryNoticeMailbox | MessageStore | undefined;
  findings: LongTermMemoryNoticeFinding[];
  /** Epoch milliseconds, matching the maintenance pass's own injectable clock shape. */
  now?: () => number;
  log?: (message: string) => void;
}): Promise<LongTermMemoryNoticeSummary> {
  const summary: LongTermMemoryNoticeSummary = { notified: 0, suppressed: 0 };
  if (input.findings.length === 0) return summary;
  if (!input.messageStore) {
    // Silent by contract: a one-shot CLI host registers no mailbox, and that absence is the expected
    // shape there rather than a degraded run. The audit row remains the record for that host.
    return summary;
  }
  const store = input.messageStore as LongTermMemoryNoticeMailbox;
  const nowMs = input.now?.() ?? Date.now();
  for (const finding of input.findings) {
    const owner = finding.scope === "agent" ? finding.agentId ?? "unknown-agent" : "project";
    try {
      const result = await store.sendMessageOnce(
        {
          fromId: "system",
          fromType: "system",
          toId: DASHBOARD_USER_ID,
          toType: "user",
          type: "system",
          // Prose lives in `content` only (the delete-notice convention). Metadata stays ids/counts/fixed
          // enums, so it carries no file path and no author text — the path an operator must act on is in
          // the body, where a human reads it.
          content: buildLongTermMemoryNoticeBody(finding),
          metadata: isWriteCeilingFinding(finding)
            ? {
                kind: "memory-long-term-notice",
                scope: finding.scope,
                ...(finding.agentId ? { agentId: finding.agentId } : {}),
                bytes: finding.bytes,
                budgetBytes: finding.budgetBytes,
                ceilingBytes: finding.ceilingBytes,
                refusal: finding.refusal,
              }
            : {
                kind: "memory-long-term-notice",
                scope: finding.scope,
                ...(finding.agentId ? { agentId: finding.agentId } : {}),
                bytes: finding.bytes,
                budgetBytes: finding.budgetBytes,
                entryCount: finding.entryCount,
                tooLarge: finding.tooLarge,
              },
        },
        buildLongTermMemoryNoticeId(finding, nowMs),
      );
      // The store reports `inserted: false` when its conflict handling collapsed the key — that report is
      // what turns "the sweep ran twice in one window" into "the operator was told once". A mailbox that
      // answers with anything else counts as delivered: guessing suppressed would hide a notice that
      // really landed.
      const inserted = (result as { inserted?: boolean } | undefined)?.inserted;
      if (inserted === false) summary.suppressed++;
      else summary.notified++;
    } catch (err) {
      // A mailbox outage must not become a sweep failure: the audit row remains the durable record.
      input.log?.(`[memory-budget] operator notice failed for ${owner}: ${(err as Error)?.message ?? err}`);
      summary.suppressed++;
    }
  }
  return summary;
}
