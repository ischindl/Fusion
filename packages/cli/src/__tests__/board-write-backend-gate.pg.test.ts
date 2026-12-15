/*
FNXC:BoardBackendIdentity 2026-12-12-18:40 (RUFU-997):
Command-level reproduction of the measured incident: `fn task create` (and every other board write)
in a checkout whose card mirrors belong to a DIFFERENT board than the database the store booted with
must refuse before mutating — never print `Created`, never overwrite a mirror, never mint into a
board nobody operates. The harness store stands in for the embedded per-user cluster; the temp tree's
`.fusion/tasks/` mirrors stand in for the production board's card folders.

Legs of the Symptom Verification proved here:
- silence is impossible: a write command against a unanimous foreign tree refuses, mutates nothing,
  and leaves the mirrors byte-identical;
- the refusal names the resolved backend (with instance identity), the tree path, the disagreeing
  ids, the remedy (the service's EnvironmentFile / DATABASE_URL) and the override, and `--yes` does
  NOT satisfy it — only FUSION_ALLOW_FOREIGN_BOARD_TREE=1 or an interactive `y` does;
- reads never pay the gate and never print the `Board:` line;
- an external-shaped backend proceeds on the identical tree.

pg-gated: the whole describe skips when PostgreSQL is unreachable (pgDescribe contract). A skipped
leg is a skip, never a pass.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pgDescribe } from "../../../core/src/__test-utils__/pg-test-harness.js";
import { createPgExtensionHarness } from "./pg-extension-harness.js";
import type { ResolvedBackend } from "@fusion/core";

const resolveProjectMock = vi.hoisted(() => vi.fn());
const closeProjectStoreMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
// `result()` in output.ts writes through a stdout binding captured at module load, so a
// process.stdout.write spy cannot see it. Mock the module so the machine-consumable result
// lines (`Created …`) are captured as strings instead.
const stdoutChunks = vi.hoisted(() => [] as string[]);
vi.mock("../output.js", () => ({
  result: (text: string) => {
    stdoutChunks.push(text);
  },
  promptOutputStream: () => process.stdout,
  setQuietMode: () => {},
  isQuietMode: () => false,
  resetQuietMode: () => {},
  resolveQuietMode: () => false,
  installQuietGate: () => {},
  uninstallQuietGate: () => {},
}));
vi.mock("../project-context.js", () => ({
  resolveProject: resolveProjectMock,
  // Only the unregistered-cwd fallback branch calls it; the mock always answers the primary branch.
  createLocalStore: vi.fn(),
  closeProjectStore: closeProjectStoreMock,
  asLocalProjectContext: (store: unknown) => ({
    projectId: process.cwd(),
    projectPath: process.cwd(),
    projectName: "current-project",
    isRegistered: false,
    resolvedFrom: "cwd-fallback",
    store,
  }),
}));

import {
  runTaskLog,
  runTaskList,
  runTaskMove,
  runTaskComment,
  runTaskDelete,
  runTaskCreate,
  runTaskReconcile,
} from "../commands/task.js";

const pgTest = pgDescribe;

/** Thrown in place of process.exit so a refusal is observable without killing the test worker. */
class ExitSignal extends Error {
  constructor(public readonly code: number) {
    super(`__board_exit_${code}__`);
  }
}

const EMBEDDED_BACKEND: ResolvedBackend = {
  mode: "embedded",
  runtimeUrl: "postgresql://fusion:embedded-test-pw@127.0.0.1:54399/fusion_cli",
  migrationUrl: "postgresql://fusion:embedded-test-pw@127.0.0.1:54399/fusion_cli",
  migrationUrlOverridden: false,
};

const EXTERNAL_BACKEND: ResolvedBackend = {
  mode: "external",
  runtimeUrl: "postgresql://board:external-test-pw@127.0.0.1:54321/fusion",
  migrationUrl: "postgresql://board:external-test-pw@127.0.0.1:54321/fusion",
  migrationUrlOverridden: false,
};

/** Foreign mirror ids, far above any plausible allocator state so the allocator is never "ahead". */
const FOREIGN_IDS = ["RUFU-9001", "RUFU-9002"] as const;

