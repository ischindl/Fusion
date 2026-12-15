/*
FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
The stored-text guard. Card text is a contract, not a comment: the planner and executor read
`description`, comments and steering as the instruction the card must satisfy, so a Han ideograph
swapped into a word changes the word the card must satisfy (measured: RUFU-281 comment carrying
U+5B50 inside "cursor", RUFU-294 comment carrying U+4F9D U+7136 for "stale"). The tracked-file
sentinel (scripts/check-nonlatin-tracked-text.mjs) cannot see this class: `.fusion/` is gitignored
(.gitignore:45) and stored rows never live in a tracked file. This module gives stored text the
same refusal, consuming the SAME classification (text-integrity/non-latin-script.ts) so the
repository gate, this guard and the census cannot drift.

The policy is a LOCKED TABLE, not an invention: every surface names its mode (refuse | report |
census-only) and a one-line reason. REFUSE rejects before the first persisted write of the text and
stores nothing; REPORT writes exactly what would have been written, byte-identical, and announces;
CENSUS ONLY has no runtime hook at all (the report-only census owns visibility there). The
already-stored contaminated backlog is NEVER rewritten, deleted, or "corrected" by any path here:
task comments have edit and delete below the CLI (updateTaskComment/deleteTaskComment exist and are
reachable from PATCH/DELETE routes and the UI), so the no-rewrite decision rests on evidence
preservation and operator ownership of remediation, not a missing capability. Remediation is an
appended corrective comment — the RUFU-294 shape.

Two invariants every caller inherits:
1. Scanned prose NEVER enters a run-audit row, a mailbox metadata field, or a log line. Rows carry
   ids, counts, code-point labels (U+XXXX), fixed enums, and script names only. The refusal
   sentence (which names code point, index and script — never the raw character) travels on the
   thrown error and the operator-visible History line, which is where the operator reads.
2. A hostile run-audit sink (absent, throwing, rejecting, hanging, late-settling) changes neither
   the refusal nor the write nor the announcement: emission is the FN-9177 bounded seam and the
   mailbox notice is delivered BEFORE the row is emitted, so `noticeDelivered` describes a fact.
*/

