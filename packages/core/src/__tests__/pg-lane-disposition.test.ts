import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  formatPgLaneRefusal,
  formatPgLaneSkipNotice,
  PG_GATE_REQUIRE_EXECUTION_ENV,
  PG_LANE_NOT_PROBED,
  PG_TEST_SKIP_ENV,
  readPgLaneEnv,
  resolvePgLaneDisposition,
  type PgLaneProbeResult,
} from "../__test-utils__/pg-lane-disposition.js";
import type { PgProbeTarget } from "../__test-utils__/pg-startup-probe.js";

/*
FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
One boolean used to decide both "should this suite run?" and "is skipping free?", and that is how
`test:pg-gate` - the sole merge-blocking carrier of the transactional-handoff and task-lifecycle
invariants - reported `Tests 13 skipped (13)` with exit 0. Both directions of error are expensive, so
both are pinned here as a pure function over an injected probe:

- Under-refusing (the shipped defect): a carrier lane whose target refused must NOT land on `skip`.
  A skip there is a merge gate claiming green over invariants it never executed.
- Over-refusing (the regression to avoid): the ordinary unit and full-suite PG lanes skip today and
  must keep skipping, because a machine with no server is not a red build. RUFU-517's over-reporting
  lesson applies to dispositions too - 57 suites went dead once a lane got clever about availability.

No harness import anywhere in this file: the harness probes at MODULE LOAD, so importing it would make
every case below pay a live TCP handshake (AGENTS.md "Do Not Add Slow Tests"). The harness's own
selection is pinned structurally instead, at the bottom of this file.
*/

const TARGET: PgProbeTarget = {
  host: "127.0.0.1",
  port: 5432,
  user: "runner",
  database: "postgres",
  hasPassword: false,
};
const USABLE: PgLaneProbeResult = { usable: true, refused: false };
const REFUSED: PgLaneProbeResult = { usable: false, refused: true };
const UNREACHABLE: PgLaneProbeResult = { usable: false, refused: false };
const URL_BASE = "postgresql://127.0.0.1:5432";

const decide = (
  probe: PgLaneProbeResult,
  env: Record<string, string> = {},
  urlBase = URL_BASE,
) => resolvePgLaneDisposition({ env: { ...env }, urlBase, probe, target: TARGET });

