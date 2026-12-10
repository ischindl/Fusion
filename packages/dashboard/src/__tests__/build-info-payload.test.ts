// @vitest-environment node
/*
FNXC:BuildIdentity 2026-12-10-20:15:
`/api/build-info` answers "which build is actually running?" for both halves of the split deployment.
The contract these cases pin:
  - the server identity is exactly the once-at-startup stamp the caller passes in (never re-read);
  - engine mode is evidence-shaped: an owned handle means embedded, an external marker or a live
    loopback probe means external, and nothing means none;
  - a live engine that never published its identity file reports buildVersion null ("unknown"),
    never the server's stamp and never a fabricated match;
  - an unreadable registry row withholds the engine identity only — the answer never throws.
*/
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeEngineBuildInfoFile } from "@fusion/core";
import { buildBuildInfoPayload, type ServerOptions } from "../server.js";

function optionsDouble(overrides: {
  engineHandle?: unknown;
  externalIds?: string[];
  projectPath?: string | null;
  registryThrows?: boolean;
  presenceLive?: boolean;
} = {}): ServerOptions {
  return {
    engineManager: {
      getEngine: vi.fn(() => overrides.engineHandle),
      getExternalEngineIds: vi.fn(() => new Set(overrides.externalIds ?? [])),
    } as never,
    centralCore: {
      getProject: vi.fn(async (id: string) => {
        if (overrides.registryThrows) throw new Error("REGISTRY_DOWN");
        if (!overrides.projectPath) return undefined;
        return { id, path: overrides.projectPath, status: "active" };
      }),
    } as never,
    enginePresenceProbe: vi.fn(async () => overrides.presenceLive ?? false),
  } as unknown as ServerOptions;
}

describe("buildBuildInfoPayload", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fusion-build-info-route-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("answers none with null engine identity when no project is in scope", async () => {
    const payload = await buildBuildInfoPayload(undefined, optionsDouble(), "abc1234-def5678");
    expect(payload.server.buildVersion).toBe("abc1234-def5678");
    expect(payload.server.pid).toBe(process.pid);
    expect(Number.isFinite(Date.parse(payload.server.startedAt))).toBe(true);
    expect(payload.engine.mode).toBe("none");
    expect(payload.engine.buildVersion).toBeNull();
    expect(payload.engine.pid).toBeNull();
    expect(payload.engine.startedAt).toBeNull();
    expect(payload.engine.projectId).toBeNull();
  });

  it("reports the embedded engine as the server identity itself", async () => {
    const payload = await buildBuildInfoPayload(
      "proj_a",
      optionsDouble({ engineHandle: {}, presenceLive: false, projectPath: dir }),
      "abc1234-def5678",
    );
    expect(payload.engine.mode).toBe("embedded");
    expect(payload.engine.buildVersion).toBe("abc1234-def5678");
    expect(payload.engine.pid).toBe(process.pid);
    expect(payload.engine.projectId).toBe("proj_a");
  });

  it("quotes the published identity file for an externally owned engine", async () => {
    // The engine process published its claim beside its singleton lock.
    const published = writeEngineBuildInfoFile(dir, "proj_a");
    expect(published).not.toBeNull();

    const payload = await buildBuildInfoPayload(
      "proj_a",
      optionsDouble({ externalIds: ["proj_a"], projectPath: dir }),
      "server999-11111111",
    );
    expect(payload.engine.mode).toBe("external");
    expect(payload.engine.buildVersion).toBe(published!.buildVersion);
    expect(payload.engine.pid).toBe(process.pid); // the publishing test process IS the stand-in engine
    expect(payload.server.buildVersion).toBe("server999-11111111");
  });

  it("reports unknown — never a match — for a live engine that never published", async () => {
    const payload = await buildBuildInfoPayload(
      "proj_a",
      optionsDouble({ presenceLive: true, projectPath: dir }), // dir has NO engine-build-info.json
      "abc1234-def5678",
    );
    expect(payload.engine.mode).toBe("external");
    expect(payload.engine.buildVersion).toBeNull();
    expect(payload.engine.pid).toBeNull();
    // The server identity must NOT be laundered into the engine slot.
    expect(payload.engine.buildVersion).not.toBe(payload.server.buildVersion);
  });

  it("never throws on an unreadable registry row and still answers the server identity", async () => {
    const payload = await buildBuildInfoPayload(
      "proj_a",
      optionsDouble({ registryThrows: true, presenceLive: true, projectPath: null }),
      "abc1234-def5678",
    );
    expect(payload.server.buildVersion).toBe("abc1234-def5678");
    expect(payload.engine.mode).toBe("external"); // the loopback probe is machine-local, registry-independent
    expect(payload.engine.buildVersion).toBeNull(); // no provable path -> no claim
  });

  it("answers none when nothing proves an engine for the project", async () => {
    const payload = await buildBuildInfoPayload(
      "proj_a",
      optionsDouble({ presenceLive: false, projectPath: dir }),
      "abc1234-def5678",
    );
    expect(payload.engine.mode).toBe("none");
    expect(payload.engine.buildVersion).toBeNull();
  });
});