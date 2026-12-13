/**
 * RUFU-938 / RUFU-1185 — the manager-free engine-presence reader, pinned at its own seam.
 *
 * A `--no-engine` dashboard beside a live engine host reported "no engine" because its only liveness
 * source was a manager it does not have (RUFU-938), and then reported it FOREVER after an engine
 * restart because the one artifact it read — the singleton socket address recomputed from
 * `os.tmpdir()` — lives in an env-derived namespace the two processes can disagree about (RUFU-1185,
 * measured 2026-11-23: `engine.available:false` for >45 min while the engine answered 200 and kept
 * working). This module is the replacement signal, and its contract has three halves that must both
 * be testable:
 *
 *   1. it may never turn a failed or absent observation into a live claim (fail closed);
 *   2. it may never do anything except observe — the split deployment dies the moment a UI-only host
 *      starts a second engine for a project another process already owns, or rewrites the heartbeat
 *      it reads as its own proof;
 *   3. a fresh heartbeat in the jointly reachable project directory proves liveness even when the
 *      socket probe for that project id returns false — the M1 divergence, stated as a test name.
 *
 * Half (1) and (3) are covered behaviorally below. Half (2) is covered by a call-count assertion here
 * plus a call-site guard in `engine-presence-no-start-guard.test.ts`; the engine package's own suite
 * (`packages/engine/src/__tests__/engine-singleton-lock.test.ts`,
 * `engine-singleton-heartbeat.test.ts`) proves the underlying primitives take neither singleton guard
 * and bind nothing.
 */
// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import {
  anyEngineSingletonLive,
  createPresenceCandidateReader,
  dedupePresenceCandidates,
  ENGINE_HEARTBEAT_STALE_MS,
  isEngineSingletonLive,
  resolveEnginePresenceEvidence,
  type EngineHeartbeatRecord,
} from "../engine-presence.js";

function heartbeat(overrides: Partial<EngineHeartbeatRecord> = {}): EngineHeartbeatRecord {
  return {
    projectId: "proj_a",
    pid: 4242,
    socketPath: "",
    tmpdir: "/some/tmpdir",
    at: new Date().toISOString(),
    ...overrides,
  };
}

