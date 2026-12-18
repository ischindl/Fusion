/*
FNXC:AbandonedWriteOutcome 2026-12-18-09:20 (RUFU-1208):
The census completeness guard. The invariant this file exists to enforce: every registered
extension tool is classified write or read, and no census entry points at a tool that no longer
exists. An UNCLASSIFIED tool silently keeps today's answer — a mutating tool outside the write set
would keep rethrowing store failures into the wrapper's generic branch and keep answering its own
watchdog expiry as a boot stall, which is exactly the defect this card removes. The assertions are
therefore set equalities in BOTH directions: removing one entry from the census (or registering a
new tool without classifying it) fails this file. This is the completeness test the card's closure
item 3 demands, machine-checked against the real registry via the mock ExtensionAPI.
*/
import { describe, it, expect } from "vitest";
import { createMockApi, registerExtension } from "./pg-extension-harness";
import {
  MUTATING_EXTENSION_TOOLS,
  isMutatingExtensionTool,
  BUDGET_CENSUS,
  ABANDONED_OUTCOME_GRACE_MS,
  SETTLED_RESULT_ID_KEYS,
} from "../extension-write-surfaces";
import {
  EXTENSION_STORE_BOOT_TIMEOUT_MS,
  BOOT_FAILURE_COOLDOWN_MS,
  EXTENSION_TOOL_TIMEOUT_MS,
} from "../extension";

/*
The read set, pinned explicitly so "not in the write set" is never the definition of a read: a
read keeps today's timing and wording byte-identically, and the wrapper's watchdog answer for a
read tool stays the shipped boot-stall retry instruction (a read that ran out of time lost
nothing). Registering a new tool forces an explicit decision here or in the census — that is the
guard doing its job, not a failure to update.
*/
const READ_ONLY_EXTENSION_TOOLS = new Set([
  "fn_agent_show",
  "fn_agent_org_chart",
  "fn_agent_read_evaluations",
  "fn_board_health",
  "fn_goal_list",
  "fn_goal_show",
  "fn_insight_list",
  "fn_insight_run_list",
  "fn_insight_run_show",
  "fn_insight_show",
  "fn_list_agents",
  "fn_mission_list",
  "fn_mission_list_goals",
  "fn_mission_show",
  "fn_secret_get",
  "fn_skills_search",
  "fn_task_browse_github_issues",
  "fn_task_browse_gitlab_group_issues",
  "fn_task_browse_gitlab_merge_requests",
  "fn_task_browse_gitlab_project_issues",
  "fn_task_list",
  "fn_task_logs_read",
  "fn_task_queue_standing",
  "fn_task_show",
  "fn_trait_list",
  "fn_web_fetch",
  "fn_workflow_get",
  "fn_workflow_list",
  "fn_workflow_validate",
]);

describe("write-surface census completeness (RUFU-1208)", () => {
  it("classifies every registered tool as write or read with zero unclassified names", () => {
    const api = createMockApi();
    registerExtension(api);
    expect(api.tools.size).toBeGreaterThan(0);

    for (const name of api.tools.keys()) {
      const classified = isMutatingExtensionTool(name) || READ_ONLY_EXTENSION_TOOLS.has(name);
      // Load-bearing: removing a census entry or registering an unclassified tool fails here.
      expect(classified, `unclassified tool: ${name}`).toBe(true);
    }

    // Zero census entries that no longer exist: every write-set name is still registered.
    for (const name of MUTATING_EXTENSION_TOOLS) {
      expect(api.tools.has(name), `census entry no longer registered: ${name}`).toBe(true);
    }

    // The two classifications are disjoint: a name is never both.
    for (const name of MUTATING_EXTENSION_TOOLS) {
      expect(READ_ONLY_EXTENSION_TOOLS.has(name), `name in both classifications: ${name}`).toBe(false);
    }
  });

  it("names every guarding budget with its owner symbol and pins the extension-owned values", () => {
    const ids = BUDGET_CENSUS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(5);
    expect(ids).toEqual(
      expect.arrayContaining([
        "store-open",
        "boot-failure-cooldown",
        "execute-watchdog",
        "planning-lifecycle-lock",
        "duplicate-guard-window",
      ]),
    );

    /*
    The census quotes symbols, never values; the extension-owned values are pinned here by
    importing the constants themselves, so a value change fails this test at its owner instead of
    drifting silently. No budget value changes in RUFU-1208 — these three assertions are the
    completion criterion's "no budget value changed" check.
    */
    expect(EXTENSION_STORE_BOOT_TIMEOUT_MS).toBe(30_000);
    expect(BOOT_FAILURE_COOLDOWN_MS).toBe(5_000);
    expect(EXTENSION_TOOL_TIMEOUT_MS).toBe(60_000);

    // Core-owned budgets are named by symbol; their values live in their owning modules.
    const planning = BUDGET_CENSUS.find((entry) => entry.id === "planning-lifecycle-lock");
    expect(planning?.ownerSymbol).toBe("DEFAULT_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS");
    expect(planning?.ownerModule).toBe("packages/core/src/postgres/advisory-locks.ts");
    const duplicate = BUDGET_CENSUS.find((entry) => entry.id === "duplicate-guard-window");
    expect(duplicate?.ownerSymbol).toBe("FINGERPRINT_WINDOW_DEFAULT_MS");
    expect(duplicate?.ownerModule).toBe("packages/core/src/duplicates/duplicate-guard.ts");

    // The observation window and the id allowlist are code-owned and positive.
    expect(ABANDONED_OUTCOME_GRACE_MS).toBeGreaterThan(0);
    expect(SETTLED_RESULT_ID_KEYS).toContain("newTaskId");
    expect(SETTLED_RESULT_ID_KEYS).toContain("taskId");
  });
});