/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
Acceptance for the content-provenance pre-land guard on the live merge lane (Symptom Verification a):
a fabricated squash that repeats a base documentation section verbatim at a non-adjacent location must
be refused under `postMergeAuditMode: "block"` BEFORE the integration ref advances (ref byte-identical
before/after), warned-and-landed under `"warn"`, and fully silent under `"off"`. The workspace surface
is covered by a direct `enforceAiMergeSquashGates` call with `repoRel` set (per-repo scan, repo-relative
paths), and a structural guard pins that BOTH `merger-ai.ts` call sites pass `postMergeAuditMode`.
Real-git `mkdtempSync` harness, same shape as `merger-ai-squash-gates.test.ts`; no network, no timers.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const policy = vi.hoisted(() => vi.fn());
vi.mock("../merge/merge-trait.js", () => ({ resolveMergePolicy: policy }));

import { resolveAiMergeRoot, runAiMerge } from "../merge/merger-ai.js";
import { ContentProvenanceError, enforceAiMergeSquashGates } from "../merge/merger-ai-squash-gates.js";

const dirs: string[] = [];
afterEach(() => {
  policy.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: string): string {
  return execSync(`git ${args}`, { cwd, encoding: "utf8" }).trim();
}

const SECTION_LINES = [
  "## Section Alpha",
  "alpha line one",
  "alpha line two",
  "alpha line three",
  "alpha line four",
  "alpha line five",
  "alpha line six",
  "alpha line seven",
];
const SECTION = SECTION_LINES.join("\n");
const BASE_DOC = [
  "# Title",
  "intro text",
  "",
  SECTION,
  "",
  "## Footer",
  "trailing text",
  "",
].join("\n");

/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
main carries a markdown document with one multi-line section; the task branch adds an unrelated file
(its own provenanced content). The fabricated squash merges the branch AND repeats the base section
verbatim after the footer — a non-adjacent copy that neither parent owns. This is the RUFU-293 shape.
*/
function createProvenanceRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "fusion-ai-provenance-"));
  dirs.push(dir);
  git(dir, "init -q -b main");
  git(dir, "config user.email test@example.com");
  git(dir, "config user.name Test");
  writeFileSync(join(dir, "doc.md"), BASE_DOC);
  git(dir, "add -A && git commit -q -m base");
  git(dir, "checkout -q -b fusion/fn-9050");
  writeFileSync(join(dir, "branch-note.md"), "branch section\nbranch line one\nbranch line two\n");
  git(dir, "add -A && git commit -q -m feature");
  git(dir, "checkout -q main");
  return dir;
}

function fabricateSquash(dir: string): void {
  // Append a verbatim copy of the base section at a NON-ADJACENT location (the footer
  // separates the two copies), exactly like the RUFU-293 merge resolution did.
  const doc = readFileSync(join(dir, "doc.md"), "utf-8");
  writeFileSync(join(dir, "doc.md"), `${doc}\n${SECTION}\n`);
}

function makeStore(postMergeAuditMode: "block" | "warn" | "off", overrides: Record<string, unknown> = {}) {
  const task: any = {
    /* FNXC:RequiredPreMergeSteps 2026-08-23-00:20: merge-mechanics fixture, not a review-gating one. */
    enabledWorkflowSteps: [],
    id: "FN-9050", title: "provenance", column: "in-review", branch: "fusion/fn-9050",
    comments: [], steeringComments: [], steps: [], log: [], ...overrides,
  };
  const store: any = {
    getTask: vi.fn(async () => task),
    getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]),
    getProjectId: vi.fn().mockReturnValue("test-project"),
    getSettings: vi.fn(async () => ({ merger: { mode: "ai", maxReviewPasses: 0 }, postMergeAuditMode })),
    parseFileScopeFromPrompt: vi.fn(async () => []),
    updateTask: vi.fn(async (_id: string, patch: object) => Object.assign(task, patch)),
    updateTaskAtomic: vi.fn(async (_id: string, mutate: (current: typeof task) => Partial<typeof task> | undefined) => {
      const patch = mutate(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (live: typeof task) => boolean | Promise<boolean>) => {
      if (!await predicate(task)) return { moved: false, task };
      return { moved: true, task: await store.moveTask(_id, column) };
    }),
    appendAgentLog: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    emit: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
    upsertTaskCommitAssociation: vi.fn(async () => undefined),
    accumulateTokenUsage: vi.fn(async () => undefined),
  };
  return { store, task };
}