describe("isEngineSingletonLive", () => {
  it("passes the project id through and reports what the probe saw", async () => {
    const probe = vi.fn(async () => true);
    await expect(isEngineSingletonLive("proj_aaa", probe)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledWith("proj_aaa");
  });

  it("reports not-live for a throwing, non-boolean, or unnamed project", async () => {
    const throwing = vi.fn(async () => {
      throw new Error("PROBE_MUST_NOT_FAIL_THE_CALLER");
    });
    // A host whose probe resolves something that is not the literal `true` proved nothing.
    const notABoolean = vi.fn(async () => undefined as unknown as boolean);

    await expect(isEngineSingletonLive("proj_aaa", throwing)).resolves.toBe(false);
    await expect(isEngineSingletonLive("proj_aaa", notABoolean)).resolves.toBe(false);

    // An unnamed project names no address, so nothing is even asked.
    const neverAsked = vi.fn(async () => true);
    await expect(isEngineSingletonLive(undefined, neverAsked)).resolves.toBe(false);
    await expect(isEngineSingletonLive("", neverAsked)).resolves.toBe(false);
    expect(neverAsked).not.toHaveBeenCalled();
  });
});

describe("resolveEnginePresenceEvidence — the three evidence arms", () => {
  it("proves liveness through the socket arm alone", async () => {
    const probe = vi.fn(async (id: string) => id === "proj_live");
    const readHeartbeat = vi.fn(() => null);
    await expect(
      resolveEnginePresenceEvidence(["proj_dead", "proj_live"], {
        probe,
        readHeartbeat,
      }),
    ).resolves.toEqual({ available: true, reason: "socket" });
  });

  /*
  FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
  The measured 2026-11-23 production shape, stated as its own test name: the board's socket probe for
  the project id returns FALSE (its tmpdir namespace disagrees with the engine's, or the socket file
  is invisible to it), while the engine's heartbeat in the jointly reachable project directory is
  fresh. Pre-fix this candidate answered false forever; the heartbeat arm must prove it live.
  */
  it("M1 divergence: a fresh heartbeat proves liveness while the socket probe for that project id returns false", async () => {
    const probe = vi.fn(async () => false);
    const readHeartbeat = vi.fn(() => heartbeat({ projectId: "proj_a" }));
    const probeAddress = vi.fn(async () => false);

    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat,
        probeAddress,
      }),
    ).resolves.toEqual({ available: true, reason: "heartbeat" });
    expect(probe).toHaveBeenCalledWith("proj_a");
    expect(readHeartbeat).toHaveBeenCalledWith("/repo");
  });

  it("proves liveness through a heartbeat whose published socketPath is a live listener in a DIFFERENT tmpdir", async () => {
    // The engine bound its address under ITS tmpdir; the board recomputes a different one. The
    // published address is the one that accepts a connection, so it is the stronger proof.
    const probe = vi.fn(async () => false);
    const readHeartbeat = vi.fn(() =>
      heartbeat({ socketPath: "/other-tmpdir/fusion-engine-abc123.sock" }),
    );
    const probeAddress = vi.fn(async (address: string) => address === "/other-tmpdir/fusion-engine-abc123.sock");

    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat,
        probeAddress,
      }),
    ).resolves.toEqual({ available: true, reason: "published-address" });
    expect(probeAddress).toHaveBeenCalledWith("/other-tmpdir/fusion-engine-abc123.sock");
  });

  it("a heartbeat older than ENGINE_HEARTBEAT_STALE_MS proves nothing", async () => {
    const now = 1_000_000;
    const stale = heartbeat({ at: new Date(now - ENGINE_HEARTBEAT_STALE_MS - 1).toISOString() });
    const probe = vi.fn(async () => false);
    const probeAddress = vi.fn(async () => true); // even a connectable published address cannot rescue a stale record

    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat: () => stale,
        probeAddress,
        now: () => now,
      }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });
    // The address arm is not even spent on a record the freshness judgment already refused.
    expect(probeAddress).not.toHaveBeenCalled();
  });

  it("a heartbeat exactly at the stale bound still proves liveness (boundary is > stale, not >= stale)", async () => {
    const now = 1_000_000;
    const atBound = heartbeat({ at: new Date(now - ENGINE_HEARTBEAT_STALE_MS).toISOString() });

    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe: async () => false,
        readHeartbeat: () => atBound,
        now: () => now,
      }),
    ).resolves.toEqual({ available: true, reason: "heartbeat" });
  });

  it("a malformed or unreadable heartbeat proves nothing and never throws", async () => {
    const probe = vi.fn(async () => false);
    // Reader resolves null (malformed / missing / project-less).
    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat: () => null,
      }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });

    // Reader throws (hostile filesystem).
    const throwing = vi.fn(() => {
      throw new Error("EIO: read failed");
    });
    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat: throwing,
      }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });
  });

  it("treats a hostile probe as no evidence, never as a live engine", async () => {
    const probe = vi.fn(async () => {
      throw new Error("PROBE_MUST_NOT_FAIL_HEALTH");
    });
    const readHeartbeat = vi.fn(() => heartbeat());
    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat,
      }),
    ).resolves.toEqual({ available: true, reason: "heartbeat" });

    // With no heartbeat either, the hostile probe leaves nothing to prove.
    await expect(
      resolveEnginePresenceEvidence([{ projectId: "proj_a", workingDir: "/repo" }], {
        probe,
        readHeartbeat: () => null,
      }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });
  });

  it("distinguishes no-candidates (nothing to ask) from no-evidence (asked and got nothing)", async () => {
    const probe = vi.fn(async () => false);
    const readHeartbeat = vi.fn(() => null);

    await expect(
      resolveEnginePresenceEvidence([], { probe, readHeartbeat }),
    ).resolves.toEqual({ available: false, reason: "no-candidates" });
    expect(probe).not.toHaveBeenCalled();
    expect(readHeartbeat).not.toHaveBeenCalled();

    await expect(
      resolveEnginePresenceEvidence(["proj_a"], { probe, readHeartbeat }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });
  });

  it("does not let one hostile candidate erase another candidate's proof", async () => {
    const probe = vi.fn(async (id: string) => {
      if (id === "proj_hostile") throw new Error("unreadable address");
      return id === "proj_live";
    });
    await expect(
      resolveEnginePresenceEvidence(["proj_hostile", "proj_live"], { probe, readHeartbeat: () => null }),
    ).resolves.toEqual({ available: true, reason: "socket" });
  });

  it("asks about each candidate once, deduped and trimmed", async () => {
    const probe = vi.fn(async () => false);
    await expect(
      resolveEnginePresenceEvidence(["proj_a", " proj_a ", "", "proj_b"], { probe, readHeartbeat: () => null }),
    ).resolves.toEqual({ available: false, reason: "no-evidence" });
    expect(probe.mock.calls.map(([id]) => id)).toEqual(["proj_a", "proj_b"]);
  });

  it("touches nothing when there is nothing to ask", async () => {
    const probe = vi.fn(async () => true);
    const readHeartbeat = vi.fn(() => heartbeat());
    await expect(
      anyEngineSingletonLive([], { probe, readHeartbeat }),
    ).resolves.toBe(false);
    expect(probe).not.toHaveBeenCalled();
    expect(readHeartbeat).not.toHaveBeenCalled();
  });
});

describe("createPresenceCandidateReader", () => {
  it("unions the already-known project identities and carries working dirs", async () => {
    const read = createPresenceCandidateReader({
      listRegisteredCandidates: () => [
        { projectId: "proj_registered", workingDir: "/repo-registered" },
        "proj_a",
      ],
      resolveDefaultProjectId: async () => "proj_a",
      resolveLaunchWorkingDir: () => "/repo-launch",
    });
    // The registered entry keeps its own working dir; the default-project candidate gains the launch
    // store's dir; the pre-existing registered entry is deduped (first sighting wins, later dirs only
    // fill a missing dir).
    await expect(read()).resolves.toEqual([
      { projectId: "proj_registered", workingDir: "/repo-registered" },
      { projectId: "proj_a", workingDir: "/repo-launch" },
    ]);
  });

  it("degrades to what it can read instead of failing the liveness question", async () => {
    const read = createPresenceCandidateReader({
      listRegisteredCandidates: () => {
        throw new Error("registry unreadable");
      },
      resolveDefaultProjectId: async () => "proj_default",
    });
    await expect(read()).resolves.toEqual([{ projectId: "proj_default" }]);

    const nothing = createPresenceCandidateReader({});
    await expect(nothing()).resolves.toEqual([]);
  });
});

describe("dedupePresenceCandidates", () => {
  it("drops blanks and non-strings rather than probing a blank address", () => {
    expect(
      dedupePresenceCandidates([
        "a",
        "a",
        "  ",
        "",
        undefined,
        null,
        3 as unknown as string,
      ]),
    ).toEqual([{ projectId: "a" }]);
  });

  it("merges a dir-carrying sighting into an earlier dir-less one for the same id", () => {
    expect(
      dedupePresenceCandidates([
        { projectId: "a" },
        { projectId: " a ", workingDir: "/repo" },
      ]),
    ).toEqual([{ projectId: "a", workingDir: "/repo" }]);
  });
});