import { DASHBOARD_USER_ID } from "../types.js";
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "../types/task/task-core.js";
import { emitBoundedRunAudit, type RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";
import { MessageStore } from "../stores/message-store.js";
import {
  findNonLatinLetters,
  formatNonLatinRejection,
  type NonLatinFinding,
} from "./non-latin-script.js";

/** Who produced the text. Resolved explicitly by the caller, or derived from options.source/author. */
export type StoredTextOrigin = "authored" | "engine-automation" | "external-import";

/** What the policy table says a surface does with a finding. */
export type StoredTextMode = "refuse" | "report" | "census-only";

/** One locked policy-table row. Every `reason` is non-empty by construction and pinned by test. */
export interface StoredTextSurfacePolicy {
  id: string;
  surface: string;
  mode: StoredTextMode;
  reason: string;
}

/*
FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098):
The table below IS the spec's Guard Policy Table — the executor implements it, does not invent it.
`PROMPT.md` at spec generation is deliberately ABSENT: RUFU-307 already owns that seam (save with a
WARNING plus `task:agent-text-charset-warned`) and stacking a second guard there would duplicate a
refusal the planning lane must never hit. A writer added later that names no surface here resolves
through classifyStoredSurface's default: authored text is refused (the safe side for a prose seam),
engine/external-origin text reports.
*/
export const STORED_TEXT_CHARSET_POLICY: readonly StoredTextSurfacePolicy[] = [
  {
    id: "task-comment-text",
    surface: "task-comment-text",
    mode: "refuse",
    reason: "The measured repro: authored comment prose with a mid-word script code-switch changes the instruction the card must satisfy; the operator directive is same behavior as the tracked-file sentinel.",
  },
  {
    id: "task-steering-text",
    surface: "task-steering-text",
    mode: "refuse",
    reason: "Steering is authored prose like any comment; it delegates to the comment seam and must refuse with no second guard.",
  },
  {
    id: "task-comment-update-text",
    surface: "task-comment-update-text",
    mode: "refuse",
    reason: "A rewrite is still new authored text; the edit path must not launder contamination through update.",
  },
  {
    id: "memory-append-new-content",
    surface: "memory-append-new-content",
    mode: "refuse",
    reason: "RUFU-307's incident was memory self-amplification; an append is additive, so refusing that promotion loses nothing and the daily source stays intact.",
  },
  {
    id: "task-title",
    surface: "task-title",
    mode: "report",
    reason: "Agent-authored writes already refuse upstream (RUFU-307); human, import and engine writers must never be wedged, and the stored backlog is remediation-owned.",
  },
  {
    id: "task-description",
    surface: "task-description",
    mode: "report",
    reason: "Same as title: report and announce, never wedge a human, import or engine writer; remediation of stored text is the operator's decision.",
  },
  {
    id: "external-origin-text",
    surface: "external-origin-text",
    mode: "report",
    reason: "Other-language human content from GitHub reviews and external imports is legitimate content, not a model code-switch; announcing keeps it visible without refusing a third party.",
  },
  {
    id: "engine-lifecycle-text",
    surface: "engine-lifecycle-text",
    mode: "report",
    reason: "Engine comment, steering, remote-feedback and guidance writes are lifecycle-critical or host-sourced; refusing turns a cosmetic finding into a wedged card.",
  },
  {
    id: "memory-whole-file-rewrite",
    surface: "memory-whole-file-rewrite",
    mode: "report",
    reason: "A rewrite may carry pre-existing or human content; refusing wedges memory maintenance, the deadlock RUFU-307 avoided on PROMPT.md.",
  },
  {
    id: "review-verdict-notes",
    surface: "review-verdict-notes",
    mode: "census-only",
    reason: "A refused verdict strands a review lane (the FN-1946 class), so the report-only census owns visibility here.",
  },
  {
    id: "task-history-lines",
    surface: "task-history-lines",
    mode: "census-only",
    reason: "History lines are engine-authored and largely interpolated; a refusal would fail the record, not the contamination.",
  },
] as const;

/** Thrown by the REFUSE surfaces. One named type so CLI and dashboard catch exactly this. */
export class StoredTextCharsetError extends Error {
  readonly surface: string;
  readonly field: string;
  readonly findings: NonLatinFinding[];
  readonly rejection: string;

  constructor(surface: string, field: string, findings: NonLatinFinding[]) {
    const rejection = formatNonLatinRejection(field, findings, "Stored text rejected");
    super(rejection);
    this.name = "StoredTextCharsetError";
    this.surface = surface;
    this.field = field;
    this.findings = findings;
    this.rejection = rejection;
  }
}

/** The narrow store capabilities the guard announces through. TaskStore satisfies all of them.
 *  A type intersection, not an interface: RunAuditSinkHost is a union with null/undefined, which an
 *  interface may not extend; NonNullable keeps the object arm's optional members intact. */
export type StoredTextGuardHost = NonNullable<RunAuditSinkHost> & {
  /** History-line seam; absent on minimal test doubles, in which case the History announcement degrades. */
  logEntryOnce?: (
    id: string,
    input: { action: string; outcome?: string; dedupeKey: string; windowMs: number },
  ) => Promise<boolean>;
  /** Async-layer accessor used to build the idempotent mailbox sink; absent degrades the notice. */
  getAsyncLayer?: () => { db: unknown } | null;
  /** Injected mailbox sink (tests); when absent the guard builds a MessageStore from getAsyncLayer(). */
  messageSink?: StoredTextMessageSink | null;
};

/** The mailbox capability the notice needs: one idempotent insert per window key. */
export interface StoredTextMessageSink {
  sendMessageOnce(
    input: {
      fromId?: string;
      fromType?: string;
      toId: string;
      toType: string;
      content: string;
      type: string;
      metadata?: Record<string, unknown>;
    },
    idempotencyKey: string,
  ): Promise<{ inserted: boolean }>;
}

/** Resolution of one write: which policy row applies, with what origin, and what to do. */
export interface StoredTextClassification {
  policy: StoredTextSurfacePolicy;
  origin: StoredTextOrigin;
  mode: StoredTextMode;
}

/** Derive the origin when the caller did not state one: options.source, then the `github:` author prefix. */
export function resolveStoredTextOrigin(input: {
  origin?: StoredTextOrigin;
  source?: string;
  author?: string;
}): StoredTextOrigin {
  if (input.origin) return input.origin;
  if (input.source && input.source.startsWith("github-review")) return "external-import";
  if (input.author && input.author.startsWith("github:")) return "external-import";
  return "authored";
}

/**
 * Resolve the policy row for a write. The origin is resolved FIRST (explicit origin, then
 * options.source / the `github:` author prefix): an engine-automation or external-import writer is
 * governed by its origin's row (engine-lifecycle-text / external-origin-text, both report), because
 * the operator directive refuses AUTHORED prose and these writers are lifecycle-critical or
 * third-party. Authored text consults the surface row; an unknown authored surface defaults to
 * refuse — the safe side for a prose seam — so a writer added later is never silently unguarded.
 */
export function classifyStoredSurface(input: {
  surface: string;
  origin?: StoredTextOrigin;
  source?: string;
  author?: string;
}): StoredTextClassification {
  const origin = resolveStoredTextOrigin(input);
  if (origin === "engine-automation" || origin === "external-import") {
    const surface = origin === "engine-automation" ? "engine-lifecycle-text" : "external-origin-text";
    const policy = STORED_TEXT_CHARSET_POLICY.find((entry) => entry.surface === surface)!;
    return { policy, origin, mode: policy.mode };
  }
  const policy = STORED_TEXT_CHARSET_POLICY.find((entry) => entry.surface === input.surface);
  if (policy) return { policy, origin, mode: policy.mode };
  return {
    policy: {
      id: `unclassified:${input.surface}`,
      surface: input.surface,
      mode: "refuse",
      reason: "Unclassified authored surface default: refuse, the safe side for a prose seam.",
    },
    origin,
    mode: "refuse",
  };
}

/** One mailbox notice per window per (card, surface, field, first offender): the shared 6 h cooldown, never a copied literal. */
function noticeBucket(nowMs: number): number {
  return Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS);
}

