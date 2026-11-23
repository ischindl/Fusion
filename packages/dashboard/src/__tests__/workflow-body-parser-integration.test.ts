// @vitest-environment node

/*
FNXC:WorkflowWritePayloads 2026-11-23-02:45:
RUFU-849: the product's own export->import round trip was unreachable for any workflow graph the
size of the built-in coding lane, because the workflow import route (and create / PATCH / validate)
received the plain 100 KiB default JSON parser and a built-in IR clone serializes to ~125 KiB.
These tests boot the complete server middleware stack because registrar tests cannot prove which
parser tier the central selector pairs with a route. The fixture is the REAL production built-in IR
(JSON.parse(JSON.stringify(BUILTIN_CODING_WORKFLOW_IR)) with no layout), serialized compact, and the
file asserts in-test that the body is above the default ceiling so the fixture can never silently
shrink below the defect it reproduces. Every 413 assertion names both the enforced byte limit and
the offending method + query-free path route identity, because a bare payload-too-large body left
the author unable to tell "your file is over the workflow limit" from "some unrelated 100 KiB
ceiling".
*/

import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings, TaskStore, WorkflowDefinition } from "@fusion/core";
import { BUILTIN_CODING_WORKFLOW_IR, SCHEMA_VERSION, getBuiltinWorkflow } from "@fusion/core";
import { createTaskStoreForTest, pgDescribe, type PgTestHarness } from "../../../core/src/__test-utils__/pg-test-harness.js";

import { createServer } from "../server.js";
import { MAX_FILE_SIZE } from "../file-service.js";
import { request } from "../test-request.js";

/*
The expectations below are literal contract numbers, deliberately NOT imported from server.ts:
they pin the externally observable ceiling of each parser tier independently of the implementation's
constant naming. bytes@3.1.2 parses "100kb" as 102400 and "5mb" as 5242880 (binary multiples), so
the planning tier's honest reported number is 5 * 1024 * 1024.
*/
const DEFAULT_JSON_LIMIT_BYTES = 100 * 1024; // == body-parser's previous default "100kb"
const WORKFLOW_WRITE_JSON_LIMIT_BYTES = 2 * 1024 * 1024;
const CHAT_MESSAGE_JSON_LIMIT_BYTES = 2 * 1024 * 1024;
const PLANNING_IMAGE_JSON_LIMIT_BYTES = 5 * 1024 * 1024;
const FILE_SAVE_JSON_LIMIT_BYTES = 6 * MAX_FILE_SIZE + 1024;

const JSON_HEADERS = { "content-type": "application/json" };

/** Plain deep clone of the production built-in IR; parseWorkflowIr output is plain JSON data. */
function builtInIrClone(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(BUILTIN_CODING_WORKFLOW_IR)) as Record<string, unknown>;
}

/**
 * The fixture must stay above the default ceiling no matter how the built-in IR evolves: if the
 * shipped graph ever drops below 102,400 compact bytes, extend a REAL prompt-bearing node's prompt
 * until it crosses. Never shrink the payload and never mock the parser.
 */
function oversizedBuiltInIrClone(): Record<string, unknown> {
  const ir = builtInIrClone();
  const compactBytes = () => Buffer.byteLength(JSON.stringify(ir));
  if (compactBytes() <= DEFAULT_JSON_LIMIT_BYTES) {
    const nodes = Array.isArray(ir.nodes) ? (ir.nodes as Array<Record<string, unknown>>) : [];
    const promptNode = nodes.find((node) => typeof (node.config as Record<string, unknown> | undefined)?.prompt === "string");
    if (promptNode) {
      const config = promptNode.config as Record<string, string>;
      while (compactBytes() <= DEFAULT_JSON_LIMIT_BYTES) {
        config.prompt += "\nParser-boundary fixture padding (real prompt text, grown only if the built-in IR ever shrinks).";
      }
    }
  }
  expect(compactBytes()).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);
  return ir;
}

const CLONE_IR = oversizedBuiltInIrClone();

