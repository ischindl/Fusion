import { describe, expect, it } from "vitest";
import { DependencyCycleError, SelfDefeatingDependencyError, PlanningLifecycleLockTransportError, summarizeErrorForOperator } from "@fusion/core";
import {
  DEPENDENCY_REFUSAL_GUIDANCE,
  PLANNING_LIFECYCLE_LOCK_GUIDANCE,
  STEP_LIFECYCLE_GUIDANCE,
  STORE_RETRY_GUIDANCE,
  abandonedWriteOutcomeResult,
  describeStoreQueryFailure,
  dependencyRefusalResult,
  isPlanningLifecycleLockFailure,
  planningLockContentionResult,
  stepLifecycleNoopResult,
  storeErrorResult,
  storeWriteFailure,
} from "../tool-store-errors.js";

/*
FNXC:StoreQueryFailureAttribution 2026-10-16-04:30 (STAS-335):
The board-read failure an agent reported was the entire SELECT and no reason:
`Failed query: select "id","name",… from "project"."agents" where project_id = $1 order by …`.
Drizzle's wrapper keeps the structured facts (`query`, `cause.code`) but its message throws them away
and appends the bound parameters, which are user content. These tests pin both halves of the fix: the
attribution is recovered, and the parameters never reach an agent-visible string.

The fixture below mirrors drizzle-orm 0.45.2 `errors.js` exactly — `constructor(query, params, cause)`,
fields `query`/`params`/`cause`, and the message text that interpolates the parameters. It is a fixture
rather than the class because drizzle-orm is a core dependency and this package must not gain one to
build an error. `describeStoreQueryFailure` reads the fields structurally rather than by `instanceof`,
so the field set is the whole contract, and the last test below pins the fixture's message against the
leak shape it is meant to survive.
*/
class QueryFailureFixture extends Error {
  constructor(readonly query: string, readonly params: unknown[], override cause: unknown) {
    super(`Failed query: ${query}\nparams: ${JSON.stringify(params)}`);
    this.name = "DrizzleQueryError";
  }
}

/** The real wrapper shape, built the way drizzle builds it around a driver error. */
function drizzleFailure(params: unknown[] = ["proj-1", 50]): QueryFailureFixture {
  const cause = Object.assign(new Error('duplicate key value violates unique constraint "agents_pkey"'), {
    code: "23505",
  });
  return new QueryFailureFixture(
    'select "id","name","state" from "project"."agents" where project_id = $1 limit $2',
    params,
    cause,
  );
}

describe("store query failures are attributed without repeating them (STAS-335)", () => {
  it("recovers table, statement and SQLSTATE from a real Drizzle query failure", () => {
    expect(describeStoreQueryFailure(drizzleFailure())).toEqual({
      table: "agents",
      statement: "select",
      sqlState: "23505",
    });
  });

  it("attributes an unqualified statement too, since not every query names a schema", () => {
    const cause = Object.assign(new Error("relation does not exist"), { code: "42P01" });
    const failure = new QueryFailureFixture('select "id" from "tasks" where id = $1', ["FN-1"], cause);

    expect(describeStoreQueryFailure(failure)).toEqual({
      table: "tasks",
      statement: "select",
      sqlState: "42P01",
    });
  });

  it("reports nothing for an error that never reached a query", () => {
    expect(describeStoreQueryFailure(new Error("TaskStore boot timed out after 30000ms"))).toEqual({});
  });

  it("keeps the fixture faithful to the wrapper message that leaks parameters", () => {
    /* If this assertion ever breaks, the fixture above no longer models the real error and every
       credential test in this file stops proving anything. */
    expect(drizzleFailure(["proj-1", "leak-canary"]).message).toBe(
      'Failed query: select "id","name","state" from "project"."agents" where project_id = $1 limit $2\n' +
        'params: ["proj-1","leak-canary"]',
    );
  });

  it("names a write's target table and statement", () => {
    const cause = Object.assign(new Error(" deadlock detected"), { code: "40P01" });
    const failure = new QueryFailureFixture(
      'update "project"."tasks" set "status" = $1 where "id" = $2',
      ["in-progress", "FN-9"],
      cause,
    );

    expect(describeStoreQueryFailure(failure)).toEqual({
      table: "tasks",
      statement: "update",
      sqlState: "40P01",
    });
  });
});

