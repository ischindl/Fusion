// @vitest-environment node

/*
FNXC:TaskPrefixCorpusCoherence 2026-12-06-12:05 (RUFU-582):
`POST /api/projects` used to validate a task prefix's SHAPE only, and only for
`outcome === "registered"`. A prefix that contradicted the project's own stored cards was therefore
accepted for every real project on the board, and an `existing`/`reattached` registration wrote no
prefix at all so the folder silently inherited a global default. `saneca` is the measured cost: 570+
`SANE-*` cards under a declared `RUFU`, after which its six fresh cards were reported as foreign
prefixes at the same moment `RUFU-576`..`RUFU-581` existed in another project.

These cases pin the four dispositions the route now has, and the boundary between the two that must
never be confused: a corpus read that FAILS fails open to the old behavior, while a corpus read that
PROVES a contradiction refuses.
*/

import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const readTaskIdPrefixCorpus = vi.fn();
const getOrCreateProjectStore = vi.fn();
const updateSettings = vi.fn();
const getSettingsByScope = vi.fn();

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  readTaskIdPrefixCorpus: (...args: unknown[]) => readTaskIdPrefixCorpus(...args),
}));

vi.mock("../../project-store-resolver.js", () => ({
  getOrCreateProjectStore: (...args: unknown[]) => getOrCreateProjectStore(...args),
  evictProjectStore: vi.fn(),
}));

const { registerProjectRoutes } = await import("../register-project-routes.js");
const { request } = await import("../../test-request.js");

const PROJECT_ID = "proj_saneca_coherence";

function appFor(central: Record<string, unknown>) {
  const router = express.Router();
  registerProjectRoutes({
    router,
    options: { centralCore: central },
    runtimeLogger: { child: () => ({ warn: vi.fn() }), warn: vi.fn() },
    prioritizeProjectsForCurrentDirectory: vi.fn((projects) => projects),
    rethrowAsApiError: (error: unknown) => {
      throw error;
    },
  } as never);
  const app = express();
  app.use(express.json());
  app.use("/api", router);
  app.use(
    (
      error: { statusCode?: number; message?: string; details?: unknown },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(error.statusCode ?? 500).json({ error: error.message, details: error.details });
    },
  );
  return app;
}

/** A corpus of cards all minted under `prefix`, in the shape `saneca` stored. */
function corpusOf(prefix: string, cardCount: number) {
  return { totalCards: cardCount, countsByPrefix: { [prefix]: cardCount }, prefixesWithCards: [prefix] };
}

