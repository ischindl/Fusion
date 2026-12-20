/*
FNXC:SchemaPhaseDisposition 2026-12-20-19:30 (RUFU-1324):
Unit-level proof that the startup-factory schema-phase line renders three distinct dispositions
— acquired / joined / nothing-to-do — from the two existing observation seams (per-boot advisory
lock request counters and the boot-verification burst coordinates). No database: the disposition
is a pure function of its inputs, so the assertion style matches the stall-attribution tests —
a fake input object per case, no verify callback, no server.

Boundary (stated in startup-factory.ts's FNXC block, restated here for the test reader): this is
the schema pass describing its own work, not in-flight phase enumeration (RUFU-988) and not the
runtime-start silence before the 600 s deadline (RUFU-1309). No phase token, no onBootStage
payload change, no SchemaMutationLockTimeoutError wording change.
*/
import { describe, expect, it } from "vitest";
import {
  describeSchemaPhaseDisposition,
  type SchemaPhaseDisposition,
} from "../../postgres/startup-factory.js";

function counts(sqliteMigrationState: number, schemaApplier: number) {
  return { sqliteMigrationState, schemaApplier };
}

describe("describeSchemaPhaseDisposition", () => {
  it("reports acquired when either advisory key was requested", () => {
    const cases: Array<{
      lockRequests: ReturnType<typeof counts>;
      joinedObserved: boolean;
      expected: SchemaPhaseDisposition;
    }> = [
      { lockRequests: counts(1, 0), joinedObserved: false, expected: "acquired" },
      { lockRequests: counts(0, 1), joinedObserved: false, expected: "acquired" },
      { lockRequests: counts(1, 1), joinedObserved: false, expected: "acquired" },
      // A joined boot that also requested a lock reports acquired — the lock request is the
      // stronger signal; the join only matters when no lock was requested.
      { lockRequests: counts(1, 0), joinedObserved: true, expected: "acquired" },
    ];
    for (const { lockRequests, joinedObserved, expected } of cases) {
      expect(describeSchemaPhaseDisposition({ lockRequests, joinedObserved }), JSON.stringify({ lockRequests, joinedObserved }))
        .toBe(expected);
    }
  });

  it("reports joined when a concurrent boot won the verification and no lock was requested", () => {
    expect(
      describeSchemaPhaseDisposition({
        lockRequests: counts(0, 0),
        joinedObserved: true,
      }),
    ).toBe("joined");
  });

  it("reports nothing-to-do when the lock-free probe found the schema healthy and no join happened", () => {
    expect(
      describeSchemaPhaseDisposition({
        lockRequests: counts(0, 0),
        joinedObserved: false,
      }),
    ).toBe("nothing-to-do");
  });

  it("renders three distinct values — a small number is never read as unchecked", () => {
    const rendered = new Set<SchemaPhaseDisposition>([
      describeSchemaPhaseDisposition({ lockRequests: counts(1, 1), joinedObserved: false }),
      describeSchemaPhaseDisposition({ lockRequests: counts(0, 0), joinedObserved: true }),
      describeSchemaPhaseDisposition({ lockRequests: counts(0, 0), joinedObserved: false }),
    ]);
    expect(rendered.size).toBe(3);
    expect([...rendered].sort()).toEqual(["acquired", "joined", "nothing-to-do"]);
  });
});