describe("a store failure never carries bound parameter values to an agent (STAS-335)", () => {
  /* The parameters are the user's own content — a task description, a token a task stored. The
     wrapper message interpolates them, so credential safety here is a property of what WE print,
     and it has to hold for both the readable text and the structured details. */
  const SECRET = "sk-owner-token-leak-canary";

  it("keeps parameters out of the result text and details", () => {
    const result = storeErrorResult("Task update", drizzleFailure(["proj-1", SECRET]));
    const text = String(result.content[0]?.text);

    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(result.details)).not.toContain(SECRET);
  });

  it("keeps parameters out of the write path as well", () => {
    const result = storeWriteFailure("Task update", drizzleFailure([SECRET]));

    expect(String(result.content[0]?.text)).not.toContain(SECRET);
    expect(JSON.stringify(result.details)).not.toContain(SECRET);
  });

  it("adds the attribution without widening what the message repeats", () => {
    const result = storeErrorResult("Board read", drizzleFailure());
    const text = String(result.content[0]?.text);

    /* The failure keeps its first line — the statement is diagnostics, not a credential — while the
       structured attribution is what makes it sayable which table and which failure class. The
       parameters on the wrapper's second line are the part that must never appear. */
    expect(text).toContain("table=agents");
    expect(text).toContain("sqlState=23505");
    expect(text.split("\n").length).toBe(1);
  });
});

/*
FNXC:StoreQueryFailureAttribution 2026-11-29-18:18 (RUFU-1189):
The same file that forbids printing bound values had one render path that printed them: `reason()` took
`error.message.split("\n")[0]`, so a Drizzle wrapper lost the driver's reason (which lives in `cause`) and a
frame whose parameters sit on the SAME line as the statement leaked them verbatim. The fixture below is that
second shape — this repo's own CLI/core fixtures build it (`extension-manager-eval-tools.test.ts`,
`startup-factory.test.ts`), so the file models both installed and observed placements rather than one.
It is a separate fixture on purpose: the existing one's faithfulness pin is what keeps the SECOND-LINE shape
honest, and rewriting it into this shape would silently drop that coverage.
*/
const CANARY = "CANARY-RUFU-1189";

/** A `DrizzleQueryError` whose parameters sit on the same line as the statement, around a real driver refusal. */
function sameLineQueryFailure(params: string = CANARY): Error {
  const statement = `select "id","description" from "project"."tasks" where id = $1`;
  const failure = new Error(`Failed query: ${statement} params: ${params}`) as Error & {
    query: string;
    params: unknown[];
  };
  failure.name = "DrizzleQueryError";
  failure.query = statement;
  failure.params = [params];
  failure.cause = Object.assign(new Error("permission denied for table tasks"), { code: "42501" });
  return failure;
}

describe("a store failure names the cause it carries, never its bound values (RUFU-1189)", () => {
  /* The symptom this card exists for: the agent saw the SQL shell and nothing about why. Acceptance is
     both halves at once — the innermost cause is named AND the canary appears nowhere in the result. */
  it("names the driver's reason instead of only the statement, through storeErrorResult", () => {
    const result = storeErrorResult("Task update", sameLineQueryFailure(), "write");
    const text = String(result.content[0]?.text);

    expect(text).toContain("permission denied for table tasks");
    expect(text).toContain("sqlState=42501");
    // The statement survives as context, so a reader can still tell WHICH query failed.
    expect(text).toContain("(while running: ");
    expect(text).toContain('select "id","description" from "project"."tasks" where id = $1');
    expect(text).not.toContain(CANARY);
    expect(JSON.stringify(result.details)).not.toContain(CANARY);
    expect(text.split("\n").length).toBe(1);
  });

  it("names the cause through storeWriteFailure too, and keeps it one line", () => {
    const result = storeWriteFailure("Task update", sameLineQueryFailure());
    const text = String(result.content[0]?.text);

    expect(text).toContain("permission denied for table tasks");
    expect(text).not.toContain(CANARY);
    expect(JSON.stringify(result.details)).not.toContain(CANARY);
    expect(text.split("\n").length).toBe(1);
  });
});

