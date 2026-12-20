/*
FNXC:ErrorCauseChain 2026-08-26-08:14:
Drizzle reports a failed query as an error whose MESSAGE is the entire SQL statement and whose CAUSE
is the PostgresError that says what actually broke. A handler reading `error.message` alone therefore
shows an operator a wall of column names and nothing else — the exact shape of a real report from the
task chat, which could not be diagnosed from the report at all.

These tests pin both renderings: outer-to-inner for logs, cause-first for anything an operator reads.
*/
import { describe, expect, it } from "vitest";
import { describeErrorChain, summarizeErrorForOperator } from "../process/error-message.js";

/** The real shape: a giant SQL message wrapping the sentence that matters. */
function drizzleQueryError(): Error {
  const cause = new Error('column "memory_focus" does not exist');
  const sqlText = `select ${Array.from({ length: 40 }, (_, index) => `"column_${index}"`).join(", ")} from "project"."chat_sessions" where …`;
  return new Error(`Failed query: ${sqlText} params: active,task-planner:MULT-022`, { cause });
}

describe("error cause chains", () => {
  it("leads with the reason, not the statement, on an operator surface", () => {
    const summary = summarizeErrorForOperator(drizzleQueryError());

    expect(summary.startsWith('column "memory_focus" does not exist')).toBe(true);
    expect(summary).toContain("while running: Failed query:");
    // The frame is context, not the message: it must not drown the reason.
    expect(summary.length).toBeLessThan(320);
  });

  it("leaves an ordinary error untouched", () => {
    const plain = new Error("Task FN-1 not found");
    expect(summarizeErrorForOperator(plain)).toBe("Task FN-1 not found");
    expect(describeErrorChain(plain)).toBe("Task FN-1 not found");
  });

  it("renders logs outer-to-inner, and stops at a bounded depth", () => {
    const chained = new Error("outer", { cause: new Error("middle", { cause: new Error("root") }) });
    expect(describeErrorChain(chained)).toBe("outer ⇐ caused by: middle ⇐ caused by: root");

    let deep = new Error("depth-0");
    for (let index = 1; index <= 8; index += 1) deep = new Error(`depth-${index}`, { cause: deep });
    expect(describeErrorChain(deep).split("⇐ caused by:")).toHaveLength(5);
  });

  it("truncates a giant frame instead of emitting it whole", () => {
    const giant = new Error("x".repeat(5000), { cause: new Error("real reason") });
    const logged = describeErrorChain(giant, { maxMessageLength: 200 });

    expect(logged).toContain("[truncated]");
    expect(logged).toContain("real reason");
    expect(logged.length).toBeLessThan(500);
  });

  /*
  An application message is deliberate prose someone wrote for an operator, and the API boundary
  reports it while the full chain goes to the log. Only the machine-generated query wrapper is
  inverted — the rule is keyed on that known shape, never on guessing which message reads better.
  */
  it("leaves an application-authored frame in front of its cause", () => {
    const wrapped = new Error("task detail load failed", { cause: new Error("store read failed") });
    expect(summarizeErrorForOperator(wrapped)).toBe("task detail load failed");
  });

  it("does not invent a cause when the chain repeats one message", () => {
    const repeated = new Error("same", { cause: new Error("same") });
    expect(summarizeErrorForOperator(repeated)).toBe("same");
  });

  it("survives a non-Error cause", () => {
    const weird = new Error("Failed query: select 1", { cause: "connection terminated unexpectedly" });
    expect(summarizeErrorForOperator(weird)).toContain("connection terminated unexpectedly");
  });
});