describe("resolvePgLaneDisposition", () => {
  it("runs whenever this process can connect, marker or no marker", () => {
    for (const env of [{}, { [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" }]) {
      const decision = decide(USABLE, env);
      expect(decision.disposition).toBe("run");
      expect(decision.reasonCode).toBe("usable");
      expect(decision.available).toBe(true);
    }
  });

  it("keeps skipping in a non-blocking lane for every unusable reason, so a server-less box stays green", () => {
    for (const [probe, reasonCode] of [
      [REFUSED, "probe-refused"],
      [UNREACHABLE, "probe-unreachable"],
    ] as const) {
      const decision = decide(probe);
      expect(decision.disposition).toBe("skip");
      expect(decision.reasonCode).toBe(reasonCode);
      expect(decision.available).toBe(false);
    }
  });

  it("refuses in the sole blocking carrier lane instead of skipping the invariants away", () => {
    const marker = { [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" };
    for (const probe of [REFUSED, UNREACHABLE]) {
      const decision = decide(probe, marker);
      expect(decision.disposition).toBe("refuse");
      // `refuse` is not a skip wearing another name: only `skip` may register a skipped suite.
      expect(decision.disposition).not.toBe("skip");
      expect(decision.available).toBe(false, "a refused carrier lane never claims connectivity");
    }
  });

  it("treats an unset target URL as unusable in both lanes", () => {
    expect(decide(PG_LANE_NOT_PROBED, {}, "")).toMatchObject({
      disposition: "skip",
      reasonCode: "url-unset",
    });
    expect(
      decide(PG_LANE_NOT_PROBED, { [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" }, ""),
    ).toMatchObject({ disposition: "refuse", reasonCode: "url-unset" });
  });

  it("honours the opt-out as skip in either lane, which is why the wrapper must refuse it", () => {
    // The harness deliberately does not refuse here: FUSION_PG_TEST_SKIP=1 is a refusal to run DDL at
    // all, and disobeying it would break the flag's own contract. Countability lives one layer up -
    // scripts/assert-pg-gate-executed.mjs reads the resulting all-skipped report and refuses, naming
    // the flag. `available` still reports false, so nothing downstream provisions against the server.
    const skip = { [PG_TEST_SKIP_ENV]: "1" };
    expect(decide(REFUSED, skip)).toMatchObject({
      disposition: "skip",
      reasonCode: "explicit-skip",
      available: false,
    });
    expect(
      decide(REFUSED, { ...skip, [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" }),
    ).toMatchObject({ disposition: "skip", reasonCode: "explicit-skip" });
    expect(decide(USABLE, skip)).toMatchObject({ disposition: "skip", reasonCode: "explicit-skip" });
  });

  it("names a distinct reason for every input that can decide the lane", () => {
    const skip = { [PG_TEST_SKIP_ENV]: "1" };
    const reasons = [
      decide(USABLE).reasonCode,
      decide(REFUSED).reasonCode,
      decide(UNREACHABLE).reasonCode,
      decide(UNREACHABLE, skip).reasonCode,
      decide(UNREACHABLE, {}, "").reasonCode,
    ];
    expect(new Set(reasons).size).toBe(5);
  });

  it("echoes the probed target so the refusal sentence can name it", () => {
    expect(decide(REFUSED).target).toEqual(TARGET);
    expect(resolvePgLaneDisposition({ env: {}, urlBase: URL_BASE, probe: REFUSED }).target).toBeUndefined();
  });
});

describe("formatPgLaneRefusal", () => {
  it("names the reason, the endpoint, the role, the no-password cause and the remedy", () => {
    const refusal = formatPgLaneRefusal(
      decide(REFUSED, { [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" }),
    );
    expect(refusal).toContain("PG_GATE_LANE_REFUSED reason=probe-refused");
    expect(refusal).toContain("127.0.0.1:5432");
    expect(refusal).toContain('role "runner"');
    expect(refusal).toContain("carries no password");
    expect(refusal).toContain(PG_GATE_REQUIRE_EXECUTION_ENV);
    expect(refusal).toContain("pnpm pg:test:up");
    expect(refusal).toContain("FUSION_PG_TEST_URL_BASE");
    expect(refusal).toContain("docs/testing.md");
    expect(refusal).not.toMatch(/password=[^ ,]+/, "a refusal never echoes a credential");
  });

  it("never blames the missing password when the target URL did carry one", () => {
    const credentialed = decide(REFUSED, { [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" });
    const refusal = formatPgLaneRefusal({
      ...credentialed,
      target: { ...TARGET, hasPassword: true },
    });
    expect(refusal).not.toContain("carries no password");
    expect(refusal).toContain("PG_GATE_LANE_REFUSED reason=probe-refused");
  });
});

describe("formatPgLaneSkipNotice", () => {
  it("says the skip happened inside a blocking lane and that the wrapper will fail it", () => {
    const notice = formatPgLaneSkipNotice(
      decide(REFUSED, { [PG_TEST_SKIP_ENV]: "1", [PG_GATE_REQUIRE_EXECUTION_ENV]: "1" }),
    );
    expect(notice).toContain("PG_GATE_LANE_SKIP_REQUESTED_IN_BLOCKING_LANE");
    expect(notice).toContain(PG_TEST_SKIP_ENV);
    expect(notice).toContain(PG_GATE_REQUIRE_EXECUTION_ENV);
    expect(notice).toContain("reason=explicit-skip");
  });
});

describe("readPgLaneEnv", () => {
  it("reads only the literal 1, so a shell ${VAR:-} empty string is not a marker", () => {
    // The package script used to spell its env prefixes as "${VAR:-}", which puts an EMPTY STRING in
    // the child env. Treating that as set would have turned every ordinary run into a refusing carrier
    // lane - and every unit run with it.
    expect(readPgLaneEnv({ [PG_GATE_REQUIRE_EXECUTION_ENV]: "", [PG_TEST_SKIP_ENV]: "" })).toEqual({
      requireExecution: false,
      skipRequested: false,
    });
    expect(readPgLaneEnv({})).toEqual({ requireExecution: false, skipRequested: false });
    expect(readPgLaneEnv({ [PG_GATE_REQUIRE_EXECUTION_ENV]: "1", [PG_TEST_SKIP_ENV]: "1" })).toEqual({
      requireExecution: true,
      skipRequested: true,
    });
    expect(readPgLaneEnv({ [PG_GATE_REQUIRE_EXECUTION_ENV]: "true", [PG_TEST_SKIP_ENV]: "0" })).toEqual({
      requireExecution: false,
      skipRequested: false,
    });
  });
});

/*
 * Structural guard, not a comment assertion: `pgDescribe` may be ONLY `vitestDescribe` or
 * `vitestDescribe.skip`, because the zero-registered-tests failure `SqliteFinalRemoval` recorded is
 * what the `.skip` half exists to prevent, and `packages/cli/src/__tests__/extension-integration.test.ts`
 * calls `pgDescribe.skipIf`, which a custom wrapper would not carry. So the harness's SELECTION is
 * pinned as code: it must read the disposition, and it must not go back to reading `PG_AVAILABLE`.
 * `PG_AVAILABLE` itself stays exported and derived from the decision's `available`, which is the
 * unchanged "this process can connect" meaning that vitest-teardown's preflight and the DDL admission
 * seam depend on.
 */
describe("pg-test-harness wiring", () => {
  const harnessSource = readFileSync(
    new URL("../__test-utils__/pg-test-harness.ts", import.meta.url),
    "utf-8",
  );

  it("selects pgDescribe from the lane disposition and keeps only the two vitest values", () => {
    expect(harnessSource).toContain('PG_LANE.disposition === "skip"');
    expect(harnessSource).toContain("vitestDescribe.skip as typeof vitestDescribe");
    expect(harnessSource).not.toMatch(/pgDescribe[^;\n]*=\s*PG_AVAILABLE\b/);
  });

  it("keeps PG_AVAILABLE meaning only that this process can connect", () => {
    expect(harnessSource).toContain("export const PG_AVAILABLE = PG_LANE.available;");
    // The disposition module owns the probe; the harness passes its result in, so no test that wants
    // to decide the lane has to reach a network.
    expect(harnessSource).toContain("probe: pgProbe");
  });
});
