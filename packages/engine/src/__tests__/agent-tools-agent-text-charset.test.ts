/**
 * FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307):
 * Every engine surface that shows agent-authored text to the operator must refuse a code point outside the
 * allowlist, and must refuse it WITHOUT writing anything. A green targeted run of the guard's own unit tests
 * would not catch a surface that was never wired, so this file drives each mandated channel's real `execute`
 * and asserts the pair that matters: reject + zero store/file writes, and clean Slovak text passes unchanged.
 *
 * Offenders are written as `\uXXXX` escapes because the repository's own gate
 * (`scripts/check-nonlatin-tracked-text.mjs`) refuses a tracked file holding a raw non-Latin letter; an
 * escape still builds the real character at runtime, so these exercise the exact incident code points.
 */
import { mkdtemp, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import {
  createArtifactRegisterTool,
  createAgentTask,
  createDelegateTaskTool,
  createMemoryAppendTool,
  createPostRoomMessageTool,
  createSendMessageTool,
  createTaskCreateTool,
  createTaskLogTool,
  createTaskLogToolWithContext,
  createTaskPromptWriteTool,
  createTaskUpdateTool as createAgentTaskUpdateTool,
} from "../agent-tools.js";
import { createTaskUpdateTool as createExecutorTaskUpdateTool } from "../executor/create-task-update-tool.js";
import { createTaskDoneTool } from "../executor/create-task-done-tool.js";
import { TriageProcessor } from "../triage.js";

const TASK_ID = "RUFU-307";

/** The incident, mid-word: `agent <U+521B><U+5EFA>uje proces` — the "-uje" ending survives the replacement. */
const DIRTY = "agent \u521B\u5EFAuje proces";
/*
FNXC:AgentTextCharset 2026-11-27-22:28 (RUFU-1095):
The measured RUFU-1093 History line carried these two Han code points in the task-log `outcome` field while
the same call's `message` was guarded, so this fixture is the field that was missing a guard. Kept distinct
from DIRTY so a green run proves the `outcome` path was exercised, not the `message` path re-labelled.
Offenders stay `\uXXXX` escapes for the same reason as DIRTY: the repository gate refuses a raw non-Latin
letter in a tracked file, and an escape still builds the real character at runtime.
*/
const DIRTY_OUTCOME = "agent \u5165\u53E3uje proces";
/**
 * A legitimate Slovak sentence carrying the whole allowed diacritic set. It deliberately uses ONLY the 18
 * allowed lowercase and 18 allowed uppercase letters: an earlier draft of this fixture ended in `Ř`, which is
 * Czech and is NOT in the allowlist, so the guard refused its own positive control. That is the fixture being
 * wrong, not the guard — and it is exactly the failure mode operator requirement 2 exists to catch.
 */
const CLEAN = "Agent vytvára proces na karte: äčľéíĺľňôŕŤýž ÄČĽÔ";
/*
FNXC:AgentTextCharset 2026-11-26-20:17 (RUFU-911):
Acceptance is charset-independent, and a positive control written in ONE alphabet cannot prove that. Before
this change every positive leg in this file ran through `CLEAN` (accented Slovak) alone, so nothing pinned
that the guard says yes to plain unaccented text, and three guarded surfaces had no positive control at all:
engine `fn_delegate_task`, the published extension's `fn_delegate_task`, and the planner lane's
`fn_task_create`. A change that made the guard refuse honest English would then have been discovered by an
agent hitting it in production, not by a test.

Every guarded surface below therefore drives its real `execute` over BOTH fixtures in PAYLOADS, and each
positive leg asserts three halves, not one: (a) no charset refusal, (b) the store/transport/file side effect
actually happened, (c) the value the fake received is byte-equal to the payload the caller sent, so "the gate
did not refuse" can never be satisfied by a call that silently dropped or rewrote the payload. Where the
harness genuinely cannot answer a half (the `fn_task_done` completion verdict), the leg says so instead of
appeasing the fake.
*/
/** A printable-ASCII-only acceptance fixture: no diacritics, no em dash, no arrow, no tab. */
const PLAIN_ASCII = "Agent creates a process on the card and logs what it verified.";
/*
FNXC:AgentTextCharsetAgreement 2026-12-12-14:55 (RUFU-1020):
The punctuated fixture carries the glyph classes the old enumerated roster warned about and Route A now
accepts (em dash, arrow, typographic quotes, math signs, emoji), built as `\uXXXX` escapes per this file's
convention. It is the negative control for the widening: a representative refusing surface must accept it
unchanged, and the same string with ONE Han letter inserted must still be refused — so a green run proves
the guard widened on punctuation and did not surrender on the incident class.
*/
const PUNCTUATED = "Spr\u00E1va \u2014 pred \u2192 po, \u201Euvodzovky\u201C, 3 \u00D7 4 \u2264 5, hotovo \u{1F44D}";
/** The punctuated fixture plus one Han letter — the widening must not bleed into the refused class. */
const PUNCTUATED_PLUS_HAN = `${PUNCTUATED} \u521B`;

/**
 * The acceptance matrix: one surface, both alphabets, identical expected outcome. The trailing two members
 * are the `fn_send_message` report `title`/`heading` counterparts, so the ASCII leg carries no diacritic
 * anywhere and the diacritics leg keeps the report envelope accented exactly as it was before the matrix.
 */
const PAYLOADS = [
  ["plain ASCII", PLAIN_ASCII, "Report", "Findings"],
  ["full Slovak diacritics", CLEAN, "Správa", "Nález"],
  // RUFU-1020: the punctuation class the old roster warned about must now pass every positive leg too.
  ["punctuated glyphs (RUFU-1020)", PUNCTUATED, "Správa s \u2014", "Nález \u2192"],
] as const;

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result?.content?.[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

/** Every rejection names the offending code points and offers the rewrite, on every surface alike. */
function expectCharsetRefusal(result: unknown, expected: string[] = ["U+521B", "U+5EFA"], message = text(result as never)) {
  expect(message).toContain("disallowed code point(s)");
  for (const codePoint of expected) expect(message).toContain(codePoint);
  expect(message).toContain("Rewrite with allowed characters and retry.");
  // The raw glyph never re-appears in the text an operator or agent has to read.
  expect(message).not.toContain("\u521B");
  expect(message).not.toContain("\u5361");
}

/**
 * The shared first half of every positive leg: the charset guard is not what answered. Each leg adds its own
 * side-effect and byte-equality assertions, because "no refusal text" alone is also true of a call that
 * never reached the store.
 */
function expectNoCharsetRefusal(result: { content?: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }): void {
  const message = text(result);
  expect(message).not.toContain("disallowed code point");
  expect(message).not.toContain("Agent text rejected");
  expect(result.details?.code).not.toBe("AGENT_TEXT_CHARSET");
}

// ── create lanes ────────────────────────────────────────────────────────────

function createCapableStore(overrides: Record<string, unknown> = {}) {
  const createTask = vi.fn(async () => ({
    id: "RUFU-308",
    title: "Created",
    description: "created body",
    dependencies: [],
    column: "triage",
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const store = {
    isBackendMode: () => false,
    on: vi.fn(),
    getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
    getDefaultWorkflowId: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    getRootDir: vi.fn(() => "/project"),
    getMissionStore: vi.fn(() => ({
      getFeature: vi.fn(async () => null),
      getSlice: vi.fn(async () => null),
      getMilestone: vi.fn(async () => null),
      getMission: vi.fn(async () => null),
      getFeatureByTaskId: vi.fn(async () => null),
    })),
    searchTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    findRecentTasksByContentFingerprint: vi.fn(async () => []),
    updateTask: vi.fn(async () => ({})),
    moveTask: vi.fn(async () => ({})),
    deleteTask: vi.fn(async () => ({})),
    createTask,
    ...overrides,
  } as unknown as TaskStore;
  return { store, createTask };
}

describe("RUFU-307 agent text charset guard (engine surfaces)", () => {
  describe("createAgentTask chokepoint", () => {
    it("refuses a description carrying the incident code points and never reaches createTask", async () => {
      const { store, createTask } = createCapableStore();
      await expect(createAgentTask(store, { description: DIRTY })).rejects.toThrow(/disallowed code point/);
      expect(createTask).not.toHaveBeenCalled();
    });

    it("refuses a dirty title even when the description is clean", async () => {
      const { store, createTask } = createCapableStore();
      await expect(createAgentTask(store, { title: `Karty \u5361`, description: CLEAN })).rejects.toThrow(/title/);
      expect(createTask).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`creates normally when title and description are ${label}, and hands the payload to createTask unchanged`, async () => {
        const { store, createTask } = createCapableStore();
        const { task } = await createAgentTask(store, { title: payload, description: payload });
        expect(createTask).toHaveBeenCalledTimes(1);
        expect(createTask.mock.calls[0][0]).toMatchObject({ title: payload, description: payload });
        expect(task.id).toBe("RUFU-308");
      });
    }

    it("engine fn_task_create returns ERROR text naming the code points, session still alive", async () => {
      const { store, createTask } = createCapableStore();
      const result = await createTaskCreateTool(store).execute("c1", { description: DIRTY } as never);
      expectCharsetRefusal(result);
      expect(text(result)).toMatch(/^ERROR: Agent text rejected: field "description"/);
      expect(result.isError).toBe(true);
      expect(createTask).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`engine fn_task_create accepts a ${label} title and description and creates the card with them`, async () => {
        const { store, createTask } = createCapableStore();
        const result = await createTaskCreateTool(store).execute("c2", {
          title: payload,
          description: payload,
        } as never);
        expectNoCharsetRefusal(result);
        expect(createTask).toHaveBeenCalledTimes(1);
        expect(createTask.mock.calls[0][0]).toMatchObject({ title: payload, description: payload });
        expect(result.isError).not.toBe(true);
      });
    }

    it("engine fn_delegate_task refuses a dirty description with no task created", async () => {
      const { store, createTask } = createCapableStore();
      const agentStore = {
        getAgent: vi.fn(async () => ({ id: "agent-x", name: "X", role: "executor", state: "idle" })),
        listAgents: vi.fn(async () => []),
      };
      const result = await createDelegateTaskTool(agentStore as never, store).execute("c3", {
        agent_id: "agent-x",
        description: DIRTY,
      } as never);
      expectCharsetRefusal(result);
      expect(text(result)).toMatch(/^ERROR:/);
      expect(createTask).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`engine fn_delegate_task accepts a ${label} description and creates the delegated card from those bytes`, async () => {
        const { store, createTask } = createCapableStore();
        const agentStore = {
          getAgent: vi.fn(async () => ({ id: "agent-x", name: "X", role: "executor", state: "idle" })),
          listAgents: vi.fn(async () => []),
        };
        const result = await createDelegateTaskTool(agentStore as never, store).execute("c3", {
          agent_id: "agent-x",
          description: payload,
        } as never);
        expectNoCharsetRefusal(result);
        // `isError` is deliberately not asserted: this harness stops emulating the delegation pipeline once
        // the card exists, so the answerable promise is that creation happened with the caller's own bytes.
        expect(createTask).toHaveBeenCalledTimes(1);
        expect(createTask.mock.calls[0][0]).toMatchObject({ description: payload });
      });
    }

    it("triage's own fn_task_create refuses typed findings instead of reporting a store outage", async () => {
      const { store, createTask } = createCapableStore();
      const processor = new TriageProcessor(store, "/tmp/rufu-307");
      const tools = (processor as unknown as {
        createTriageTools(options: { parentTaskId: string }): Array<{ name: string; execute: (...args: any[]) => Promise<any> }>;
      }).createTriageTools({ parentTaskId: TASK_ID });
      const create = tools.find((tool) => tool.name === "fn_task_create")!;

      const result = await create.execute("c4", { description: DIRTY });
      expectCharsetRefusal(result);
      // The planner must not be told its own text was an infrastructure failure.
      expect(text(result)).not.toMatch(/outage|unavailable|retry later/i);
      expect(createTask).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`triage's own fn_task_create accepts a ${label} description and creates the card from those bytes`, async () => {
        const { store, createTask } = createCapableStore();
        const processor = new TriageProcessor(store, "/tmp/rufu-307");
        const tools = (processor as unknown as {
          createTriageTools(options: { parentTaskId: string }): Array<{ name: string; execute: (...args: any[]) => Promise<any> }>;
        }).createTriageTools({ parentTaskId: TASK_ID });
        const create = tools.find((tool) => tool.name === "fn_task_create")!;

        const result = await create.execute("c", { title: payload, description: payload });
        // The planner lane must be shown ACCEPTING the operator's language, not only refusing a bad one.
        expectNoCharsetRefusal(result);
        expect(createTask).toHaveBeenCalledTimes(1);
        expect(createTask.mock.calls[0][0]).toMatchObject({ title: payload, description: payload });
      });
    }
  });

  describe("fn_task_log (both factories)", () => {
    for (const [label, build] of [
      ["createTaskLogTool", (store: TaskStore) => createTaskLogTool(store, TASK_ID)],
      ["createTaskLogToolWithContext", (store: TaskStore) => createTaskLogToolWithContext(store, TASK_ID, undefined)],
    ] as const) {
      it(`${label}: refuses a dirty message and calls logEntry zero times`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const result = await build(store).execute("c", { message: DIRTY } as never);
        expectCharsetRefusal(result);
        expect(logEntry).not.toHaveBeenCalled();
      });

      for (const [payloadLabel, payload] of PAYLOADS) {
        it(`${label} + ${payloadLabel}: logs the message and hands the exact bytes to logEntry`, async () => {
          const logEntry = vi.fn(async () => {});
          const store = { logEntry } as unknown as TaskStore;
          const result = await build(store).execute("c", { message: payload } as never);
          expectNoCharsetRefusal(result);
          expect(logEntry).toHaveBeenCalledTimes(1);
          // logEntry(taskId, message, outcome): argument 1 is the caller's own sentence.
          expect(logEntry.mock.calls[0][1]).toBe(payload);
          expect(result.isError).not.toBe(true);
        });
      }

      /*
      FNXC:AgentTextCharset 2026-11-27-22:28 (RUFU-1095):
      RUFU-307's own Surface Enumeration mandated the task-log write under this guard, but only `message` was
      wired, so the symptom reproduced on the field beside it: the same sentence was refused in `message` and
      persisted in `outcome`. Every case below therefore drives the `outcome` field specifically, on BOTH
      factories, and the positive controls keep the optional-field contract (omitted, empty, and clean values
      reach `logEntry` byte-identically) from being repaired by accident.
      */
      it(`${label}: refuses a dirty outcome on a clean message and calls logEntry zero times`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const result = await build(store).execute("c", { message: CLEAN, outcome: DIRTY_OUTCOME } as never);
        expectCharsetRefusal(result, ["U+5165", "U+53E3"]);
        expect(text(result)).toMatch(/^ERROR: Agent text rejected: field "outcome"/);
        // The rewrite lesson names code points, never the raw glyph it refuses.
        expect(text(result)).not.toContain("\u5165");
        expect(text(result)).not.toContain("\u53E3");
        expect(result.isError).toBe(true);
        expect(logEntry).not.toHaveBeenCalled();
      });

      it(`${label}: reports repeated outcome offenders as distinct code points, not one per occurrence`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const result = await build(store).execute("c", {
          message: CLEAN,
          outcome: "\u5165\u53E3\u5165\u53E3",
        } as never);
        // Dedupe is per code point; the sentence always carries the total it counted.
        expect(text(result)).toContain("2 disallowed code point(s)");
        expectCharsetRefusal(result, ["U+5165", "U+53E3"]);
        expect(logEntry).not.toHaveBeenCalled();
      });

      it(`${label}: names message when both fields are dirty, keeping the declared field order`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const result = await build(store).execute("c", { message: DIRTY, outcome: DIRTY_OUTCOME } as never);
        expect(text(result)).toMatch(/^ERROR: Agent text rejected: field "message"/);
        expect(logEntry).not.toHaveBeenCalled();
      });

      it(`${label}: the write-target refusal still wins over a dirty outcome`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        // A card id made only of whitespace is refused by target resolution; the charset check runs after it,
        // so a caller never learns code points about a card it was not allowed to touch.
        const result = await build(store).execute("c", {
          message: CLEAN,
          outcome: DIRTY_OUTCOME,
          task_id: "   ",
        } as never);
        expect(result.details).toMatchObject({ writeTarget: "refused" });
        expect(text(result)).not.toContain("Agent text rejected");
        expect(logEntry).not.toHaveBeenCalled();
      });

      it(`${label}: a dirty outcome is answered as a tool result, never an exception escaping execute`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const outcome = await Promise.resolve(
          build(store).execute("c", { message: CLEAN, outcome: DIRTY_OUTCOME } as never),
        ).catch((error: unknown) => {
          throw new Error(`refused to escape execute: ${error instanceof Error ? error.message : String(error)}`);
        });
        expect(outcome.isError).toBe(true);
        expect(logEntry).not.toHaveBeenCalled();
      });

      it(`${label}: logs a clean Slovak outcome byte-identically`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        const result = await build(store).execute("c", {
          message: "Zapisujem priebeh.",
          outcome: CLEAN,
        } as never);
        expect(logEntry).toHaveBeenCalledTimes(1);
        // Positions 0-2 are the guarded fields; position 3 is this factory's own run-context tail, which the
        // run-context variant passes even when the caller gave it none.
        expect(logEntry.mock.calls[0]?.slice(0, 3)).toEqual([TASK_ID, "Zapisujem priebeh.", CLEAN]);
        expect(result.isError).not.toBe(true);
      });

      it(`${label}: an omitted outcome still persists as undefined`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        await build(store).execute("c", { message: "Poznamka bez vysledku." } as never);
        expect(logEntry).toHaveBeenCalledTimes(1);
        expect(logEntry.mock.calls[0]?.[2]).toBeUndefined();
      });

      it(`${label}: an empty-string outcome is not a charset violation and persists unchanged`, async () => {
        const logEntry = vi.fn(async () => {});
        const store = { logEntry } as unknown as TaskStore;
        await build(store).execute("c", { message: "Poznamka.", outcome: "" } as never);
        expect(logEntry).toHaveBeenCalledTimes(1);
        expect(logEntry.mock.calls[0]?.slice(0, 3)).toEqual([TASK_ID, "Poznamka.", ""]);
      });
    }
  });

  describe("fn_send_message", () => {
    function harness() {
      const sendMessage = vi.fn(async () => ({ id: "msg-1" }));
      const messageStore = { getMessage: vi.fn(async () => null), sendMessage };
      const agentStore = { getAgent: vi.fn(async () => ({ id: "agent-b" })) };
      return { messageStore, sendMessage, agentStore };
    }

    it("refuses a dirty content body before any message row", async () => {
      const { messageStore, sendMessage } = harness();
      const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);
      const result = await tool.execute("c", { to_id: "agent-b", content: DIRTY, type: "agent-to-agent" } as never);
      expectCharsetRefusal(result);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it("refuses a dirty report section body, not just the content envelope", async () => {
      const { messageStore, sendMessage } = harness();
      const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);
      const result = await tool.execute("c", {
        to_id: "agent-b",
        content: "S\u00FAhrn v pr\u00EDlohe.",
        mail_kind: "report",
        report: { title: "Správa", sections: [{ heading: "Nález", body: DIRTY }] },
      } as never);
      expectCharsetRefusal(result);
      expect(text(result)).toContain('field "report.sections[].body"');
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it("refuses a dirty report title", async () => {
      const { messageStore, sendMessage } = harness();
      const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);
      const result = await tool.execute("c", {
        to_id: "agent-b",
        content: "ok",
        mail_kind: "report",
        report: { title: `Titulok \u5361`, sections: [{ heading: "Nález", body: "text" }] },
      } as never);
      expectCharsetRefusal(result, ["U+5361"]);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    /*
    FNXC:AgentTextCharset 2026-11-05-00:24 (RUFU-307):
    The report scan runs OUTSIDE the handler's `try`, so it must not assume `sections` exists. A `report`
    object that is present but malformed is schema-typed and sendable — `tool-write-failure-boundary-drive.test.ts`
    drives exactly that payload — and a throw escaping `execute` breaks the session-safety contract this task
    is built on. The malformed payload has to land on the pre-existing structural validation instead, so the
    agent still gets a tool result rather than an exception. This is the regression pin for that ordering.
    */
    it("answers with a tool result, not an exception, when report is present but malformed", async () => {
      const { messageStore, sendMessage } = harness();
      const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);
      const result = await tool
        .execute("c", { to_id: "agent-b", content: "Detaily nižšie.", mail_kind: "report", report: {} } as never)
        .catch((error: unknown) => {
          throw new Error(`refused to escape execute: ${error instanceof Error ? error.message : String(error)}`);
        });
      // Not a charset refusal, and nothing was delivered: the malformed payload is answered, not crashed.
      expect(text(result)).not.toContain("Agent text rejected");
      expect(result.isError).toBe(true);
      expect(sendMessage).not.toHaveBeenCalled();
    });

    for (const [label, payload, reportTitle, reportHeading] of PAYLOADS) {
      it(`sends a ${label} mail body and a ${label} report section, byte-identical into sendMessage`, async () => {
        const { messageStore, sendMessage } = harness();
        const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);
        const report = { title: reportTitle, sections: [{ heading: reportHeading, body: payload }] };
        const result = await tool.execute("c", {
          to_id: "agent-b",
          content: payload,
          mail_kind: "report",
          report,
        } as never);
        expectNoCharsetRefusal(result);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        const sent = sendMessage.mock.calls[0][0] as { content: string; metadata: { report: typeof report } };
        expect(sent.content).toBe(payload);
        expect(sent.metadata.report.sections[0].body).toBe(payload);
        expect(result.isError).not.toBe(true);
      });
    }
  });

  describe("fn_post_room_message", () => {
    function harness() {
      const addRoomMessage = vi.fn(async () => ({ id: "room-msg-1" }));
      const chatStore = {
        listRoomMembers: vi.fn(async () => [{ agentId: "agent-a" }]),
        addRoomMessage,
      };
      return { chatStore, addRoomMessage };
    }

    it("refuses a dirty room post before the membership read and before the post", async () => {
      const { chatStore, addRoomMessage } = harness();
      const result = await createPostRoomMessageTool(chatStore as never, "agent-a").execute("c", {
        roomId: "room-1",
        content: DIRTY,
      } as never);
      expectCharsetRefusal(result);
      expect(addRoomMessage).not.toHaveBeenCalled();
      expect(chatStore.listRoomMembers).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`posts a ${label} room message with the exact bytes handed to addRoomMessage`, async () => {
        const { chatStore, addRoomMessage } = harness();
        const result = await createPostRoomMessageTool(chatStore as never, "agent-a").execute("c", {
          roomId: "room-1",
          content: payload,
        } as never);
        expectNoCharsetRefusal(result);
        expect(addRoomMessage).toHaveBeenCalledTimes(1);
        // addRoomMessage(roomId, message): argument 1 carries the posted content.
        expect((addRoomMessage.mock.calls[0][1] as { content: string }).content).toBe(payload);
        expect(result.isError).not.toBe(true);
      });
    }
  });

  describe("fn_memory_append (both scopes)", () => {
    async function tempRoot() {
      return mkdtemp(join(tmpdir(), "rufu307-memory-"));
    }

    for (const scope of ["project", "agent"] as const) {
      it(`${scope} scope: refuses dirty content and writes no memory file`, async () => {
        const root = await tempRoot();
        const options = scope === "agent" ? { agentMemory: { agentId: "agent-1", agentName: "A", declaredPromptAgentId: "agent-1" } } : undefined;
        const result = await createMemoryAppendTool(root, undefined, options).execute("c", {
          scope,
          layer: "long-term",
          content: DIRTY,
        } as never);
        expectCharsetRefusal(result);
        // Both backends are refused before their own append: neither the shared nor the agent-private tree
        // is created at all, so a refused call leaves zero bytes behind.
        expect(existsSync(join(root, ".fusion"))).toBe(false);
      });

      for (const [payloadLabel, payload] of PAYLOADS) {
        it(`${scope} scope: appends ${payloadLabel} prose and writes those exact bytes to the memory file`, async () => {
          const root = await tempRoot();
          const options = scope === "agent" ? { agentMemory: { agentId: "agent-1", agentName: "A", declaredPromptAgentId: "agent-1" } } : undefined;
          const result = await createMemoryAppendTool(root, undefined, options).execute("c", {
            scope,
            layer: "long-term",
            content: payload,
          } as never);
          expectNoCharsetRefusal(result);
          expect(result.isError).not.toBe(true);
          const written = await readFile(join(root, ".fusion", scope === "agent" ? "agent-memory" : "memory", scope === "agent" ? "agent-1" : "", "MEMORY.md"), "utf-8");
          expect(written).toContain(payload);
        });
      }
    }
  });

  describe("fn_artifact_register", () => {
    for (const field of ["title", "description", "content"] as const) {
      it(`refuses a dirty ${field} and registers nothing`, async () => {
        const registerArtifact = vi.fn();
        const store = { registerArtifact } as unknown as TaskStore;
        const payload = { type: "document", [field]: DIRTY };
        const result = await createArtifactRegisterTool(store, "agent-a").execute("c", payload as never);
        expectCharsetRefusal(result);
        expect(text(result)).toContain(`field "${field}"`);
        expect(registerArtifact).not.toHaveBeenCalled();
      });
    }

    for (const [label, payload] of PAYLOADS) {
      it(`registers an artifact whose ${label} title and inline content reach the store unchanged`, async () => {
        const registerArtifact = vi.fn(async (input: Record<string, unknown>) => ({ id: "ART-1", ...input }));
        const store = { registerArtifact } as unknown as TaskStore;
        const result = await createArtifactRegisterTool(store, "agent-a").execute("c", {
          type: "document",
          title: payload,
          content: payload,
        } as never);
        expectNoCharsetRefusal(result);
        expect(registerArtifact).toHaveBeenCalledTimes(1);
        expect(registerArtifact.mock.calls[0][0]).toMatchObject({ title: payload, content: payload });
        expect(result.isError).not.toBe(true);
      });
    }

    for (const [label, payload] of PAYLOADS) {
      it(`registers an artifact whose ${label} description reaches the store unchanged`, async () => {
        const registerArtifact = vi.fn(async (input: Record<string, unknown>) => ({ id: "ART-1", ...input }));
        const store = { registerArtifact } as unknown as TaskStore;
        const result = await createArtifactRegisterTool(store, "agent-a").execute("c", {
          type: "document",
          title: payload,
          description: payload,
        } as never);
        expectNoCharsetRefusal(result);
        expect(registerArtifact).toHaveBeenCalledTimes(1);
        expect(registerArtifact.mock.calls[0][0]).toMatchObject({ description: payload });
        expect(result.isError).not.toBe(true);
      });
    }
  });

  describe("fn_task_update — BOTH implementations", () => {
    function taskFixture(): Task {
      return {
        id: TASK_ID,
        title: "Guard agent text",
        description: "Refuse foreign-script code points.",
        priority: "normal",
        column: "in-progress",
        currentStep: 1,
        steps: [{ name: "Preflight", status: "done" }, { name: "Implement", status: "in-progress" }],
        dependencies: [],
        log: [],
        createdAt: "2026-09-26T00:00:00.000Z",
        updatedAt: "2026-09-26T00:00:00.000Z",
      } as Task;
    }

    function store() {
      const updateTask = vi.fn(async () => taskFixture());
      const updateStep = vi.fn(async () => taskFixture());
      const fake = {
        isBackendMode: () => false,
        updateTask,
        updateStep,
        getTask: vi.fn(async () => taskFixture()),
        getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
        updateTaskCustomFields: vi.fn(async () => ({ ok: true })),
      } as unknown as TaskStore;
      return { fake, updateTask, updateStep };
    }

    const lanes = [
      {
        name: "executor copy",
        // RUFU-295 shipped this lane's structured machine-readable codes; the chat copy refuses in prose.
        structuredCode: true,
        tool: (fake: TaskStore) => createExecutorTaskUpdateTool(
          { store: fake, resolveTaskCustomFieldDefs: async () => undefined, loopRecoveryState: new Map() } as never,
          TASK_ID,
          new Map(),
          { current: null } as never,
        ),
      },
      {
        name: "chat copy",
        // Both copies carry the same machine-readable charset code (pinned here so the two cannot drift).
        structuredCode: true,
        tool: (fake: TaskStore) => createAgentTaskUpdateTool(fake, TASK_ID),
      },
    ] as const;

    for (const lane of lanes) {
      it(`${lane.name}: refuses a dirty title with NEITHER task update NOR step update`, async () => {
        const { fake, updateTask, updateStep } = store();
        const result = await lane.tool(fake).execute("c", { title: `Premenovanie \u5361 karty` } as never);
        expectCharsetRefusal(result, ["U+5361"]);
        expect(text(result)).toContain("Nothing was persisted.");
        expect(updateTask).not.toHaveBeenCalled();
        expect(updateStep).not.toHaveBeenCalled();
      });

      it(`${lane.name}: refuses a dirty step summary BEFORE the title write, persisting nothing`, async () => {
        const { fake, updateTask, updateStep } = store();
        const result = await lane.tool(fake).execute("c", {
          title: "Platn\u00FD n\u00E1zev karty",
          step: 1,
          status: "done",
          summary: DIRTY,
        } as never);
        expectCharsetRefusal(result);
        expect(text(result)).toContain('field "summary"');
        // The ordering promise: a late summary refusal must not strand the rename this call also carried.
        expect(updateTask).not.toHaveBeenCalled();
        expect(updateStep).not.toHaveBeenCalled();
      });

      it(`${lane.name}: keeps the shape guards as independent checks`, async () => {
        const { fake, updateTask } = store();
        // (a) shape-valid (one line, short, no heading) but charset-invalid -> the charset guard refuses it
        const charset = await lane.tool(fake).execute("c", { title: "Karty \u5361" } as never);
        expect(text(charset)).toContain("disallowed code point");
        expect(charset.details).toMatchObject({ code: "AGENT_TEXT_CHARSET", field: "title" });
        expect(text(charset)).not.toContain("TITLE_REJECTED");
        // (b) charset-clean but shape-invalid -> the pre-existing RUFU-295 shape guard still refuses it,
        // which proves the new guard did not displace the old one.
        const shape = await lane.tool(fake).execute("c", {
          title: `## Popis\n\n${"Popis karty. ".repeat(60)}`,
        } as never);
        expect(text(shape)).toContain("title rejected");
        expect(text(shape)).not.toContain("disallowed code point");
        if (lane.structuredCode) expect(shape.details).toMatchObject({ code: "TITLE_REJECTED" });
        expect(updateTask).not.toHaveBeenCalled();
      });

      it(`${lane.name}: reports no charset violation for an ABSENT optional title`, async () => {
        const { fake, updateTask, updateStep } = store();
        // `title` is optional; its absence is not a charset violation. Only a step write rides this call.
        const result = await lane.tool(fake).execute("c", { step: 1, status: "done", summary: PLAIN_ASCII } as never);
        expectNoCharsetRefusal(result);
        expect(text(result)).not.toContain('field "title"');
        expect(updateStep).toHaveBeenCalledTimes(1);
        expect(updateTask).not.toHaveBeenCalled();
      });

      for (const [payloadLabel, payload] of PAYLOADS) {
        it(`${lane.name} + ${payloadLabel}: renames and records the step summary, persisting the caller's exact bytes`, async () => {
          const { fake, updateTask, updateStep } = store();
          const result = await lane.tool(fake).execute("c", {
            title: payload,
            step: 1,
            status: "done",
            summary: payload,
          } as never);
          expectNoCharsetRefusal(result);
          expect(updateTask).toHaveBeenCalledTimes(1);
          // The tool trims the title before writing it; both fixtures are already trimmed, so the stored
          // value must still be byte-equal to what the caller sent.
          expect((updateTask.mock.calls[0][1] as { title: string }).title).toBe(payload);
          expect(updateStep).toHaveBeenCalledTimes(1);
          expect((updateStep.mock.calls[0][3] as { summary: string }).summary).toBe(payload);
        });
      }
    }
  });

  describe("fn_task_done", () => {
    function doneHarness() {
      const task = {
        id: TASK_ID,
        column: "in-progress",
        steps: [{ name: "Implement", status: "done" }],
      } as Task;
      const updateTask = vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch));
      const moveTask = vi.fn(async () => ({}));
      const logEntry = vi.fn(async () => {});
      const store = {
        getTask: vi.fn(async () => task),
        getSettings: vi.fn(async () => ({})),
        updateTask,
        moveTask,
        logEntry,
      } as unknown as TaskStore;
      const deps = {
        store,
        getRunContextFor: () => undefined,
        persistTokenUsage: vi.fn(),
        markGraphExecuteSelfRequeued: vi.fn(),
        deleteActiveSession: vi.fn(),
        clearTokenUsageBaseline: vi.fn(),
        workflowLifecycleMovesInFlight: new Set<string>(),
        getTaskCompletionBlocker: async () => undefined,
        evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
        verifyWorktreeInvariants: async () => ({ ok: true as const }),
        evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
        scheduleCompletedTaskWatchdog: vi.fn(),
        finalizeAcceptedNoOpCompletion: vi.fn(),
      };
      const onDone = vi.fn();
      const tool = createTaskDoneTool(deps as never, TASK_ID, "/repo/.worktrees/x", "", new Map(), onDone);
      return { store, updateTask, moveTask, onDone, tool };
    }

    it("refuses a dirty completion summary without completing the card", async () => {
      const { updateTask, moveTask, onDone, tool } = doneHarness();
      const result = await tool.execute("c", { summary: DIRTY } as never);
      expectCharsetRefusal(result);
      expect(updateTask).not.toHaveBeenCalled();
      expect(moveTask).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
    });

    for (const [label, payload] of PAYLOADS) {
      it(`completes with a ${label} summary — the charset guard is not what answered`, async () => {
        const { onDone, tool } = doneHarness();
        const result = await tool.execute("c", { summary: payload } as never);
        // This harness cannot follow the completion write through to the store, so the honest assertion is
        // that the guard let the call through and the completion path reached its own verdict. Asserting
        // `isError` here would pin harness internals rather than the guard (see the file's own caveat).
        expect(text(result)).not.toContain("disallowed code point");
        expect(text(result)).not.toContain("Agent text rejected");
        expect(onDone.mock.calls.length + (result.isError ? 1 : 0)).toBeGreaterThan(0);
      });
    }
  });

  /*
  FNXC:AgentTextCharsetAgreement 2026-12-12-15:00 (RUFU-1020):
  The widening is only half a change: a guard that accepts punctuation must still refuse the incident
  class, and the refusal sentence must keep its shape (offenders as U+XXXX with indices, total count,
  never the raw glyph). Four representative refusing surfaces are driven through their real `execute`
  with the punctuated-plus-Han fixture; the remaining surfaces inherit the same predicate and are
  already pinned by their own refusal cases above.
  */
  describe("RUFU-1020 widening: punctuation accepted, Han still refused on representative surfaces", () => {
    it("fn_send_message accepts the punctuated content and refuses it with one Han letter inserted", async () => {
      const { messageStore, sendMessage } = (() => {
        const sendMessage = vi.fn(async () => ({ id: "msg-1" }));
        return { messageStore: { getMessage: vi.fn(async () => null), sendMessage }, sendMessage };
      })();
      const tool = createSendMessageTool(messageStore as never, "agent-a", {} as never);

      const accepted = await tool.execute("c", { to_id: "agent-b", content: PUNCTUATED, type: "agent-to-agent" } as never);
      expectNoCharsetRefusal(accepted);
      expect(sendMessage).toHaveBeenCalledTimes(1);

      const refused = await tool.execute("c", { to_id: "agent-b", content: PUNCTUATED_PLUS_HAN, type: "agent-to-agent" } as never);
      expectCharsetRefusal(refused, ["U+521B"]);
      expect(text(refused)).toContain("contains 1 disallowed code point(s): U+521B (index");
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    it("fn_memory_append accepts the punctuated prose and refuses it with one Han letter inserted", async () => {
      const root = await mkdtemp(join(tmpdir(), "rufu1020-memory-"));
      const tool = createMemoryAppendTool(root, undefined, undefined);

      const accepted = await tool.execute("c", { scope: "project", layer: "long-term", content: PUNCTUATED } as never);
      expectNoCharsetRefusal(accepted);
      const written = await readFile(join(root, ".fusion", "memory", "MEMORY.md"), "utf-8");
      expect(written).toContain(PUNCTUATED);

      const refused = await tool.execute("c", { scope: "project", layer: "long-term", content: PUNCTUATED_PLUS_HAN } as never);
      expectCharsetRefusal(refused, ["U+521B"]);
      expect(text(refused)).toContain("contains 1 disallowed code point(s): U+521B (index");
    });

    it("fn_task_done accepts the punctuated summary and refuses it with one Han letter inserted", async () => {
      const buildTool = () => {
        const task = {
          id: TASK_ID,
          column: "in-progress",
          steps: [{ name: "Implement", status: "done" }],
        } as Task;
        const store = {
          getTask: vi.fn(async () => task),
          getSettings: vi.fn(async () => ({})),
          updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
          moveTask: vi.fn(async () => ({})),
          logEntry: vi.fn(async () => {}),
        } as unknown as TaskStore;
        const deps = {
          store,
          getRunContextFor: () => undefined,
          persistTokenUsage: vi.fn(),
          markGraphExecuteSelfRequeued: vi.fn(),
          deleteActiveSession: vi.fn(),
          clearTokenUsageBaseline: vi.fn(),
          workflowLifecycleMovesInFlight: new Set<string>(),
          getTaskCompletionBlocker: async () => undefined,
          evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
          verifyWorktreeInvariants: async () => ({ ok: true as const }),
          evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
          scheduleCompletedTaskWatchdog: vi.fn(),
          finalizeAcceptedNoOpCompletion: vi.fn(),
        };
        const onDone = vi.fn();
        const tool = createTaskDoneTool(deps as never, TASK_ID, "/repo/.worktrees/x", "", new Map(), onDone);
        return { tool, onDone };
      };

      const accepted = buildTool();
      const acceptedResult = await accepted.tool.execute("c", { summary: PUNCTUATED } as never);
      expect(text(acceptedResult)).not.toContain("disallowed code point");

      const refused = buildTool();
      const refusedResult = await refused.tool.execute("c", { summary: PUNCTUATED_PLUS_HAN } as never);
      expectCharsetRefusal(refusedResult, ["U+521B"]);
      expect(text(refusedResult)).toContain("contains 1 disallowed code point(s): U+521B (index");
      expect(refused.onDone).not.toHaveBeenCalled();
    });

    it("fn_task_update (executor copy) accepts the punctuated title and refuses it with one Han letter inserted", async () => {
      const fixture = (() => ({
        id: TASK_ID,
        title: "Guard agent text",
        description: "Refuse foreign-script code points.",
        priority: "normal",
        column: "in-progress",
        currentStep: 1,
        steps: [{ name: "Preflight", status: "done" }, { name: "Implement", status: "in-progress" }],
        dependencies: [],
        log: [],
        createdAt: "2026-09-26T00:00:00.000Z",
        updatedAt: "2026-09-26T00:00:00.000Z",
      }))() as Task;
      const updateTask = vi.fn(async () => fixture);
      const fake = {
        isBackendMode: () => false,
        updateTask,
        updateStep: vi.fn(async () => fixture),
        getTask: vi.fn(async () => fixture),
        getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
        updateTaskCustomFields: vi.fn(async () => ({ ok: true })),
      } as unknown as TaskStore;

      const accepted = await createExecutorTaskUpdateTool(
        { store: fake, resolveTaskCustomFieldDefs: async () => undefined, loopRecoveryState: new Map() } as never,
        TASK_ID,
        new Map(),
        { current: null } as never,
      ).execute("c", { title: PUNCTUATED } as never);
      expectNoCharsetRefusal(accepted);
      expect(updateTask).toHaveBeenCalledTimes(1);

      const refused = await createExecutorTaskUpdateTool(
        { store: fake, resolveTaskCustomFieldDefs: async () => undefined, loopRecoveryState: new Map() } as never,
        TASK_ID,
        new Map(),
        { current: null } as never,
      ).execute("c", { title: PUNCTUATED_PLUS_HAN } as never);
      expectCharsetRefusal(refused, ["U+521B"]);
      expect(text(refused)).toContain("contains 1 disallowed code point(s): U+521B (index");
      expect(updateTask).toHaveBeenCalledTimes(1);
    });
  });

  describe("fn_task_prompt_write — saves with warning instead of refusing", () => {
    function promptStore(prompt: string) {
      const recordRunAuditEvent = vi.fn(async () => {});
      const updateTask = vi.fn(async () => ({ id: TASK_ID, prompt }));
      const getTask = vi.fn(async () => ({ id: TASK_ID, prompt }));
      const store = {
        isBackendMode: () => false,
        updateTask,
        getTask,
        recordRunAuditEvent,
      } as unknown as TaskStore;
      return { store, updateTask, recordRunAuditEvent };
    }

    it("persists violating plan content, warns in the response, and records exactly one audit row", async () => {
      const dirtyPlan = `# Plan\n\nKrok ${DIRTY}\n`;
      const { store, updateTask, recordRunAuditEvent } = promptStore(dirtyPlan);
      const result = await createTaskPromptWriteTool(store, TASK_ID).execute("c", { content: dirtyPlan } as never);

      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(text(result)).toContain(`Updated PROMPT.md for ${TASK_ID}.`);
      expect(text(result)).toContain("WARNING");
      expect(text(result)).toContain("U+521B");
      expect(result.isError).not.toBe(true);

      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
      const event = recordRunAuditEvent.mock.calls[0][0] as {
        mutationType: string;
        target: string;
        metadata: Record<string, unknown>;
      };
      expect(event.mutationType).toBe("task:agent-text-charset-warned");
      expect(event.target).toBe(`task:${TASK_ID}`);
      expect(event.metadata).toEqual({
        source: "fn_task_prompt_write",
        field: "content",
        disallowedCodePointCount: 2,
        disallowedCodePoints: ["U+521B", "U+5EFA"],
        persisted: true,
      });
      // Ids/counts/code-points-only: the row must never carry the raw offending characters.
      expect(JSON.stringify(event.metadata)).not.toContain("\u521B");
    });

    /*
    FNXC:RunAuditEmitShape 2026-11-30-18:31 (RUFU-1025):
    Emit-shape half of the two-part proof that this warning actually has telemetry. `project.run_audit_events.run_id`
    is NOT NULL (`packages/core/src/postgres/schema/project.ts`) and both write paths pass the field through with no
    default, yet the seam's loose event arm (`packages/engine/src/util/emit-bounded-run-audit.ts`) lets a missing
    required column through typecheck, and this file's `promptStore()` double has no column to violate. So a green
    run of everything above could still accompany a row the database refuses and the sink spills to the dead-letter
    file forever, which is exactly what happened for this emitter. These two cases are the ONLY assertions on the
    event's `runId`; the real-store delivery proof lives in `prompt-write-charset-run-audit-delivery.pg.test.ts`.
    Both run-context shapes are pinned because the callers disagree: triage passes its own id, while the reviewer
    lane and the shared-worker registration pass none, so the synthetic fallback is load-bearing there.
    */
    it("attributes the charset audit row to the caller's own run id when a run context exists", async () => {
      const dirtyPlan = `# Plan\n\nKrok ${DIRTY}\n`;
      const { store, recordRunAuditEvent } = promptStore(dirtyPlan);
      // The triage-lane shape: `triage.ts` builds its run context with its own generated run id.
      await createTaskPromptWriteTool(store, TASK_ID, { runId: "triage-known-run", agentId: "agent-x" })
        .execute("c", { content: dirtyPlan } as never);

      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
      const event = recordRunAuditEvent.mock.calls[0][0] as { runId?: string; agentId?: string };
      // Attribution, not mere non-emptiness: the caller's id must win so the row answers "which run saved this?".
      expect(event.runId).toBe("triage-known-run");
      expect(event.agentId).toBe("agent-x");
    });

    it("generates a synthetic run id for the charset audit row when no run context exists", async () => {
      const dirtyPlan = `# Plan\n\nKrok ${DIRTY}\n`;
      const { store, recordRunAuditEvent } = promptStore(dirtyPlan);
      // The reviewer-lane shape (`execution/reviewer.ts` registers the tool with no third argument).
      await createTaskPromptWriteTool(store, TASK_ID).execute("c", { content: dirtyPlan } as never);

      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
      const event = recordRunAuditEvent.mock.calls[0][0] as { runId?: string; agentId?: string };
      expect(typeof event.runId).toBe("string");
      expect((event.runId ?? "").length).toBeGreaterThan(0);
      // The card id must be recoverable from the id; the random suffix's length is `slice(2, 6)` (0-4 chars) and
      // is deliberately not pinned, so no full-format regex belongs here.
      expect(event.runId).toContain(TASK_ID);
      expect(event.runId).not.toBe(TASK_ID);
      expect(event.agentId).toBe("agent");
    });

    /*
    FNXC:AgentTextCharsetAgreement 2026-12-12-15:05 (RUFU-1020):
    The card's symptom pair. The product's own plan contract (AGENTS.md line 84 and both planning prompts)
    mandates the heading "Before U+2192 After Transformation", so every plan write used to answer with a
    charset WARNING and a task:agent-text-charset-warned audit row for content the product requires — 90
    percent of the guard's dead-letter output. After the Route A widening the mandated heading publishes
    silently; the same heading with one Han letter inserted still warns and still records exactly one row
    with the unchanged metadata shape. The arrow is built at runtime from its escape, never as a raw glyph.
    */
    const MANDATED_HEADING = "## Before \u2192 After Transformation";

    it("publishes the mandated arrow heading with an em dash and no warning or audit row", async () => {
      const mandatedPlan = `# Plan\n\n${MANDATED_HEADING}\n\nThe body \u2014 explains the shift between the two states.\n`;
      const { store, updateTask, recordRunAuditEvent } = promptStore(mandatedPlan);
      const result = await createTaskPromptWriteTool(store, TASK_ID).execute("c", { content: mandatedPlan } as never);

      expect(updateTask).toHaveBeenCalledTimes(1);
      // Byte-identical success line: no WARNING, no charsetWarning detail, zero audit rows.
      expect(text(result)).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
      expect(text(result)).not.toContain("WARNING");
      expect((result.details as Record<string, unknown> | undefined)?.charsetWarning).toBeUndefined();
      expect(recordRunAuditEvent).not.toHaveBeenCalled();
    });

    it("still warns and records exactly one audit row when the same heading carries one Han letter", async () => {
      const contaminatedPlan = `# Plan\n\n## Before \u2192 \u521B After Transformation\n\nThe body explains the shift.\n`;
      const { store, updateTask, recordRunAuditEvent } = promptStore(contaminatedPlan);
      const result = await createTaskPromptWriteTool(store, TASK_ID).execute("c", { content: contaminatedPlan } as never);

      expect(updateTask).toHaveBeenCalledTimes(1);
      expect(text(result)).toContain("WARNING");
      // The save-with-warning lane keeps its literal sentence; only the code points reaching it narrowed.
      expect(text(result)).toContain("Saved with disallowed code points");
      expect(text(result)).toContain("U+521B");
      expect((result.details as Record<string, unknown> | undefined)?.charsetWarning).toBe(true);

      expect(recordRunAuditEvent).toHaveBeenCalledTimes(1);
      const event = recordRunAuditEvent.mock.calls[0][0] as {
        mutationType: string;
        target: string;
        metadata: Record<string, unknown>;
      };
      expect(event.mutationType).toBe("task:agent-text-charset-warned");
      expect(event.target).toBe(`task:${TASK_ID}`);
      expect(event.metadata).toEqual({
        source: "fn_task_prompt_write",
        field: "content",
        disallowedCodePointCount: 1,
        disallowedCodePoints: ["U+521B"],
        persisted: true,
      });
    });

    /*
    FNXC:AgentTextCharset 2026-11-26-20:17 (RUFU-911):
    This is the one guarded surface that must never refuse: a refused PROMPT.md write dead-locks the card
    lifecycle, so the promise is "plan authoring is never blocked". The promise has to hold for a plan written
    in plain ASCII as much as for one carrying Slovak diacritics, so both shapes run the same three asserts:
    the response is byte-equal to the bare success sentence (no WARNING), the write happened, and zero audit
    rows were recorded — an audit row is what a violation costs this lane, so zero rows proves the findings
    read found nothing to warn about.
    */
    for (const [label, cleanPlan] of [
      ["plan mixing ASCII and one accented word", "# Plan\n\nKrok: agent vytv\u00E1ra proces.\n"],
      ["ASCII-only plan", "# Plan\n\nStep: the agent creates a process and verifies it.\n"],
    ] as const) {
      it(`leaves a ${label}'s response byte-identical and writes no audit row`, async () => {
        const { store, updateTask, recordRunAuditEvent } = promptStore(cleanPlan);
        const result = await createTaskPromptWriteTool(store, TASK_ID).execute("c", { content: cleanPlan } as never);

        expect(updateTask).toHaveBeenCalledTimes(1);
        expect(text(result)).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
        expect(text(result)).not.toContain("WARNING");
        expect(recordRunAuditEvent).not.toHaveBeenCalled();
      });
    }
  });
});
