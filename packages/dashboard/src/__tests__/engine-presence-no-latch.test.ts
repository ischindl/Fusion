/**
 * RUFU-1185 — the engine-presence flag has NO LATCH: it falls and rises on its own.
 *
 * The measured 2026-11-23 defect was not a latched boolean in the dashboard — `createHealthSnapshot`
 * re-evaluates every 20 s — it was evidence that never came back: the manager-free arm asked only a
 * loopback address recomputed from `os.tmpdir()`, a namespace the board and the engine can disagree
 * about, so the answer stayed `false` forever while the engine answered 200 and kept working. This
 * suite drives the REAL `createServer` route on fake timers so the snapshot cadence is exercised,
 * and asserts the four properties that exclude every latch shape:
 *
 *   (a) no evidence  -> `available:false` with a reason naming that;
 *   (b) the engine's heartbeat appears -> `true` within one refresh cycle plus the probe bound;
 *   (c) the heartbeat stops being refreshed -> `false` again once past the stale bound;
 *   (d) consecutive refreshes each re-probe (the probe call count grows per advance), which is the
 *       assertion that rules out a cached/latched verdict;
 *
 * plus the measured production shape end to end (socket probe permanently false, fresh heartbeat —
 * the tmpdir-namespace divergence) and the two-board read-only state (both readers answer true,
 * neither mutates the heartbeat bytes, the singleton, or leaves a resurrecting timer behind).
 */
// @vitest-environment node

import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, TaskStore } from "@fusion/core";
import { createServer } from "../server.js";
import { request } from "../test-request.js";
import {
  ENGINE_HEARTBEAT_STALE_MS,
  type EnginePresenceProbe,
} from "../engine-presence.js";
import { HEALTH_SNAPSHOT_REFRESH_MS } from "../health-snapshot.js";

const PROJECT = "proj_no_latch";
const HEARTBEAT_FILENAME = join(".fusion", "engine-heartbeat.json");

/*
Registry double for `project-store-resolver` — same family as `ui-only-engine-liveness.test.ts`:
`getOrCreateProjectStore` throws on purpose, because a liveness answer that tried to open a project
store must fail the suite loudly instead of succeeding by opening what it was only to observe.
*/
const registry: { entries: Array<{ projectId: string; store: TaskStore }> } = { entries: [] };

vi.mock("../project-store-resolver.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../project-store-resolver.js")>();
  return {
    ...actual,
    listRegisteredProjectStores: vi.fn(() => registry.entries),
    getOrCreateProjectStore: vi.fn(() => {
      throw new Error("LIVENESS_MUST_NOT_OPEN_A_PROJECT_STORE");
    }),
  };
});

/** Registered-store double: EventEmitter (route registrars attach listeners) + a real working dir. */
function storeDouble(workingDir: string): TaskStore {
  return Object.assign(new EventEmitter(), { getRootDir: () => workingDir }) as unknown as TaskStore;
}

/** The minimal launch store a health route needs; same double family as the heap-ceiling suite. */
class MockStore extends EventEmitter {
  constructor(private rootDir: string) {
    super();
  }
  getRootDir(): string {
    return this.rootDir;
  }
  getFusionDir(): string {
    return join(this.rootDir, ".fusion");
  }
  getAsyncLayer = vi.fn(() => ({
    db: {
      update: vi.fn(() => ({
        set: vi.fn(() => ({
          where: vi.fn(() => ({ returning: vi.fn(async () => []) })),
        })),
      })),
    },
    healthDb: {},
  }));
  getSettings = vi.fn(async () => this.getSettingsFast());
  getSettingsFast = vi.fn(async (): Promise<Settings> => ({}) as Settings);
  getTaskWorkflowSelection = vi.fn(() => undefined);
  getWorkflowDefinition = vi.fn(async () => undefined);
  getWorkflowSettingValues = vi.fn(() => ({}));
  getWorkflowSettingsProjectId = vi.fn(() => "default");
  getProjectScopedPluginMcpServers = vi.fn(async () => []);
  listTasks = vi.fn(async () => []);
  recordRunAuditEvent = vi.fn();
}

function writeHeartbeat(workingDir: string, overrides: Record<string, unknown> = {}): string {
  mkdirSync(join(workingDir, ".fusion"), { recursive: true });
  const path = join(workingDir, HEARTBEAT_FILENAME);
  writeFileSync(
    path,
    `${JSON.stringify({
      projectId: PROJECT,
      pid: 4242,
      socketPath: "",
      tmpdir: tmpdir(),
      at: new Date().toISOString(),
      ...overrides,
    })}\n`,
  );
  return path;
}

async function getEngine(app: ReturnType<typeof createServer>) {
  const res = await request(app, "GET", "/api/health");
  return (res.body as { engine?: { available?: boolean; reason?: string } }).engine ?? {};
}

/** Boot a manager-free server and let its first snapshot evaluation land. */
async function bootServer(rootDir: string, probe: EnginePresenceProbe) {
  const app = createServer(new MockStore(rootDir) as unknown as TaskStore, {
    noAuth: true,
    enginePresenceProbe: probe,
  } as never);
  // Let the boot evaluation (kicked by `healthSnapshot.start()`) settle on the fake clock.
  await vi.advanceTimersByTimeAsync(0);
  return app;
}

let projectDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  registry.entries = [];
  projectDir = mkdtempSync(join(tmpdir(), "fusion-no-latch-"));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(projectDir, { recursive: true, force: true });
});

describe("engine presence has no latch (RUFU-1185)", () => {
  it("(a) no evidence gives available:false with a reason naming that, and stays there until evidence appears", async () => {
    // A registered project directory with no heartbeat file: candidates exist, nothing proves liveness.
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    const probe = vi.fn(async () => false);
    const app = await bootServer(projectDir, probe);

    let engine = await getEngine(app);
    expect(engine.available).toBe(false);
    expect(engine.reason).toBe("no-evidence");

    // A second refresh with still-no evidence keeps the same honest answer (and re-probed, see (d)).
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS);
    engine = await getEngine(app);
    expect(engine.available).toBe(false);
    expect(engine.reason).toBe("no-evidence");
  });

  it("(b) a heartbeat appearing rises to true within one refresh cycle plus the probe bound", async () => {
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    const probe = vi.fn(async () => false);
    const app = await bootServer(projectDir, probe);

    expect((await getEngine(app)).available).toBe(false);

    // The engine comes back: it publishes its heartbeat. The NEXT snapshot refresh must carry it —
    // one refresh cycle plus slack for the probe bound; no process restart, no human action.
    writeHeartbeat(projectDir);
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS + 1_000);

    const engine = await getEngine(app);
    expect(engine.available).toBe(true);
    expect(engine.reason).toBe("heartbeat");
  });

  it("(c) a heartbeat that stops being refreshed falls back to false once past the stale bound", async () => {
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    const probe = vi.fn(async () => false);
    const app = await bootServer(projectDir, probe);

    writeHeartbeat(projectDir);
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS + 1_000);
    expect((await getEngine(app)).available).toBe(true);

    // The engine dies: nobody rewrites the heartbeat. Past the stale bound the next refresh must
    // drop the flag — this is the direction that lets an operator trust the banner clearing.
    await vi.advanceTimersByTimeAsync(ENGINE_HEARTBEAT_STALE_MS + HEALTH_SNAPSHOT_REFRESH_MS + 1_000);
    const engine = await getEngine(app);
    expect(engine.available).toBe(false);
    expect(engine.reason).toBe("no-evidence");
  });

  it("(d) consecutive refreshes each re-probe — the probe call count grows, ruling out a latch", async () => {
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    const probe = vi.fn(async () => false);
    const app = await bootServer(projectDir, probe);

    const afterBoot = probe.mock.calls.length;
    expect(afterBoot).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS);
    const afterFirstRefresh = probe.mock.calls.length;
    expect(afterFirstRefresh).toBeGreaterThan(afterBoot);

    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS);
    const afterSecondRefresh = probe.mock.calls.length;
    expect(afterSecondRefresh).toBeGreaterThan(afterFirstRefresh);

    // And a third cycle proves the growth is per refresh, not one burst.
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS);
    expect(probe.mock.calls.length).toBeGreaterThan(afterSecondRefresh);
  });

  /*
  FNXC:EngineHeartbeat 2026-12-13-15:32 (RUFU-1185):
  The measured 2026-11-23 production shape end to end through the real route: the board's socket
  probe for the project id returns false on EVERY call (its tmpdir namespace disagrees with the
  engine's — the M1 mechanism), the heartbeat in the jointly reachable project directory is fresh,
  and `engine.available` must be true with the heartbeat/address reason. Pre-fix this suite shape
  answered false on every refresh forever.
  */
  it("(M1) measured 2026-11-23 production shape: socket probe permanently false + fresh heartbeat answers available:true", async () => {
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    // The socket probe NEVER answers true — the pre-fix evidence source is permanently blind.
    const probe = vi.fn(async () => false);
    const app = await bootServer(projectDir, probe);

    writeHeartbeat(projectDir, { socketPath: join(projectDir, "fusion-engine-published.sock") });
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS + 1_000);

    const engine = await getEngine(app);
    expect(engine.available).toBe(true);
    // The published address does not connect (its namespace is unreachable from this process), so
    // the fresh record itself is the proof — the reason names it.
    expect(engine.reason).toBe("heartbeat");
    expect(probe.mock.calls.length).toBeGreaterThan(0);
  });

  it("two manager-free boards on one working directory both answer true and neither mutates the heartbeat", async () => {
    registry.entries = [{ projectId: PROJECT, store: storeDouble(projectDir) }];
    const probeA = vi.fn(async () => false);
    const probeB = vi.fn(async () => false);
    const path = writeHeartbeat(projectDir);
    const bytesBefore = readFileSync(path, "utf-8");

    const appA = await bootServer(projectDir, probeA);
    const appB = await bootServer(projectDir, probeB);
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS + 1_000);

    expect((await getEngine(appA)).available).toBe(true);
    expect((await getEngine(appB)).available).toBe(true);

    // Read-only readers: no unlink, no rewrite, no resurrecting timer. The bytes are identical and
    // the file is still there after several refresh cycles on both servers.
    await vi.advanceTimersByTimeAsync(HEALTH_SNAPSHOT_REFRESH_MS * 2);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(bytesBefore);
    // Both readers kept probing (observation, not ownership).
    expect(probeA.mock.calls.length).toBeGreaterThan(0);
    expect(probeB.mock.calls.length).toBeGreaterThan(0);
  });
});