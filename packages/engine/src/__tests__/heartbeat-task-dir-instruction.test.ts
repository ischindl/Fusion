/**
 * RUFU-705 ratchet: no heartbeat instruction surface may mandate a read of the gitignored
 * task-state directory for the pulse's own bound card or for board state.
 *
 * FNXC:HeartbeatInstructionBudget 2026-11-23-01:27 (RUFU-705):
 * WHY THIS FILE EXISTS. A heartbeat pulse with no new inbox message spent several tool calls on
 * mandatory reads/greps over the project's gitignored task-state folder before its first decision, the
 * prompt floor grew ~14.6k -> 66,056 tokens across repeated pulses, and the run died on model-fallback
 * exhaustion. The reads were empty by construction: the folder is gitignored so an isolated worktree has
 * no such directory at all, the board is PostgreSQL with `TaskStore` as the authority, and the on-disk
 * mirror omits keys for default-valued fields, so a "field is null" predicate over mirrors measures KEY
 * ABSENCE, not task state. The mandate was NOT code-owned (measurement found it in agent instruction text
 * and append-only durable agent memory), so the code-owned half of the fix is this ratchet: the platform
 * must not re-learn the habit into its own prompt text.
 *
 * WHY THE ASSERTIONS ARE WRITTEN LITERALLY HERE AND NOT AS A SNAPSHOT. The pre-existing
 * `agent-heartbeat-procedures.test.ts` is six bare `toMatchSnapshot()` calls. `.gitignore:32` carries
 * `*.snap` with no negation anywhere, so a `.snap` is ignored as an untracked path; a bare
 * `toMatchSnapshot()` with no committed baseline therefore WRITES its own baseline and passes, which means
 * a guard expressed that way cannot survive a fresh checkout. (Measured on 2026-11-23: this repository's
 * one `.snap` under `packages/engine/src/__tests__/__snapshots__/` is in fact tracked at HEAD anyway,
 * because gitignore never untracks a file once it exists; and `filterStagedGitignoredPaths` in
 * `packages/engine/src/merger.ts` runs `git check-ignore --no-index`, reports that same path, and unstages
 * a modification to it on the squash finalize path. Both facts say the same thing: a snapshot is not a
 * durable carrier for an invariant here.) A guard that cannot fail on a clean checkout is not a guard, so
 * everything this file protects is asserted below with literals and no generated baseline of any kind.
 *
 * Assertions are over BEHAVIOUR AND CODE STRUCTURE only. This file never asserts that a comment exists:
 * `scripts/check-no-comment-assertions-in-tests.mjs` runs in `test:gate:static`, and the FNXC block above
 * is documentation, not the subject of any test below.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HEARTBEAT_BOARD_STATE_RULE,
  HEARTBEAT_CRITICAL_RULES,
  HEARTBEAT_NO_TASK_PROCEDURE,
  HEARTBEAT_NO_TASK_PROCEDURE_LITE,
  HEARTBEAT_NO_TASK_PROCEDURE_OFF,
  HEARTBEAT_NO_TASK_PROCEDURE_STRICT,
  HEARTBEAT_NO_TASK_SYSTEM_PROMPT,
  HEARTBEAT_PROCEDURE,
  HEARTBEAT_PROCEDURE_LITE,
  HEARTBEAT_PROCEDURE_OFF,
  HEARTBEAT_PROCEDURE_STRICT,
  HEARTBEAT_SYSTEM_PROMPT,
  HEARTBEAT_SYSTEM_PROMPT_NO_TASK,
  renderHeartbeatNoTaskProcedure,
  renderHeartbeatNoTaskSystemPrompt,
} from "../agents/agent-heartbeat-prompts.js";
import * as legacySurface from "../agent-heartbeat.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/**
 * The forbidden scan idioms, expressed as the path they operate on. Naming the folder in prose (as
 * `HEARTBEAT_BOARD_STATE_RULE` does) is legal; reproducing the path or the mirror filename is not,
 * because a rule that quotes the thing it forbids re-teaches it on every pulse.
 */
const FORBIDDEN_NEEDLES = [
  ".fusion/tasks",
  "task.json",
  "tasks/*/task",
] as const;

/**
 * Every instruction surface a heartbeat pulse assembles. A variant that exists only at call time (the
 * patrol-off renders) is exactly where a re-learned mandate would hide, so it is enumerated beside the
 * constants it is rendered from.
 */
const PATROL_OFF = { plannerHeartbeatPatrolEnabled: false } as const;

