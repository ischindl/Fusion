import { describe, expect, it } from "vitest";
import {
  mergeProjectListAcrossNodes,
  type ProjectNodeAvailabilityWire,
} from "../project-list-merge.js";

/*
FNXC:ProjectListDedupe 2026-12-11-20:10 (RUFU-1429):
The invariant the merge exists to hold: N registered projects render N entries, regardless of how
many nodes report them. The operator's reproduction was one mirror node re-reporting every project
id (TOTAL 52 over 26 projects); these cases state the invariant per shape, not the reproduction.
*/

type LocalRow = { id: string; name: string; path: string; status: string; nodeId?: string | null };
type RemoteRow = {
  id: string;
  name: string;
  path: string;
  status: string;
  nodeId: string;
  _sourceNodeName?: string;
};

function localRow(overrides: Partial<LocalRow> & { id: string }): LocalRow {
  return {
    name: `Project ${overrides.id}`,
    path: `/local/${overrides.id}`,
    status: "active",
    nodeId: null,
    ...overrides,
  };
}

function remoteRow(overrides: Partial<RemoteRow> & { id: string; nodeId: string }): RemoteRow {
  return {
    name: `Project ${overrides.id}`,
    path: `/remote/${overrides.id}`,
    status: "active",
    ...overrides,
  };
}

function mappingsOf(row: unknown): ProjectNodeAvailabilityWire[] | undefined {
  return (row as { nodeMappings?: ProjectNodeAvailabilityWire[] }).nodeMappings;
}

describe("mergeProjectListAcrossNodes", () => {
  it("renders one entry per project identity no matter how many nodes report it", () => {
    const local = [localRow({ id: "a" }), localRow({ id: "b" }), localRow({ id: "c" })];
    const remote = [
      remoteRow({ id: "a", nodeId: "n-mirror", _sourceNodeName: "mirror-01" }),
      remoteRow({ id: "b", nodeId: "n-mirror", _sourceNodeName: "mirror-01" }),
      remoteRow({ id: "c", nodeId: "n-mirror", _sourceNodeName: "mirror-01" }),
    ];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(3);
    expect(new Set(merged.map((row) => row.id)).size).toBe(3);
  });

  it("keeps the local row's fields when a remote node reports the same project", () => {
    const local = [localRow({ id: "a", name: "Local Name", status: "paused" })];
    const remote = [remoteRow({ id: "a", name: "Remote Name", status: "errored", nodeId: "n-mirror" })];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: "a", name: "Local Name", status: "paused" });
    expect((merged[0] as { _sourceNodeName?: string })._sourceNodeName).toBeUndefined();
  });

  it("folds the mirrored report's availability into the survivor so node filters keep matching", () => {
    const local = [localRow({ id: "a" })];
    const remote = [remoteRow({ id: "a", nodeId: "n-mirror", _sourceNodeName: "mirror-01" })];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(mappingsOf(merged[0])).toEqual([
      { nodeId: "n-mirror", nodeName: "mirror-01", path: "/remote/a", available: true },
    ]);
  });

  it("keeps the row's own node assignment alongside the folded mirror availability", () => {
    const local = [localRow({ id: "a", nodeId: "n-assigned", path: "/assigned/a" })];
    const remote = [remoteRow({ id: "a", nodeId: "n-mirror", _sourceNodeName: "mirror-01" })];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(mappingsOf(merged[0])).toEqual([
      { nodeId: "n-assigned", path: "/assigned/a", available: true },
      { nodeId: "n-mirror", nodeName: "mirror-01", path: "/remote/a", available: true },
    ]);
  });

  it("preserves remote-only projects as their own entries with the source node tag", () => {
    const local = [localRow({ id: "a" })];
    const remote = [remoteRow({ id: "a", nodeId: "n-mirror" }), remoteRow({ id: "z", nodeId: "n-mirror", _sourceNodeName: "mirror-01" })];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(2);
    const remoteOnly = merged.find((row) => row.id === "z")!;
    expect(remoteOnly).toMatchObject({ _sourceNodeName: "mirror-01" });
    // A single-source remote row keeps the pre-fix shape: the client derives its one mapping from
    // the row's own nodeId + path, so no nodeMappings key is emitted.
    expect(mappingsOf(remoteOnly)).toBeUndefined();
  });

  it("folds two remote reporters of one id into one entry carrying both availabilities", () => {
    const local: LocalRow[] = [];
    const remote = [
      remoteRow({ id: "a", nodeId: "n-1", _sourceNodeName: "node-1" }),
      remoteRow({ id: "a", nodeId: "n-2", _sourceNodeName: "node-2", path: "/other/a" }),
    ];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(1);
    expect(mappingsOf(merged[0])).toEqual([
      { nodeId: "n-1", nodeName: "node-1", path: "/remote/a", available: true },
      { nodeId: "n-2", nodeName: "node-2", path: "/other/a", available: true },
    ]);
  });

  it("leaves a single-source local row byte-identical to the naive merge (no nodeMappings key)", () => {
    const local = [localRow({ id: "a", nodeId: "n-assigned" })];
    const remote: RemoteRow[] = [];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(1);
    expect(Object.keys(merged[0])).not.toContain("nodeMappings");
  });

  it("does not fold a report whose node and path equal the row's own assignment", () => {
    const local = [localRow({ id: "a", nodeId: "n-1", path: "/same/a" })];
    const remote = [remoteRow({ id: "a", nodeId: "n-1", path: "/same/a", _sourceNodeName: "node-1" })];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged).toHaveLength(1);
    // The client fallback derives exactly this one mapping from the row's own fields.
    expect(mappingsOf(merged[0])).toBeUndefined();
  });

  it("preserves order: local rows first, then remote-only rows in report order", () => {
    const local = [localRow({ id: "a" }), localRow({ id: "b" })];
    const remote = [
      remoteRow({ id: "a", nodeId: "n-mirror" }),
      remoteRow({ id: "z", nodeId: "n-mirror" }),
      remoteRow({ id: "y", nodeId: "n-mirror" }),
    ];

    const merged = mergeProjectListAcrossNodes(local, remote);

    expect(merged.map((row) => row.id)).toEqual(["a", "b", "z", "y"]);
  });

  it("never mutates its inputs", () => {
    const local = [localRow({ id: "a" })];
    const remote = [remoteRow({ id: "a", nodeId: "n-mirror" }), remoteRow({ id: "z", nodeId: "n-mirror" })];
    const localSnapshot = JSON.stringify(local);
    const remoteSnapshot = JSON.stringify(remote);

    mergeProjectListAcrossNodes(local, remote);

    expect(JSON.stringify(local)).toBe(localSnapshot);
    expect(JSON.stringify(remote)).toBe(remoteSnapshot);
  });

  it("answers an empty merge with an empty list", () => {
    expect(mergeProjectListAcrossNodes([], [])).toEqual([]);
  });
});