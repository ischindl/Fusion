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
import type { LongTermMemoryNonConvergentFinding } from "./long-term-consolidation.js";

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
 * One file the maintenance pass proved it cannot converge. The shape is the sweep's own — this module
 * adds no field to it, so a caller can hand the maintenance result straight over, and the contract that
 * the finding carries ids/counts plus one path rather than any author text is owned at the source.
 */
export type LongTermMemoryNoticeFinding = LongTermMemoryNonConvergentFinding;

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
  return `${NOTICE_ID_PREFIX}:${finding.scope}:${owner}:w${bucket}`;
}

/** The message body: which file, how far over, why nothing automatic applies, what would work. */
export function buildLongTermMemoryNoticeBody(finding: LongTermMemoryNoticeFinding): string {
  const owner = finding.scope === "agent" ? `agent \`${finding.agentId ?? "unknown-agent"}\`` : "the project";
  const why = finding.tooLarge
    ? "It is above the size maintenance will even open, so no automated remedy parses it: the roll-up "
      + "cannot retire sections it cannot read, and the write-side ceiling cannot help a file that is "
      + "already past that ceiling."
    : "No automated remedy can converge it: collapsing leaves nothing to collapse, and retiring the "
      + "oldest sections would empty the file, which the roll-up deliberately refuses. The write-side "
      + "ceiling cannot help a file that is already past it.";
  return [
    `**Long-term memory needs an operator: ${owner}**`,
    "",
    `- File: \`${finding.path}\``,
    `- Size: ${humanBytes(finding.bytes)} of a ${humanBytes(finding.budgetBytes)} budget (${budgetMultiple(finding.bytes, finding.budgetBytes)} over budget)`,
    // An un-parsed file cannot report a section count, so the line says that instead of claiming zero.
    finding.tooLarge
      ? "- Entries: not parsed (the file is above the maintenance ceiling, so its section count is unproven)"
      : `- Entries: ${finding.entryCount}`,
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
          metadata: {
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