const SURFACES: ReadonlyArray<{ name: string; text: string; lane: "task-scoped" | "no-task" }> = [
  { name: "HEARTBEAT_SYSTEM_PROMPT", text: HEARTBEAT_SYSTEM_PROMPT, lane: "task-scoped" },
  { name: "HEARTBEAT_CRITICAL_RULES", text: HEARTBEAT_CRITICAL_RULES, lane: "task-scoped" },
  { name: "HEARTBEAT_PROCEDURE_STRICT", text: HEARTBEAT_PROCEDURE_STRICT, lane: "task-scoped" },
  { name: "HEARTBEAT_PROCEDURE_LITE", text: HEARTBEAT_PROCEDURE_LITE, lane: "task-scoped" },
  { name: "HEARTBEAT_PROCEDURE_OFF", text: HEARTBEAT_PROCEDURE_OFF, lane: "task-scoped" },
  { name: "HEARTBEAT_PROCEDURE (alias)", text: HEARTBEAT_PROCEDURE, lane: "task-scoped" },
  { name: "HEARTBEAT_NO_TASK_SYSTEM_PROMPT", text: HEARTBEAT_NO_TASK_SYSTEM_PROMPT, lane: "no-task" },
  { name: "HEARTBEAT_SYSTEM_PROMPT_NO_TASK (alias)", text: HEARTBEAT_SYSTEM_PROMPT_NO_TASK, lane: "no-task" },
  {
    name: "renderHeartbeatNoTaskSystemPrompt(patrol-off)",
    text: renderHeartbeatNoTaskSystemPrompt(PATROL_OFF),
    lane: "no-task",
  },
  { name: "HEARTBEAT_NO_TASK_PROCEDURE_STRICT", text: HEARTBEAT_NO_TASK_PROCEDURE_STRICT, lane: "no-task" },
  { name: "HEARTBEAT_NO_TASK_PROCEDURE_LITE", text: HEARTBEAT_NO_TASK_PROCEDURE_LITE, lane: "no-task" },
  { name: "HEARTBEAT_NO_TASK_PROCEDURE_OFF", text: HEARTBEAT_NO_TASK_PROCEDURE_OFF, lane: "no-task" },
  { name: "HEARTBEAT_NO_TASK_PROCEDURE (alias)", text: HEARTBEAT_NO_TASK_PROCEDURE, lane: "no-task" },
  {
    name: "renderHeartbeatNoTaskProcedure(STRICT, patrol-off)",
    text: renderHeartbeatNoTaskProcedure(HEARTBEAT_NO_TASK_PROCEDURE_STRICT, PATROL_OFF),
    lane: "no-task",
  },
  {
    name: "renderHeartbeatNoTaskProcedure(LITE, patrol-off)",
    text: renderHeartbeatNoTaskProcedure(HEARTBEAT_NO_TASK_PROCEDURE_LITE, PATROL_OFF),
    lane: "no-task",
  },
  {
    name: "renderHeartbeatNoTaskProcedure(OFF, patrol-off)",
    text: renderHeartbeatNoTaskProcedure(HEARTBEAT_NO_TASK_PROCEDURE_OFF, PATROL_OFF),
    lane: "no-task",
  },
];