function setPolicy(mode: "strict" | "warn" | "off" = "off"): void {
  // `off` keeps the file-scope gate out of the way so the provenance gate is the one under test.
  policy.mockResolvedValue({ fileScope: mode, fileScopeRules: [] });
}

const approve = async () => "REVIEW_VERDICT: approve";

function provenanceAuditEvent(store: ReturnType<typeof makeStore>["store"], mutationType: string) {
  return store.recordRunAuditEvent.mock.calls
    .map(([event]: any[]) => event)
    .find((event) => event.mutationType === mutationType);
}

describe("runAiMerge content-provenance gate (RUFU-741)", () => {
  it("block: refuses a fabricated duplicate-section squash before main advances", async () => {
    setPolicy();
    const dir = createProvenanceRepo();
    const before = git(dir, "rev-parse main");
    const { store } = makeStore("block");

    await expect(runAiMerge(store, dir, "FN-9050", { manual: true }, {
      mergeAgent: async (cwd: string) => {
        git(cwd, "merge --squash fusion/fn-9050");
        fabricateSquash(cwd);
        git(cwd, "add -A && git commit -q -m squash");
      },
      reviewAgent: approve,
    })).rejects.toBeInstanceOf(ContentProvenanceError);

    // The integration ref must be byte-identical to its pre-land value.
    expect(git(dir, "rev-parse main")).toBe(before);

    const event = provenanceAuditEvent(store, "merge:content-provenance-violation");
    expect(event).toBeTruthy();
    expect(event.metadata.action).toBe("refused");
    expect(event.metadata.source).toBe("live-land");
    expect(event.metadata.mode).toBe("block");
    expect(event.metadata.findingCount).toBeGreaterThanOrEqual(1);
    expect(event.metadata.cleanRoomReset).toBe(true);
    // No diff text, block content, or file contents in run-audit metadata.
    const serialized = JSON.stringify(event.metadata);
    expect(serialized).not.toContain("alpha line one");
    expect(serialized).not.toContain("Section Alpha");
  });

  it("warn: lands the squash and records the warning with file and both line ranges", async () => {
    setPolicy();
    const dir = createProvenanceRepo();
    const { store } = makeStore("warn");

    const result = await runAiMerge(store, dir, "FN-9050", { manual: true }, {
      mergeAgent: async (cwd: string) => {
        git(cwd, "merge --squash fusion/fn-9050");
        fabricateSquash(cwd);
        git(cwd, "add -A && git commit -q -m squash");
      },
      reviewAgent: approve,
    });

    expect(result.merged).toBe(true);
    // The agent log names the file and both line ranges (landed + base original).
    const logged = store.appendAgentLog.mock.calls.find((call: any[]) =>
      typeof call[1] === "string" && call[1].includes("content-provenance")
    );
    expect(logged).toBeTruthy();
    expect(String(logged![3])).toContain("doc.md");
    expect(String(logged![3])).toContain("landed lines");
    expect(String(logged![3])).toContain("base original at lines");

    const event = provenanceAuditEvent(store, "merge:content-provenance-violation");
    expect(event).toBeTruthy();
    expect(event.metadata.action).toBe("warned");
    expect(event.metadata.source).toBe("live-land");
  });

  it("off: performs no scan row and the land succeeds", async () => {
    setPolicy();
    const dir = createProvenanceRepo();
    const { store } = makeStore("off");

    const result = await runAiMerge(store, dir, "FN-9050", { manual: true }, {
      mergeAgent: async (cwd: string) => {
        git(cwd, "merge --squash fusion/fn-9050");
        fabricateSquash(cwd);
        git(cwd, "add -A && git commit -q -m squash");
      },
      reviewAgent: approve,
    });

    expect(result.merged).toBe(true);
    expect(provenanceAuditEvent(store, "merge:content-provenance-violation")).toBeUndefined();
  });
});