describe("a read failure is distinguishable from a write failure (STAS-335)", () => {
  it("labels a read as a read", () => {
    const result = storeErrorResult("Board read", new Error("connection terminated"));

    expect(result.details).toMatchObject({ code: "STORE_UNAVAILABLE", operation: "read" });
  });

  it("labels a write as a write, so an agent knows the board did not change", () => {
    const result = storeWriteFailure("Task update", new Error("connection terminated"));

    expect(result.details).toMatchObject({ code: "STORE_UNAVAILABLE", operation: "write" });
  });

  it("carries the recovered attribution into details for machine handling", () => {
    const result = storeWriteFailure("Task update", drizzleFailure());

    expect(result.details).toMatchObject({ operation: "write", table: "agents", sqlState: "23505" });
  });
});

/*
FNXC:StoreQueryFailureAttribution 2026-11-29-18:18 (RUFU-1189):
Redaction is a property of the DATA STATES, not of the one reported fixture. Both installed builds
(`drizzle-orm/errors.cjs`, `drizzle-orm/errors.js`) put `params:` on its OWN line, this repo's own fixtures put
it on the SAME line as the statement, and core's `truncateMiddle` returns a frame shorter than `contextLength`
WHOLE and keeps a 40-character tail drawn from the END of a longer one. Each of those is a separate case
below, and every case asserts BOTH halves at once - the innermost cause is named and the canary is nowhere in
text or details - because a strip that only survives truncation passes one shape and leaks the rest.
*/
describe("bound values are stripped before truncation, in every machine-frame data state (RUFU-1189)", () => {
  const PARAM_CANARY = "CANARY-RUFU-1189-BOUND-VALUE";

  /** The shared guarantee, asserted in one place so each case only has to name its own shape. */
  function expectCauseNamedAndValueSuppressed(result: { content: { text?: string }[]; details: unknown }, causeText: string): string {
    const text = String(result.content[0]?.text);

    expect(text).toContain(causeText);
    expect(text).not.toContain(PARAM_CANARY);
    expect(JSON.stringify(result.details)).not.toContain(PARAM_CANARY);
    expect(text.split("\n").length).toBe(1);
    return text;
  }

  it("covers the installed shape: parameters on their own line, cause named, values suppressed", () => {
    const text = expectCauseNamedAndValueSuppressed(
      storeErrorResult("Board read", drizzleFailure(["proj-1", PARAM_CANARY])),
      'duplicate key value violates unique constraint "agents_pkey"',
    );

    expect(text).toContain("sqlState=23505");
    expect(text).toContain("(while running: ");
  });

  it("covers the same-line shape through storeWriteFailure as well", () => {
    const text = expectCauseNamedAndValueSuppressed(
      storeWriteFailure("Task update", sameLineQueryFailure(PARAM_CANARY)),
      "permission denied for table tasks",
    );

    expect(text).toContain("sqlState=42501");
  });

  it("covers a frame short enough that no truncation fires, which is what proves truncation is not a redaction", () => {
    const failure = sameLineQueryFailure(PARAM_CANARY);
    // The whole frame sits inside `contextLength` 160, so the helper would print it intact - parameters and
    // the interior newline included - if the strip were not applied before the call.
    expect(failure.message.length).toBeLessThan(160);

    expectCauseNamedAndValueSuppressed(storeErrorResult("Task update", failure, "write"), "permission denied for table tasks");
  });

  it("covers a frame long enough that the 40-character tail slice would otherwise be parameter text", () => {
    const statement = `select ${Array.from({ length: 40 }, (_, index) => `"col${index}"`).join(", ")} from "project"."tasks"`;
    const failure = Object.assign(new Error(`Failed query: ${statement} params: ${PARAM_CANARY}`), {
      name: "DrizzleQueryError",
      query: statement,
      cause: Object.assign(new Error('duplicate key value violates unique constraint "tasks_pkey"'), { code: "23505" }),
    });
    expect(failure.message.length).toBeGreaterThan(160);

    const text = expectCauseNamedAndValueSuppressed(
      storeErrorResult("Task update", failure, "write"),
      "duplicate key value violates unique constraint",
    );
    // The truncation actually fired, and what its tail slice kept was statement, not bound values.
    expect(text).toContain("[truncated]");
    expect(text).not.toContain("params:");
  });

  it("still strips a machine frame that carries no cause, where the helper prints the frame itself", () => {
    const failure = Object.assign(new Error(`Failed query: select * from "project"."tasks" where id = $1 params: ${PARAM_CANARY}`), {
      name: "DrizzleQueryError",
      query: 'select * from "project"."tasks" where id = $1',
    });

    const text = expectCauseNamedAndValueSuppressed(storeErrorResult("Board read", failure), "Failed query:");
    // Nothing was chained, so there is no context to append and no parameters left to print.
    expect(text).not.toContain("(while running: ");
  });

  it("survives a cause chain deeper than the walker's bound and a self-referential cause, without throwing",
    () => {
      // A renderer that throws turns a store outage into an escaped exception, so both bounds are pinned.
      let deep: unknown = Object.assign(new Error(`Failed query: select 1 params: ${PARAM_CANARY}`), {
        name: "DrizzleQueryError",
        cause: Object.assign(new Error("connection terminated"), { code: "08006" }),
      });
      for (let depth = 0; depth < 6; depth += 1) deep = new Error(`wrapper-${depth}`, { cause: deep });
      const deepText = String(storeErrorResult("Task update", deep, "write").content[0]?.text);
      expect(deepText.split("\n").length).toBe(1);
      expect(deepText).not.toContain(PARAM_CANARY);

      const selfReferential = new Error(`Failed query: select 1 params: ${PARAM_CANARY}`);
      selfReferential.name = "DrizzleQueryError";
      selfReferential.cause = selfReferential;
      const selfText = String(storeWriteFailure("Task update", selfReferential).content[0]?.text);
      expect(selfText.split("\n").length).toBe(1);
      expect(selfText).not.toContain(PARAM_CANARY);
    });

  it("keeps the statement findable when the cause is a plain object carrying only a code", () => {
    // `getErrorMessage` renders such a frame as JSON, so the headline becomes an object literal. The
    // statement context is what stops that from losing the other half of the fact an operator needs.
    const failure = Object.assign(new Error('Failed query: update "project"."tasks" set dependencies = $1 where id = $2'), {
      cause: { code: "57P01" },
      query: 'update "project"."tasks" set dependencies = $1 where id = $2',
    });

    const text = String(storeWriteFailure("dependencies", failure).content[0]?.text);
    expect(text).toContain('{"code":"57P01"}');
    expect(text).toContain('update "project"."tasks" set dependencies = $1 where id = $2');
  });

  it("pins the context marker against the shared helper directly, so a rename upstream fails loudly here",
    () => {
      // If core ever renames its `(while running: ` marker, the first-line branch would silently revive the
      // truncation this card removed and every composed sentence above would quietly lose its statement.
      expect(summarizeErrorForOperator(drizzleFailure())).toContain("(while running: ");
      expect(summarizeErrorForOperator(drizzleFailure())).toContain('duplicate key value violates unique constraint "agents_pkey"');
    });
});