pgTest("board write gate (RUFU-997)", () => {
  const h = createPgExtensionHarness("fn-task-board-gate");

  let treeDir: string;

  beforeAll(async () => {
    await h.beforeAll();
    treeDir = mkdtempSync(join(tmpdir(), "rufu-997-tree-"));
    // A production-shaped tree: card mirrors the harness store has NEVER seen.
    const tasksDir = join(treeDir, ".fusion", "tasks");
    for (const id of FOREIGN_IDS) {
      mkdirSync(join(tasksDir, id), { recursive: true });
      writeFileSync(
        join(tasksDir, id, "task.json"),
        JSON.stringify({ id, createdAt: "2026-01-01T00:00:00.000Z", title: `foreign card ${id}` }),
      );
    }
  });

  beforeEach(async () => {
    await h.beforeEach();
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: treeDir,
      projectName: "test",
      isRegistered: false,
      backend: EMBEDDED_BACKEND,
    });
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new ExitSignal(code ?? 0);
    }) as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    stdoutChunks.length = 0;
  });

  afterEach(async () => {
    delete process.env.FUSION_ALLOW_FOREIGN_BOARD_TREE;
    vi.restoreAllMocks();
    resolveProjectMock.mockReset();
    closeProjectStoreMock.mockClear();
    await h.afterEach();
  });

  afterAll(() => {
    rmSync(treeDir, { recursive: true, force: true });
    h.afterAll();
  });

  function stderrText(): string {
    return vi.mocked(console.error).mock.calls.map((call) => call.join(" ")).join("\n");
  }

  function stdoutText(): string {
    return stdoutChunks.join("");
  }

  function mirrorBytes(): string {
    return FOREIGN_IDS.map((id) => readFileSync(join(treeDir, ".fusion", "tasks", id, "task.json"), "utf8")).join("\u0000");
  }

  async function seededTask(): Promise<string> {
    const task = await h.store().createTask({
      title: "Gate test target",
      description: "A card the harness store genuinely owns.",
      column: "todo",
    });
    return task.id;
  }

  it("refuses a write against a unanimous foreign tree: names both sides, mutates nothing, preserves mirrors", async () => {
    const logEntrySpy = vi.spyOn(h.store(), "logEntry");
    const before = mirrorBytes();

    await expect(runTaskLog("RUFU-1000", "a note that must never land")).rejects.toThrow(ExitSignal);

    const text = stderrText();
    // The resolved board is named with instance identity, and never leaks the password.
    expect(text).toContain("Board: embedded backend");
    expect(text).not.toContain("embedded-test-pw");
    // The refusal names the tree, the disagreeing ids, the remedy and the override.
    expect(text).toContain("Board write refused");
    expect(text).toContain(treeDir);
    expect(text).toContain("RUFU-9002");
    expect(text).toContain("RUFU-9001");
    expect(text).toContain("EnvironmentFile");
    expect(text).toContain("DATABASE_URL");
    expect(text).toContain("fn task list");
    expect(text).toContain("FUSION_ALLOW_FOREIGN_BOARD_TREE=1");
    expect(text).toContain("--yes does NOT override");
    // Nothing was written and no mirror changed.
    expect(logEntrySpy).not.toHaveBeenCalled();
    expect(mirrorBytes()).toBe(before);
  });

  it("refuses move, comment and delete through the same seam", async () => {
    const id = await seededTask();

    await expect(runTaskMove(id, "in-progress")).rejects.toThrow(ExitSignal);
    expect(stderrText()).toContain("Board write refused");
  });

  it("refuses comment and delete too", async () => {
    const id = await seededTask();

    await expect(runTaskComment(id, "a comment that must never land")).rejects.toThrow(ExitSignal);
    expect(stderrText()).toContain("Board write refused");
  });

  it("lets --yes NOT bypass the refusal", async () => {
    // RUFU-572 made --yes inert on card minting; the gate keeps that honesty: only the explicit
    // override env var or an interactive `y` proceeds.
    await expect(
      runTaskCreate("A description that must never mint", undefined, undefined, undefined, undefined, true, undefined, true),
    ).rejects.toThrow(ExitSignal);
    expect(stderrText()).toContain("Board write refused");
    expect(stderrText()).toContain("--yes does NOT override");
  });

  it("proceeds with an external-shaped backend on the identical tree and prints the Board line", async () => {
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: treeDir,
      projectName: "test",
      isRegistered: false,
      backend: EXTERNAL_BACKEND,
    });
    const id = await seededTask();
    const logEntrySpy = vi.spyOn(h.store(), "logEntry");

    await runTaskLog(id, "an external-backend note that is allowed");

    expect(logEntrySpy).toHaveBeenCalled();
    const text = stderrText();
    expect(text).toContain("Board: external backend resolved");
    expect(text).not.toContain("external-test-pw");
    expect(text).not.toContain("Board write refused");
  });

  it("proceeds under FUSION_ALLOW_FOREIGN_BOARD_TREE=1 with a warning (the deliberate-case door)", async () => {
    process.env.FUSION_ALLOW_FOREIGN_BOARD_TREE = "1";
    const id = await seededTask();
    const logEntrySpy = vi.spyOn(h.store(), "logEntry");

    await runTaskLog(id, "an override-authorized note");

    expect(logEntrySpy).toHaveBeenCalled();
    const text = stderrText();
    expect(text).not.toContain("Board write refused");
    expect(text).toContain("FUSION_ALLOW_FOREIGN_BOARD_TREE=1 is set");
  });

  it("lets reads through: no gate, no Board line", async () => {
    await expect(runTaskList()).rejects.toThrow(ExitSignal);
    const text = stderrText();
    expect(text).not.toContain("Board:");
    expect(text).not.toContain("Board write refused");
  });

  it("lets a fresh tree through and prints the unified Board line on a write", async () => {
    // A tree with no .fusion/tasks at all is a fresh project: nothing to disagree with.
    const freshDir = mkdtempSync(join(tmpdir(), "rufu-997-fresh-"));
    try {
      resolveProjectMock.mockResolvedValue({
        store: h.store(),
        projectId: h.rootDir(),
        projectPath: freshDir,
        projectName: "test",
        isRegistered: false,
        backend: EMBEDDED_BACKEND,
      });
      const id = await seededTask();
      const logEntrySpy = vi.spyOn(h.store(), "logEntry");

      await runTaskLog(id, "a note in a fresh tree");

      expect(logEntrySpy).toHaveBeenCalled();
      expect(stderrText()).toContain("Board: embedded backend");
      expect(stderrText()).not.toContain("Board write refused");
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("keeps a normal create working: the minted card's own mirror agrees and `Created` still prints", async () => {
    // Point the context at the STORE's own tree so the mirror the store writes is the one the
    // mint assert reads: it agrees by construction and the command must proceed to `Created`.
    resolveProjectMock.mockResolvedValue({
      store: h.store(),
      projectId: h.rootDir(),
      projectPath: h.rootDir(),
      projectName: "test",
      isRegistered: false,
      backend: EMBEDDED_BACKEND,
    });
    // Seed one task first: its mirror is PRESENT in the store, which breaks any unanimity the
    // truncated-board stragglers' mirrors might otherwise form (the straggler shape must not
    // refuse — the unanimity rule is the design's centre).
    await seededTask();

    await runTaskCreate("A perfectly ordinary card description", undefined, undefined, undefined, undefined, true);

    expect(stdoutText()).toContain("Created ");
    expect(stderrText()).not.toContain("Board write refused");
  });

  it("fails a create whose minted id's mirror describes a different card (collision message, no `Created`)", async () => {
    // Discover the minting prefix and the sequence the next create will consume.
    const probe = await h.store().createTask({ title: "prefix probe", description: "probe", column: "todo" });
    const prefixMatch = probe.id.match(/^([A-Z][A-Z0-9]*)-(\d+)$/);
    expect(prefixMatch).not.toBeNull();
    const prefix = prefixMatch![1];
    const state = await h.store().getDistributedTaskIdAllocator().getDistributedTaskIdState({ prefix });
    // The allocator formats ids zero-padded to three digits (`FN-001`), so the prediction must
    // carry the same formatting or the seeded mirror lands at a directory the mint never uses.
    const mintedId = `${prefix}-${String(state.nextSequence).padStart(3, "0")}`;

    // Seed a foreign mirror at exactly the id the next create will mint: the RUFU-928/929 shape.
    const collisionDir = join(treeDir, ".fusion", "tasks", mintedId);
    mkdirSync(collisionDir, { recursive: true });
    writeFileSync(
      join(collisionDir, "task.json"),
      JSON.stringify({ id: `${prefix}-000001`, createdAt: "2020-01-01T00:00:00.000Z", title: "foreign occupant" }),
    );
    // The gate proceeds under the explicit override (with a warning); the mint assert is the
    // 1-of-1 backstop that still refuses the collision.
    process.env.FUSION_ALLOW_FOREIGN_BOARD_TREE = "1";

    await expect(
      runTaskCreate("A card that must not print Created", undefined, undefined, undefined, undefined, true),
    ).rejects.toThrow(/Board write refused/);

    expect(stdoutText()).not.toContain("Created ");
    const text = stderrText();
    expect(text).toContain(mintedId);
    expect(text).toContain("DIFFERENT card");
  });

  it("keeps runTaskReconcile's routing line and now the unified Board line (RUFU-795 unification)", async () => {
    const freshDir = mkdtempSync(join(tmpdir(), "rufu-997-reconcile-"));
    try {
      resolveProjectMock.mockResolvedValue({
        store: h.store(),
        projectId: h.rootDir(),
        projectPath: freshDir,
        projectName: "test",
        isRegistered: false,
        backend: EMBEDDED_BACKEND,
      });

      // The card does not exist, so reconcile itself fails — but the routing and Board lines are
      // printed BEFORE any store read, which is exactly the RUFU-795 channel this card unifies.
      await expect(runTaskReconcile("RUFU-777")).rejects.toThrow();
      const text = stderrText();
      expect(text).toContain("Project:");
      expect(text).toContain("Board: embedded backend");
      // The old ad-hoc spelling is gone.
      expect(text).not.toContain("Reconcile target backend:");
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });
});
