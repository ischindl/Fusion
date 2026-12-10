/**
 * FNXC:DelegationNodeIdentity 2026-12-10-01:16:
 * RUFU-1412 — a remote-type node on a shared database must boot engines ONLY for the projects it
 * has a path mapping for. Measured on the workhorse flip (2026-12-10): booting all 27 shared-DB
 * projects produced unmapped failures at working-directory resolution, pool pressure against the
 * shared postgres (CONNECTION_ENDED), and — via serve's then-unguarded fallback arm — a crash loop.
 * The central (unnamed -> type="local" row) must keep the pre-fix behavior of booting every
 * registered project exactly; unresolvable identity and broken reads fail safe to the old behavior.
 */
// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { ProjectEngineManager } from "../project-engine-manager.js";

const CENTRAL_LOCAL = { id: "node_a715fee379914606", name: "central-box", type: "local" };
const WORKHORSE = { id: "node_0eba864d6fc74d38", name: "workhorse-01", type: "remote" };

const RUNFUSION = { id: "proj_9326d74a133b421a", name: "RunFusion", path: "/home/schindler/git/Fusion", status: "active" };
const OTHER = { id: "proj_a143afd8171540ae", name: "Fusion", path: "/workspace", status: "active" };
const THIRD = { id: "proj_7cccd909d7be4437", name: "Third", path: "/third", status: "active" };

type FakeCore = {
  listNodes: () => Promise<Array<{ id: string; name: string; type: string }>>;
  listProjectNodePathMappings: (filters?: { projectId?: string; nodeId?: string }) =>
    Promise<Array<{ projectId: string; nodeId: string; path: string }>>;
};

function makeManager(core: FakeCore): ProjectEngineManager {
  return new ProjectEngineManager(core as never, {});
}

async function filtered(manager: ProjectEngineManager, projects: Array<typeof RUNFUSION>) {
  return (manager as unknown as {
    filterBootableProjects: (p: typeof projects) => Promise<typeof projects>;
  }).filterBootableProjects(projects);
}

const savedName = process.env.FUSION_NODE_NAME;
const savedId = process.env.FUSION_NODE_ID;

afterEach(() => {
  if (savedName === undefined) delete process.env.FUSION_NODE_NAME;
  else process.env.FUSION_NODE_NAME = savedName;
  if (savedId === undefined) delete process.env.FUSION_NODE_ID;
  else process.env.FUSION_NODE_ID = savedId;
});

describe("ProjectEngineManager.filterBootableProjects", () => {
  it("a named remote node boots only its mapped projects", async () => {
    process.env.FUSION_NODE_NAME = "workhorse-01";
    delete process.env.FUSION_NODE_ID;
    const core: FakeCore = {
      listNodes: async () => [CENTRAL_LOCAL, WORKHORSE],
      listProjectNodePathMappings: async () => [
        { projectId: RUNFUSION.id, nodeId: WORKHORSE.id, path: "/workspace" },
      ],
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER, THIRD]);
    expect(result.map((p) => p.id)).toEqual([RUNFUSION.id]);
  });

  it("a remote node with NO mappings boots nothing (every project would fail resolution)", async () => {
    process.env.FUSION_NODE_NAME = "workhorse-01";
    const core: FakeCore = {
      listNodes: async () => [CENTRAL_LOCAL, WORKHORSE],
      listProjectNodePathMappings: async () => [],
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER]);
    expect(result).toEqual([]);
  });

  it("the central (unnamed, type=local row) keeps booting every registered project", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    let mappingCalls = 0;
    const core: FakeCore = {
      listNodes: async () => [CENTRAL_LOCAL, WORKHORSE],
      listProjectNodePathMappings: async () => {
        mappingCalls++;
        return [{ projectId: RUNFUSION.id, nodeId: CENTRAL_LOCAL.id, path: "/home/schindler/git/Fusion" }];
      },
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER, THIRD]);
    expect(result.map((p) => p.id)).toEqual([RUNFUSION.id, OTHER.id, THIRD.id]);
    // The central must not even consult mappings - pre-fix behavior, byte for byte.
    expect(mappingCalls).toBe(0);
  });

  it("unresolvable identity (no local row, no configured name) fails safe to the old behavior", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const core: FakeCore = {
      listNodes: async () => [WORKHORSE],
      listProjectNodePathMappings: async () => [],
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER]);
    expect(result.map((p) => p.id)).toEqual([RUNFUSION.id, OTHER.id]);
  });

  it("a broken registry read fails safe: boot everything, never idle a node", async () => {
    process.env.FUSION_NODE_NAME = "workhorse-01";
    const core: FakeCore = {
      listNodes: async () => {
        throw new Error("registry unavailable");
      },
      listProjectNodePathMappings: async () => [],
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER]);
    expect(result.map((p) => p.id)).toEqual([RUNFUSION.id, OTHER.id]);
  });

  it("a configured name that matches no row falls back to the type=local row (central behavior)", async () => {
    process.env.FUSION_NODE_NAME = "node-that-was-deleted";
    const core: FakeCore = {
      listNodes: async () => [CENTRAL_LOCAL, WORKHORSE],
      listProjectNodePathMappings: async () => [],
    };
    const result = await filtered(makeManager(core), [RUNFUSION, OTHER]);
    expect(result.map((p) => p.id)).toEqual([RUNFUSION.id, OTHER.id]);
  });
});

