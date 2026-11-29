/**
 * FNXC:ReviewInputTypeSafety 2026-10-22-13:02 (RUFU-771):
 * Several dispatch paths call `.trim()` on elements of an array that was read out of persisted JSON
 * (workflow-step metadata, task repository scope). TypeScript types those arrays as `string[]`, but the
 * values arrive from a database row or a task JSON mirror, so one `null`/`undefined` element makes the
 * lane die with `Cannot read properties of undefined (reading 'trim')` — a TypeError with no named cause,
 * thrown BEFORE any reviewer exists and before a review-input fingerprint is computed. That ordering is
 * what makes the crash invisible afterwards: the persisted step row carries no `reviewInputFingerprint`
 * at all, which is exactly the discriminator reported from rtm3 (10 of 10 crashed rows lacked it, 0 of
 * 117 completed rows did).
 *
 * The sibling custom-node path already guarded this shape by filtering `typeof name === "string"` before
 * trimming (`run-graph-custom-node.ts:949`); this module gives the built-in review path the same input
 * discipline, and it returns a REJECTED COUNT rather than silently dropping entries. Silent dropping is
 * not acceptable here: a read-only MCP allowlist or a declared repository scope that quietly shrinks is a
 * fail-closed change nobody can observe, and the reported fix constraint is explicit — a fix that only
 * makes the throw disappear would mint approvals over empty review input at scale, so undefined input
 * must be refused and named.
 */
export type TrimmedStringListParse = {
  /** Non-empty trimmed strings, in input order. */
  items: string[];
  /** Elements that were present but not a string. Non-zero means the persisted JSON is malformed. */
  rejectedCount: number;
};

/** Parse an unknown value as a list of trimmed strings, counting elements that are not strings. */
export function parseTrimmedStringList(value: unknown): TrimmedStringListParse {
  if (!Array.isArray(value)) return { items: [], rejectedCount: 0 };
  const items: string[] = [];
  let rejectedCount = 0;
  for (const element of value) {
    if (typeof element !== "string") {
      rejectedCount += 1;
      continue;
    }
    const trimmed = element.trim();
    if (trimmed) items.push(trimmed);
  }
  return { items, rejectedCount };
}

/*
FNXC:WorkflowMetadataInvalid 2026-11-29-04:41 (RUFU-771):
A refusal has to survive two hand-offs before an operator sees it: the step outcome becomes the graph
node value (`run-graph-custom-node.ts` publishes `failureValue` ahead of the verdict), and the graph
routing lanes then decide whether to replan, retry, or hold. Prose cannot travel that far — a lane that
matches on a sentence drifts the moment the sentence is reworded. So the malformed-metadata class gets
the same typed-value treatment `required-workflow-artifacts.ts` gives a missing artifact: a prefix, a
builder, a tolerant parser, and an is-helper, and the payload carries the refused COUNT as well as the
field so the operator learns how many entries are unusable, not merely that something is wrong.

The payload stays readable rather than JSON-encoded because the value is the operator-visible identity
the changeset and docs name (`workflow-metadata-invalid:<field>`): a JSON payload would hide the field
name inside braces in the Workflow tab step row. `:<count>` is appended, so the documented prefix+field
identity remains a prefix of every produced value.
*/
export const WORKFLOW_METADATA_INVALID_PREFIX = "workflow-metadata-invalid:";

/** The persisted workflow-step metadata field that carries the read-only reviewer's MCP allowlist. */
export const READONLY_MCP_SERVERS_FIELD = "readonlyMcpServers";

/** A parsed malformed-metadata failure value: which saved field, and how many entries it lost. */
export type WorkflowMetadataInvalidSignal = { field: string; rejectedCount: number | null };

/**
 * Build the routing value for a persisted list that carried non-string elements.
 *
 * Deliberately total: this runs on the refusal path of a review dispatch, and a throw here would be the
 * exact defect this module exists to close (an unreadable crash replacing a named refusal). A missing
 * field name or a non-positive count is therefore normalised rather than rejected, and the smallest
 * honest count is 1 — refusing while claiming nothing was lost would be a false statement.
 */
export function workflowMetadataInvalidValue(field: string, rejectedCount: number): string {
  const normalizedField = typeof field === "string" ? field.trim() : "";
  const count = Number.isFinite(rejectedCount) ? Math.floor(rejectedCount) : 0;
  return `${WORKFLOW_METADATA_INVALID_PREFIX}${normalizedField || "unknown"}:${Math.max(1, count)}`;
}

/** Parse the routing value. Tolerant of the count-less payload the first changeset promised. */
export function parseWorkflowMetadataInvalidValue(value: string | undefined): WorkflowMetadataInvalidSignal | null {
  if (!value?.startsWith(WORKFLOW_METADATA_INVALID_PREFIX)) return null;
  const payload = value.slice(WORKFLOW_METADATA_INVALID_PREFIX.length).trim();
  if (!payload) return null;
  const separator = payload.lastIndexOf(":");
  if (separator > 0) {
    const field = payload.slice(0, separator).trim();
    const count = Number(payload.slice(separator + 1).trim());
    if (field && Number.isInteger(count) && count > 0) return { field, rejectedCount: count };
  }
  return { field: payload, rejectedCount: null };
}

/** True when a graph value belongs to the malformed-persisted-metadata class (any field, any count). */
export function isWorkflowMetadataInvalidValue(value: string | undefined): boolean {
  return parseWorkflowMetadataInvalidValue(value) !== null;
}

export type ReadonlyMcpAllowlistDecision = {
  /** The allowlist to hand the reviewer, empty when the step is being refused. */
  allowlist: string[];
  /** Number of non-string elements that made the persisted metadata malformed. */
  rejectedCount: number;
  /** Set when the metadata is malformed: the step must refuse rather than run on a shrunk allowlist. */
  diagnostic?: string;
  /*
  FNXC:WorkflowMetadataInvalid 2026-11-29-04:41 (RUFU-771):
  The refused field is returned STRUCTURED, not only inside `diagnostic`, because the caller has to build
  a typed routing value. A caller that re-parsed prose to recover the field name would be reading its own
  formatted sentence back, which is how a refusal sentence becomes an undocumented interface.
  */
  /** Which persisted field was malformed, so the caller can build the routing value without re-parsing prose. */
  field?: string;
};

/**
 * Decide the read-only MCP allowlist for one review step. A malformed entry refuses the step: the
 * alternative is running a read-only reviewer with an allowlist that silently lost servers, which
 * changes what the reviewer could reach without any record that it happened.
 */
export function evaluateReadonlyMcpAllowlist(
  metadataValue: unknown,
  enabled: boolean,
): ReadonlyMcpAllowlistDecision {
  if (!enabled) return { allowlist: [], rejectedCount: 0 };
  const parsed = parseTrimmedStringList(metadataValue);
  if (parsed.rejectedCount === 0) return { allowlist: parsed.items, rejectedCount: 0 };
  return {
    allowlist: [],
    rejectedCount: parsed.rejectedCount,
    field: READONLY_MCP_SERVERS_FIELD,
    diagnostic:
      `workflow-step metadata field ${READONLY_MCP_SERVERS_FIELD} carries ${parsed.rejectedCount} `
      + "element(s) that are not strings; the read-only reviewer cannot run on an allowlist "
      + "that lost entries, so the step is refused until the metadata is repaired",
  };
}
