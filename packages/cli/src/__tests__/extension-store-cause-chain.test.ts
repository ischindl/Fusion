/*
FNXC:ErrorCauseChain 2026-12-02-21:50 (RUFU-947, review finding R21-N2 + pg-naming contract):
The database-cause regressions that need a real store live in `extension-store-cause-chain.pg.test.ts`,
which carries the PostgreSQL-bearing filename because it opens one through the shared PG harness. This file
is the DATABASE-FREE half of what was a single mixed file, and the split is the remedy the PostgreSQL
naming contract names ("split the database-free tests out so no PostgreSQL hook survives under the plain
name"): the file-level quarantine ratchet is whole-file, so a mixed file whose database half misbehaves
loses the assertions in its database-free half to a 14-day deletion clock. Nothing here opens a connection.

Two things live here because neither needs a database and both must therefore RUN on a host that has none:

1. The raw-render ceiling below, which reads `extension.ts` with `readFileSync` and asserts a code construct.
2. The handler renders driven through `__setCachedStoreForTesting` with a hand-rolled store double - the
   same seam `extension.test.ts` already uses for its non-PostgreSQL cases. This matters more than a
   tidiness argument: on a host without a provisioned PostgreSQL test server the entire CLI extension tool
   lane SKIPS (measured on this card: the PG half reports `26 skipped`, `extension-manager-eval-tools.test.ts`
   reports `9 skipped`, `extension.test.ts` reports `4 passed | 184 skipped`), and docs/testing.md states
   plainly that a skipped `pgDescribe` is not verification evidence. Without cases 1-5 below, this card's
   own central claim - a failing store dependency names its cause - would be asserted only by tests that
   never execute here.

The failure is still injected through the store DEPENDENCY the handler resolves (never by handing a handler
a pre-chewed string), so these are the handler's real catch paths, with the store double standing where a
Drizzle failure would stand.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MissionBlockedClearConflictError, type TaskStore } from "@fusion/core";

/*
The mock ExtensionAPI is built here rather than imported from `./pg-extension-harness`, whose module body
pulls core's PostgreSQL harness. The reason is the contract this file exists to satisfy, not style: a plain
test filename may carry no PostgreSQL hook, and a database-free suite that imports the PG harness would
carry one through the module graph. `pi`'s registration surface used by these cases is a Map plus two
no-ops, and the shapes stay shared by importing the TYPES (type-only, erased at runtime) from the harness.
*/
import type { MockApi, RegisteredTool, ToolResult } from "./pg-extension-harness";
import kbExtension, {
  __setCachedStoreForTesting,
  closeCachedStores,
  TaskStoreBootTransientError,
  wrapExtensionToolExecute,
} from "../extension.js";

/*
FNXC:ErrorCauseChain 2026-11-23-14:24 (RUFU-947):
`summarizeErrorForOperator` in `packages/core/src/process/error-message.ts` exists because Drizzle puts the
SQL in `message` and the actual reason in `cause`, so a handler that reports `message` alone shows a wall of
column names and says nothing about what broke.

The two directions this suite holds at once, identical to the PostgreSQL half:
1. A store failure reaching an agent must NAME ITS CAUSE: the returned text contains the innermost cause
   sentence, `details.error` names it too, and the `Failed query:` fragment - which the helper deliberately
   KEEPS as `(while running: ...)` context - never leads it. `not.toContain("Failed query:")` would be an
   invalid assertion: the helper keeps that fragment by contract.
2. A failure that is actually a SLOW DATABASE BOOT must keep its "retry this same call" answer, and a
   refusal must never be promoted into one, because `BOOT_DEADLINE_CLASS` reads `timed out after Nms` out
   of the message and RUFU-377's real stall cause - `connection timed out after 20242ms (canceling
   statement due to lock timeout)` - is a sentence that lives in a Drizzle failure's CAUSE.
*/

/* ── raw-render ceiling ─────────────────────────────────────────── */

