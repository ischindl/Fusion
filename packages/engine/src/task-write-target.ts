/**
 * Shared write-target resolution for coordinator tools.
 *
 * FNXC:CrossCardWriteAuth 2026-09-23-22:56:
 * RUFU-281. Every coordinator **write** tool must either honour an explicit `task_id` target or refuse
 * it with a named reason and zero bytes written; silently ignoring a supplied target is the defect.
 * The measured incident: `fn_task_log` called with `task_id:"RUFU-275"` returned success, left
 * RUFU-275's log at 673 entries, and the entry appeared on the session-bound card.
 *
 * Why the fix lives here rather than in pi's dispatch layer (measured on the installed runtime,
 * `@earendil-works/pi-ai@0.86.1`, `dist/utils/validation.js` → `validateToolArguments`): that function
 * clones the call arguments, runs `Value.Convert(tool.parameters, args)`, and returns the caller's
 * object — undeclared properties survive (probe: a `{message}` schema given `{message,task_id}` reports
 * accepted keys `["message","task_id"]`), and `pi-agent-core` dispatches with those same arguments
 * (`dist/harness/execution/tools.js:29`, `dist/agent-loop.js:454`). So the value is discarded inside
 * each tool's own `execute` closure, and a dispatcher-level patch could not know any tool's disposition
 * anyway. Consequences encoded by this module's two dispositions:
 * - `honours` tools DECLARE `task_id` (the schema is the advertisement of the capability) and validate
 *   the named id before it can reach a path join, mirroring `resolveTaskLogsReadTarget` from RUFU-204.
 * - `refuses` tools keep a target-free schema — declaring a field the tool can never honour would
 *   invite the call it must refuse — but still READ the undeclared `task_id`/`id`, because measurement
 *   shows they really arrive, and answer with `isError: true` before any store call.
 *
 * This module performs no I/O and mutates nothing: it is the one seam where the decision is made, so
 * "zero bytes written" is provable by asserting no store call follows a refusal.
 */
import { assertAgentLogTaskId } from "@fusion/core";

/** Whether a tool may write to a card other than the one its session is bound to. */
export type WriteTargetDisposition = "honours" | "refuses";

/** Stable reason codes so a caller (and its logs) can tell the three refusals apart. */
export type WriteTargetRefusalCode =
  /** `task_id` and `id` were both supplied and disagree — never guess which card was meant. */
  | "conflicting-targets"
  /** The tool has no cross-card write authority for the named card. */
  | "cross-card-target"
  /** The named id cannot name a real card (separator, control byte, absolute path, oversize, dot). */
  | "unsafe-target-id";

export interface WriteTargetRefusal {
  code: WriteTargetRefusalCode;
  toolName: string;
  boundTaskId: string;
  /**
   * The target the caller asked for, as supplied; trimmed when the value resolves to a target.
   *
   * FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
   * "as supplied" is load-bearing for the blank-target refusal, whose whole point is to name the bytes the
   * caller actually sent (a whitespace string) rather than the trimmed empty value it collapses to.
   */
  requestedTaskId: string;
  /** Operator/caller-facing sentence; states the reason and that nothing was written. */
  message: string;
}

export type WriteTargetResolution =
  | { ok: true; taskId: string; /** True when the caller named the card explicitly. */ explicit: boolean }
  | { ok: false; refusal: WriteTargetRefusal };

/**
 * Tool-result shape for a refused target: `isError` so the call fails closed, and a `details` object
 * carrying only ids and a fixed enum — never message prose.
 */
export interface WriteTargetErrorResult {
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: true;
}

/**
 * One target argument, normalised. Neither field set = the caller named no target (key absent, null, or
 * an explicit empty string). `invalidType` means the key WAS supplied but cannot be an id (a number, an
 * object, …) — that is still a supplied target, so it must fail closed. RUFU-281's whole defect class is
 * a supplied target being treated as absent, so guessing here would recreate the bug.
 *
 * `blank` is the sibling arm of `invalidType`, added because RUFU-281's first version documented
 * absent-vs-supplied correctly for the *type* case only and still collapsed a whitespace string into
 * "no target named".
 */