describe("enforceAiMergeSquashGates workspace surface (RUFU-741)", () => {
  /*
  FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
  The workspace per-repo land passes `repoRel`/`repoKeys` through the SAME guard entry point. The scan
  is repo-relative (the finding names `doc.md`, not an absolute or workspace-prefixed path) and the
  clean room is reset to the tip on refusal.
  */
  it("refuses a fabricated squash with repo-relative paths and resets the clean room", async () => {
    setPolicy();
    const dir = createProvenanceRepo();
    const before = git(dir, "rev-parse main");
    const cleanRoomParent = resolveAiMergeRoot(dir);
    mkdirSync(cleanRoomParent, { recursive: true });
    const cleanRoom = mkdtempSync(join(cleanRoomParent, "fusion-ai-merge-fn-9050-ws-"));
    dirs.push(cleanRoom);
    git(dir, `worktree add --detach ${cleanRoom} ${before}`);
    git(cleanRoom, "merge --squash fusion/fn-9050");
    fabricateSquash(cleanRoom);
    git(cleanRoom, "add -A && git commit -q -m squash");
    const squashSha = git(cleanRoom, "rev-parse HEAD");

    const events: Array<{ type: string; metadata?: any }> = [];
    const audit = {
      git: async (event: any) => { events.push(event); },
      database: async () => undefined,
      databaseWithOutcome: async () => ({ outcome: "absent" as const }),
      filesystem: async () => undefined,
      sandbox: async () => undefined,
    } as any;
    const { store } = makeStore("block");

    await expect(enforceAiMergeSquashGates({
      store,
      task: { id: "FN-9050", column: "in-review" } as any,
      taskId: "FN-9050",
      mergeRoot: cleanRoom,
      branch: "fusion/fn-9050",
      tipSha: before,
      squashSha,
      audit,
      log: async () => undefined,
      repoRel: "apps/web",
      repoKeys: ["apps/web"],
      postMergeAuditMode: "block",
    })).rejects.toBeInstanceOf(ContentProvenanceError);

    // The clean room is reset to the tip so a retry cannot re-select the rejected candidate.
    expect(git(cleanRoom, "rev-parse HEAD")).toBe(before);
    // The integration ref never moved.
    expect(git(dir, "rev-parse main")).toBe(before);

    const event = events.find((entry) => entry.type === "merge:content-provenance-violation");
    expect(event).toBeTruthy();
    expect(event!.metadata.action).toBe("refused");
    expect(event!.metadata.source).toBe("live-land");
    expect(JSON.stringify(event!.metadata)).not.toContain("alpha line one");
  });
});

describe("merger-ai.ts call-site structure (RUFU-741)", () => {
  it("both enforceAiMergeSquashGates call sites pass postMergeAuditMode", () => {
    const source = readFileSync(new URL("../merge/merger-ai.ts", import.meta.url), "utf-8");
    // Match each call site's object argument (the import statement carries no "(").
    const sites = source.match(/enforceAiMergeSquashGates\(\{[\s\S]*?\n\s*\}\)/g) ?? [];
    expect(sites.length).toBe(2);
    for (const site of sites) {
      expect(site).toContain("postMergeAuditMode");
    }
  });
});

