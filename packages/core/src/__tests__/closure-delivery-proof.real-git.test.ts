/*
FNXC:OutsideWorkflowClosure 2026-12-20-00:17 (RUFU-1279):
The symptom this card removes, reproduced against REAL git in an ephemeral repository — not against a
stub. The old closure yardstick was "the branch tip is an ancestor of the trunk and nothing is ahead":
for a branch cut from `main` and never committed that test is TRUE BY CONSTRUCTION (the tip IS a main
commit), while this project lands by squash, so a card that DID deliver has own commits that are NOT
ancestors of `main`. One rule, wrong in both directions — 61 never-executed cards passed it as
"provably delivered".

Each case builds the measured shape with real git plumbing and drives the REAL seam
(`closeTaskOutsideWorkflowImpl`) over a store whose `runGitArgvCommand` executes real git in the
ephemeral repo through argv (FNXC:GitArgvBoundary, RUFU-1077 — no shell is involved on POSIX):

(a) the containment yardstick the old rule used is asserted TRUE for a husk branch — the tautology is
    documented, not trusted to the reader — and (b) the same card is then REFUSED by name;
(c) the RUFU-1162 reset-inherited shape: the branch was cut from `main` and then RESET onto a foreign
    lineage, so the ahead-count against the recorded creation base is positive while the branch's own
    reflog holds no `commit` selector — the commits belong to somebody else;
(d) a `docs(RUFU-1168)`-shaped commit that is simultaneously the tip of three sibling branches
    discharges none of the cards that are not it — one commit cannot discharge two cards;
(e) a `feat(RUFU-1067)` commit plus a `Fusion-Task-Id: RUFU-1067` trailer, checked out nowhere else,
    admits the card on `attributed-trunk-commit` and names its sha;
(f) a branch carrying its own commit, contained in the trunk, admits on `own-commit-contained`.

The injection discipline is asserted once against real git through the argv boundary: a branch name and
a probe literal containing `$(touch pwned)` reach git as ONE inert argv element, and the side-effect
file never appears.
*/
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TaskStore } from "../store.js";
import type { Task } from "../types.js";
import { closeTaskOutsideWorkflowImpl } from "../task-store/closure-ops.js";
import type { CloseTaskOutsideWorkflowInput } from "../task-store/closure-ops.js";
import { OUTSIDE_WORKFLOW_CLOSURE_KEY } from "../workflows/closure-disposition.js";
import type { OutsideWorkflowClosureRecord } from "../workflows/closure-disposition.js";

const execFileAsync = promisify(execFile);

let repo = "";
let SEED = "";
let DOC_SHA = "";
let FOREIGN_SHA = "";
let ATTR_SHA = "";
let OWN_SHA = "";
let LATER_SHA = "";

/** Every argv vector the seam's git reads arrive as — the injection test reads this capture. */
const capturedArgv: string[][] = [];

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: repo, encoding: "utf-8" }).trim();
}

