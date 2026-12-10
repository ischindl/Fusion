/**
 * FNXC:DelegationNodeIdentity 2026-12-09-14:37:
 * RUFU-1412 — per-task delegation to a remote execution node needs the node process to resolve
 * ITS OWN central.nodes registry row, not the central's. decideNodeDispatch allows a dispatch only
 * when the routed target equals `localNodeId`; resolving that as the type="local" row alone made a
 * remote node refuse every task routed to itself on a shared database. These tests pin the pure
 * resolution contract: configured NAME first (a named node owns its row regardless of type),
 * type="local" fallback only when no name matches (the central / an unnamed node keep prior behavior),
 * and `resolveConfiguredNodeName` never inventing a hostname-pid synthetic identity.
 */
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveConfiguredNodeName,
  resolveLocalRegistryNodeId,
  resolveNodeRunMode,
  isProjectOwnedElsewhere,
  type RegistryNodeIdentity,
} from "../engine-node-identity.js";

const CENTRAL_LOCAL: RegistryNodeIdentity = { id: "node_a715fee379914606", name: "local", type: "local" };
const CENTRAL_LOCAL2: RegistryNodeIdentity = { id: "node_4af60b18b5d4458c", name: "local-2", type: "local" };
const WORKHORSE: RegistryNodeIdentity = { id: "node_0eba864d6fc74d38", name: "workhorse-01", type: "remote" };

describe("resolveLocalRegistryNodeId", () => {
  it("resolves a named remote node to its OWN registry row, not the central type=local row", () => {
    // The whole point of RUFU-1412: the workhorse must see itself as node_0eba..., not node_a715...
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, WORKHORSE], "workhorse-01")).toBe("node_0eba864d6fc74d38");
  });

  it("prefers the configured name over a type=local row that appears earlier in the list", () => {
    // listNodes is ordered by name asc; "local" sorts before "workhorse-01", so the local row is
    // found first by a type scan. Name authority must still win.
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, CENTRAL_LOCAL2, WORKHORSE], "workhorse-01")).toBe(
      "node_0eba864d6fc74d38",
    );
  });

  it("falls back to the type=local row when no configured name is given (central behavior)", () => {
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, CENTRAL_LOCAL2, WORKHORSE], undefined)).toBe(
      "node_a715fee379914606",
    );
  });

  it("falls back to the type=local row when the configured name matches no registry row", () => {
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, WORKHORSE], "some-unregistered-node")).toBe(
      "node_a715fee379914606",
    );
  });

  it("treats a whitespace-only configured name as unset and falls back to type=local", () => {
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, WORKHORSE], "   ")).toBe("node_a715fee379914606");
  });

  it("returns undefined for an empty registry (no local row, no name match)", () => {
    expect(resolveLocalRegistryNodeId([], "workhorse-01")).toBeUndefined();
    expect(resolveLocalRegistryNodeId([], undefined)).toBeUndefined();
  });

  it("returns undefined when a named node is absent and there is no type=local row", () => {
    // A remote-only registry (no local row) with a non-matching configured name has no honest answer.
    expect(resolveLocalRegistryNodeId([WORKHORSE], "unregistered")).toBeUndefined();
  });

  it("returns the first type=local row when several exist (preserves prior behavior)", () => {
    expect(resolveLocalRegistryNodeId([CENTRAL_LOCAL, CENTRAL_LOCAL2], undefined)).toBe("node_a715fee379914606");
  });
});

describe("resolveConfiguredNodeName", () => {
  const savedName = process.env.FUSION_NODE_NAME;
  const savedId = process.env.FUSION_NODE_ID;

  beforeEach(() => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
  });

  afterEach(() => {
    if (savedName === undefined) delete process.env.FUSION_NODE_NAME;
    else process.env.FUSION_NODE_NAME = savedName;
    if (savedId === undefined) delete process.env.FUSION_NODE_ID;
    else process.env.FUSION_NODE_ID = savedId;
  });

  it("prefers FUSION_NODE_NAME (the registry name)", () => {
    process.env.FUSION_NODE_NAME = "workhorse-01";
    process.env.FUSION_NODE_ID = "slot-9";
    expect(resolveConfiguredNodeName()).toBe("workhorse-01");
  });

  it("falls back to FUSION_NODE_ID when FUSION_NODE_NAME is unset", () => {
    process.env.FUSION_NODE_ID = "workhorse-01";
    expect(resolveConfiguredNodeName()).toBe("workhorse-01");
  });

  it("returns undefined when neither is set - never a hostname-pid synthetic id", () => {
    // The critical difference from resolveEngineNodeId(): an unset identity must read as "none",
    // so the caller falls back to type="local" instead of matching a synthetic string.
    expect(resolveConfiguredNodeName()).toBeUndefined();
  });

  it("treats a whitespace-only FUSION_NODE_NAME as unset and uses FUSION_NODE_ID", () => {
    process.env.FUSION_NODE_NAME = "   ";
    process.env.FUSION_NODE_ID = "workhorse-01";
    expect(resolveConfiguredNodeName()).toBe("workhorse-01");
  });

  it("trims the configured name", () => {
    process.env.FUSION_NODE_NAME = "  workhorse-01  ";
    expect(resolveConfiguredNodeName()).toBe("workhorse-01");
  });
});

