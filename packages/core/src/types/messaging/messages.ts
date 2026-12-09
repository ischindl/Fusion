/**
 * FNXC:CodeOrganization 2026-07-17-12:00:
 * Messaging domain types peeled from types.ts.
 *
 * FNXC:CodeOrganization 2026-07-18-00:35:
 * Main landed task-proposal metadata and ephemeral task-creation policy on the
 * mailbox contract. Keep those symbols in this peel so types.ts only re-exports.
 */

import type { NativeStructureRef } from "../../types.js";
import type { DashboardInboxCategory } from "../../messaging/inbox-categories.js";
import type { RecommendationSnapshotEntry } from "../../tasks/recommendation-validation.js";

export type ParticipantType = "agent" | "user" | "system";

/** Canonical recipient ID for dashboard user mailbox routing. */
export const DASHBOARD_USER_ID = "dashboard";

const DASHBOARD_USER_ALIASES = new Set([DASHBOARD_USER_ID, "user", "user:dashboard", "User: user:dashboard"]);

/** Normalize participant identity for durable mailbox routing. */
export function normalizeMessageParticipant(id: string, type: ParticipantType): { id: string; type: ParticipantType } {
  if (type !== "user") {
    return { id, type };
  }

  if (DASHBOARD_USER_ALIASES.has(id)) {
    return { id: DASHBOARD_USER_ID, type };
  }

  return { id, type };
}

/** Message types/categories */
export type MessageType = "agent-to-agent" | "agent-to-user" | "user-to-agent" | "system";

/** Stable metadata contract for linking a reply to an earlier message. */
export interface MessageReplyReference {
  /** ID of the message this one is replying to. */
  messageId: string;
}

/** Optional metadata attached to mailbox messages. */
export type EphemeralTaskCreationPolicy = "allow" | "upon_validation" | "deny";

/** Resolve the non-default policy without masking legacy persisted settings. */
export function resolveEphemeralTaskCreationPolicy(settings: {
  ephemeralAgentTaskCreationPolicy?: EphemeralTaskCreationPolicy;
  ephemeralAgentsCanCreateTasks?: boolean;
}): EphemeralTaskCreationPolicy {
  if (
    settings.ephemeralAgentTaskCreationPolicy === "allow" ||
    settings.ephemeralAgentTaskCreationPolicy === "upon_validation" ||
    settings.ephemeralAgentTaskCreationPolicy === "deny"
  ) {
    return settings.ephemeralAgentTaskCreationPolicy;
  }
  return settings.ephemeralAgentsCanCreateTasks === false ? "deny" : "allow";
}

export interface ProposedTaskMetadata {
  title: string;
  description: string;
  workflowId?: string;
  dependencies?: string[];
}

/**
 * FNXC:NativeStructureEmbed 2026-07-20-12:00:
 * Mail persists a compact native-structure reference with an optional attach-time label. The
 * shared dashboard preview resolves current content lazily so metadata never stores stale cards.
 */
export type NativeStructureEmbed = NativeStructureRef & { label?: string };

export type MailKind = "message" | "report" | "approval";

export interface MailReportSection {
  heading: string;
  body: string;
}

export interface MailReport {
  title: string;
  sections: MailReportSection[];
}

/*
FNXC:MailboxWakeDisposition 2026-12-08-11:17:
RUFU-785 gave the mailbox wake reconciliation decision a durable home. `decisionInput` is the
authoritative re-validation key: it carries `mailboxWakeDecisionFingerprint(agent)` as evaluated
at decision time, and a stamped row is honoured (and excluded from the reconcile candidate set)
only while that recorded value still equals today's re-derived fingerprint. `mode`/`state` are
human diagnostics behind the two terminal outcomes and must never become a second, coarser
predicate. Only the two recordable verdicts exist here: `scheduled`/`coalesced` and
`recipient-missing` are deliberately never stamped, so a failed heartbeat stays retryable and a
not-yet-existing recipient cannot lose its wake.
*/
export interface MessageWakeDisposition {
  /** The terminal reconciliation decision for (messageId, agentId). */
  outcome: "deferred-on-heartbeat" | "deferred-ineligible-state";
  /** Recipient the decision was made for. */
  agentId: string;
  /** Authoritative re-validation key: mailboxWakeDecisionFingerprint(agent) at decision time. */
  decisionInput: string;
  /** Diagnostic only: messageResponseMode behind a deferred-on-heartbeat decision. */
  mode?: string;
  /** Diagnostic only: agent.state behind a deferred-ineligible-state decision. */
  state?: string;
  /** ISO-8601 timestamp of the decision. */
  at: string;
}

/*
FNXC:MailboxWakeDisposition 2026-12-08-11:40:
RUFU-785: the write input for MessageStore.recordWakeDisposition — the same shape as the
persisted stamp with `at` optional, so the store stamps the decision time itself when the
caller omits it. Returned by the store as the reloaded Message, or null when the row is gone
so a reconcile pass never throws on a race with retention cleanup.
*/
export interface MessageWakeDispositionInput {
  /** The terminal reconciliation decision for (messageId, agentId). */
  outcome: "deferred-on-heartbeat" | "deferred-ineligible-state";
  /** Recipient the decision was made for. */
  agentId: string;
  /** Authoritative re-validation key: mailboxWakeDecisionFingerprint(agent) at decision time. */
  decisionInput: string;
  /** Diagnostic only: messageResponseMode behind a deferred-on-heartbeat decision. */
  mode?: string;
  /** Diagnostic only: agent.state behind a deferred-ineligible-state decision. */
  state?: string;
  /** ISO-8601 timestamp of the decision; defaults to the store's write time. */
  at?: string;
}

