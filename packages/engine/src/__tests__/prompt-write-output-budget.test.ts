/*
FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
The truncation detector matches RUNTIME text, and a detector over foreign text fails silently in both
directions: too loose and every `fn_task_prompt_write` failure parks a card, too narrow and the 226-refusal
day reads as nothing happening. So the predicate is pinned to the measured row shape — `type: "tool_error"`,
`text: "fn_task_prompt_write"`, the sentence inside the JSON-encoded `detail` — with the runtime's verbatim
sentence as the positive fixture, and every near-miss asserted as a NON-match.

The second half is the episode: three charged attempts over unchanged bytes is the park, a changed spec
restarts the count, and a parked card re-dispatched over the bytes it already parked on neither grows its
count nor re-parks. That last row is the RUFU-395 rule; without it a scheduler poll inflates the number an
operator reads until the card looks like it is doing something.
*/
import { describe, expect, it, vi } from "vitest";

import type { AgentLogEntry, Task } from "@fusion/core";
import {
  advancePromptWriteOutputBudgetEpisode,
  buildPromptWriteOutputBudgetError,
  countPromptWriteOutputBudgetRows,
  detectPromptWriteOutputBudgetAttempt,
  isPromptWriteOutputBudgetParkError,
  isPromptWriteOutputBudgetRow,
  PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED,
  PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
  promptWriteOutputBudgetPatch,
  promptWriteOutputBudgetRepairPatch,
  readPromptWriteOutputBudgetEpisode,
  readPromptWriteOutputBudgetPark,
} from "../healing/prompt-write-output-budget.js";
import { computeSpecFingerprint } from "../healing/deterministic-spec-rejection.js";

/**
 * The verbatim runtime sentence, recorded from `@earendil-works/pi-agent-core@1.1.0` `dist/agent-loop.js`
 * and JSON-encoded exactly the way `AgentLogger.onToolEnd` stores `detail`. If the runtime rewords this the
 * detector must go red HERE, not quietly stop firing.
 */
const RUNTIME_SENTENCE = 'Tool call "fn_task_prompt_write" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.';

function truncationRow(overrides: Partial<AgentLogEntry> = {}): AgentLogEntry {
  return {
    timestamp: "2026-11-16T00:08:29.000Z",
    taskId: "RUFU-1044",
    text: "fn_task_prompt_write",
    type: "tool_error",
    detail: JSON.stringify({ content: [{ type: "text", text: RUNTIME_SENTENCE }], isError: true }),
    ...overrides,
  } as AgentLogEntry;
}

const SPEC = "# Spec\n\n## Steps\n\n### Step 0: Survey\nRead the tree.\n";