function gitExit(...args: string[]): number {
  try {
    execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    return 0;
  } catch (error) {
    return typeof (error as { status?: number }).status === "number" ? (error as { status: number }).status : -1;
  }
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "fusion-closure-proof-"));
  git("init", "-b", "main");
  git("config", "user.email", "runner@test.invalid");
  git("config", "user.name", "Runner Test");

  // Seed on main.
  writeFileSync(join(repo, "README.md"), "seed\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "chore: seed");
  SEED = git("rev-parse", "HEAD");

  // (a)/(b) The husk: a branch cut from main that NEVER received a commit.
  git("branch", "fusion/RUFU-1176", "main");

  // (d) The shared proof commit: attributed to RUFU-1168, simultaneously the tip of three siblings.
  writeFileSync(join(repo, "doc.md"), "recency window\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "docs(RUFU-1168): document the planning recency window");
  DOC_SHA = git("rev-parse", "HEAD");
  git("branch", "fusion/RUFU-1168-recency", DOC_SHA);
  git("branch", "fusion/RUFU-1169", DOC_SHA);
  git("branch", "fusion/RUFU-1170", DOC_SHA);

  // (c) The foreign lineage and the reset-inherited branch (the RUFU-1162 shape).
  git("checkout", "-b", "foreign-lineage", SEED);
  writeFileSync(join(repo, "foreign.txt"), "somebody else's work\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "fix(stranded-reap-noaction): report the reviewer-reap passes that examined nothing");
  FOREIGN_SHA = git("rev-parse", "HEAD");
  git("checkout", "main");
  git("branch", "fusion/RUFU-1162", "main");
  git("branch", "-f", "fusion/RUFU-1162", FOREIGN_SHA);

  // (e) The attributed trunk commit, checked out nowhere else.
  writeFileSync(join(repo, "feat.txt"), "bounded output budget\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "feat(RUFU-1067): bound the spec writer's output-budget loop", "-m", "Fusion-Task-Id: RUFU-1067");
  ATTR_SHA = git("rev-parse", "HEAD");

  // (f) A branch carrying its OWN commit, then contained in the trunk (fast-forward) — with the
  // trunk moving on afterwards so the branch tip is not itself a branch tip any more.
  git("checkout", "-b", "fusion/RUFU-9001", "main");
  writeFileSync(join(repo, "own.txt"), "own work\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "feat(RUFU-9001): own work");
  OWN_SHA = git("rev-parse", "HEAD");
  git("checkout", "main");
  git("merge", "--ff-only", "fusion/RUFU-9001");
  writeFileSync(join(repo, "later.txt"), "later trunk work\n", "utf-8");
  git("add", "-A");
  git("commit", "-m", "chore: later trunk work");
  LATER_SHA = git("rev-parse", "HEAD");
});

afterAll(() => {
  rmSync(repo, { recursive: true, force: true });
});

const HUMAN_COMMENT = {
  id: "cmt-operator-request",
  text: "put this card in done, I shipped it by hand",
  author: "user",
  source: "user" as const,
  /* RUFU-1269: the gate accepts only a store-stamped operator-class origin, not the author string. */
  origin: "operator-terminal" as const,
  createdAt: "2026-12-20T00:00:00.000Z",
};

function buildTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Closure delivery proof fixture ${id}`,
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    comments: [HUMAN_COMMENT],
    // No worktree is recorded on purpose: the leg gate then proves "nothing undelivered is HERE"
    // over zero legs, and every git read the delivery gate needs runs at the shared repository.
    worktree: undefined,
    ...overrides,
  } as unknown as Task;
}

/**
 * A store whose git sink executes REAL git in the ephemeral repo, argv in / argv out — the seam's
 * single transport (FNXC:GitArgvBoundary). Every other read/write is hand-rolled and recorded so a
 * refusal can assert it wrote NOTHING.
 */
function buildStore(task: Task) {
  const writes: { move?: { toColumn: string; options?: Record<string, unknown> }; updates: Array<Record<string, unknown>>; history: string[]; audit: Array<Record<string, unknown>> } = {
    updates: [],
    history: [],
    audit: [],
  };
  let current = task;
  const store = {
    rootDir: repo,
    asyncLayer: { db: {}, projectId: "proj_closure_proof_fixture" },
    async getTask() {
      return current;
    },
    async moveTask(_id: string, toColumn: string, options?: Record<string, unknown>) {
      writes.move = { toColumn, options };
      current = { ...current, column: toColumn };
      return current;
    },
    async updateTask(_id: string, updates: Record<string, unknown>) {
      writes.updates.push(updates);
      const patch = (updates as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch ?? {};
      current = { ...current, ...updates, sourceMetadata: { ...(current.sourceMetadata ?? {}), ...patch } };
      return current;
    },
    async logEntryOnce(_id: string, input: { action: string }) {
      writes.history.push(input.action);
      return true;
    },
    async logEntry(_id: string, action: string) {
      writes.history.push(action);
      return current;
    },
    async getSettings() {
      return { defaultAgentPermissionPolicy: undefined };
    },
    getTaskWorkflowSelection() {
      return undefined;
    },
    async getWorkflowDefinition() {
      return undefined;
    },
    getIntakeOwnerAgentStore() {
      return { async getAgent() { return null; } };
    },
    async getTaskDocument() {
      return null;
    },
    async recordRunAuditEvent(input: Record<string, unknown>) {
      writes.audit.push(input);
      return { id: `audit-${writes.audit.length}` };
    },
    // FNXC:GitArgvBoundary: argv in, real git out. `args` is ["-C", <root>, ...gitArgs]; each
    // element is one inert argv element — no shell string is ever rebuilt.
    async runGitArgvCommand(args: readonly string[], timeoutMs = 5_000) {
      capturedArgv.push([...args]);
      const cwd = args[1] as string;
      const gitArgs = args.slice(2);
      try {
        const { stdout, stderr } = await execFileAsync("git", gitArgs, {
          cwd,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: "utf-8",
        });
        return { exitCode: 0, stdout, stderr, timedOut: false, bufferExceeded: false };
      } catch (error) {
        const err = error as { code?: number | string; signal?: string; killed?: boolean; stdout?: string; stderr?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : null,
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? "",
          timedOut: err.killed === true || err.signal === "SIGTERM",
          bufferExceeded: err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || err.code === "ENOBUFS",
        };
      }
    },
  };
  return { store: store as unknown as TaskStore, writes };
}

function attempt(taskId: string, overrides: Partial<CloseTaskOutsideWorkflowInput> = {}): CloseTaskOutsideWorkflowInput {
  return {
    taskId,
    reason: "delivered by hand outside the workflow",
    actor: { principal: "operator-test", actorKind: "operator" as const },
    authorization: { operatorCommentId: HUMAN_COMMENT.id },
    ...overrides,
  };
}

function recordOf(writes: { move?: { toColumn: string; options?: Record<string, unknown> }; updates: Array<Record<string, unknown>> }): OutsideWorkflowClosureRecord | undefined {
  // The record rides the crossing (moveTask options) or the record-only write (updateTask patch).
  const fromMove = (writes.move as unknown as { options?: { outsideWorkflowClosure?: OutsideWorkflowClosureRecord } } | undefined)?.options?.outsideWorkflowClosure;
  if (fromMove) return fromMove;
  for (const update of writes.updates) {
    const patch = (update as { sourceMetadataPatch?: Record<string, unknown> }).sourceMetadataPatch;
    const record = patch?.[OUTSIDE_WORKFLOW_CLOSURE_KEY] as OutsideWorkflowClosureRecord | undefined;
    if (record) return record;
  }
  return undefined;
}

describe("closure delivery proof — the symptom against real git (RUFU-1279)", () => {
  it("(a) the old containment yardstick is TRUE for a husk branch — the tautology is real", () => {
    // The exact test the old rule used: tip inside main, nothing ahead. Both answer YES for a
    // branch that never carried a commit — which is the defect this card removes.
    expect(gitExit("merge-base", "--is-ancestor", "fusion/RUFU-1176", "main")).toBe(0);
    expect(git("rev-list", "--count", `${SEED}..fusion/RUFU-1176`)).toBe("0");
    // ...and the branch's own reflog holds only the creation entry, no `commit` selector.
    const reflog = git("reflog", "show", "--format=%gs", "refs/heads/fusion/RUFU-1176");
    expect(reflog.split("\n").filter((line) => line.startsWith("commit"))).toHaveLength(0);
  });

  it("(b) the same husk card is REFUSED with delivery-proof-branch-tautology and writes nothing", async () => {
    const task = buildTask("RUFU-1176", {
      branch: "fusion/RUFU-1176",
      baseCommitSha: SEED,
      baseBranch: "main",
    });
    const { store, writes } = buildStore(task);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt("RUFU-1176"));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("delivery-proof-branch-tautology");
    // Zero writes: no move, no updateTask, no History line — the card keeps its column.
    expect(writes.move).toBeUndefined();
    expect(writes.updates).toHaveLength(0);
    expect(writes.history).toHaveLength(0);
    expect((await store.getTask())?.column).toBe("in-review");
  });

  it("(c) the reset-inherited branch (positive ahead-count, reflog with no commit selector) refuses", async () => {
    // The RUFU-1162 shape: the branch was cut from main and then RESET onto a foreign lineage, so
    // the ahead-count against the recorded creation base is positive while every commit on it
    // belongs to somebody else's lineage.
    expect(git("rev-list", "--count", `${DOC_SHA}..fusion/RUFU-1162`)).toBe("1");
    const reflog = git("reflog", "show", "--format=%gs", "refs/heads/fusion/RUFU-1162");
    expect(reflog.split("\n").filter((line) => line.startsWith("commit"))).toHaveLength(0);

    const task = buildTask("RUFU-1162", {
      branch: "fusion/RUFU-1162",
      baseCommitSha: DOC_SHA,
      baseBranch: "main",
    });
    const { store, writes } = buildStore(task);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt("RUFU-1162"));

    expect(result.closed).toBe(false);
    if (result.closed) return;
    expect(result.code).toBe("delivery-proof-branch-tautology");
    expect(writes.move).toBeUndefined();
    expect(writes.updates).toHaveLength(0);
  });

  it("(d) a proof commit shared by three sibling branches discharges none of the cards that are not it", async () => {
    // The commit IS attributed to RUFU-1168 — and IS the tip of three branches. The two sibling
    // cards must refuse (the attribution names a different card), and even the attributed card
    // refuses while OTHER cards' branches share the tip: one commit cannot discharge two cards.
    for (const id of ["RUFU-1169", "RUFU-1170"]) {
      const branch = `fusion/${id.toLowerCase()}`;
      const task = buildTask(id, { branch, baseCommitSha: SEED, baseBranch: "main" });
      const { store, writes } = buildStore(task);

      const result = await closeTaskOutsideWorkflowImpl(store, attempt(id));

      expect(result.closed, `${id} must not be discharged by RUFU-1168's commit`).toBe(false);
      if (result.closed) return;
      expect(result.code).toBe("delivery-proof-branch-tautology");
      expect(writes.move).toBeUndefined();
    }

    const attributed = buildTask("RUFU-1168", { branch: "fusion/RUFU-1168-recency", baseCommitSha: SEED, baseBranch: "main" });
    const { store: attributedStore, writes: attributedWrites } = buildStore(attributed);
    const attributedResult = await closeTaskOutsideWorkflowImpl(attributedStore, attempt("RUFU-1168"));
    expect(attributedResult.closed).toBe(false);
    if (!attributedResult.closed) expect(attributedResult.code).toBe("delivery-proof-branch-tautology");
    expect(attributedWrites.move).toBeUndefined();
  });

  it("(e) an attributed trunk commit checked out nowhere else admits on attributed-trunk-commit", async () => {
    const task = buildTask("RUFU-1067", { baseBranch: "main" });
    const { store, writes } = buildStore(task);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt("RUFU-1067"));

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    const record = recordOf(writes);
    expect(record?.delivery?.tier).toBe("attributed-trunk-commit");
    expect(record?.delivery?.evidence.sha).toBe(ATTR_SHA);
    // The card states on its own face what the marker rests on.
    expect(writes.history.join("\n")).toContain("delivery proof: attributed-trunk-commit");
    expect(writes.history.join("\n")).toContain(ATTR_SHA);
  });

  it("(f) a branch carrying its own commit, contained in the trunk, admits on own-commit-contained", async () => {
    const task = buildTask("RUFU-9001", {
      branch: "fusion/RUFU-9001",
      baseCommitSha: ATTR_SHA,
      baseBranch: "main",
    });
    const { store, writes } = buildStore(task);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt("RUFU-9001"));

    expect(result.closed).toBe(true);
    if (!result.closed) return;
    const record = recordOf(writes);
    expect(record?.delivery?.tier).toBe("own-commit-contained");
    expect(record?.delivery?.evidence.branch).toBe("fusion/RUFU-9001");
    expect(writes.history.join("\n")).toContain("delivery proof: own-commit-contained");
  });

  it("the argv boundary holds on the closure reads: a hostile branch name and probe literal stay inert", async () => {
    capturedArgv.length = 0;
    // A branch name that is a command substitution under any shell — passed as ONE argv element.
    const hostileBranch = "fusion/$(touch pwned)";
    const task = buildTask("RUFU-INJECT", {
      branch: hostileBranch,
      baseCommitSha: SEED,
      baseBranch: "main",
    });
    const { store } = buildStore(task);

    const result = await closeTaskOutsideWorkflowImpl(store, attempt("RUFU-INJECT"));

    expect(result.closed).toBe(false);
    // The hostile value arrived as exactly one inert argv element, never re-joined into a string.
    const verifyCall = capturedArgv.find((argv) => argv.includes("rev-parse") && argv.some((element) => element.includes(hostileBranch)));
    expect(verifyCall).toBeDefined();
    expect(verifyCall?.filter((element) => element.includes("$(touch pwned)"))).toHaveLength(1);
    expect(existsSync(join(repo, "pwned"))).toBe(false);

    // The same payload as a probe literal: git grep answers "absent" as data, nothing executes.
    capturedArgv.length = 0;
    const probeTask = buildTask("RUFU-INJECT2", { baseBranch: "main" });
    const { store: probeStore } = buildStore(probeTask);
    const probeResult = await closeTaskOutsideWorkflowImpl(
      probeStore,
      attempt("RUFU-INJECT2", { deliveryProbe: { trunkLiteral: "$(touch pwned)" } }),
    );
    expect(probeResult.closed).toBe(false);
    if (!probeResult.closed) expect(probeResult.code).toBe("delivery-proof-branch-tautology");
    const grepCall = capturedArgv.find((argv) => argv.includes("grep"));
    expect(grepCall?.filter((element) => element.includes("$(touch pwned)"))).toHaveLength(1);
    expect(existsSync(join(repo, "pwned"))).toBe(false);
  });
});