interface StoredTextFindingContext {
  taskId: string;
  surface: string;
  field: string;
  findings: NonLatinFinding[];
  origin: StoredTextOrigin;
  mode: StoredTextMode;
}

/**
 * Announce on both operator surfaces an operator reads without SQL: one History line (deduped over
 * (surface, field, first code point) with the shared cooldown window) and one idempotent mailbox
 * notice. Returns whether the mailbox notice was delivered. Best-effort by contract: a degraded
 * announcement never changes the refusal or the write, because the operator-visible refusal sentence
 * itself travels with the error.
 */
async function announceStoredTextFinding(
  host: StoredTextGuardHost,
  ctx: StoredTextFindingContext,
): Promise<boolean> {
  const now = Date.now();
  const first = ctx.findings[0];
  const firstLabel = first?.codePoint ?? "none";

  // History line: the card's own History tab is where an operator already reads.
  if (host.logEntryOnce) {
    try {
      await host.logEntryOnce(ctx.taskId, {
        action: `Stored-text charset finding on ${ctx.surface} (${ctx.field}): ${ctx.findings.length} non-Latin letter(s), first ${firstLabel} (${first?.script ?? "unknown"} script)`,
        outcome: ctx.mode,
        dedupeKey: `stored-text-charset:${ctx.surface}:${ctx.field}:${firstLabel}`,
        windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
      });
    } catch {
      // A degraded History line must not change the refusal or the write.
    }
  }

  // Mailbox notice: idempotent per window, ids/counts/code-points only, never the scanned prose.
  let noticeDelivered = false;
  let sink: StoredTextMessageSink | null | undefined = host.messageSink;
  if (sink === undefined) {
    const asyncLayer = host.getAsyncLayer?.() ?? null;
    sink = asyncLayer ? new MessageStore(null, { asyncLayer: asyncLayer as never }) : null;
  }
  if (sink) {
    try {
      const notice = await sink.sendMessageOnce(
        {
          fromId: "system",
          fromType: "system",
          toId: DASHBOARD_USER_ID,
          toType: "user",
          type: "system",
          content: [
            `Stored-text charset ${ctx.mode === "refuse" ? "refusal" : "finding"} on card ${ctx.taskId}.`,
            `Surface: ${ctx.surface}, field: ${ctx.field}.`,
            `${ctx.findings.length} non-Latin letter(s); first offender ${firstLabel} (${first?.script ?? "unknown"} script) at index ${first?.index ?? 0}.`,
            ctx.mode === "refuse"
              ? "The write was refused; nothing was stored. Rewrite the wording and retry."
              : "The text was stored unchanged; remediation is the operator's decision.",
          ].join("\n"),
          metadata: {
            taskId: ctx.taskId,
            surface: ctx.surface,
            field: ctx.field,
            mode: ctx.mode,
            firstCodePoint: firstLabel,
            disallowedCodePointCount: ctx.findings.length,
          },
        },
        `system:stored-text-charset:${ctx.taskId}:${ctx.surface}:${ctx.field}:${noticeBucket(now)}`,
      );
      noticeDelivered = notice.inserted;
    } catch {
      // A mailbox outage suppresses the notice, never the refusal, the write, or the audit row.
    }
  }
  return noticeDelivered;
}