/*
FNXC:ErrorCauseChain 2026-12-02-05:52 (RUFU-947, review finding F1):
This card enumerated 15 raw `error.message` renders on `main` and converted them, and wrote a page in
`docs/diagnostics.md` claiming the helper was applied at every render site in the file. That claim was true
the day it was authored and false a week later: `fn_board_health` landed on `main` (RUFU-578) carrying a raw
store render of its own, so after a rebase the page described code that no longer matched it and a reviewer
correctly refused the finding (F1). Prose about a whole file cannot survive a rebase, so the claim is measured
rather than restated.

The subject is a render spelling (a code construct), not a comment. The assertion is a CEILING on ONE
spelling family - `error instanceof Error ? error.message : String(error)` - so converting a site lowers the
count and passes while adding one fails an ordinary non-Postgres CLI run. It is not a census of every way a
file can drop a cause; `docs/diagnostics.md` names that limit and the seven spellings allowed today are each
a named family there: `buildStoreBootStallResult`'s retry answer, `wrapExtensionToolExecute`'s classification
input, `startStoreBoot`'s cooldown write, `getStore`'s deadline-class classifier, the agent-policy gate's
store-boot denial, `fn_task_update`'s typed `WorkflowSwitchRehomeFailedError` translator, and `fn_task_plan`'s
console line.
*/
const RAW_RENDER_TOKEN = ".message : String(";
/** Measured on this branch with `fn_board_health`'s read-failed render converted. */
const RAW_RENDER_BASELINE = 7;

describe("raw error.message renders in the CLI extension do not grow past the dispositioned baseline (RUFU-947)", () => {
  it("keeps raw error.message renders at or below the measured baseline", () => {
    const source = readFileSync(join(import.meta.dirname!, "..", "extension.ts"), "utf-8");
    const sites = source
      .split("\n")
      .map((line, index) => ({ line: index + 1, hits: line.split(RAW_RENDER_TOKEN).length - 1 }))
      .filter((entry) => entry.hits > 0);
    const total = sites.reduce((sum, entry) => sum + entry.hits, 0);

    expect(
      total,
      "raw error.message renders at lines " + sites.map((entry) => entry.line).join(", ")
        + ` outnumber the dispositioned baseline of ${RAW_RENDER_BASELINE}. A new one renders a store failure as `
        + "Drizzle's SQL shell: route it through `summarizeErrorForOperator`, or name it in "
        + "docs/diagnostics.md if its text is another caller's classification input.",
    ).toBeLessThanOrEqual(RAW_RENDER_BASELINE);
  });
});

/* ── shared fixtures ────────────────────────────────────────────── */

/** The Postgres reason Drizzle discards into `cause` — the sentence the caller has to be given. */
const CAUSE = "permission denied for schema project";

/** Drizzle puts the whole statement, with its bound params, in `message`. */
const STATEMENT = 'select "id", "name", "role", "reports_to" from "project"."agents" '
  + 'where "project"."agents"."project_id" = $1 '
  + 'order by "project"."agents"."created_at" desc params: proj_9326d74a133b421a';

/**
 * The exact shape from the incident: a wrapper message nobody wrote for a human, wrapping the reason
 * somebody did. Declared in both halves of this split on purpose - the two files must stay runnable on
 * their own, and a shared fixture module would have to live somewhere both can import without pulling a
 * database hook into this one.
 */
function drizzleQueryFailure(cause: string = CAUSE): Error {
  return new Error(`Failed query: ${STATEMENT}`, { cause: new Error(cause) });
}

/** The contract, asserted identically at every site: the cause is present and the SQL shell never leads it. */
function expectNamedCause(text: string, cause: string = CAUSE): void {
  expect(text).toContain(cause);
  const shellAt = text.indexOf("Failed query:");
  if (shellAt >= 0) {
    expect(shellAt).toBeGreaterThan(text.indexOf(cause));
  }
}

function toolResultText(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

function details(result: ToolResult): Record<string, unknown> {
  return (result.details ?? {}) as Record<string, unknown>;
}

/* ── the database-free registration seam ────────────────────────── */

/** A distinct project root per case: the extension caches one store per root. */
const ROOTS = {
  unguarded: "/rufu-947-cause-chain-unguarded",
  handlerLocal: "/rufu-947-cause-chain-handler-local",
  noCause: "/rufu-947-cause-chain-no-cause",
  typedBranch: "/rufu-947-cause-chain-typed-branch",
  stallOrder: "/rufu-947-cause-chain-stall-order",
} as const;

function createMockApi(): MockApi {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {
      // no-op for tests
    },
    on() {
      // no-op for tests
    },
  };
}