/*
FNXC:MergeContentProvenance 2026-12-18-11:20 (RUFU-741):
The orphan rehome advance is a ref-advance route: an FF-able orphan whose content crosses the guard is
refused BEFORE `advanceIntegrationBranchRef` (ref unmoved, new `refused-content-provenance` mode with
the manual cherry-pick hint); a clean orphan still rehomes unchanged.
*/
describe("rehomeOrphanOntoIntegration content provenance (RUFU-741)", () => {
  it("refuses an FF-able orphan with unproven content and leaves the ref unmoved", async () => {
    const { rehomeOrphanOntoIntegration } = await import("../merge/merger-orphan-rehome.js");
    const dir = mkdtempSync(join(tmpdir(), "fusion-orphan-prov-"));
    dirs.push(dir);
    git(dir, "init -q -b main");
    git(dir, "config user.email test@example.com");
    git(dir, "config user.name Test");
    writeFileSync(join(dir, "doc.md"), BASE_DOC);
    git(dir, "add -A && git commit -q -m base");

    // Orphan extends main by one commit that duplicates the base section (FF-able).
    git(dir, "checkout -q -b orphan-branch");
    fabricateSquash(dir);
    git(dir, "add -A && git commit -q -m 'feat(FN-5551): orphaned squash' -m 'Fusion-Task-Id: FN-5551'");
    const orphanSha = git(dir, "rev-parse HEAD");
    const integrationTipBefore = git(dir, "rev-parse refs/heads/main");
    git(dir, "checkout -q main");

    const events: Array<{ type: string; metadata?: any }> = [];
    const audit = {
      git: async (event: any) => { events.push(event); },
      database: async () => undefined,
      databaseWithOutcome: async () => ({ outcome: "absent" as const }),
      filesystem: async () => undefined,
      sandbox: async () => undefined,
    } as any;

    const result = await rehomeOrphanOntoIntegration({
      rootDir: dir,
      projectRootDir: dir,
      integrationBranch: "main",
      orphanSha,
      taskId: "FN-5419",
      audit,
    });

    expect(result.rehomed).toBe(false);
    if (!result.rehomed) {
      expect(result.mode).toBe("refused-content-provenance");
      expect(result.cherryPickHint).toContain(`cherry-pick ${orphanSha}`);
    }
    // The integration ref must NOT have moved.
    expect(git(dir, "rev-parse refs/heads/main")).toBe(integrationTipBefore);
    const event = events.find((entry) => entry.type === "merge:content-provenance-violation");
    expect(event).toBeTruthy();
    expect(event!.metadata.source).toBe("orphan-rehome");
    expect(event!.metadata.action).toBe("refused");
    expect(JSON.stringify(event!.metadata)).not.toContain("alpha line one");
  });

  it("still rehomes a clean orphan unchanged", async () => {
    const { rehomeOrphanOntoIntegration } = await import("../merge/merger-orphan-rehome.js");
    const dir = mkdtempSync(join(tmpdir(), "fusion-orphan-prov-clean-"));
    dirs.push(dir);
    git(dir, "init -q -b main");
    git(dir, "config user.email test@example.com");
    git(dir, "config user.name Test");
    writeFileSync(join(dir, "doc.md"), BASE_DOC);
    git(dir, "add -A && git commit -q -m base");

    // A clean orphan adds only brand-new content.
    git(dir, "checkout -q -b orphan-clean");
    writeFileSync(join(dir, "new-note.md"), "brand new section\nline one\nline two\nline three\nline four\nline five\n");
    git(dir, "add -A && git commit -q -m 'feat(FN-5552): clean orphan' -m 'Fusion-Task-Id: FN-5552'");
    const orphanSha = git(dir, "rev-parse HEAD");
    git(dir, "checkout -q main");

    const result = await rehomeOrphanOntoIntegration({
      rootDir: dir,
      projectRootDir: dir,
      integrationBranch: "main",
      orphanSha,
      taskId: "FN-5419",
      audit: { git: async () => undefined, database: async () => undefined, databaseWithOutcome: async () => ({ outcome: "absent" as const }), filesystem: async () => undefined, sandbox: async () => undefined } as any,
    });

    expect(result.rehomed).toBe(true);
    expect(git(dir, "rev-parse refs/heads/main")).toBe(orphanSha);
  });
});