/*
FNXC:StoreQueryFailureAttribution 2026-11-29-18:18 (RUFU-1189):
The inputs that were never the problem keep the text they rendered before. These pins are what proves the
change is confined to machine-generated frames, and they include the multi-line plain error whose FIRST line
ends `does not exist` - the case that silently flips class from refusal to outage if the two normalization
branches are ever collapsed into one.
*/
describe("non-machine inputs keep the text they rendered before (RUFU-1189)", () => {
  it("composes a plain single-line store failure byte for byte as it did before the change", () => {
    expect(storeErrorResult("probe", new Error("probe")).content[0]?.text).toBe(
      "ERROR: probe did not reach the task store: probe The board recorded nothing. Retry the call; "
        + "if it fails again, report the failure instead of assuming the change landed.",
    );
  });

  it("composes a string input byte for byte, the shape storeWriteFailure takes from a message string",
    () => {
      expect(storeWriteFailure("message delivery", "SQLITE_BUSY").content[0]?.text).toBe(
        "ERROR: message delivery did not reach the task store: SQLITE_BUSY The board recorded nothing. "
          + "Retry the call; if it fails again, report the failure instead of assuming the change landed.",
      );
    });

  it("keeps a multi-line error whose first line ends `does not exist` a refusal, not an outage", () => {
    const result = storeWriteFailure("probe", new Error("relation tasks does not exist\n    at load (/srv/app.js:1:1)\n    at main (/srv/app.js:9:9)"));

    expect(result.content[0]?.text).toBe("ERROR: probe refused by the task store: relation tasks does not exist");
    expect(result.details).toEqual({ code: "STORE_REFUSAL" });
    expect(String(result.content[0]?.text)).not.toContain(STORE_RETRY_GUIDANCE);
  });

  it("pins the accepted JSON rendering of a thrown plain object and that its class did not change", () => {
    // `String(obj)` used to print `[object Object]`; the shared helper prints the object's JSON, which names
    // more of what the store carried. Byte-identity is NOT claimed for this input class, so this pin is what
    // stops it drifting silently. The class is unchanged: an unclassifiable throw stays an outage.
    const result = storeWriteFailure("Task update", { message: "Task 42 not found" });

    expect(String(result.content[0]?.text)).toContain('{"message":"Task 42 not found"}');
    expect(result.details).toEqual({ code: "STORE_UNAVAILABLE", operation: "write" });
  });

  it("drops a `params` field from a thrown non-Error object, whose JSON the helper would otherwise print",
    () => {
      const shaped = { message: "Failed query: select 1 params: PLAIN-OBJECT-CANARY", query: "select 1", params: ["PLAIN-OBJECT-CANARY"] };

      const text = String(storeErrorResult("Task update", shaped).content[0]?.text);
      expect(text).not.toContain("PLAIN-OBJECT-CANARY");
      expect(text).toContain("Failed query: select 1");
    });
});

