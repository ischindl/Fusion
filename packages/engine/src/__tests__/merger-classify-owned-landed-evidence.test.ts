import { describe, expect, it } from "vitest";
import { execSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@fusion/core";
import { classifyOwnedLandedEvidence } from "../merger.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "pipe" }).status === 0;
const describeIfGit = hasGit ? describe : describe.skip;

function git(repo: string, command: string): string {
  return execSync(command, { cwd: repo, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

describeIfGit("classifyOwnedLandedEvidence", () => {
  it("returns no-changes-finalized when branch is gone and base is reachable", async () => {
    const repo = mkdtempSync(join(tmpdir(), "fusion-owned-landed-classify-"));
    try {
      git(repo, "git init -b main");
      git(repo, 'git config user.email "test@example.com"');
      git(repo, 'git config user.name "Test User"');
      git(repo, "git commit --allow-empty -m init");
      const baseSha = git(repo, "git rev-parse HEAD");

      const classification = await classifyOwnedLandedEvidence(
        repo,
        { id: "FN-TEST", branch: "fusion/fn-test", baseCommitSha: baseSha } as Task,
        { mergeTargetBranch: "main" },
      );

      expect(classification.kind).toBe("no-changes-finalized");
      if (classification.kind === "no-changes-finalized") {
        expect(classification.details).toEqual({ branchExists: false, aheadCount: null, baseReachableFromTarget: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not return no-changes-finalized when owned commit exists", async () => {
    const repo = mkdtempSync(join(tmpdir(), "fusion-owned-landed-classify-"));
    try {
      git(repo, "git init -b main");
      git(repo, 'git config user.email "test@example.com"');
      git(repo, 'git config user.name "Test User"');
      git(repo, "git commit --allow-empty -m init");

      git(repo, "git checkout -b fusion/fn-owned");
      writeFileSync(join(repo, "owned.txt"), "owned\n", "utf-8");
      git(repo, "git add owned.txt && git commit -m 'feat(FN-OWNED): landed' -m 'Fusion-Task-Id: FN-OWNED'");
      const ownedSha = git(repo, "git rev-parse HEAD");
      git(repo, "git checkout main");
      git(repo, `git cherry-pick ${ownedSha}`);

      const classification = await classifyOwnedLandedEvidence(
        repo,
        { id: "FN-OWNED", branch: "fusion/fn-owned" } as Task,
        { mergeTargetBranch: "main" },
      );

      expect(classification.kind).toBe("owned-commit");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  /*
  FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104):
  The `trailer` value below is git's SECOND `-m`, a free-text body paragraph, so a row only earns a
  trailer token when its value literally begins `Fusion-Task-Id:`. Rows carrying `trailer: "notes"`
  therefore have NO trailer token and the subject arm alone decides their verdict — which is what makes
  them subject-arm tests rather than tests that pass for the wrong reason.

  Each row now carries its own `branch` (defaulting to the canonical `fusion/fn-target` so every
  pre-existing `FN` fixture stays byte-identical) because a card minted under another
  `settings.taskPrefix` works its own branch, and the grammar being generalized is the subject scope.
  */
  it.each([
    {
      name: "foreign trailer token",
      message: "feat: foreign trailer",
      trailer: "Fusion-Task-Id: FN-OTHER",
      taskId: "FN-TARGET",
      expectForeign: true,
    },
    {
      /*
      FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104): restated, not weakened.
      This row's intent was always "a subject scope naming ANOTHER card is foreign", but it proved that
      intent with `FN-OTHER`, which the canonical grammar (`[A-Z][A-Z0-9]*-\d+`) refuses to call an id at
      all. Composing the shared dictionary therefore flips the untouched fixture to `missing-evidence`,
      so the id is restated as a canonical one and the shape that is no longer a card id moves to its own
      row below, where the new verdict is the assertion rather than an accident.
      */
      name: "foreign subject token",
      message: "feat(FN-9001): foreign subject",
      trailer: "notes",
      taskId: "FN-TARGET",
      expectForeign: true,
    },
    {
      name: "own subject and trailer tokens",
      message: "feat(FN-TARGET): own",
      trailer: "Fusion-Task-Id: FN-TARGET",
      taskId: "FN-TARGET",
      expectForeign: false,
    },
    // ── RUFU-1104: the symptom — a non-`FN` board attributed nothing ──
    {
      name: "foreign non-FN subject",
      message: "feat(SANE-489): foreign subject",
      trailer: "notes",
      taskId: "RUFU-1104",
      branch: "fusion/rufu-1104",
      expectForeign: true,
    },
    {
      name: "foreign non-FN subject on an FN card",
      message: "feat(RUFU-1104): foreign subject",
      trailer: "notes",
      taskId: "FN-123",
      branch: "fusion/fn-123",
      expectForeign: true,
    },
    {
      name: "foreign non-FN trailer token",
      message: "feat: foreign non-FN trailer",
      trailer: "Fusion-Task-Id: SANE-489",
      taskId: "FN-TARGET",
      expectForeign: true,
    },
    {
      /*
      FNXC:TaskIdGrammar 2026-12-02-00:01 (RUFU-1104): the deliberate narrowing.
      A subject scope that is not a canonically minted id names NO card, so it is unattributed — never
      foreign. `FN-OTHER` was only ever counted foreign because the old literal accepted any text after
      `FN-`; the shared dictionary is the grammar id minting itself uses, so this is the intended truth.
      */
      name: "non-canonical subject scope names no card",
      message: "feat(FN-OTHER): not a canonical id",
      trailer: "notes",
      taskId: "FN-TARGET",
      expectForeign: false,
    },
    {
      name: "subject that names no card at all",
      message: "chore(ui): tidy the parser",
      trailer: "notes",
      taskId: "RUFU-1104",
      branch: "fusion/rufu-1104",
      expectForeign: false,
    },
  ])("does not return no-changes-finalized when aheadCount includes $name", async ({ message, trailer, taskId, branch = "fusion/fn-target", expectForeign }) => {
    const repo = mkdtempSync(join(tmpdir(), "fusion-owned-landed-classify-"));
    try {
      git(repo, "git init -b main");
      git(repo, 'git config user.email "test@example.com"');
      git(repo, 'git config user.name "Test User"');
      git(repo, "git commit --allow-empty -m init");

      git(repo, `git checkout -b ${branch}`);
      writeFileSync(join(repo, "foreign.txt"), "foreign\n", "utf-8");
      git(repo, `git add foreign.txt && git commit -m ${JSON.stringify(message)} -m ${JSON.stringify(trailer)}`);
      git(repo, "git checkout main");

      const classification = await classifyOwnedLandedEvidence(
        repo,
        { id: taskId, branch } as Task,
        { mergeTargetBranch: "main" },
      );

      expect(classification.kind).toBe("unproven");
      if (classification.kind === "unproven") {
        expect(classification.reason).toBe(expectForeign ? "no-owned-commit-foreign-deltas" : "missing-evidence");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does not return no-changes-finalized when base is unreachable", async () => {
    const repo = mkdtempSync(join(tmpdir(), "fusion-owned-landed-classify-"));
    try {
      git(repo, "git init -b main");
      git(repo, 'git config user.email "test@example.com"');
      git(repo, 'git config user.name "Test User"');
      git(repo, "git commit --allow-empty -m init");

      git(repo, "git checkout -b fusion/fn-a");
      writeFileSync(join(repo, "foreign.txt"), "from fn-a\n", "utf-8");
      git(repo, "git add foreign.txt");
      git(repo, "git commit -m 'feat(FN-A): foreign start point' -m 'Fusion-Task-Id: FN-A'");
      const foreignBaseSha = git(repo, "git rev-parse HEAD");

      git(repo, "git checkout main");
      const classification = await classifyOwnedLandedEvidence(
        repo,
        { id: "FN-B", branch: "fusion/fn-b", baseCommitSha: foreignBaseSha } as Task,
        { mergeTargetBranch: "main" },
      );

      expect(classification.kind).toBe("unproven");
      if (classification.kind === "unproven") {
        expect(classification.reason).toBe("foreign-start-point");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/*
FNXC:MergeOwnership 2026-11-28-04:19 (RUFU-1114):
The owned-landed proof used to read only the FIRST hit of each bounded `git log --grep` pass, and once
RUFU-394 gave hydration two identity refusals, one refused first hit ended a whole pass. That read a
card whose delivery really was on `main` as never landed, which pushes an executor to re-implement
shipped work. These real-git cases pin the invariant across every surface the proof reads: both grep
passes, the stored landed sha, the empty state, and the refusal semantics themselves. A refusal must
stay a refusal (these cases go red if a refusal is ever made permissive) and must stay distinguishable
from "the grep returned nothing".
*/
const BIRTH = "2026-01-01T12:00:00.000Z";
/** More than `COMMIT_BIRTH_CLOCK_SKEW_MS` (15 min) before the card existed: the `anachronistic` shape. */
const ANACHRONISTIC_DATE = "2026-01-01T11:00:00Z";
const AFTER_BIRTH_DATE = "2026-01-01T13:00:00Z";
const NAMESPACE = "proj_owned_landed";

/** Commit with a pinned author AND committer clock, so the birth-order refusal is testable. */
function commitDated(repo: string, file: string, messageArgs: string, dated: string): string {
  writeFileSync(join(repo, file), `${file}\n`, "utf-8");
  git(repo, `git add ${file}`);
  execSync(`git commit -m "${messageArgs}"`, {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, GIT_AUTHOR_DATE: dated, GIT_COMMITTER_DATE: dated },
    stdio: ["pipe", "pipe", "pipe"],
  });
  return git(repo, "git rev-parse HEAD");
}

function initRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "fusion-owned-landed-candidates-"));
  git(repo, "git init -b main");
  git(repo, 'git config user.email "test@example.com"');
  git(repo, 'git config user.name "Test User"');
  git(repo, "git commit --allow-empty -m init");
  return repo;
}

/**
 * Puts a branch one own commit ahead of `main`, carrying no task id. Without it an empty search would
 * classify `no-changes-finalized` (missing branch plus null aheadCount) or `proven-no-op` (aheadCount
 * 0), and the `missing-evidence` arm under test would never be reached.
 */
function branchAheadWithOwnCommit(repo: string, branch: string, file: string): void {
  git(repo, `git checkout -b ${branch}`);
  writeFileSync(join(repo, file), `${file}\n`, "utf-8");
  git(repo, `git add ${file} && git commit -m 'chore: placeholder branch commit'`);
  git(repo, "git checkout main");
}

/** The exact grep the proof runs, so a test asserts the ORDER production sees, not its own guess. */
function grepHits(repo: string, pattern: string): string[] {
  return git(repo, `git log --format=%H --max-count=20 --fixed-strings --grep='${pattern}' HEAD`)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function ownedTaskWith(id: string, branch: string, extra: Record<string, unknown> = {}): Task {
  return { id, branch, createdAt: BIRTH, ...extra } as Task;
}

describeIfGit("classifyOwnedLandedEvidence candidate scan (RUFU-1114)", () => {
  it("credits the real delivery sitting behind a refused first grep hit", async () => {
    const repo = initRepo();
    try {
      const id = "FN-SCAN";
      // Committed FIRST, dated after the card's birth: the card's real delivery.
      const delivery = commitDated(repo, "delivery.txt", `fix(${id}): the real delivery\n\nFusion-Task-Id: ${id}`, AFTER_BIRTH_DATE);
      // Committed LAST, so it is HEAD and therefore the first `git log` hit; its committer stamp is
      // before the card existed, which is the measured 36a88363e2 shape.
      const poisoned = commitDated(repo, "poisoned.txt", `fix(${id}): invented attribution\n\nFusion-Task-Id: ${id}`, ANACHRONISTIC_DATE);
      expect(poisoned).not.toBe(delivery);
      // The fixture's own ordering assumption, so this test cannot rot into a tautology.
      expect(grepHits(repo, `Fusion-Task-Id: ${id}`)[0]).toBe(poisoned);
      // The card still holds its branch, which is where the pre-fix proof reports `missing-evidence` and
      // the merge lane writes `finalize-unproven: missing-evidence` (the reported production symptom).
      branchAheadWithOwnCommit(repo, "fusion/fn-scan", "own-work.txt");

      const classification = await classifyOwnedLandedEvidence(
        repo,
        ownedTaskWith(id, "fusion/fn-scan"),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );

      expect(classification.kind).toBe("owned-commit");
      if (classification.kind === "owned-commit") expect(classification.commit.sha).toBe(delivery);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("reports refused candidates to the caller instead of an empty result", async () => {
    const allRefused = initRepo();
    const empty = initRepo();
    try {
      const id = "FN-ALLREFUSED";
      commitDated(allRefused, "anach.txt", `fix(${id}): stamped before the card\n\nFusion-Task-Id: ${id}`, ANACHRONISTIC_DATE);
      commitDated(allRefused, "foreign.txt", `fix(${id}): another board work\n\nFusion-Task-Id: ${id}\nFusion-Project-Id: proj_other`, AFTER_BIRTH_DATE);
      branchAheadWithOwnCommit(allRefused, "fusion/fn-allrefused", "own-work.txt");

      const classification = await classifyOwnedLandedEvidence(
        allRefused,
        ownedTaskWith(id, "fusion/fn-allrefused"),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );

      expect(classification.kind).toBe("unproven");
      if (classification.kind === "unproven") {
        expect(classification.reason).toBe("missing-evidence");
        expect(classification.details.hasOwnedCommit).toBe(false);
        expect(classification.details.refusedCandidateCount).toBe(2);
        expect(classification.details.refusalReasons).toEqual(expect.arrayContaining(["anachronistic", "foreign-project"]));
      }

      // The contrast that makes the two states observable: nothing was found, so nothing was refused.
      branchAheadWithOwnCommit(empty, "fusion/fn-never", "own-work.txt");
      const contrast = await classifyOwnedLandedEvidence(
        empty,
        ownedTaskWith("FN-Never", "fusion/fn-never"),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );
      expect(contrast.kind).toBe("unproven");
      if (contrast.kind === "unproven") {
        expect(contrast.reason).toBe("missing-evidence");
        expect(contrast.details.refusedCandidateCount).toBe(0);
        expect(contrast.details.refusalReasons).toEqual([]);
      }
    } finally {
      rmSync(allRefused, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("keeps searching past a refused hit that only the loose subject grep finds", async () => {
    const repo = initRepo();
    try {
      const id = "FN-ANCHOR";
      // No trailer anywhere: only `searches[1]` (the loose id grep) can surface these two.
      const delivery = commitDated(repo, "delivery.txt", `fix(${id}): the real delivery`, AFTER_BIRTH_DATE);
      const poisoned = commitDated(repo, "poisoned.txt", `fix(${id}): invented attribution`, ANACHRONISTIC_DATE);
      expect(grepHits(repo, `Fusion-Task-Id: ${id}`)).toEqual([]);
      expect(grepHits(repo, id)[0]).toBe(poisoned);
      branchAheadWithOwnCommit(repo, "fusion/fn-anchor", "own-work.txt");

      const classification = await classifyOwnedLandedEvidence(
        repo,
        ownedTaskWith(id, "fusion/fn-anchor"),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );

      expect(classification.kind).toBe("owned-commit");
      if (classification.kind === "owned-commit") expect(classification.commit.sha).toBe(delivery);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("still finds the real delivery when the stored landed sha is refused", async () => {
    const repo = initRepo();
    try {
      const id = "FN-STORED";
      const delivery = commitDated(repo, "delivery.txt", `fix(${id}): the real delivery\n\nFusion-Task-Id: ${id}`, AFTER_BIRTH_DATE);
      const poisoned = commitDated(repo, "poisoned.txt", `fix(${id}): wrong landed sha\n\nFusion-Task-Id: ${id}`, ANACHRONISTIC_DATE);
      // A refused stored sha is one refused candidate; it must neither end the search nor mask the greps.
      expect(grepHits(repo, `Fusion-Task-Id: ${id}`)[0]).toBe(poisoned);
      branchAheadWithOwnCommit(repo, "fusion/fn-stored", "own-work.txt");

      const classification = await classifyOwnedLandedEvidence(
        repo,
        ownedTaskWith(id, "fusion/fn-stored", { mergeDetails: { commitSha: poisoned } }),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );

      expect(classification.kind).toBe("owned-commit");
      if (classification.kind === "owned-commit") expect(classification.commit.sha).toBe(delivery);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("refuses a lone refused candidate instead of crediting it", async () => {
    const repo = initRepo();
    try {
      const id = "FN-LONELY";
      const only = commitDated(repo, "only.txt", `fix(${id}): not this card work\n\nFusion-Task-Id: ${id}`, ANACHRONISTIC_DATE);
      branchAheadWithOwnCommit(repo, "fusion/fn-lonely", "own-work.txt");
      expect(grepHits(repo, `Fusion-Task-Id: ${id}`)).toEqual([only]);

      const classification = await classifyOwnedLandedEvidence(
        repo,
        ownedTaskWith(id, "fusion/fn-lonely"),
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );

      // This is the RUFU-394 incident: if this ever passes by loosening the refusal, the change is wrong.
      expect(classification.kind).toBe("unproven");
      if (classification.kind === "unproven") {
        expect(classification.reason).toBe("missing-evidence");
        expect(classification.details.hasOwnedCommit).toBe(false);
        expect(classification.details.refusedCandidateCount).toBe(1);
        expect(classification.details.refusalReasons).toEqual(["anachronistic"]);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("never refuses on absence, and never calls a prose mention a refusal", async () => {
    const repo = initRepo();
    try {
      const id = "FN-ABSENT";
      const anachronistic = commitDated(repo, "anach.txt", `fix(${id}): stamped before the card\n\nFusion-Task-Id: ${id}`, ANACHRONISTIC_DATE);
      const foreign = commitDated(repo, "foreign.txt", `fix(${id}): another board\n\nFusion-Task-Id: ${id}\nFusion-Project-Id: proj_other`, AFTER_BIRTH_DATE);
      expect(foreign).not.toBe(anachronistic);

      // Same commits, unknown birth time: the birth check skips, so the first hit is credited again.
      const noBirth = await classifyOwnedLandedEvidence(
        repo,
        { id, branch: "fusion/fn-absent" } as Task,
        { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
      );
      expect(noBirth.kind).toBe("owned-commit");
      if (noBirth.kind === "owned-commit") expect(noBirth.commit.sha).toBe(anachronistic);

      // Same commits, unknown project namespace: the project check skips, so the tip candidate (the one
      // that DECLARES another board's namespace) is creditable again. Absence never refuses.
      const noNamespace = await classifyOwnedLandedEvidence(
        repo,
        ownedTaskWith(id, "fusion/fn-absent"),
        { mergeTargetBranch: "main" },
      );
      expect(noNamespace.kind).toBe("owned-commit");
      if (noNamespace.kind === "owned-commit") expect(noNamespace.commit.sha).toBe(foreign);

      // A prose mention claims nothing: not ownership, and NOT a refusal either. The subject deliberately
      // avoids a `word:` prefix, because the subject-anchor alternation currently matches any
      // conventional-commit subject for any id (measured: `docs: cross-reference another card` tests true
      // for id FN-MENTION), which would credit this commit for a reason unrelated to the prose mention.
      const mentionRepo = initRepo();
      try {
        commitDated(mentionRepo, "mention.txt", "note about another card\n\nSee FN-MENTION for context.", AFTER_BIRTH_DATE);
        branchAheadWithOwnCommit(mentionRepo, "fusion/fn-mention", "own-work.txt");
        expect(grepHits(mentionRepo, "FN-MENTION").length).toBe(1);

        const mention = await classifyOwnedLandedEvidence(
          mentionRepo,
          ownedTaskWith("FN-MENTION", "fusion/fn-mention"),
          { mergeTargetBranch: "main", projectNamespace: NAMESPACE },
        );
        expect(mention.kind).toBe("unproven");
        if (mention.kind === "unproven") {
          expect(mention.details.hasOwnedCommit).toBe(false);
          expect(mention.details.refusedCandidateCount).toBe(0);
          expect(mention.details.refusalReasons).toEqual([]);
        }
      } finally {
        rmSync(mentionRepo, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