describe("prompt-write output-budget detection (RUFU-1067)", () => {
  it("classifies the verbatim runtime sentence on a tool_error row for the spec writer", () => {
    expect(isPromptWriteOutputBudgetRow(truncationRow())).toBe(true);
    expect(countPromptWriteOutputBudgetRows([truncationRow(), truncationRow()])).toBe(2);
  });

  it("does not classify an unrelated tool_error, a plain text row, or a detail-free failure", () => {
    // Same sentence, different tool: another lane's problem, and this card's remedy cannot fix it.
    expect(isPromptWriteOutputBudgetRow({
      type: "tool_error",
      text: "write",
      detail: JSON.stringify({ text: RUNTIME_SENTENCE }),
    })).toBe(false);
    // Same tool, a row that merely quotes the sentence — a `text` row is not a failed call.
    expect(isPromptWriteOutputBudgetRow({
      type: "text",
      text: "fn_task_prompt_write",
      detail: JSON.stringify({ text: RUNTIME_SENTENCE }),
    })).toBe(false);
    // Same tool, a different failure: the writer RAN and refused, which is attributed elsewhere.
    expect(isPromptWriteOutputBudgetRow({
      type: "tool_error",
      text: "fn_task_prompt_write",
      detail: JSON.stringify({ text: "refused (prompt-shrink-rejected): the submitted specification is smaller" }),
    })).toBe(false);
    // No detail at all.
    expect(isPromptWriteOutputBudgetRow({ type: "tool_error", text: "fn_task_prompt_write" })).toBe(false);
  });

  it("treats a malformed detail payload as a non-match, never a throw", () => {
    for (const detail of ["", "{", 'not json at all', '{"content":[{"text":', "null"]) {
      expect(() => isPromptWriteOutputBudgetRow({
        type: "tool_error",
        text: "fn_task_prompt_write",
        detail,
      })).not.toThrow();
      expect(isPromptWriteOutputBudgetRow({
        type: "tool_error",
        text: "fn_task_prompt_write",
        detail,
      })).toBe(false);
    }
  });

  it("scans only this attempt's rows, so history the lane already charged cannot re-charge the episode", async () => {
    const rows = [
      truncationRow({ timestamp: "2026-11-16T00:08:29.000Z" }),
      truncationRow({ timestamp: "2026-11-16T00:10:29.000Z" }),
      truncationRow({ timestamp: "2026-11-16T09:00:00.000Z" }),
    ];
    const store = { getAgentLogs: vi.fn(async () => rows) } as never;

    await expect(detectPromptWriteOutputBudgetAttempt(store, "RUFU-1044", "2026-11-16T08:00:00.000Z"))
      .resolves.toEqual({ hit: true, rowCount: 1 });
    await expect(detectPromptWriteOutputBudgetAttempt(store, "RUFU-1044"))
      .resolves.toEqual({ hit: true, rowCount: 3 });
    // A store with no log reader cannot prove a truncation, and must not invent one.
    await expect(detectPromptWriteOutputBudgetAttempt({}, "RUFU-1044")).resolves.toEqual({ hit: false, rowCount: 0 });
    const throwing = { getAgentLogs: vi.fn(async () => { throw new Error("log file unreadable"); }) } as never;
    await expect(detectPromptWriteOutputBudgetAttempt(throwing, "RUFU-1044")).resolves.toEqual({ hit: false, rowCount: 0 });
  });

  it("reads the spec fingerprint through the one shared normalization, so a changed spec is a new episode", () => {
    expect(computeSpecFingerprint(`${SPEC}\n\n`)).toBe(computeSpecFingerprint(SPEC));
    expect(computeSpecFingerprint(`${SPEC}\n### Step 1: Implement\nShip it.\n`)).not.toBe(computeSpecFingerprint(SPEC));

    const first = advancePromptWriteOutputBudgetEpisode(undefined, { specContent: SPEC });
    expect(first.episode.truncationCount).toBe(1);
    expect(first.episode.escalation).toBe("hold");

    const taskWithEpisode = { sourceMetadata: promptWriteOutputBudgetPatch(first.episode).sourceMetadataPatch } as unknown as Task;
    const rewritten = advancePromptWriteOutputBudgetEpisode(taskWithEpisode, {
      specContent: `${SPEC}\n### Step 1: Implement\nShip it.\n`,
    });
    expect(rewritten.resetReason).toBe("input-changed");
    expect(rewritten.episode.truncationCount).toBe(1);
    expect(rewritten.episode.specFingerprint).not.toBe(first.episode.specFingerprint);
  });

  it("parks at exactly the declared ceiling over unchanged bytes and never counts a re-dispatch again", () => {
    let task = {} as Task;
    const steps: number[] = [];
    for (let attempt = 0; attempt < PROMPT_WRITE_OUTPUT_BUDGET_LIMIT; attempt += 1) {
      const step = advancePromptWriteOutputBudgetEpisode(task, { specContent: SPEC });
      steps.push(step.episode.truncationCount);
      task = {
        sourceMetadata: promptWriteOutputBudgetPatch(step.episode).sourceMetadataPatch,
      } as Task;
    }
    expect(steps).toEqual([1, 2, 3]);
    expect((task.sourceMetadata as Record<string, { escalation: string }>).promptWriteOutputBudgetStall.escalation)
      .toBe("park");

    const parkedTask = {
      status: "failed",
      error: buildPromptWriteOutputBudgetError({
        attempts: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
        specBytes: Buffer.byteLength(SPEC, "utf8"),
        limit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
      }),
      ...({} as Record<string, unknown>),
      sourceMetadata: (task as { sourceMetadata: Record<string, unknown> }).sourceMetadata,
    } as Task;
    expect(readPromptWriteOutputBudgetPark(parkedTask)?.truncationCount).toBe(PROMPT_WRITE_OUTPUT_BUDGET_LIMIT);

    // A further dispatch over the SAME bytes neither grows the count nor re-parks.
    const again = advancePromptWriteOutputBudgetEpisode(parkedTask, { specContent: SPEC });
    expect(again.sameSpec).toBe(true);
    expect(again.episode).toBe(readPromptWriteOutputBudgetEpisode(parkedTask));
  });

  it("names the park with one discriminator and clears only through its own repair patch", () => {
    const error = buildPromptWriteOutputBudgetError({ attempts: 3, specBytes: 59_973, limit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT });
    expect(error.startsWith(PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED)).toBe(true);
    expect(isPromptWriteOutputBudgetParkError(error)).toBe(true);
    expect(isPromptWriteOutputBudgetParkError("DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED: something else")).toBe(false);
    expect(isPromptWriteOutputBudgetParkError(null)).toBe(false);
    // The remedy it names is the channel Step 1 shipped, and the lever the operator forbade is absent.
    expect(error).toContain('stage "start"');
    expect(error.toLowerCase()).not.toContain("max tokens");
    expect(error.toLowerCase()).not.toContain("output limit setting");

    const episode = readPromptWriteOutputBudgetEpisode({
      sourceMetadata: promptWriteOutputBudgetPatch({
        truncationCount: 3,
        specFingerprint: computeSpecFingerprint(SPEC),
        escalation: "park",
        firstAt: "2026-11-16T00:00:00.000Z",
        lastAt: "2026-11-16T13:44:53.000Z",
        parkedAt: "2026-11-16T13:44:53.000Z",
      }).sourceMetadataPatch,
    } as Task);
    const repair = promptWriteOutputBudgetRepairPatch(episode!, computeSpecFingerprint("changed bytes"));
    const repaired = readPromptWriteOutputBudgetEpisode({
      sourceMetadata: repair.sourceMetadataPatch,
    } as Task);
    expect(repaired?.escalation).toBe("hold");
    expect(repaired?.truncationCount).toBe(3);
    expect(repaired?.staleSpecFingerprint).toBe(computeSpecFingerprint("changed bytes"));
  });

  it("degrades a malformed episode to null instead of parking on a corrupt read", () => {
    for (const raw of [undefined, null, "nope", {}, { truncationCount: 1 }, {
      truncationCount: 1.5,
      specFingerprint: "x",
      escalation: "park",
      firstAt: "a",
      lastAt: "b",
    }]) {
      expect(readPromptWriteOutputBudgetEpisode({ sourceMetadata: { promptWriteOutputBudgetStall: raw } } as Task)).toBeNull();
    }
  });
});