describe("POST /api/projects task-prefix corpus coherence", () => {
  const cleanup: string[] = [];
  let currentPath = "";

  beforeEach(() => {
    currentPath = mkdtempSync(join(tmpdir(), "fusion-prefix-corpus-"));
    cleanup.push(currentPath);
    getSettingsByScope.mockResolvedValue({ global: {}, project: {} });
    // The store is duck-typed the way the real backend store answers: an async layer carrying a db handle.
    getOrCreateProjectStore.mockResolvedValue({
      getSettingsByScope,
      updateSettings,
      getAsyncLayer: () => ({ db: {}, projectId: PROJECT_ID }),
    });
  });

  afterEach(() => {
    cleanup.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
    readTaskIdPrefixCorpus.mockReset();
    getOrCreateProjectStore.mockReset();
    updateSettings.mockReset();
    getSettingsByScope.mockReset();
  });

  function centralFor(outcome: "registered" | "existing" | "reattached") {
    const ensureProjectForPath = vi.fn(async (input: { path: string }) => ({
      project: {
        id: PROJECT_ID,
        name: "Saneca Board",
        path: input.path,
        status: "initializing",
        createdAt: new Date(0).toISOString(),
      },
      reattached: outcome === "reattached",
      outcome,
      gitRepository: "repository",
      integrationBranches: [],
    }));
    return {
      central: { isInitialized: () => true, ensureProjectForPath, updateProject: vi.fn(async (_id, patch) => patch) },
      ensureProjectForPath,
    };
  }

  function post(body: Record<string, unknown>) {
    const { central } = centralFor("registered");
    return request(
      appFor(central),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Saneca Board", path: currentPath, ...body }),
      { "content-type": "application/json" },
    );
  }

  function prefixesWritten(): string[] {
    return updateSettings.mock.calls
      .map(([patch]) => (patch as { taskPrefix?: string }).taskPrefix)
      .filter((value): value is string => typeof value === "string");
  }

  it("refuses an explicitly chosen prefix that the project's own cards contradict, and writes nothing", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));

    const response = await post({ taskPrefix: "RUFU" });

    expect(response.status).toBe(400);
    // The test harness parses a JSON response body already, matching ApiRequestError's parsed shape.
    const body = response.body as { error?: string; details?: Record<string, unknown> };
    // `registrationErrorMessage` reads `details.message` before `err.message`, so the full sentence has to
    // live inside `details` or the wizard would show only a bare 400 with no evidence in it.
    const sentence = String(body.details?.message ?? body.error ?? "");
    expect(sentence).toContain("SANE (572 cards)");
    expect(sentence).toContain("RUFU");
    expect(body.details).toMatchObject({
      error: "task_prefix_conflicts_with_project_corpus",
      declaredPrefix: "RUFU",
      totalCards: 572,
    });
    expect(body.details.corpusPrefixes).toEqual([{ prefix: "SANE", cardCount: 572 }]);

    // The central assertion of this task: a refusal is a refusal, not a write that happened to warn.
    expect(prefixesWritten()).not.toContain("RUFU");
    // The corpus is read scoped to the project being registered, never as a cluster-wide count.
    expect(readTaskIdPrefixCorpus).toHaveBeenCalledWith(expect.anything(), { projectId: PROJECT_ID });
  });

  it("adopts the corpus prefix when nobody chose one, instead of leaving the inherited default in place", async () => {
    // "Saneca Board" suggests SANE, so use a name whose suggestion the corpus disproves: the adoption has
    // to come from the cards, not from a lucky guess by the name.
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("DGXS", 2544));

    const response = await post({});

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual(["DGXS"]);
  });

  it("honors an explicit prefix that the corpus agrees with", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));

    const response = await post({ taskPrefix: "sane" });

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual(["SANE"]);
  });

  it("never guesses at a mixed corpus: persists nothing and lets the metric report the conflict", async () => {
    // Per-mission taskPrefix overrides are the documented way a corpus becomes mixed (docs/missions.md).
    // The name must NOT suggest a prefix the corpus already holds, or the candidate would be coherent and
    // the mixed-corpus arm unreachable: `Meridian` suggests MERI, which no card uses.
    readTaskIdPrefixCorpus.mockResolvedValue({
      totalCards: 4,
      countsByPrefix: { ERR: 1, SANE: 3 },
      prefixesWithCards: ["SANE", "ERR"],
    });

    const response = await request(
      appFor(centralFor("registered").central),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Meridian", path: currentPath }),
      { "content-type": "application/json" },
    );

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual([]);
  });

  it("does not overwrite a healthy existing project's prefix with a name suggestion", async () => {
    /*
    The regression this pins is the one the naive fix introduces: writing the derived suggestion for every
    outcome would take an existing project named `Saneca Board` whose declared prefix its corpus already
    agrees with, and rewrite it from the NAME on every re-registration -- clobbering a deliberate operator
    setting (a project named `fusion` declaring `RUFU` would be handed `FUSI`). Nothing is owed here, so
    nothing may be written.
    */
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));
    const { central } = centralFor("existing");

    const response = await request(
      appFor(central),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Saneca Board", path: currentPath }),
      { "content-type": "application/json" },
    );

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual([]);
  });

  it("repairs a long-attached project from the same surface that would refuse it", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));
    const { central } = centralFor("reattached");

    const refusal = await request(
      appFor(central),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Saneca Board", path: currentPath, taskPrefix: "RUFU" }),
      { "content-type": "application/json" },
    );
    expect(refusal.status).toBe(400);
    expect(prefixesWritten()).toEqual([]);

    updateSettings.mockClear();
    const { central: centralAgain } = centralFor("reattached");
    const repair = await request(
      appFor(centralAgain),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Saneca Board", path: currentPath, taskPrefix: "SANE" }),
      { "content-type": "application/json" },
    );

    // The old code wrote no prefix at all for `reattached`, so this outcome could never be fixed here.
    expect(repair.status).toBe(201);
    expect(prefixesWritten()).toEqual(["SANE"]);
  });

  it("an empty corpus accepts any prefix -- a new project is not a contradiction", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue({ totalCards: 0, countsByPrefix: {}, prefixesWithCards: [] });

    const response = await post({ taskPrefix: "RUFU" });

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual(["RUFU"]);
  });

  it("a corpus read that FAILS fails open to the previous behavior instead of refusing", async () => {
    readTaskIdPrefixCorpus.mockRejectedValue(new Error("connection refused"));

    const response = await post({ taskPrefix: "RUFU" });

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual(["RUFU"]);
  });

  it("a store with no async layer fails open the same way, without inventing a contradiction", async () => {
    getOrCreateProjectStore.mockResolvedValue({ getSettingsByScope, updateSettings });

    const response = await post({ taskPrefix: "RUFU" });

    expect(response.status).toBe(201);
    expect(prefixesWritten()).toEqual(["RUFU"]);
    expect(readTaskIdPrefixCorpus).not.toHaveBeenCalled();
  });

  it("does not call the corpus read at all when the project row itself could not be resolved", async () => {
    mkdirSync(currentPath, { recursive: true });
    const central = {
      isInitialized: () => true,
      ensureProjectForPath: vi.fn(async () => {
        throw new Error("path unreadable");
      }),
    };

    const response = await request(
      appFor(central),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Saneca Board", path: currentPath, taskPrefix: "RUFU" }),
      { "content-type": "application/json" },
    );

    // The route's own pre-existing mapping decides the status here; what this case pins is that the corpus
    // guard never runs -- and so never invents a contradiction -- for a project row that did not resolve.
    expect(response.status).not.toBe(201);
    expect(readTaskIdPrefixCorpus).not.toHaveBeenCalled();
  });
});
