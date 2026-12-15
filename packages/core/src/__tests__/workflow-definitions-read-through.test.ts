import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";

const { listWorkflowRows } = vi.hoisted(() => ({
  listWorkflowRows: vi.fn(),
}));

vi.mock("../async-stores/async-workflow-store.js", () => ({ listWorkflowRows }));

import { readAllWorkflowDefinitionsImpl, listWorkflowDefinitionsImpl } from "../task-store/workflow-definitions.js";
import type { TaskStore } from "../store.js";
import type { Settings } from "../types/settings/settings-scope.js";
import type { WorkflowDefinition } from "../workflows/workflow-definition-types.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../workflows/builtin-coding-workflow-ir.js";
import { BUILTIN_WORKFLOWS } from "../workflows/builtin-workflows.js";
import type { WorkflowRow } from "../async-stores/async-workflow-store.js";

function workflowRow(description: string, ir = BUILTIN_CODING_WORKFLOW_IR): WorkflowRow {
  return {
    id: "WF-READ-THROUGH",
    name: "Read-through workflow",
    description,
    icon: "🔄",
    ir: JSON.stringify(ir),
    layout: JSON.stringify({ nodes: { "plan-task": { x: 12, y: 34 } } }),
    kind: "workflow",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
  };
}

function createStore(): TaskStore {
  return {
    getAsyncLayer: () => ({ projectId: "workflow-read-through" }),
    toWorkflowDefinition: (row: WorkflowRow) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      icon: row.icon ?? undefined,
      ir: JSON.parse(row.ir),
      layout: JSON.parse(row.layout),
      kind: row.kind ?? "workflow",
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }),
    parseWorkflowLayout: (raw: string) => JSON.parse(raw),
  } as unknown as TaskStore;
}

describe("readAllWorkflowDefinitionsImpl", () => {
  it("re-reads custom rows on every call", async () => {
    const rows = [workflowRow("unchanged")];
    listWorkflowRows.mockImplementation(async () => rows);
    const store = createStore();

    const first = await readAllWorkflowDefinitionsImpl(store);
    const second = await readAllWorkflowDefinitionsImpl(store);

    expect(listWorkflowRows).toHaveBeenCalledTimes(2);
    expect(first).toEqual(second);
  });

  it("observes an out-of-band edit without mutating the prior result", async () => {
    const rows = [workflowRow("plugin workflow v0.75.0")];
    listWorkflowRows.mockImplementation(async () => rows);
    const store = createStore();

    const first = await readAllWorkflowDefinitionsImpl(store);
    const updatedIr = structuredClone(BUILTIN_CODING_WORKFLOW_IR);
    updatedIr.title = "Updated workflow IR";
    rows[0] = workflowRow("plugin workflow v0.79.0", updatedIr);
    const second = await readAllWorkflowDefinitionsImpl(store);

    const firstCustom = first.find((definition) => definition.id === "WF-READ-THROUGH");
    const secondCustom = second.find((definition) => definition.id === "WF-READ-THROUGH");
    expect(firstCustom?.description).toBe("plugin workflow v0.75.0");
    expect(firstCustom?.ir.title).not.toBe("Updated workflow IR");
    expect(secondCustom?.description).toBe("plugin workflow v0.79.0");
    expect(secondCustom?.ir).toEqual(updatedIr);
  });

  it("returns builtins in catalog order when no custom rows exist", async () => {
    listWorkflowRows.mockResolvedValue([]);

    expect(await readAllWorkflowDefinitionsImpl(createStore())).toEqual(BUILTIN_WORKFLOWS);
  });

  it("does not retain the removed per-instance cache construct", async () => {
    const sources = await Promise.all([
      readFile(new URL("../store.ts", import.meta.url), "utf8"),
      readFile(new URL("../task-store/workflow-definitions.ts", import.meta.url), "utf8"),
      readFile(new URL("../task-store/workflow-ops.ts", import.meta.url), "utf8"),
      readFile(new URL("../task-store/project-store-ops.ts", import.meta.url), "utf8"),
    ]);

    expect(sources.join("\n")).not.toContain("workflowDefinitionsCache");
  });
});