/** Export-envelope shape produced by GET /api/workflows/:id/export. */
function exportEnvelopeBody(ir: unknown, name = "Built-in lane clone"): string {
  return JSON.stringify({
    fusionWorkflowExport: 1,
    schemaVersion: SCHEMA_VERSION,
    kind: "workflow",
    name,
    description: "Byte-faithful clone of the production built-in coding lane",
    ir,
    layout: {},
  });
}

/** nodeId -> prompt length for every prompt-bearing node, the anti-reduction witness. */
function promptLengthsByNode(ir: unknown): Record<string, number> {
  const nodes = (ir as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
  const out: Record<string, number> = {};
  for (const node of nodes) {
    const config = node.config as Record<string, unknown> | undefined;
    if (typeof config?.prompt === "string") out[String(node.id)] = config.prompt.length;
  }
  return out;
}

/** Assert the self-describing global 413 body exactly: stable code, enforced limit, offending route. */
function expectTooLarge(body: unknown, limitBytes: number, route: string): void {
  expect(body).toEqual({
    error: "payload-too-large",
    limitBytes,
    route,
    message: expect.any(String),
  });
  const message = (body as { message: string }).message;
  expect(message).toContain(String(limitBytes));
  expect(message).toContain(route);
}

/** Minimal production-stack store: route tests boot createServer, not a router. */
class WorkflowParserStore extends EventEmitter {
  private readonly definitions = new Map<string, WorkflowDefinition>();
  private readonly task = { id: "task-1", column: "todo", worktree: "/tmp", comments: [], steeringComments: [] };
  private nextId = 1;

  constructor(private readonly rootDir: string) {
    super();
  }

  getRootDir() { return this.rootDir; }
  getFusionDir() { return join(this.rootDir, ".fusion"); }
  getSettings = vi.fn(async (): Promise<Settings> => ({}) as Settings);
  getSettingsFast = this.getSettings;
  getGlobalSettingsStore = () => ({ getSettings: async () => ({}) });
  getAsyncLayer = vi.fn(() => ({ db: { update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn(async () => []) })) })) })) } }));
  getProjectScopedPluginMcpServers = vi.fn().mockResolvedValue([]);
  getTaskWorkflowSelection = vi.fn();
  getTask = vi.fn(async () => this.task);
  addSteeringComment = vi.fn(async (_taskId: string, _text: string, _actor: string) => this.task);
  logEntry = vi.fn(async () => undefined);

  listWorkflowDefinitions = vi.fn(async () => [...this.definitions.values()]);
  getWorkflowDefinition = vi.fn(async (id: string) => this.definitions.get(id) ?? getBuiltinWorkflow(id));
  createWorkflowDefinition = vi.fn(async (input: Record<string, unknown>) => {
    const def = { ...input, id: `custom:${this.nextId++}`, kind: input.kind ?? "workflow" } as unknown as WorkflowDefinition;
    this.definitions.set(def.id, def);
    return def;
  });
  updateWorkflowDefinition = vi.fn(async (id: string, patch: Record<string, unknown>) => {
    const existing = this.definitions.get(id);
    if (!existing) return getBuiltinWorkflow(id) ?? existing;
    const next = { ...existing } as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = value;
    this.definitions.set(id, next as unknown as WorkflowDefinition);
    return next as unknown as WorkflowDefinition;
  });
  deleteWorkflowDefinition = vi.fn(async (id: string) => { this.definitions.delete(id); });
  getWorkflowSettingsProjectId = vi.fn(() => "default");
  getWorkflowSettingValuesAsync = vi.fn(async () => ({}));
  getWorkflowPromptOverridesAsync = vi.fn(async () => ({}));
  updateWorkflowSettingValues = vi.fn(async (_id: string, _projectId: string | undefined, values: Record<string, unknown>) => values);
  updateWorkflowPromptOverrides = vi.fn(async (_id: string, _projectId: string | undefined, overrides: Record<string, string | null>) => overrides);

  seedWorkflow(def: WorkflowDefinition): void {
    this.definitions.set(def.id, def);
  }
}

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function boot() {
  const root = await mkdtemp(join(tmpdir(), "fusion-workflow-parser-"));
  roots.push(root);
  const store = new WorkflowParserStore(root);
  store.seedWorkflow({
    id: "wf-1",
    kind: "workflow",
    name: "Editor save target",
    description: "",
    ir: builtInIrClone(),
    layout: {},
  } as unknown as WorkflowDefinition);
  return { store, app: createServer(store as unknown as TaskStore, { noAuth: true }) };
}