/** Build the metadata object: ids, counts, fixed enums, code-point labels and script names. Never prose. */
function storedTextAuditMetadata(ctx: StoredTextFindingContext, noticeDelivered: boolean): Record<string, unknown> {
  return {
    taskId: ctx.taskId,
    surface: ctx.surface,
    field: ctx.field,
    mode: ctx.mode,
    authorKind: ctx.origin,
    disallowedCodePointCount: ctx.findings.length,
    disallowedCodePoints: ctx.findings.slice(0, 20).map((f) => f.codePoint),
    scriptNames: [...new Set(ctx.findings.map((f) => f.script))].slice(0, 8),
    noticeDelivered,
  };
}

/**
 * REFUSE surfaces: throw {@link StoredTextCharsetError} when `text` carries a non-Latin letter, AFTER
 * announcing. The caller must call this before its first persisted write so no row, log entry, audit
 * row or comment-delivery emit can land. The bounded audit emission is awaited but cannot alter the
 * throw: an absent, throwing, rejecting, hanging or late-settling sink changes nothing here.
 */
export async function assertStoredTextAllowed(
  host: StoredTextGuardHost,
  input: {
    taskId: string;
    surface: string;
    field: string;
    text: string | null | undefined;
    origin?: StoredTextOrigin;
    source?: string;
    author?: string;
  },
): Promise<void> {
  const findings = findNonLatinLetters(input.text);
  if (findings.length === 0) return;
  const classification = classifyStoredSurface({
    surface: input.surface,
    origin: input.origin,
    source: input.source,
    author: input.author,
  });
  if (classification.mode !== "refuse") return; // a report-only surface never refuses; observe covers it
  const ctx: StoredTextFindingContext = {
    taskId: input.taskId,
    surface: classification.policy.surface,
    field: input.field,
    findings,
    origin: classification.origin,
    mode: "refuse",
  };
  const noticeDelivered = await announceStoredTextFinding(host, ctx);
  await emitBoundedRunAudit(host, {
    mutationType: "task:stored-text-charset-refused",
    domain: "database",
    target: input.taskId,
    agentId: "store",
    runId: `stored-text-charset:${input.taskId}:${noticeBucket(Date.now())}`,
    metadata: storedTextAuditMetadata(ctx, noticeDelivered),
  });
  throw new StoredTextCharsetError(ctx.surface, input.field, findings);
}

/**
 * REPORT surfaces: write exactly what would have been written (the caller does the write; this
 * function never does), emit the `-observed` row and announce. Never throws: a report finding is
 * visibility, not a gate.
 */
export async function observeStoredText(
  host: StoredTextGuardHost,
  input: {
    taskId: string;
    surface: string;
    field: string;
    text: string | null | undefined;
    origin?: StoredTextOrigin;
    source?: string;
    author?: string;
  },
): Promise<NonLatinFinding[]> {
  const findings = findNonLatinLetters(input.text);
  if (findings.length === 0) return [];
  const classification = classifyStoredSurface({
    surface: input.surface,
    origin: input.origin,
    source: input.source,
    author: input.author,
  });
  if (classification.mode !== "report") return findings; // refuse surfaces are handled by the caller's assert; census-only surfaces have no runtime hook
  const ctx: StoredTextFindingContext = {
    taskId: input.taskId,
    surface: classification.policy.surface,
    field: input.field,
    findings,
    origin: classification.origin,
    mode: "report",
  };
  const noticeDelivered = await announceStoredTextFinding(host, ctx);
  await emitBoundedRunAudit(host, {
    mutationType: "task:stored-text-charset-observed",
    domain: "database",
    target: input.taskId,
    agentId: "store",
    runId: `stored-text-charset:${input.taskId}:${noticeBucket(Date.now())}`,
    metadata: storedTextAuditMetadata(ctx, noticeDelivered),
  });
  return findings;
}