/** Register the extension, then hand back one registered (and therefore wrapper-wrapped) tool. */
function registeredTool(name: string): RegisteredTool {
  const api = createMockApi();
  kbExtension(api as unknown as Parameters<typeof kbExtension>[0]);
  const tool = api.tools.get(name);
  if (!tool) throw new Error(`extension did not register tool "${name}"`);
  return tool;
}

/**
 * Install a store double for one project root and call the registered tool against that root. `getStore`
 * returns the injected entry verbatim, so the handler runs its own body and reaches exactly the method this
 * case makes fail - the dependency is failing, not the database.
 */
async function callWithStoreDouble(
  rootDir: string,
  storeDouble: Record<string, unknown>,
  toolName: string,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  __setCachedStoreForTesting(rootDir, storeDouble as unknown as TaskStore);
  const tool = registeredTool(toolName);
  return tool.execute("call-" + toolName, params, undefined, undefined, { cwd: rootDir }) as unknown as Promise<ToolResult>;
}

describe("extension tool failures name their underlying database cause without a database in the process (RUFU-947)", () => {
  afterEach(async () => {
    await closeCachedStores();
    vi.restoreAllMocks();
  });

  it("names the cause for a store failure an unguarded handler lets escape", async () => {
    /*
    `fn_mission_list` has no catch of its own, so the rendering under test is the shared
    `wrapExtensionToolExecute` catch that EVERY `fn_*` tool passes through - the widest-reaching site in the
    file, reached here through a registered tool rather than a stand-in call.
    */
    const listMissions = vi.fn(async () => {
      throw drizzleQueryFailure();
    });
    const result = await callWithStoreDouble(
      ROOTS.unguarded,
      { getMissionStore: () => ({ listMissions }) },
      "fn_mission_list",
      {},
    );

    const text = toolResultText(result);
    expect(result.isError).toBe(true);
    expect(listMissions).toHaveBeenCalledTimes(1);
    /* The store attribution keeps the tool prefix first (RUFU-377's KTD-2 shape). */
    expect(text.startsWith("fn_mission_list failed: ")).toBe(true);
    expectNamedCause(text);
    expect(text).toContain("(while running: Failed query:");
    expect(details(result).error).toContain(CAUSE);
    /* The helper truncates the statement instead of emitting it whole. */
    expect(text.length).toBeLessThan(400);
  });

  it("names the cause at a handler-local catch", async () => {
    /*
    `fn_feature_delete` catches its own store call, so this is the OTHER shape: the render the handler
    itself composes, not the wrapper's. Both shapes had to change, and only one of them is caught by a
    wrapper-level test.
    */
    const deleteFeature = vi.fn(async () => {
      throw drizzleQueryFailure();
    });
    const result = await callWithStoreDouble(
      ROOTS.handlerLocal,
      { getMissionStore: () => ({ deleteFeature }) },
      "fn_feature_delete",
      { featureId: "F-947" },
    );

    const text = toolResultText(result);
    expect(result.isError).toBe(true);
    expect(deleteFeature).toHaveBeenCalledWith("F-947", false);
    expectNamedCause(text);
    expect(details(result).error).toContain(CAUSE);
  });

  it("renders a failure that has no cause byte-identically", async () => {
    /*
    This byte-stability is what makes a change of this width safe: the helper inverts ONLY the
    `Failed query:` wrapper, so every deliberate one-frame application sentence - every typed refusal and
    every hand-written tool message in the file - comes back exactly as it was written. An error with no
    cause must therefore gain no `(while running:` clause and lose no word.
    */
    const applicationProse = "FEATURE_TASK_REQUIRED: F-947 is linked to live task FN-947";
    const deleteFeature = vi.fn(async () => {
      throw new Error(applicationProse);
    });
    const result = await callWithStoreDouble(
      ROOTS.noCause,
      { getMissionStore: () => ({ deleteFeature }) },
      "fn_feature_delete",
      { featureId: "F-947" },
    );

    expect(result.isError).toBe(true);
    expect(toolResultText(result)).toBe(applicationProse);
    expect(details(result).error).toBe(applicationProse);
  });

  it("keeps a typed refusal ahead of the cause render in a converted handler", async () => {
    /*
    Every converted handler kept its typed branch and only its FALLBACK render moved. `fn_mission_clear_blocked`
    is the clearest case because its typed branch and its fallback sit in the same `catch`: the conflict class
    still answers its own sentence with its `details.code`, and only an error that is not that class reaches
    the summarizer. A conversion that summarized first would have shown up here as a re-worded refusal.
    */
    const clearMissionBlockedStatus = vi.fn(async () => {
      throw new MissionBlockedClearConflictError("active");
    });
    const result = await callWithStoreDouble(
      ROOTS.typedBranch,
      {
        getMissionStore: () => ({
          getMission: async () => ({ id: "M-947", status: "blocked" }),
          clearMissionBlockedStatus,
        }),
      },
      "fn_mission_clear_blocked",
      { id: "M-947" },
    );

    expect(result.isError).toBe(true);
    expect(toolResultText(result)).toBe("Mission M-947 is not blocked (status: active)");
    expect(details(result).code).toBe("MISSION_NOT_BLOCKED");
    expect(details(result).status).toBe("active");
    expect(toolResultText(result)).not.toContain("while running");
  });

  it("classifies store-boot transience off the raw message, before rendering the cause", async () => {
    /*
    The classification-order proof at the handler-to-wrapper seam, and the reason this file must not simply
    be deleted because a PostgreSQL lane exists: it pins that `isTransientStoreBootFailure` and
    `BOOT_DEADLINE_CLASS` see the RAW message. RUFU-377's real stall cause matches `timed out after Nms` but
    sits in `cause`, so a Drizzle failure whose cause mentions a timeout is a BROKEN boot and must be
    refused, not answered with the retry instruction. Were the summarizer to run first, that cause would lead
    the classified string, the regex would match, and an agent would be told to retry a refusal - the STAS-281
    mislabel this file's boot-transience blocks exist to prevent. The PostgreSQL half pins the same rule one
    level deeper, through the store-boot factory and the policy gate.
    */
    const stallShapedCause = "connection timed out after 20242ms (canceling statement due to lock timeout)";
    const result = await callWithStoreDouble(
      ROOTS.stallOrder,
      {
        getMissionStore: () => ({
          listMissions: async () => {
            throw drizzleQueryFailure(stallShapedCause);
          },
        }),
      },
      "fn_mission_list",
      {},
    );

    const text = toolResultText(result);
    expect(result.isError).toBe(true);
    expect(text).not.toContain("Retry this same call");
    expect(details(result).transient).toBeUndefined();
    /* Refusing the retry answer must not lose the reason either. */
    expectNamedCause(text, stallShapedCause);
  });

  it("still answers a real store-boot stall with the byte-identical retry sentence", async () => {
    /*
    The other half of the same ordering: when the error IS the stall class, the pinned answer must survive
    untouched - same first line, same retry instruction, same `transient` marker. Asserted through the
    exported wrapper directly, because a stalled boot is by definition a boot that never reached a store, so
    no store double is involved and no database is involved either. The first line is asserted exactly as
    `extension-store-boot-transience.test.ts` pins it, so a summarizer inserted one line too early fails
    here instead of silently re-wording the one answer an agent can act on.
    */
    const stallText = "fn extension TaskStore boot timed out after 20ms";
    const stall = new TaskStoreBootTransientError(stallText, 20);
    const wrapped = wrapExtensionToolExecute<[string, Record<string, unknown>], ToolResult>(
      "fn_task_retry",
      () => {
        throw stall;
      },
    );

    const result = (await wrapped("cause-chain-stall", {})) as unknown as ToolResult;
    const text = toolResultText(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/^fn_task_retry failed: fn extension TaskStore boot timed out after 20ms\n/);
    expect(text).toContain("Retry this same call");
    expect(details(result).transient).toBe("taskstore-boot-timeout");
  });
});