describe("workflow write body parser integration", () => {
  it("imports a byte-faithful built-in-lane clone above the old 100 KiB ceiling without reduction", async () => {
    const { store, app } = await boot();
    const body = exportEnvelopeBody(CLONE_IR);
    expect(Buffer.byteLength(body)).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);
    expect(Buffer.byteLength(body)).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES + 1);

    const response = await request(app, "POST", "/api/workflows/import", body, JSON_HEADERS);
    expect(response.status).toBe(201);
    const created = (response.body as { workflow: WorkflowDefinition }).workflow;
    expect(Buffer.byteLength(JSON.stringify(created.ir))).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);
    expect(created.ir).toEqual(CLONE_IR);
    const sourcePrompts = promptLengthsByNode(CLONE_IR);
    expect(Object.keys(sourcePrompts).length).toBeGreaterThan(0);
    expect(promptLengthsByNode(created.ir)).toEqual(sourcePrompts);
    expect(store.createWorkflowDefinition).toHaveBeenCalled();
  });

  it("admits the same >100 KiB IR through create, PATCH, and validate (all four write routes refused with a bare 413 pre-fix)", async () => {
    const { app } = await boot();
    const createBody = JSON.stringify({ name: "Clone via create", ir: CLONE_IR });
    expect(Buffer.byteLength(createBody)).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);
    const created = await request(app, "POST", "/api/workflows", createBody, JSON_HEADERS);
    expect(created.status).toBe(201);

    const patchBody = JSON.stringify({ ir: CLONE_IR });
    const patched = await request(app, "PATCH", "/api/workflows/wf-1", patchBody, JSON_HEADERS);
    expect(patched.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify((patched.body as WorkflowDefinition).ir))).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);

    const validateBody = JSON.stringify({ ir: CLONE_IR });
    const validated = await request(app, "POST", "/api/workflows/validate", validateBody, JSON_HEADERS);
    expect(validated.status).toBe(200);
    expect(validated.body).toEqual({ valid: true });
  });

  it("still refuses a body above the workflow tier and names the workflow limit and route", async () => {
    const { app } = await boot();
    const body = JSON.stringify({
      fusionWorkflowExport: 1,
      schemaVersion: SCHEMA_VERSION,
      kind: "workflow",
      name: "Over-tier clone",
      ir: CLONE_IR,
      layout: { pad: "x".repeat(WORKFLOW_WRITE_JSON_LIMIT_BYTES) },
    });
    expect(Buffer.byteLength(body)).toBeGreaterThan(WORKFLOW_WRITE_JSON_LIMIT_BYTES);
    const response = await request(app, "POST", "/api/workflows/import", body, JSON_HEADERS);
    expect(response.status).toBe(413);
    expectTooLarge(response.body, WORKFLOW_WRITE_JSON_LIMIT_BYTES, "POST /api/workflows/import");
  });

  it("pins the default tier to exactly the previous body-parser default: 102400 accepted, 102401 refused", async () => {
    const { app } = await boot();
    const framed = (padLength: number) => JSON.stringify({ values: {}, pad: "a".repeat(padLength) });
    const atLimit = framed(DEFAULT_JSON_LIMIT_BYTES - framed(0).length);
    const overLimit = framed(DEFAULT_JSON_LIMIT_BYTES + 1 - framed(0).length);
    expect(Buffer.byteLength(atLimit)).toBe(DEFAULT_JSON_LIMIT_BYTES);
    expect(Buffer.byteLength(overLimit)).toBe(DEFAULT_JSON_LIMIT_BYTES + 1);

    const accepted = await request(app, "PATCH", "/api/workflows/wf-1/setting-values", atLimit, JSON_HEADERS);
    expect(accepted.status).not.toBe(413);
    expect(accepted.status).toBeLessThan(500);

    const refused = await request(app, "PATCH", "/api/workflows/wf-1/setting-values", overLimit, JSON_HEADERS);
    expect(refused.status).toBe(413);
    expectTooLarge(refused.body, DEFAULT_JSON_LIMIT_BYTES, "PATCH /api/workflows/wf-1/setting-values");
  });

  it.each([
    ["PATCH", "/api/workflows/wf-1/setting-values"],
    ["PATCH", "/api/workflows/wf-1/prompt-overrides"],
    ["POST", "/api/workflows/design"],
    ["PUT", "/api/tasks/task-1/workflow"],
    ["POST", "/api/tasks/task-1/workflow/input"],
    ["PUT", "/api/project/default-workflow"],
    ["POST", "/api/workflows/wf-1"],
    ["POST", "/api/workflows/validate/extra"],
  ])("keeps %s %s on the 100 KiB default tier (no prefix inheritance)", async (method, path) => {
    const { app } = await boot();
    const body = JSON.stringify({ pad: "x".repeat(110 * 1024) });
    const response = await request(app, method, path, body, JSON_HEADERS);
    expect(response.status).toBe(413);
    expectTooLarge(response.body, DEFAULT_JSON_LIMIT_BYTES, `${method} ${path}`);
  });

  it("keeps parser identity query-free, trailing-slash-equivalent, and undecoded-path-tolerant", async () => {
    const { app } = await boot();

    const trailingSlash = await request(app, "POST", "/api/workflows/import/", exportEnvelopeBody(CLONE_IR, "Trailing-slash clone"), JSON_HEADERS);
    expect(trailingSlash.status).toBe(201);

    // A 125 KiB body that is valid JSON but NOT an export envelope proves the tier selection:
    // the default tier would answer 413, the workflow tier parses and lets the route refuse
    // with its own 400 marker error. The query string must not split parser identity.
    const withQuery = await request(app, "POST", "/api/workflows/import?format=compact", JSON.stringify({ pad: "x".repeat(110 * 1024) }), JSON_HEADERS);
    expect(withQuery.status).toBe(400);

    // Undecoded req.path: `%3A` never becomes a second segment, so the PATCH :id shape matches.
    // The fake store declines built-in edits by returning the built-in unchanged; whatever the
    // route verdict, it must not be the parser's 413.
    const encoded = await request(app, "PATCH", "/api/workflows/builtin%3Alegacy-coding", JSON.stringify({ ir: CLONE_IR }), JSON_HEADERS);
    expect(encoded.status).not.toBe(413);
  });

  it("leaves every other parser tier unshifted: planning image, chat message, file save, and the route-scoped voice handler", async () => {
    const { store, app } = await boot();

    const planningSmall = await request(app, "POST", "/api/planning/start-streaming", JSON.stringify({ pad: "x".repeat(110 * 1024) }), JSON_HEADERS);
    expect(planningSmall.status).toBe(400); // parsed, then refused by the route's initialPlan validation
    const planningOver = await request(app, "POST", "/api/planning/start-streaming", JSON.stringify({ pad: "x".repeat(PLANNING_IMAGE_JSON_LIMIT_BYTES + 1) }), JSON_HEADERS);
    expect(planningOver.status).toBe(413);
    expectTooLarge(planningOver.body, PLANNING_IMAGE_JSON_LIMIT_BYTES, "POST /api/planning/start-streaming");

    // Steering text is capped at 100,000 characters by the application limit, so the accepted
    // fixture is accent-heavy UTF-8 (60,000 chars = 120,000 bytes) to exceed the 100 KiB
    // transport default while staying inside the route's own validation (same shape the
    // large-text suite uses).
    const steerText = "é".repeat(60_000);
    expect(Buffer.byteLength(JSON.stringify({ text: steerText }))).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);
    const chatSmall = await request(app, "POST", "/api/tasks/task-1/steer", JSON.stringify({ text: steerText }), JSON_HEADERS);
    expect(chatSmall.status).toBe(200);
    expect(store.addSteeringComment).toHaveBeenCalledWith("task-1", steerText, "user");
    const chatOver = await request(app, "POST", "/api/tasks/task-1/steer", JSON.stringify({ text: "x".repeat(CHAT_MESSAGE_JSON_LIMIT_BYTES) }), JSON_HEADERS);
    expect(chatOver.status).toBe(413);
    expectTooLarge(chatOver.body, CHAT_MESSAGE_JSON_LIMIT_BYTES, "POST /api/tasks/task-1/steer");

    await request(app, "POST", "/api/files/parser-control.txt?workspace=project", JSON.stringify({ content: "x".repeat(110 * 1024) }), JSON_HEADERS);
    const fileOver = await request(app, "POST", "/api/files/parser-control-too-large.txt?workspace=project", JSON.stringify({ content: "", ignoredPadding: "x".repeat(FILE_SAVE_JSON_LIMIT_BYTES) }), JSON_HEADERS);
    expect(fileOver.status).toBe(413);
    expectTooLarge(fileOver.body, FILE_SAVE_JSON_LIMIT_BYTES, "POST /api/files/parser-control-too-large.txt");

    // Route-scoped voice handler: its own 413 shape must stay { error, limitBytes } with NO
    // route/message keys, proving the untouched path really is untouched.
    const voiceOver = await request(app, "POST", "/api/voice/transcribe", JSON.stringify({ audio: "A".repeat(2 * 1024 * 1024 + 1) }), JSON_HEADERS);
    expect(voiceOver.status).toBe(413);
    expect(voiceOver.body).toEqual({ error: "payload-too-large", limitBytes: 2 * 1024 * 1024 });
  });

  it("round-trips export -> import on the same booted server with every prompt intact", async () => {
    const { app } = await boot();
    const exported = await request(app, "GET", "/api/workflows/builtin%3Alegacy-coding/export");
    expect(exported.status).toBe(200);
    expect(Buffer.byteLength(exported.bodyBuffer)).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);

    const imported = await request(app, "POST", "/api/workflows/import", exported.bodyBuffer, JSON_HEADERS);
    expect(imported.status).toBe(201);
    const created = (imported.body as { workflow: WorkflowDefinition }).workflow;
    expect(created.ir).toEqual(BUILTIN_CODING_WORKFLOW_IR);
    expect(promptLengthsByNode(created.ir)).toEqual(promptLengthsByNode(BUILTIN_CODING_WORKFLOW_IR));
  });
});