type TargetParam = { value?: string; invalidType?: string; /** Present-but-whitespace raw value; the exact bytes matter to the refusal. */ blank?: string };

/*
FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
RUFU-281's reviewer found the one shape its own docstring half-documenting left open: this function treated
any string whose `.trim()` is empty as "no target supplied", so `task_id:"   "` resolved to the session-bound
card with `explicit:false` and the tool reported success. That is a silent within-card miss — the same
invariant class as the RUFU-275 incident this module exists to close, just one card closer.

The ruling encoded here: ABSENT is `undefined`, `null`, or the documented `""` sentinel (a zero-length value
is what the schemas advertise as "no target"); SUPPLIED-BUT-INVALID is any string of length > 0 that trims
to nothing. Only the first may fall back to the bound card; the second is reported, never honoured, so the
caller learns its target was not used instead of watching the wrong card receive the bytes.
*/
/**
 * The one blank-target predicate: a value the caller really sent, and that cannot name a card because it is
 * only whitespace. The documented `""` sentinel is NOT blank -- it is the schemas' advertised "no target".
 *
 * FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
 * Exported so lanes that do not carry the seam's canonical `task_id` spelling (the artifact lane names its
 * field `taskId` and can legitimately bind no card at all) ask the same question of a supplied value instead
 * of re-deciding blank-vs-absent a second time. Two predicates for one rule is how the two lanes drift.
 */
export function isBlankSuppliedTargetId(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.trim().length === 0;
}

function readTargetParam(params: unknown, key: string): TargetParam {
  if (typeof params !== "object" || params === null) return {};
  const raw = (params as Record<string, unknown>)[key];
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { invalidType: typeof raw };
  if (isBlankSuppliedTargetId(raw)) return { blank: raw };
  const trimmed = raw.trim();
  return trimmed.length > 0 ? { value: trimmed } : {};
}

function refusal(
  code: WriteTargetRefusalCode,
  toolName: string,
  boundTaskId: string,
  requestedTaskId: string,
  message: string,
): WriteTargetRefusal {
  return { code, toolName, boundTaskId, requestedTaskId, message };
}

/**
 * Resolve which card a coordinator write may target.
 *
 * @param boundTaskId the card the session is bound to (the safe default when no target is supplied)
 * @param params the raw tool arguments. Both `task_id` and its `id` alias are read, including on
 *               schemas that do not declare them — see the FNXC block above for why that is required.
 * @param options `toolName` for the refusal text, `disposition` for the cross-card decision.
 */