/*
FNXC:LaneVocabularyReadCost 2026-12-15-14:32 (RUFU-1359):
`listWorkflowDefinitionsImpl` used to pay the serial secrets hop (`getSettings()`) on every call just to
read one non-secret axis (`enabledBuiltinWorkflowIds`), and that call is the input the lane-vocabulary
resolution walks. These spies pin the cheap seam AND the unchanged filtering semantics: enabled /
disabled / plugin-gated / includeDisabledBuiltins all answer exactly what they answered before.
`getWorkflowDefinitionImpl` was checked and reads no settings at all, so it needed no change.
*/
describe("listWorkflowDefinitionsImpl settings seam", () => {
  function definition(id: string): WorkflowDefinition {
    return { id, name: id, description: "", kind: "workflow", ir: BUILTIN_CODING_WORKFLOW_IR, layout: {}, createdAt: "", updatedAt: "" } as unknown as WorkflowDefinition;
  }

  function defsStore(options: {
    enabledIds?: readonly string[];
    settingsThrow?: boolean;
    pluginInstalled?: boolean;
  } = {}) {
    const settings = { enabledBuiltinWorkflowIds: options.enabledIds } as unknown as Settings;
    const getSettings = vi.fn(async () => {
      if (options.settingsThrow) throw new Error("serial secrets hop unavailable");
      return settings;
    });
    const getSettingsFast = vi.fn(async () => {
      if (options.settingsThrow) throw new Error("settings unreadable");
      return settings;
    });
    const store = {
      readAllWorkflowDefinitions: async () => [
        definition("builtin:coding"),
        definition("builtin:quick-fix"),
        definition("builtin:compound-engineering"),
      ],
      getSettings,
      getSettingsFast,
      isPluginInstalled: vi.fn(async () => options.pluginInstalled ?? false),
    } as unknown as TaskStore;
    return { store, getSettings, getSettingsFast };
  }

  it("reads the enabled-builtin axis through the fast seam and never the serial one", async () => {
    const { store, getSettings, getSettingsFast } = defsStore({ enabledIds: ["builtin:quick-fix"] });

    const listed = await listWorkflowDefinitionsImpl(store);

    expect(getSettingsFast).toHaveBeenCalledTimes(1);
    expect(getSettings).not.toHaveBeenCalled();
    // Filtering is unchanged: only the enabled builtin survives (plus plugin-gated exclusion below).
    expect(listed.map((wf) => wf.id)).toEqual(["builtin:quick-fix"]);
  });

  it("includeDisabledBuiltins skips the settings read entirely", async () => {
    const { store, getSettings, getSettingsFast } = defsStore({ enabledIds: ["builtin:quick-fix"], pluginInstalled: true });

    const listed = await listWorkflowDefinitionsImpl(store, { includeDisabledBuiltins: true });

    expect(getSettingsFast).not.toHaveBeenCalled();
    expect(getSettings).not.toHaveBeenCalled();
    expect(listed.map((wf) => wf.id)).toEqual(["builtin:coding", "builtin:quick-fix", "builtin:compound-engineering"]);
  });

  it("plugin-gated builtins follow the installed-plugin answer, as before", async () => {
    const absent = defsStore({ enabledIds: ["builtin:coding", "builtin:compound-engineering"], pluginInstalled: false });
    expect((await listWorkflowDefinitionsImpl(absent.store)).map((wf) => wf.id)).toEqual(["builtin:coding"]);

    const present = defsStore({ enabledIds: ["builtin:coding", "builtin:compound-engineering"], pluginInstalled: true });
    expect((await listWorkflowDefinitionsImpl(present.store)).map((wf) => wf.id)).toEqual(["builtin:coding", "builtin:compound-engineering"]);
  });

  it("a settings read that throws degrades to no filter, as before", async () => {
    const { store, getSettings } = defsStore({ settingsThrow: true });

    const listed = await listWorkflowDefinitionsImpl(store);

    // Degrade-to-unfiltered is the pre-existing contract; the serial seam must still never be touched.
    expect(getSettings).not.toHaveBeenCalled();
    expect(listed.map((wf) => wf.id)).toEqual(["builtin:coding", "builtin:quick-fix"]);
  });
});