describe("bound parameter redaction in the operator summary (RUFU-1271)", () => {
  const CANARY = "RUFU-1271-BOUND-CANARY";
  const CAUSE = "permission denied for table tasks";
  const statement = 'select "id" from "project"."tasks" where id = $1';

  function withCause(message: string, cause: unknown = new Error(CAUSE)): Error {
    return new Error(message, { cause });
  }

  function expectCauseAndStatement(summary: string, cause = CAUSE, context = statement): void {
    expect(summary).not.toContain(CANARY);
    expect(summary.startsWith(cause)).toBe(true);
    expect(summary).toContain("(while running: ");
    expect(summary).toContain(context);
  }

  it("strips a no-cause machine frame instead of returning it whole", () => {
    const summary = summarizeErrorForOperator(new Error(`Failed query: ${statement} params: ${CANARY}`));

    expect(summary).toBe(`Failed query: ${statement}`);
    expect(summary).not.toContain(CANARY);
  });

  it("strips same-line params before a short frame is returned whole", () => {
    const failure = withCause(`Failed query: ${statement} params: ${CANARY}`);
    expect(failure.message.length).toBeLessThan(160);

    expectCauseAndStatement(summarizeErrorForOperator(failure));
  });

  it("strips own-line params before the chain is rendered", () => {
    const failure = withCause(`Failed query: ${statement}\nparams: ${CANARY}`);

    expectCauseAndStatement(summarizeErrorForOperator(failure));
  });

  it("strips a long frame before the tail slice can keep parameter text", () => {
    const longStatement = `select ${Array.from({ length: 40 }, (_, index) => `"column_${index}"`).join(", ")} from "project"."tasks"`;
    const failure = withCause(`Failed query: ${longStatement} params: ${CANARY}`);
    expect(failure.message.length).toBeGreaterThan(160);

    const summary = summarizeErrorForOperator(failure);
    expectCauseAndStatement(summary, CAUSE, 'from "project"."tasks"');
    expect(summary).toContain("[truncated]");
    expect(summary).not.toContain("params:");
  });

  it("leaves a machine frame without a params marker byte-identical", () => {
    const failure = withCause("Failed query: select 1");

    expect(summarizeErrorForOperator(failure)).toBe(`${CAUSE} (while running: Failed query: select 1)`);
  });

  it("keeps a plain-object cause as the headline and the statement as context", () => {
    const failure = withCause(`Failed query: ${statement} params: ${CANARY}`, { code: "57P01" });
    const summary = summarizeErrorForOperator(failure);

    expectCauseAndStatement(summary, '{"code":"57P01"}');
  });

  it("keeps a string cause as the headline and the statement as context", () => {
    const failure = withCause(`Failed query: ${statement} params: ${CANARY}`, "connection terminated unexpectedly");

    expectCauseAndStatement(summarizeErrorForOperator(failure), "connection terminated unexpectedly");
  });

  it("terminates a self-referential cause chain without leaking the canary", () => {
    const failure = new Error(`Failed query: select 1 params: ${CANARY}`);
    failure.cause = failure;

    const summary = summarizeErrorForOperator(failure);
    expect(summary).not.toContain(CANARY);
    expect(summary).toContain("Failed query: select 1");
  });

  it("bounds an over-deep cause chain without leaking the canary", () => {
    let deep: unknown = new Error(CAUSE);
    for (let depth = 0; depth < 6; depth += 1) deep = new Error(`wrapper-${depth}`, { cause: deep });
    const failure = withCause("Failed query: select 1 params: " + CANARY, deep);

    const summary = summarizeErrorForOperator(failure);
    expect(summary).not.toContain(CANARY);
    expect(summary).toContain("while running: Failed query: select 1");
    expect(summary.startsWith("wrapper-2")).toBe(true);
  });

  it("drops a params field and redacts a machine message on a thrown object", () => {
    const thrown = {
      message: `Failed query: ${statement} params: ${CANARY}`,
      query: statement,
      params: [CANARY],
      code: "42501",
    };
    const summary = summarizeErrorForOperator(thrown);
    const rendered = JSON.parse(summary) as { message: string; query: string; code: string };

    expect(summary).not.toContain(CANARY);
    expect(rendered.message).toBe(`Failed query: ${statement}`);
    expect(rendered.query).toBe(statement);
    expect(rendered.code).toBe("42501");
  });

  it("redacts a thrown machine-frame string", () => {
    expect(summarizeErrorForOperator(`Failed query: ${statement} params: ${CANARY}`)).toBe(`Failed query: ${statement}`);
  });

  it("keeps non-machine inputs byte-identical", () => {
    expect(summarizeErrorForOperator("SQLITE_BUSY")).toBe("SQLITE_BUSY");
    expect(summarizeErrorForOperator({ message: "Task 42 not found", code: "not-found" })).toBe(
      '{"message":"Task 42 not found","code":"not-found"}',
    );
  });

  it("renders an already redacted frame and a second pass byte-identically", () => {
    const original = withCause(`Failed query: ${statement} params: ${CANARY}`);
    const alreadyStripped = withCause(`Failed query: ${statement}`);
    const once = summarizeErrorForOperator(original);

    expect(once).toBe(summarizeErrorForOperator(alreadyStripped));
    expect(summarizeErrorForOperator(once)).toBe(once);
  });

  it("keeps describeErrorChain unredacted for the boot diagnostic classifier", () => {
    const logged = describeErrorChain(withCause(`Failed query: ${statement} params: ${CANARY}`));

    expect(logged).toContain(CANARY);
  });
});