/*
FNXC:WorkflowWritePayloads 2026-11-23-02:55:
The fake-store round trip above proves the parse boundary; this pg-gated twin proves the same
export -> import -> read path against the real TaskStore, so the round trip is not an artifact of
the fake's permissive validation. Self-skips without FUSION_PG_TEST_URL_BASE. One insert case,
no polling waits.
*/
pgDescribe("workflow import round trip against the real store", () => {
  let harness: PgTestHarness;

  afterEach(async () => {
    await harness?.teardown();
  });

  it("imports a byte-equivalent copy of the built-in lane through the real store", async () => {
    harness = await createTaskStoreForTest();
    const app = createServer(harness.store, { noAuth: true });

    const exported = await request(app, "GET", "/api/workflows/builtin%3Alegacy-coding/export");
    expect(exported.status).toBe(200);
    expect(Buffer.byteLength(exported.bodyBuffer)).toBeGreaterThan(DEFAULT_JSON_LIMIT_BYTES);

    const imported = await request(app, "POST", "/api/workflows/import", exported.bodyBuffer, JSON_HEADERS);
    expect(imported.status).toBe(201);
    const created = (imported.body as { workflow: WorkflowDefinition }).workflow;

    const readBack = await request(app, "GET", `/api/workflows/${encodeURIComponent(created.id)}`);
    expect(readBack.status).toBe(200);
    expect((readBack.body as WorkflowDefinition).ir).toEqual(BUILTIN_CODING_WORKFLOW_IR);
    expect(promptLengthsByNode((readBack.body as WorkflowDefinition).ir)).toEqual(promptLengthsByNode(BUILTIN_CODING_WORKFLOW_IR));
  });
});
