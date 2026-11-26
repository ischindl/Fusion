import { describe, expect, it } from "vitest";
import {
  findImmovableCarrierDependencies,
  ImmovableCarrierDependencyError,
  type CarrierWorkItemShape,
} from "../task-store/errors.js";

/*
FNXC:DependencyAdmission 2026-11-26-16:05 (RUFU-1232):
A dependency edge onto a card whose every live continuation is `held` with no scheduled wake and no lease
owner is an inherited deadlock, not a wait. Measured 2026-11-26T15:40Z on this board: 216 live task work
items are `held`, 212 of them `retry_after` NULL and `lease_owner` NULL, oldest authored 2026-09-10.

The classifier is asserted as behavior across every shape that must NOT refuse, because an over-strict
admission guard would block legitimate intake and be reverted — the refusals are only worth having while the
allows are proven.
*/

function item(patch: Partial<CarrierWorkItemShape> = {}): CarrierWorkItemShape {
  return { state: "held", retryAfter: null, leaseOwner: null, blockedReason: null, ...patch };
}

describe("findImmovableCarrierDependencies", () => {
  it("refuses a carrier whose only live continuation is held with no wake and no owner", () => {
    const carriers = findImmovableCarrierDependencies([
      ["RUFU-1043", [item({ blockedReason: "file-scope:RUFU-408" })]] as const,
    ]);
    expect(carriers).toEqual([{ taskId: "RUFU-1043", blockedReason: "file-scope:RUFU-408" }]);
  });

  it("refuses only when EVERY live row is parked: one runnable or running row releases the carrier", () => {
    const carriers = findImmovableCarrierDependencies([
      ["RUFU-7", [item(), item({ state: "runnable" })]] as const,
    ]);
    expect(carriers).toEqual([]);
  });

  it("allows a held row that carries a scheduled wake, and one that has a lease owner", () => {
    expect(findImmovableCarrierDependencies([
      ["RUFU-8", [item({ retryAfter: "2026-11-26T17:00:00.000Z" })]] as const,
    ])).toEqual([]);
    expect(findImmovableCarrierDependencies([
      ["RUFU-9", [item({ leaseOwner: "planning-continuation" })]] as const,
    ])).toEqual([]);
  });

  it("allows a dependency with no live work item at all: absence is not proof of a deadlock", () => {
    expect(findImmovableCarrierDependencies([["RUFU-10", []] as const])).toEqual([]);
    expect(findImmovableCarrierDependencies(new Map([["RUFU-11", undefined]]))).toEqual([]);
  });

  it("reports every offending carrier, not just the first", () => {
    const carriers = findImmovableCarrierDependencies([
      ["RUFU-1035", [item()]] as const,
      ["RUFU-1043", [item({ blockedReason: "dependency:RUFU-572" })]] as const,
    ]);
    expect(carriers.map((carrier) => carrier.taskId)).toEqual(["RUFU-1035", "RUFU-1043"]);
  });
});

describe("ImmovableCarrierDependencyError", () => {
  it("names the holder, its hold reason, and the remedy the creator can take", () => {
    const error = new ImmovableCarrierDependencyError("Fix the lease", [
      { taskId: "RUFU-1043", blockedReason: "file-scope:RUFU-408" },
    ]);
    expect(error.code).toBe("IMMOVABLE_CARRIER_DEPENDENCY");
    expect(error.message).toContain("RUFU-1043");
    expect(error.message).toContain("file-scope:RUFU-408");
    expect(error.message).toContain("WITHOUT that dependency");
  });

  it("still names the remedy when the hold carries no reason", () => {
    const error = new ImmovableCarrierDependencyError("Fix the lease", [
      { taskId: "RUFU-1035", blockedReason: null },
    ]);
    expect(error.message).toContain("held with no scheduled wake");
    expect(error.message).toContain("file the un-stucking work as its own card");
  });
});