/*
FNXC:StoreQueryFailureAttribution 2026-11-29-18:18 (RUFU-1189):
"Every typed refusal keeps its exact wording" is a claim about characters, so it is asserted with `toBe` on
the whole composed sentence and never with `toContain` on a fragment. Each expected dependency sentence is
read from the error's OWN `message` rather than retyped here: the store's cycle sentence joins its path with
a non-ASCII separator, and a hand-copied copy of it would be a second source of truth that drifts.
*/
describe("typed refusals keep their exact wording (RUFU-1189)", () => {
  const refusalSentence = (what: string, detail: string, guidance?: string) =>
    `ERROR: ${what} refused by the task store: ${detail}${guidance ? ` ${guidance}` : ""}`;

  it("renders the dependency-cycle refusal exactly as the store's sentence plus the rule's guidance", () => {
    const cycle = new DependencyCycleError("RUFU-552-B", ["RUFU-552-B", "RUFU-552-A", "RUFU-552-B"]);

    expect(dependencyRefusalResult("dependencies", cycle)?.content[0]?.text).toBe(
      refusalSentence("dependencies", cycle.message, DEPENDENCY_REFUSAL_GUIDANCE),
    );
  });

  it("renders the self-spawned refusal exactly, from an error shaped like the gate's own", () => {
    const selfSpawned = Object.assign(new Error("Task RUFU-552-A cannot depend on self-spawned task RUFU-552-CHILD"), {
      code: "SELF_SPAWNED_DEPENDENCY",
      taskId: "RUFU-552-A",
      dependencyId: "RUFU-552-CHILD",
    });

    expect(dependencyRefusalResult("dependencies", selfSpawned)?.content[0]?.text).toBe(
      refusalSentence("dependencies", selfSpawned.message, DEPENDENCY_REFUSAL_GUIDANCE),
    );
  });

  it("renders the self-defeating refusal exactly", () => {
    const selfDefeating = new SelfDefeatingDependencyError("Finalize RUFU-552-B", "finalize", "RUFU-552-B");

    expect(dependencyRefusalResult("dependencies", selfDefeating)?.content[0]?.text).toBe(
      refusalSentence("dependencies", selfDefeating.message, DEPENDENCY_REFUSAL_GUIDANCE),
    );
  });

  it("renders a domain-phrase refusal in the STORE_REFUSAL shape with no guidance, word for word", () => {
    const result = storeWriteFailure("dependency target RUFU-552-X", new Error("Task RUFU-552-X not found"));

    expect(result.content[0]?.text).toBe("ERROR: dependency target RUFU-552-X refused by the task store: Task RUFU-552-X not found");
    expect(result.details).toEqual({ code: "STORE_REFUSAL" });
  });

  it("renders the step-lifecycle no-op exactly, since it composes no failure text at all", () => {
    const result = stepLifecycleNoopResult({ stepIndex: 3, stepName: "Implement", requested: "done", persisted: "pending" });

    expect(result.content[0]?.text).toBe(
      "Step 3 (Implement) remains pending \u2014 done request ignored to preserve step lifecycle invariants. "
        + STEP_LIFECYCLE_GUIDANCE,
    );
    expect(result.details).toEqual({
      stepIndex: 3,
      requestedStatus: "done",
      persistedStatus: "pending",
      code: "STEP_LIFECYCLE_NOOP",
    });
  });
});