describe("heartbeat instruction text never mandates a gitignored task-directory read (RUFU-705)", () => {
  it("enumerates every exported heartbeat surface, so a new one cannot join unguarded", () => {
    // Two system prompts + critical rules + three task procedures + three no-task procedures + three
    // aliases + four call-time patrol-off renders. If a variant is added to the module, this count is the
    // tripwire that makes the author add it to the table instead of shipping an unguarded surface.
    expect(SURFACES).toHaveLength(16);
  });

  for (const surface of SURFACES) {
    describe(surface.name, () => {
      for (const needle of FORBIDDEN_NEEDLES) {
        it(`does not instruct a read of "${needle}"`, () => {
          expect(surface.text).not.toContain(needle);
        });
      }

      it("points board and card state at fn_task_list and fn_task_show", () => {
        expect(surface.text).toContain("fn_task_list");
        expect(surface.text).toContain("fn_task_show");
      });

      it("carries the canonical board-state pointer", () => {
        expect(surface.text).toContain(HEARTBEAT_BOARD_STATE_RULE);
      });
    });
  }

  it("does not resurrect the removed unconditional re-read mandate", () => {
    // The old LITE step-4 wording told the pulse to re-read the bound card's description, comments and
    // task documents every tick. It is the behaviour this card removed, so re-adding it must go red here.
    // The phrase is asserted unwrapped because a wrapped-literal grep is a false-negative census.
    expect(HEARTBEAT_PROCEDURE_LITE).not.toMatch(/re-?read its current\s+description/i);
  });

  it("keeps the pointer sentence itself free of the path it forbids", () => {
    // Step 1's wording guard: writing the literal into the prohibition would falsify the plan premise on
    // the prompt module and make this file fail on the very sentence that forbids the read.
    for (const needle of FORBIDDEN_NEEDLES) {
      expect(HEARTBEAT_BOARD_STATE_RULE).not.toContain(needle);
    }
    expect(HEARTBEAT_BOARD_STATE_RULE).toContain("fn_task_list");
    expect(HEARTBEAT_BOARD_STATE_RULE).toContain("fn_task_show");
  });

  it("exposes the pointer on the legacy public re-export surface too", () => {
    // agent-heartbeat.ts is the historical import path for heartbeat prompt text and the one the existing
    // procedure suite uses, so a consumer bound to it must see the same constant, not a second copy.
    expect(legacySurface.HEARTBEAT_BOARD_STATE_RULE).toBe(HEARTBEAT_BOARD_STATE_RULE);
    expect(legacySurface.HEARTBEAT_PROCEDURE_LITE).toContain(HEARTBEAT_BOARD_STATE_RULE);
  });

  it("survives a per-agent procedure file override by riding the always-on critical rules", () => {
    // docs/agents.md: a configured heartbeatProcedurePath fully replaces the built-in default procedure,
    // and only POST /api/agents/:id/upgrade-heartbeat-procedure re-seeds it. The pointer therefore has to
    // sit in the block that is injected regardless, or operator-edited procedure files keep the old habit.
    expect(HEARTBEAT_CRITICAL_RULES).toContain(HEARTBEAT_BOARD_STATE_RULE);
    expect(HEARTBEAT_SYSTEM_PROMPT).toContain(HEARTBEAT_BOARD_STATE_RULE);
    expect(HEARTBEAT_NO_TASK_SYSTEM_PROMPT).toContain(HEARTBEAT_BOARD_STATE_RULE);
    expect(renderHeartbeatNoTaskSystemPrompt(PATROL_OFF)).toContain(HEARTBEAT_BOARD_STATE_RULE);
  });
});

/**
 * Architectural keep-list, the same class as `legacy-tombstones.test.ts`: these are the guidance strings
 * this card must NOT remove. They read the task-state directory on purpose, for a DIFFERENT task ID or for
 * an attachment, and their justification is independent of the pulse path this ratchet protects. Presence
 * is asserted per literal, never as an occurrence count, because several of these files deliberately carry
 * two copies of the same exception.
 */
describe("protected cross-task-ID forensic and attachment exceptions survive (RUFU-705 AC2)", () => {
  const executionPrompt = readFileSync(
    resolve(REPO_ROOT, "packages/engine/src/executor/execution-prompt.ts"),
    "utf8",
  );
  const executorSystemPrompt = readFileSync(
    resolve(REPO_ROOT, "packages/engine/src/executor/system-prompt.ts"),
    "utf8",
  );
  const coreAgentPrompts = readFileSync(
    resolve(REPO_ROOT, "packages/core/src/agents/agent-prompts.ts"),
    "utf8",
  );

  const ATTACHMENT_EXCEPTION = "Exception — Task attachments:";
  const SIBLING_SPEC_EXCEPTION = "Exception — Sibling task specs:";
  const FORENSIC_HEADING = "## Task Artifact Location for Forensic / Reconciliation Tasks";
  const PLANNER_HEADING = "## Task Artifact Location";
  const TARGET_ID_GUIDANCE = "<rootDir>/.fusion/tasks/{TARGET_ID}/";

  it("keeps the executor attachment and sibling-task-spec exceptions in the execution prompt", () => {
    expect(executionPrompt).toContain(ATTACHMENT_EXCEPTION);
    expect(executionPrompt).toContain(SIBLING_SPEC_EXCEPTION);
  });

  it("keeps the same exception in the second executor system-prompt copy", () => {
    expect(executorSystemPrompt).toContain(ATTACHMENT_EXCEPTION);
    expect(executorSystemPrompt).toContain(SIBLING_SPEC_EXCEPTION);
  });

  it("keeps the exception in both core agent-prompt copies", () => {
    expect(coreAgentPrompts).toContain(ATTACHMENT_EXCEPTION);
  });

  it("keeps the planner forensic / reconciliation guidance aimed at another task ID", () => {
    expect(coreAgentPrompts).toContain(FORENSIC_HEADING);
    expect(coreAgentPrompts).toContain(PLANNER_HEADING);
    expect(coreAgentPrompts).toContain(TARGET_ID_GUIDANCE);
  });

  it("keeps the spec-hygiene rule that bans dangling task-directory references in specs", () => {
    expect(coreAgentPrompts).toContain("Dangling task-document references:");
  });
});
