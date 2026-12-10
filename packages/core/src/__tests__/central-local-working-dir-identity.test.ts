/**
 * FNXC:DelegationNodeIdentity 2026-12-10-01:02:
 * RUFU-1412 — on a shared database `getLocalNode()` (the type="local" row) is the CENTRAL's
 * identity on every machine, so a remote workhorse node resolved its runtime working directory
 * through the central's path mapping and tried to boot the engine at the central's checkout
 * (measured 2026-12-10: EACCES mkdir '/home/schindler' inside the node container, surfaced as a
 * misleading "blocked by lockfile" refusal). `resolveLocalProjectWorkingDirectory` now resolves
 * the machine's OWN registry row via resolveLocalRegistryNodeId before the mapping lookup.
 * These tests pin: named node -> its own mapping; unnamed process -> the pre-fix type="local"
 * behavior exactly; unmatched configured name -> local-row fallback; no identity -> the same
 * "Local node not found" refusal; and that a named node with a MISSING mapping still fails with
 * the mapping error instead of silently falling back to projects.path.
 */
// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { CentralCore } from "../central/central-core.js";

const CENTRAL_LOCAL = { id: "node_a715fee379914606", name: "central-box", type: "local" };
const WORKHORSE = { id: "node_0eba864d6fc74d38", name: "workhorse-01", type: "remote" };
const RUNFUSION = { id: "proj_9326d74a133b421a", name: "RunFusion", path: "/home/schindler/git/Fusion" };

type StubCore = {
  ensureInitialized: () => void;
  listNodes: () => Promise<unknown[]>;
  getProject: (id: string) => Promise<unknown>;
  getNode: (id: string) => Promise<unknown>;
  getProjectNodePath: (projectId: string, nodeId: string) => Promise<string | undefined>;
  resolveLocalProjectWorkingDirectory: (projectId: string) => Promise<string>;
};

function makeCore(
  nodes: Array<{ id: string; name: string; type: string }>,
  mappings: Record<string, string>,
  projects: Array<{ id: string; name: string; path: string }>,
): StubCore {
  const core = Object.create(CentralCore.prototype) as StubCore;
  core.ensureInitialized = () => {};
  core.listNodes = async () => nodes;
  core.getProject = async (id: string) => projects.find((p) => p.id === id);
  core.getNode = async (id: string) => nodes.find((n) => n.id === id);
  core.getProjectNodePath = async (projectId: string, nodeId: string) => mappings[`${projectId}|${nodeId}`];
  return core;
}

const CENTRAL_MAPPING = {
  [`${RUNFUSION.id}|${CENTRAL_LOCAL.id}`]: "/home/schindler/git/Fusion",
};
const WORKHORSE_MAPPING = {
  ...CENTRAL_MAPPING,
  [`${RUNFUSION.id}|${WORKHORSE.id}`]: "/workspace",
};

const savedName = process.env.FUSION_NODE_NAME;
const savedId = process.env.FUSION_NODE_ID;

afterEach(() => {
  if (savedName === undefined) delete process.env.FUSION_NODE_NAME;
  else process.env.FUSION_NODE_NAME = savedName;
  if (savedId === undefined) delete process.env.FUSION_NODE_ID;
  else process.env.FUSION_NODE_ID = savedId;
});

describe("CentralCore.resolveLocalProjectWorkingDirectory identity resolution", () => {
  it("a named remote node resolves ITS OWN mapping, not the central's", async () => {
    process.env.FUSION_NODE_NAME = "workhorse-01";
    delete process.env.FUSION_NODE_ID;
    const core = makeCore([CENTRAL_LOCAL, WORKHORSE], WORKHORSE_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).resolves.toBe("/workspace");
  });

  it("an unnamed process (the central) keeps the pre-fix type=local row behavior", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const core = makeCore([CENTRAL_LOCAL, WORKHORSE], WORKHORSE_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).resolves.toBe(
      "/home/schindler/git/Fusion",
    );
  });

  it("a configured name that matches no registry row falls back to the type=local row", async () => {
    process.env.FUSION_NODE_NAME = "node-that-was-deleted";
    const core = makeCore([CENTRAL_LOCAL, WORKHORSE], CENTRAL_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).resolves.toBe(
      "/home/schindler/git/Fusion",
    );
  });

  it("no identity at all keeps the 'Local node not found' refusal", async () => {
    delete process.env.FUSION_NODE_NAME;
    delete process.env.FUSION_NODE_ID;
    const core = makeCore([WORKHORSE], WORKHORSE_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).rejects.toThrow(
      "Local node not found",
    );
  });

  it("a named node with a MISSING mapping fails with the mapping error, never projects.path", async () => {
    // Documented contract: no silent fallback to the canonical registered path. The workhorse
    // must not boot RunFusion at the central's checkout just because a mapping is absent.
    process.env.FUSION_NODE_NAME = "workhorse-01";
    const core = makeCore([CENTRAL_LOCAL, WORKHORSE], CENTRAL_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).rejects.toThrow(
      /Project\/node path mapping not found/,
    );
  });

  it("FUSION_NODE_ID alone is enough when FUSION_NODE_NAME is unset (deployment-slot identity)", async () => {
    delete process.env.FUSION_NODE_NAME;
    process.env.FUSION_NODE_ID = "workhorse-01";
    const core = makeCore([CENTRAL_LOCAL, WORKHORSE], WORKHORSE_MAPPING, [RUNFUSION]);
    await expect(core.resolveLocalProjectWorkingDirectory(RUNFUSION.id)).resolves.toBe("/workspace");
  });
});
