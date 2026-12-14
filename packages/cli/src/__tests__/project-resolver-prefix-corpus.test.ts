import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
FNXC:TaskPrefixCorpusCoherence 2026-12-06-12:55 (RUFU-582):
`fn project add` is the OTHER registration surface. Before this it validated the typed prefix's SHAPE only,
and repaired it while doing so: `prefixInput.trim().toUpperCase().replace(/[^A-Z]/g, "")` turned `sane 6`
into `SANE`, so an answer that was not a prefix at all was accepted as one, and nothing ever asked whether
the folder's own stored cards use the prefix being persisted. The `saneca` shape (570+ `SANE-*` cards under
a declared `RUFU`) could arrive through this command exactly as through the wizard.

The core rule is imported, not re-implemented, so the CLI and `POST /api/projects` cannot disagree about the
same folder. These cases pin the CLI's own wiring of it, including the prompt text the operator actually
sees -- a default showing a value the rule is about to discard is how a bad default survives.
*/

const readTaskIdPrefixCorpus = vi.fn();
const updateSettings = vi.fn();
const question = vi.fn();
const cliLogs: string[] = [];

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  // The corpus read is the only core piece that touches a database; every prefix rule stays real so these
  // cases exercise the SAME evaluator the dashboard route calls.
  readTaskIdPrefixCorpus: (...args: unknown[]) => readTaskIdPrefixCorpus(...args),
  hasProjectIdentity: () => true,
  isValidSqliteDatabaseFile: () => false,
  readProjectIdentity: () => undefined,
  writeProjectIdentity: () => {},
  CentralCore: class {
    init = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    isInitialized = () => true;
    listProjects = vi.fn().mockResolvedValue([]);
    getProject = vi.fn().mockResolvedValue(undefined);
    getProjectByPath = vi.fn().mockResolvedValue(undefined);
    ensureProjectForPath = vi.fn(async ({ path, name }: { path: string; name?: string }) => ({
      outcome: "registered",
      reattached: false,
      project: {
        id: "proj_saneca_coherence",
        name: name ?? "project",
        path,
        status: "initializing",
        isolationMode: "in-process",
        createdAt: "2024-01-01T00:00:00.000Z",
        updatedAt: "2024-01-01T00:00:00.000Z",
      },
    }));
    updateProject = vi.fn().mockResolvedValue({});
    unregisterProject = vi.fn().mockResolvedValue(undefined);
  },
  createTaskStoreForBackend: vi.fn(async () => ({
    taskStore: { updateSettings, getAsyncLayer: () => ({ db: {}, projectId: "proj_saneca_coherence" }), close: vi.fn().mockResolvedValue(undefined) },
    asyncLayer: {},
    backend: { mode: "embedded" },
    shutdown: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock("@fusion/engine", () => ({
  ProjectManager: class {
    getRuntime = () => undefined;
  },
}));

vi.mock("node:readline/promises", () => ({
  createInterface: () => ({ question: (...args: unknown[]) => question(...args), close: vi.fn() }),
}));

const { registerProjectInteractive, ProjectResolutionError } = await import("../project-resolver.js");

function corpusOf(prefix: string, cardCount: number) {
  return { totalCards: cardCount, countsByPrefix: { [prefix]: cardCount }, prefixesWithCards: [prefix] };
}

describe("`fn project add` task-prefix corpus coherence", () => {
  const cleanup: string[] = [];
  let dir = "";
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fusion-cli-prefix-"));
    cleanup.push(dir);
    readTaskIdPrefixCorpus.mockReset();
    updateSettings.mockReset();
    question.mockReset();
    cliLogs.length = 0;
    logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      cliLogs.push(args.map(String).join(" "));
      return true;
    }) as never;
  });

  afterEach(() => {
    logSpy?.mockRestore();
    cleanup.splice(0).forEach((path) => rmSync(path, { recursive: true, force: true }));
  });

  function prefixesWritten(): string[] {
    return updateSettings.mock.calls
      .map(([patch]) => (patch as { taskPrefix?: string }).taskPrefix)
      .filter((value): value is string => typeof value === "string");
  }

  it("refuses an answered prefix the project's own cards contradict, and persists no prefix", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));
    question.mockResolvedValue("RUFU");

    const error = await registerProjectInteractive(dir, { name: "Saneca Board", interactive: true })
      .then(() => null, (err: unknown) => err);

    expect(error).toBeInstanceOf(ProjectResolutionError);
    expect((error as InstanceType<typeof ProjectResolutionError>).code).toBe("TASK_PREFIX_CONFLICT");
    // Names the corpus prefix WITH ITS COUNT and states the repair, matching the dashboard 400.
    const message = (error as Error).message;
    expect(message).toContain("SANE (572 cards)");
    expect(message).toContain("RUFU");

    // The central assertion: this command created the project row, so a written prefix would be the refusal's
    // only lasting damage. The refusal aborts the whole prefix block, so NOTHING prefix-shaped is persisted;
    // the re-run that carries a valid prefix writes the onboarding defaults along with it.
    expect(prefixesWritten()).toEqual([]);
    expect(updateSettings).not.toHaveBeenCalled();
    expect(readTaskIdPrefixCorpus).toHaveBeenCalledWith(expect.anything(), { projectId: "proj_saneca_coherence" });
  });

  it("adopts the unanimous corpus prefix instead of the contradicted name default", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("DGXS", 2544));
    question.mockResolvedValue("");

    await registerProjectInteractive(dir, { name: "Saneca Board", interactive: true });

    expect(prefixesWritten()).toEqual(["DGXS"]);
    // The prompt has to show what will actually be stored, or the operator confirms a value about to be
    // discarded and the adoption contradicts what they saw.
    expect(question.mock.calls[0][0]).toContain("[DGXS]");
    expect(cliLogs.join("\n")).toContain("adopted from this project's own DGXS (2544 cards)");
  });

  it("honors an answered prefix the corpus agrees with", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));
    question.mockResolvedValue("sane");

    await registerProjectInteractive(dir, { name: "Saneca Board", interactive: true });

    expect(prefixesWritten()).toEqual(["SANE"]);
  });

  it("normalizes case rather than repairing shape: an answer that is not a prefix is not silently fixed", async () => {
    /*
    The old arm did `.replace(/[^A-Z]/g, "")`, which turned `sane 6` into `SANE` and persisted it. The rule
    now refuses that shape, so an answer that is not a prefix is treated as "no answer" and the default
    stands -- never a prefix invented out of what the operator typed.
    */
    readTaskIdPrefixCorpus.mockResolvedValue(corpusOf("SANE", 572));
    question.mockResolvedValue("sane 6");

    await registerProjectInteractive(dir, { name: "Saneca Board", interactive: true });

    expect(prefixesWritten()).toEqual(["SANE"]);
    expect(updateSettings).toHaveBeenCalledTimes(1);
    // Dropping the answer is only honest if the operator is told it was dropped: silence here is the same
    // "a prefix nobody chose on purpose" shape the whole card exists to remove.
    expect(cliLogs.join("\n")).toContain(`is not a task prefix`);
  });

  it("never guesses at a mixed corpus: writes no prefix and says none was guessed", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue({
      totalCards: 4,
      countsByPrefix: { ERR: 1, SANE: 3 },
      prefixesWithCards: ["SANE", "ERR"],
    });

    // Non-interactive is the "nobody chose a prefix" case in its purest form.
    await registerProjectInteractive(dir, { name: "Meridian", interactive: false });

    expect(prefixesWritten()).toEqual([]);
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ defaultWorkflowId: "builtin:coding" }));
    expect(cliLogs.join("\n")).toContain("Task prefix left unset");
  });

  it("an empty corpus accepts the suggested prefix -- a new project is not a contradiction", async () => {
    readTaskIdPrefixCorpus.mockResolvedValue({ totalCards: 0, countsByPrefix: {}, prefixesWithCards: [] });

    await registerProjectInteractive(dir, { name: "Meridian", interactive: false });

    expect(prefixesWritten()).toEqual(["MERI"]);
  });

  it("a corpus read that FAILS fails open to the previous behavior instead of refusing", async () => {
    readTaskIdPrefixCorpus.mockRejectedValue(new Error("connection refused"));

    await registerProjectInteractive(dir, { name: "Meridian", interactive: false });

    expect(prefixesWritten()).toEqual(["MERI"]);
    expect(cliLogs.join("\n")).toContain("Could not read the stored task-id corpus");
  });
});