/*
FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412):
Two-mode topology. Ownership is the single-valued central.projects.node_id assignment:
- central/master never boots a project assigned to ANOTHER registered node (no double
  ownership; the operator's invariant forbids sharing projects between full engines);
- a FULL remote node (>=1 assigned project) boots its assigned projects only - mappings never
  widen that set;
- a SLAVE remote node (zero assignments) keeps the mapped-projects filter byte for byte;
- an assignment pointing at an unregistered node id is an orphan and fails safe: the project
  still boots (an orphan assignment must never idle a project).
*/
const LOCAL_ROW = { id: "node_a715fee379914606", name: "local", type: "local" };
const FULL_ROW = { id: "node_4af60b18b5d4458c", name: "local-2", type: "remote" };

function assignedProject(id: string, path: string, nodeId?: string) {
  return { id, name: id, path, status: "active", nodeId };
}

function coreWith(nodes: Array<{ id: string; name: string; type: string }>, mappings: Array<{ projectId: string; nodeId: string; path: string }>): FakeCore {
  return {
    listNodes: async () => nodes,
    listProjectNodePathMappings: async () => mappings,
  };
}

describe("ProjectEngineManager.filterBootableProjects (full/slave ownership)", () => {
  it("central skips a project assigned to another registered node", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const projects = [
      assignedProject("proj_mine", "/w/mine"),
      assignedProject("proj_full2", "/w/full2", "node_4af60b18b5d4458c"),
    ];
    const result = await filtered(makeManager(coreWith([LOCAL_ROW, FULL_ROW], [])), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_mine"]);
  });

  it("central boots a project assigned to ITSELF (the local row)", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const projects = [assignedProject("proj_self", "/w/self", "node_a715fee379914606")];
    const result = await filtered(makeManager(coreWith([LOCAL_ROW, FULL_ROW], [])), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_self"]);
  });

  it("an orphan assignment (unregistered node id) fails safe: the project still boots", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const projects = [assignedProject("proj_orphan", "/w/orphan", "node_does_not_exist")];
    const result = await filtered(makeManager(coreWith([LOCAL_ROW], [])), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_orphan"]);
  });

  it("a FULL remote node boots its assigned projects only - mappings never widen the set", async () => {
    process.env.FUSION_NODE_NAME = "local-2";
    delete process.env.FUSION_NODE_ID;
    // local-2 owns proj_full2 (assignment) and has a stale mapping for proj_mapped_only.
    const projects = [
      assignedProject("proj_full2", "/w/full2", "node_4af60b18b5d4458c"),
      assignedProject("proj_mapped_only", "/w/mapped"),
      assignedProject("proj_other", "/w/other", "node_a715fee379914606"),
    ];
    const core = coreWith(
      [LOCAL_ROW, FULL_ROW],
      [{ projectId: "proj_mapped_only", nodeId: "node_4af60b18b5d4458c", path: "/w/mapped" }],
    );
    const result = await filtered(makeManager(core), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_full2"]);
  });

  it("a FULL remote node boots an assigned project even without a local mapping", async () => {
    process.env.FUSION_NODE_NAME = "local-2";
    delete process.env.FUSION_NODE_ID;
    const projects = [assignedProject("proj_full2", "/w/full2", "node_4af60b18b5d4458c")];
    const result = await filtered(makeManager(coreWith([LOCAL_ROW, FULL_ROW], [])), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_full2"]);
  });

  it("a SLAVE remote node (zero assignments) keeps the mapped-projects filter", async () => {
    process.env.FUSION_NODE_NAME = "local-2";
    delete process.env.FUSION_NODE_ID;
    const projects = [
      assignedProject("proj_full2", "/w/full2"),
      assignedProject("proj_mapped_only", "/w/mapped"),
    ];
    const core = coreWith(
      [LOCAL_ROW, FULL_ROW],
      [{ projectId: "proj_mapped_only", nodeId: "node_4af60b18b5d4458c", path: "/w/mapped" }],
    );
    const result = await filtered(makeManager(core), projects);
    expect(result.map((p) => p.id)).toEqual(["proj_mapped_only"]);
  });
});