export function resolveWriteTarget(
  boundTaskId: string,
  params: unknown,
  options: { toolName: string; disposition: WriteTargetDisposition },
): WriteTargetResolution {
  const { toolName, disposition } = options;
  const taskIdParam = readTargetParam(params, "task_id");
  const idParam = readTargetParam(params, "id");

  // A supplied-but-unusable value is never treated as "no target": it is a target the tool cannot honour.
  const invalidType = taskIdParam.invalidType ?? idParam.invalidType;
  if (invalidType) {
    const invalidKey = taskIdParam.invalidType ? "task_id" : "id";
    return {
      ok: false,
      refusal: refusal(
        "unsafe-target-id",
        toolName,
        boundTaskId,
        invalidType,
        `ERROR: ${toolName} refuses its ${invalidKey} argument: a card id must be a string, received ${invalidType}. Nothing was written.`,
      ),
    };
  }

  const taskIdValue = taskIdParam.value;
  const idValue = idParam.value;

  /*
  FNXC:CrossCardWriteAuth 2026-11-23-09:01 (RUFU-663):
  A supplied-but-blank target is a refusal, in BOTH dispositions, and it is checked here — after `invalidType`
  and BEFORE the conflict detection — for two ordered reasons. Behind `invalidType` because a non-string is the
  more specific fact about the same argument (one caller, one unusable value, one answer). Ahead of the conflict
  check because a blank in one spelling must never be laundered into a write by a valid id in the other:
  `{ task_id: "   ", id: OTHER }` refuses rather than honouring OTHER, because the caller's intent is
  demonstrably unresolved and guessing which card it meant is the defect this module was written to remove.
  Both dispositions answer identically — a `honours` tool has no more authority to guess than a `refuses` one.
  */
  const blankSupplied = taskIdParam.blank ?? idParam.blank;
  if (blankSupplied !== undefined) {
    const blankKey = taskIdParam.blank !== undefined ? "task_id" : "id";
    return {
      ok: false,
      refusal: refusal(
        "unsafe-target-id",
        toolName,
        boundTaskId,
        blankSupplied,
        `ERROR: ${toolName} refuses its ${blankKey} target ${JSON.stringify(blankSupplied)}: a supplied card id that is only whitespace cannot name a card, and this tool does not fall back to another card on a target it could not read. Nothing was written. Omit ${blankKey} to write to ${boundTaskId}.`,
      ),
    };
  }

  if (taskIdValue && idValue && taskIdValue !== idValue) {
    return {
      ok: false,
      refusal: refusal(
        "conflicting-targets",
        toolName,
        boundTaskId,
        taskIdValue,
        `ERROR: ${toolName} received conflicting targets — task_id=${JSON.stringify(taskIdValue)} but id=${JSON.stringify(idValue)}. Supply one target id, or omit both to write to ${boundTaskId}. Nothing was written.`,
      ),
    };
  }

  const requested = taskIdValue ?? idValue;
  // No target, or a target that names this very card: the bound card is the answer either way, and the
  // `explicit` flag lets callers record that the choice was the caller's, not an assumption.
  if (!requested || requested === boundTaskId) {
    return { ok: true, taskId: boundTaskId, explicit: requested !== undefined };
  }

  if (disposition === "refuses") {
    return {
      ok: false,
      refusal: refusal(
        "cross-card-target",
        toolName,
        boundTaskId,
        requested,
        `ERROR: ${toolName} cannot write to ${requested}: this session is bound to ${boundTaskId} and ${toolName} has no cross-card write authority — the write would be attributed to a card that did not perform it. Nothing was written to ${requested}; omit task_id to write to ${boundTaskId}.`,
      ),
    };
  }

  try {
    // Same one-segment rule the read side uses (RUFU-204): refuse ids that cannot name a card before
    // the id can reach a `join(tasksDir, id)`, deliberately not the stricter TASK_ID_PATTERN shape.
    assertAgentLogTaskId(requested);
  } catch (error) {
    return {
      ok: false,
      refusal: refusal(
        "unsafe-target-id",
        toolName,
        boundTaskId,
        requested,
        `ERROR: ${toolName} refused target id ${JSON.stringify(requested)}: ${error instanceof Error ? error.message : String(error)}. Nothing was written to ${boundTaskId} either.`,
      ),
    };
  }

  return { ok: true, taskId: requested, explicit: true };
}

/**
 * One-line guard for the `refuses` disposition, used by every tool whose write must stay on its bound card.
 *
 * FNXC:CrossCardWriteAuth 2026-09-23-22:56:
 * RUFU-281: these tools keep a schema with no target field, so the argument arrives undeclared (measured:
 * `validateToolArguments` returns the caller's object, undeclared keys included). Passing the raw params
 * here is what turns the old silent drop into a named refusal; the caller must `return` the result before
 * touching the store, which is what makes the zero-write guarantee hold.
 */
export function guardBoundWriteTarget(
  boundTaskId: string,
  params: unknown,
  toolName: string,
): WriteTargetErrorResult | undefined {
  const resolution = resolveWriteTarget(boundTaskId, params, { toolName, disposition: "refuses" });
  return resolution.ok ? undefined : writeTargetErrorResult(resolution.refusal);
}

/** Render a refusal as a failed tool result. Callers must `return` this before any store mutation. */
export function writeTargetErrorResult(refusalValue: WriteTargetRefusal): WriteTargetErrorResult {
  return {
    content: [{ type: "text", text: refusalValue.message }],
    details: {
      writeTarget: "refused",
      refusalCode: refusalValue.code,
      toolName: refusalValue.toolName,
      boundTaskId: refusalValue.boundTaskId,
      requestedTaskId: refusalValue.requestedTaskId,
    },
    isError: true,
  };
}