/*
FNXC:AbandonedWriteOutcome 2026-12-18-11:25 (RUFU-1208):
Composer coverage for the three abandoned-write outcomes and the planning-lifecycle lock class.
The negative that matters most: the lock classifier matches TYPED IDENTITY, never the rendered
sentence — a prose-only error carrying the same words must NOT classify, because prose-matching is
the defect this card removes (the wrapper's own timeout sentence once matched the boot-stall
fingerprint and told the caller to retry a mutation that had landed).
*/
describe("abandoned-write outcome composers (RUFU-1208)", () => {
  const baseOpts = {
    toolName: "fn_task_refine",
    budgetMs: 25,
    slowLayer: "booting" as const,
    timeoutMessage: "fn_task_refine timed out after 25ms",
  };

  it("landed names the allowlisted id and forbids resending", () => {
    const result = abandonedWriteOutcomeResult({ ...baseOpts, outcome: "landed", landedId: "STAS-515" });
    expect(result.details).toMatchObject({
      error: "fn_task_refine timed out after 25ms",
      abandonedWriteOutcome: "landed",
      landedId: "STAS-515",
    });
    expect(result.content[0]?.text).toContain("STAS-515");
    expect(result.content[0]?.text).toContain("Do NOT resend");
    expect(result.isError).toBe(true);
  });

  it("landed without an observable id still forbids resending and never invents one", () => {
    const result = abandonedWriteOutcomeResult({ ...baseOpts, outcome: "landed" });
    expect(result.details.landedId).toBeUndefined();
    expect(result.content[0]?.text).toContain("Do NOT resend");
    expect(result.content[0]?.text).not.toMatch(/created: [A-Z]+-\d+/i);
  });

  it("not-landed forwards the real rejection and permits a retry", () => {
    const result = abandonedWriteOutcomeResult({
      ...baseOpts,
      outcome: "not-landed",
      rejection: new Error("connection reset before any write"),
    });
    expect(result.details.abandonedWriteOutcome).toBe("not-landed");
    expect(String(result.details.rejection)).toContain("connection reset before any write");
    expect(result.content[0]?.text).toContain("may be retried");
  });

  it("unknown-in-flight never promises a safe retry and names the budget", () => {
    const result = abandonedWriteOutcomeResult({ ...baseOpts, outcome: "unknown-in-flight" });
    expect(result.details.abandonedWriteOutcome).toBe("unknown-in-flight");
    expect(result.details.budgetMs).toBe(25);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("had not returned");
    expect(text).toContain("Check the board first");
    expect(text).not.toContain("Retry this same call");
  });
});

describe("planning-lifecycle lock classification (RUFU-1208)", () => {
  it("matches the typed error and its name, never the rendered sentence alone", () => {
    const typed = new PlanningLifecycleLockTransportError(
      "Planning lifecycle lock acquisition timed out after 5000ms",
      { phase: "acquisition", reason: "contention", budgetMs: 5000 },
    );
    expect(isPlanningLifecycleLockFailure(typed)).toBe(true);

    const crossRealm = new Error("Planning lifecycle lock acquisition timed out after 5000ms");
    crossRealm.name = "PlanningLifecycleLockTransportError";
    expect(isPlanningLifecycleLockFailure(crossRealm)).toBe(true);

    /* The negative: the same words WITHOUT the identity are prose, not a classification. */
    const proseOnly = new Error("Planning lifecycle lock acquisition timed out after 5000ms");
    expect(isPlanningLifecycleLockFailure(proseOnly)).toBe(false);
    expect(isPlanningLifecycleLockFailure(new Error("fn_task_refine timed out after 60000ms"))).toBe(false);
    expect(isPlanningLifecycleLockFailure(undefined)).toBe(false);
  });

  it("composes the lock contention result with its own code and guidance, never a boot stall", () => {
    const typed = new PlanningLifecycleLockTransportError(
      "Planning lifecycle lock acquisition timed out after 5000ms",
      { phase: "acquisition", reason: "contention", budgetMs: 5000 },
    );
    const result = planningLockContentionResult("fn_task_update", typed);
    expect(result.details.code).toBe("PLANNING_LIFECYCLE_LOCK_REFUSED");
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text).toContain("planning-lifecycle lock");
    expect(text).toContain(PLANNING_LIFECYCLE_LOCK_GUIDANCE);
    expect(text).not.toContain("Retry this same call");
  });
});
