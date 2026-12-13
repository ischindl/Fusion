/**
 * FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
 * Pure differ contract for agent config revisions. RUFU-1116 requires that a
 * single-knob change inside a nested object yields one entry naming that key
 * with two scalar values (AC2), that untouched siblings appear in no entry, and
 * that a same-key-set-different-insertion-order change yields zero entries
 * (the old whole-blob JSON.stringify compare reported an order change as a
 * false diff). This suite pins the differ alone; persisted-row attribution is
 * proven in postgres/agent-config-revision-actor.pg.test.ts.
 */
import { describe, it, expect } from "vitest";
import {
  diffConfigSnapshots,
  type AgentConfigSnapshot,
  type RevisionFieldDiff,
} from "../types.js";
import { diffConfigurationSnapshots } from "../async-stores/async-configuration-revision-store.js";

function snapshot(overrides: Partial<AgentConfigSnapshot> = {}): AgentConfigSnapshot {
  return {
    name: "agent",
    roles: ["custom"],
    role: "custom",
    metadata: {},
    ...overrides,
  };
}

function fieldsOf(diffs: RevisionFieldDiff[]): string[] {
  return diffs.map((diff) => diff.field);
}

describe("diffConfigSnapshots key-level granularity (RUFU-1116)", () => {
  it("yields exactly one entry naming runtimeConfig.heartbeatIntervalMs with two scalars (AC2)", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { enabled: true, heartbeatIntervalMs: 3600000 } }),
      snapshot({ runtimeConfig: { enabled: true, heartbeatIntervalMs: 600000 } }),
    );
    expect(diffs).toEqual([
      { field: "runtimeConfig.heartbeatIntervalMs", oldValue: 3600000, newValue: 600000 },
    ]);
  });

  it("keeps untouched siblings out of every entry", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { enabled: true, heartbeatIntervalMs: 3600000, messageResponseMode: "immediate" } }),
      snapshot({ runtimeConfig: { enabled: true, heartbeatIntervalMs: 600000, messageResponseMode: "immediate" } }),
    );
    expect(fieldsOf(diffs)).toEqual(["runtimeConfig.heartbeatIntervalMs"]);
    const serialized = JSON.stringify(diffs);
    expect(serialized).not.toContain("enabled");
    expect(serialized).not.toContain("messageResponseMode");
  });

  it("yields two entries for a two-key change, sorted by key", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { a: 1, b: 2, z: 3 } }),
      snapshot({ runtimeConfig: { a: 9, b: 8, z: 3 } }),
    );
    expect(fieldsOf(diffs)).toEqual(["runtimeConfig.a", "runtimeConfig.b"]);
  });

  it("records an added key and a removed key each as one named entry", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { kept: 1, gone: 2 } }),
      snapshot({ runtimeConfig: { kept: 1, added: 3 } }),
    );
    expect(diffs).toEqual([
      { field: "runtimeConfig.added", oldValue: undefined, newValue: 3 },
      { field: "runtimeConfig.gone", oldValue: 2, newValue: undefined },
    ]);
  });

  it("falls back to the parent entry when a side is not a plain object (object to scalar)", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { heartbeatIntervalMs: 600000 } }),
      snapshot({ runtimeConfig: "flat" as unknown as Record<string, unknown> }),
    );
    expect(diffs).toEqual([
      { field: "runtimeConfig", oldValue: { heartbeatIntervalMs: 600000 }, newValue: "flat" },
    ]);
  });

  it("falls back to the parent entry when the field is absent on one side", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ metadata: {} }),
      snapshot({ metadata: undefined, runtimeConfig: { enabled: false } }),
    );
    expect(diffs).toEqual([
      { field: "runtimeConfig", oldValue: undefined, newValue: { enabled: false } },
      { field: "metadata", oldValue: {}, newValue: undefined },
    ]);
  });

  it("never descends arrays: a changed array yields the parent entry", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ metadata: { tags: ["a", "b"] } }),
      snapshot({ metadata: { tags: ["a", "c"] } }),
    );
    expect(diffs).toEqual([
      { field: "metadata.tags", oldValue: ["a", "b"], newValue: ["a", "c"] },
    ]);
  });

  it("emits ZERO diffs for a same-key-set-different-insertion-order change", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ runtimeConfig: { enabled: true, heartbeatIntervalMs: 600000, maxConcurrentRuns: 2 } }),
      snapshot({ runtimeConfig: { maxConcurrentRuns: 2, heartbeatIntervalMs: 600000, enabled: true } }),
    );
    expect(diffs).toEqual([]);
  });

  it("recurses up to 3 path segments (permissionPolicy.rules.<key>) and stops at the segment bound", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ permissionPolicy: { presetId: "strict", rules: { execute: true, propose: false } } }),
      snapshot({ permissionPolicy: { presetId: "strict", rules: { execute: false, propose: false } } }),
    );
    expect(diffs).toEqual([
      { field: "permissionPolicy.rules.execute", oldValue: true, newValue: false },
    ]);
  });

  it("stops descending beyond 3 segments and records the parent value", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ metadata: { a: { b: { c: { d: 1 } } } } }),
      snapshot({ metadata: { a: { b: { c: { d: 2 } } } } }),
    );
    // Path metadata.a.b reaches the 3-segment bound; its object values are compared as leaves.
    expect(diffs).toEqual([
      { field: "metadata.a.b", oldValue: { c: { d: 1 } }, newValue: { c: { d: 2 } } },
    ]);
  });

  it("reports scalar top-level fields unchanged in shape", () => {
    const diffs = diffConfigSnapshots(
      snapshot({ name: "old", soul: "s1" }),
      snapshot({ name: "new", soul: "s1" }),
    );
    expect(diffs).toEqual([{ field: "name", oldValue: "old", newValue: "new" }]);
  });

  it("leaves the sibling settings differ (diffConfigurationSnapshots) byte-identical: whole-object entries only", () => {
    // Non-regression: RUFU-1116 must not touch the settings/routine revision artifact.
    const diffs = diffConfigurationSnapshots(
      { nested: { a: 1, b: 2 } },
      { nested: { a: 9, b: 2 } },
    );
    expect(diffs).toEqual([
      { field: "nested", oldValue: { a: 1, b: 2 }, newValue: { a: 9, b: 2 } },
    ]);
  });
});