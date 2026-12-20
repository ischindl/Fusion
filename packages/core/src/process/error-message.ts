/**
 * Narrow an unknown caught error into a string message.
 *
 * Designed to replace the `catch (err: any) { ... err.message ... }` pattern:
 * prefer `catch (err) { toast(getErrorMessage(err)) }` — keeps the binding
 * typed as `unknown` (TS default with useUnknownInCatchVariables) while
 * still producing a readable message.
 */
export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/*
FNXC:ErrorCauseChain 2026-08-26-08:14:
DRIZZLE PUTS THE SQL IN `message` AND THE REASON IN `cause`.

A failed query surfaces as `DrizzleQueryError` whose message is
`Failed query: <the entire statement> params: ...`, while the actual `PostgresError` — the one
saying `column "x" does not exist` or `permission denied` — lives in `err.cause`. Any handler that
reports `err.message` alone therefore shows an operator a wall of SQL and NOTHING about what went
wrong. Field reports of exactly that shape were undiagnosable, which is why `startup-factory` grew
its own private chain walker; this is that walker, shared, so every surface stops dropping the half
that matters.
*/
const MAX_CHAIN_DEPTH = 5;

function collectErrorChain(err: unknown): string[] {
  const messages: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current !== undefined && current !== null && depth < MAX_CHAIN_DEPTH; depth += 1) {
    messages.push(getErrorMessage(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages;
}

function truncateMiddle(message: string, max: number): string {
  if (message.length <= max) return message;
  return `${message.slice(0, Math.floor(max / 2))} … [truncated] … ${message.slice(-Math.floor(max / 4))}`;
}

/** Outer-to-inner rendering of an error and its causes, for LOGS. */
export function describeErrorChain(err: unknown, options: { maxMessageLength?: number } = {}): string {
  const max = options.maxMessageLength ?? 1200;
  return collectErrorChain(err).map((message) => truncateMiddle(message, max)).join(" ⇐ caused by: ");
}

/*
FNXC:ErrorCauseChain 2026-08-26-08:14:
Invert the chain ONLY when the outer frame is machine noise rather than a sentence.

An application error message is deliberate: a handler that throws "task detail load failed" chose
those words for the operator, and the API boundary reports it while the full chain goes to the log.
That contract stays.

A Drizzle query wrapper is the opposite — nobody wrote it for a human. Its message is
`Failed query: <the entire statement> params: …` and the sentence that says what to fix
(`column "x" does not exist`, `permission denied`, `connection terminated`) is in `cause`, dropped by
every handler reading `message`. Reported from the task chat as a screenful of column names with no
reason attached, and undiagnosable from the report itself.

So the rule is narrow and keyed on that known wrapper, never on a guess about which message "looks"
more useful.
*/
const MACHINE_GENERATED_FRAME = /^Failed query:/i;

/*
FNXC:StoreQueryFailureAttribution 2026-12-20-09:02 (RUFU-1271):
Bound parameter values are user content, including task descriptions and credentials a task stored.
Three leak shapes reach summarizeErrorForOperator today: a machine frame with no cause returns whole,
a frame shorter than contextLength is returned whole by truncateMiddle, and a longer frame keeps a
40-character tail from the end where the parameter list sits. Truncation cannot carry the redaction
rule, and a strip after truncation may find no params marker left. The redactor therefore runs before
collectErrorChain renders the chain and before truncateMiddle can slice it.

This is the single implementation shared by the engine's reason() consumers, the CLI extension renders,
and the dashboard API boundary. Two mechanical rules travel with it: the redacted view is a real Error
because collectErrorChain follows cause only from instanceof Error, and the predicate stays the existing
/^Failed query:/i so human-authored messages keep their text byte for byte.
*/
const BOUND_PARAMETER_SEGMENT = /\s*params:[\s\S]*$/i;

/** The frame's own text, for the two input classes whose text the helper prints verbatim. */
function frameText(error: unknown): string | undefined {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return undefined;
}

/** Does THIS frame carry the wrapper's machine noise, i.e. may it be rewritten at all? */
function isMachineQueryFrame(error: unknown): boolean {
  const text = frameText(error);
  return text !== undefined && MACHINE_GENERATED_FRAME.test(text);
}

/**
 * Rebuild the error chain with every machine frame's bound parameters removed, before anything renders it.
 * Frames that need no redaction are returned BY REFERENCE so nothing about them changes.
 */
function redactBoundParameters(error: unknown, depth = 0): unknown {
  // Past the helper's own depth bound nothing is rendered, so nothing needs redacting either.
  if (depth >= MAX_CHAIN_DEPTH) return error;

  if (error instanceof Error) {
    const redactedCause = redactBoundParameters(error.cause, depth + 1);
    const message = isMachineQueryFrame(error) ? error.message.replace(BOUND_PARAMETER_SEGMENT, "") : error.message;
    if (message === error.message && redactedCause === error.cause) return error;
    const view = new Error(message);
    view.name = error.name;
    // Only mirror a cause the frame actually carried: `cause: undefined` and no cause are different chains.
    if (error.cause !== undefined) view.cause = redactedCause;
    return view;
  }

  if (typeof error === "string") {
    return isMachineQueryFrame(error) ? error.replace(BOUND_PARAMETER_SEGMENT, "") : error;
  }

  /*
   * A thrown non-Error object is printed by getErrorMessage as its JSON, so a params field or a
   * machine-shaped message on one would reach the tool result verbatim. Redact the FIELDS, not the
   * rendering: the other fields the object carried survive.
   */
  if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const messageIsMachineFrame = typeof record.message === "string" && MACHINE_GENERATED_FRAME.test(record.message);
    if (!("params" in record) && !messageIsMachineFrame) return error;
    const { params: _omittedParams, ...rest } = record;
    const view: Record<string, unknown> = { ...rest };
    if (typeof view.message === "string") view.message = view.message.replace(BOUND_PARAMETER_SEGMENT, "");
    return view;
  }

  return error;
}

export function summarizeErrorForOperator(err: unknown, options: { contextLength?: number } = {}): string {
  const redacted = redactBoundParameters(err);
  const chain = collectErrorChain(redacted).filter((message) => message.trim().length > 0);
  if (chain.length === 0) return getErrorMessage(redacted);

  const frame = chain[0]!;
  if (chain.length === 1 || !MACHINE_GENERATED_FRAME.test(frame)) return frame;

  const headline = chain[chain.length - 1]!;
  const context = truncateMiddle(frame, options.contextLength ?? 160);
  return context === headline ? headline : `${headline} (while running: ${context})`;
}