export interface MessageMetadata extends Record<string, unknown> {
  /** Optional link to the original message when this message is a reply. */
  replyTo?: MessageReplyReference;
  /**
   * FNXC:MailboxWakeDisposition 2026-12-08-11:17:
   * Terminal wake-reconciliation verdict stamped by the heartbeat reconcile pass. Written only
   * through MessageStore.recordWakeDisposition; never a read-state change and never a wake claim.
   */
  wakeDisposition?: MessageWakeDisposition;
  /**
   * If true, the recipient agent is woken immediately on receipt regardless
   * of their own `messageResponseMode` setting. Sender-initiated override —
   * use sparingly for urgent messages. Ignored when recipient is a user.
   */
  wakeRecipient?: boolean;
  /** Structured operator-approved follow-up task proposal. */
  kind?: string;
  /** Related task for mailbox messages that require an operator response. */
  taskId?: string;
  /** Immutable bounded display fallback for task-recommendation notices; never authorizes task creation. */
  recommendationSnapshot?: RecommendationSnapshotEntry[];
  recommendationCount?: number;
  recommendationIds?: string[];
  categories?: RecommendationSnapshotEntry["category"][];
  /** Persisted Planning Mode session for a planning-clarification message. */
  sessionId?: string;
  /** Planning question that produced a planning-clarification message. */
  questionId?: string;
  /**
   * FNXC:CliChatConversation 2026-07-20-12:00:
   * CLI-to-agent mailbox chat needs a durable thread identity because MessageStore
   * inbox delivery is not a dashboard ChatView session or a multi-agent room.
   */
  conversationId?: string;
  proposedTask?: ProposedTaskMetadata;
  proposalStatus?: "pending" | "creating" | "created" | "dismissed";
  createdTaskId?: string;
  /** Stable proposal key issued at send time and never rotated across reclaims. */
  proposalIdempotencyKey?: string;
  /** Transient owner token for the current creating lease only. */
  claimOwnerToken?: string;
  /** Durable ISO timestamp used to reclaim a creator that died before task persistence. */
  claimStartedAt?: string;
  /**
   * FNXC:NativeStructureEmbed 2026-07-20-12:00:
   * First-class report/approval attachments. Each reference stays small and the label gives an
   * unavailable target a human-readable fallback after lazy preview resolution.
   */
  nativeStructures?: NativeStructureEmbed[];
  /*
  FNXC:StructuralMail 2026-08-09-07:16:
  Absent mailKind preserves every legacy row's quick-message semantics. Reports are a small
  serializable writeup alongside (not instead of) nativeStructures; approvalRequestId is a
  reference only, never an approval snapshot, so live state resolves from ApprovalRequestStore.
  */
  mailKind?: MailKind;
  report?: MailReport;
  approvalRequestId?: string;
  /*
  FNXC:MailboxSubject 2026-09-15-04:40:
  Every mail must carry an author AND a subject. `subject` is the author's explicit subject line;
  it stays OPTIONAL because legacy persisted rows and existing system producers have none, and
  those rows must remain valid and readable — surfaces derive a display subject instead.
  */
  subject?: string;
}

/** Message record stored in the system */
export interface Message {
  /** Unique identifier */
  id: string;
  /** Sender identifier */
  fromId: string;
  /** Sender type */
  fromType: ParticipantType;
  /** Recipient identifier */
  toId: string;
  /** Recipient type */
  toType: ParticipantType;
  /** Message body */
  content: string;
  /** Message category */
  type: MessageType;
  /** Whether the recipient has read this message */
  read: boolean;
  /*
  FNXC:MessageArchive 2026-08-12-22:14:
  Archive is the default non-destructive removal action; delete remains an explicit
  operator choice. Default message reads exclude archived correspondence.
  */
  /** Whether the message is archived */
  archived: boolean;
  /** Optional extra data */
  metadata?: MessageMetadata;
  /** ISO-8601 timestamp of creation */
  createdAt: string;
  /** ISO-8601 timestamp of last update */
  updatedAt: string;
}

/** Input for creating a new message */
export interface MessageCreateInput {
  /** Sender identifier (auto-filled by the transport layer if omitted) */
  fromId?: string;
  /** Sender type (auto-filled by the transport layer if omitted) */
  fromType?: ParticipantType;
  /** Recipient identifier */
  toId: string;
  /** Recipient type */
  toType: ParticipantType;
  /** Message body */
  content: string;
  /** Message category */
  type: MessageType;
  /** Optional extra data */
  metadata?: MessageMetadata;
}

/** Filter options for querying messages */
export interface MessageFilter {
  /** Filter dashboard inbox notices by their canonical destination. */
  category?: DashboardInboxCategory;
  /** Filter by message type */
  type?: MessageType;
  /** Filter by read status */
  read?: boolean;
  /** Filter by archived status; omitted excludes archived messages. */
  archived?: boolean;
  /** Maximum number of messages to return */
  limit?: number;
  /** Number of messages to skip (for positional pagination). */
  offset?: number;
  /**
   * Continue below this newest-first `(createdAt, id)` row. This stable cursor
   * avoids positional-page drift when newer messages arrive during traversal.
   */
  before?: { createdAt: string; id: string };
  /**
   * Return rows newer than this newest-first `(createdAt, id)` watermark.
   * Callers pair this with `before` to inspect a bounded snapshot interval.
   */
  after?: { createdAt: string; id: string };
  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:17:
  RUFU-785: exclude ordinary mail whose recorded wake disposition was decided under exactly
  this input. A row with no disposition, or one recorded under any other input, stays a
  candidate. The key is owned by heartbeat wake reconciliation and is never unconditional:
  a changed recipient decision input must re-admit the very rows it invalidates.
  */
  wakeDeferredInput?: string;
}