describe("RUFU-1412 end-to-end identity contract", () => {
  it("a workhorse process resolves to its own row so decideNodeDispatch allows its own task", () => {
    // Simulate the node process: FUSION_NODE_NAME=workhorse-01, shared DB registry.
    process.env.FUSION_NODE_NAME = "workhorse-01";
    try {
      const registry = [CENTRAL_LOCAL, WORKHORSE];
      const localNodeId = resolveLocalRegistryNodeId(registry, resolveConfiguredNodeName());
      const routedTarget = "node_0eba864d6fc74d38";
      // decideNodeDispatch allows when routed target === localNodeId for a remote target.
      expect(localNodeId).toBe(routedTarget);
      expect(localNodeId === routedTarget).toBe(true);
    } finally {
      delete process.env.FUSION_NODE_NAME;
    }
  });

  it("the central process (no configured name) keeps resolving to its own type=local row", () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const registry = [CENTRAL_LOCAL, WORKHORSE];
    const localNodeId = resolveLocalRegistryNodeId(registry, resolveConfiguredNodeName());
    expect(localNodeId).toBe("node_a715fee379914606");
  });
});

/*
FNXC:FullEngineOwnership 2026-12-10-21:50 (RUFU-1412):
Two-mode engine topology - the mode is DERIVED from the registry row plus the project
assignment (central.projects.node_id), never configured separately. A remote node with >=1
assigned project is a FULL engine; zero assignments is a SLAVE. The assignment read failing
(undefined) fails safe to "slave", never to full-board access.
*/
describe("resolveNodeRunMode", () => {
  const REMOTE: RegistryNodeIdentity = { id: "node_local2", name: "local-2", type: "remote" };
  const LOCAL: RegistryNodeIdentity = { id: "node_local", name: "local", type: "local" };

  it("is master when there is no own registry row", () => {
    expect(resolveNodeRunMode({ ownNode: undefined, assignedProjectIds: [] })).toBe("master");
    expect(resolveNodeRunMode({ ownNode: undefined, assignedProjectIds: undefined })).toBe("master");
  });

  it("is master for a non-remote own row even when projects are assigned", () => {
    expect(resolveNodeRunMode({ ownNode: LOCAL, assignedProjectIds: ["proj_a"] })).toBe("master");
  });

  it("is full for a remote node with at least one assigned project", () => {
    expect(resolveNodeRunMode({ ownNode: REMOTE, assignedProjectIds: ["proj_a"] })).toBe("full");
    expect(resolveNodeRunMode({ ownNode: REMOTE, assignedProjectIds: ["proj_a", "proj_b"] })).toBe("full");
  });

  it("is slave for a remote node with zero assigned projects", () => {
    expect(resolveNodeRunMode({ ownNode: REMOTE, assignedProjectIds: [] })).toBe("slave");
  });

  it("fails safe to slave when the assignment read failed (undefined), never to full", () => {
    // A broken read must not widen a node to full-board access - the measured bk3 leak class.
    expect(resolveNodeRunMode({ ownNode: REMOTE, assignedProjectIds: undefined })).toBe("slave");
  });
});

/*
FNXC:FullEngineOwnership 2026-12-10-22:18 (RUFU-1412):
Measured live 2026-12-10T22:14Z: the central engine logged its filter's skip line for
proj_9326d74a133b421a and started that project's runtime in the same second, because three
boot paths (serve primary resolution, resumeProject, lazy onProjectAccessed) reach
ensureEngine without consulting the list filter. These cases pin the ONE predicate both the
filter and the ensureEngine chokepoint gate consume.
*/
describe("isProjectOwnedElsewhere", () => {
  const REMOTE: RegistryNodeIdentity = { id: "node_local2", name: "local-2", type: "remote" };
  const LOCAL: RegistryNodeIdentity = { id: "node_local", name: "local", type: "local" };
  const NODES: RegistryNodeIdentity[] = [LOCAL, REMOTE];

  it("refuses on the central branch when the project is assigned to another registered node", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_local2", registeredNodes: NODES, ownNodeId: "node_local", ownNode: LOCAL }),
    ).toBe(true);
  });

  it("allows an unassigned project (null / undefined node_id)", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: null, registeredNodes: NODES, ownNodeId: "node_local", ownNode: LOCAL }),
    ).toBe(false);
    expect(
      isProjectOwnedElsewhere({ projectNodeId: undefined, registeredNodes: NODES, ownNodeId: "node_local", ownNode: LOCAL }),
    ).toBe(false);
  });

  it("allows a project assigned to this node's own id", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_local", registeredNodes: NODES, ownNodeId: "node_local", ownNode: LOCAL }),
    ).toBe(false);
  });

  it("allows an orphan assignment pointing at an UNREGISTERED node id (fails safe to booting)", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_ghost", registeredNodes: NODES, ownNodeId: "node_local", ownNode: LOCAL }),
    ).toBe(false);
  });

  it("keeps the central branch when the own row is unresolvable (undefined ownNode)", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_local2", registeredNodes: NODES, ownNodeId: undefined, ownNode: undefined }),
    ).toBe(true);
  });

  it("never refuses on a remote node - the run-mode filter owns that decision", () => {
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_local", registeredNodes: NODES, ownNodeId: "node_local2", ownNode: REMOTE }),
    ).toBe(false);
    expect(
      isProjectOwnedElsewhere({ projectNodeId: "node_other", registeredNodes: [LOCAL, REMOTE, { id: "node_other", name: "x", type: "remote" }], ownNodeId: "node_local2", ownNode: REMOTE }),
    ).toBe(false);
  });
});
