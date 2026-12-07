import { afterEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task, TaskStore } from "@fusion/core";
import {
  buildCompletionClaimRefusalSentence,
  completionClaimDoorApplies,
  hasProvenNoOpLanding,
  completionClaimFingerprint,
  completionClaimNoticeKey,
  citedPathIsDeclaredInFileScope,
  enforceCompletionClaimEvidence,
  extractCompletionClaimCitations,
  readDeclaredFileScopeAnchor,
  resolveCompletionClaimEvidence,
} from "../completion-claim-evidence-guard.js";
import { hasGit } from "../../__tests__/_workspace-fixture.js";
import { RUFU_355_CLAIM_TEXT } from "./completion-claim-fixture.js";

/*
FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654): the card's ACTUAL closing summary, read
verbatim from the board's persisted `task.summary` (board proj_9326d74a133b421a, 2026-12-07). The symptom
verification replays THIS text, not a paraphrase: its 8 harvested path citations (5 diagnostic reads,
1 docs file, 1 in-scope-but-untouched fixture, 1 delivered file) are the claim population the File Scope
anchor was measured against. Byte-fidelity is the point — a hand-trimmed summary would pin a different
extraction.
*/
const RUFU_654_CLOSING_SUMMARY = `
## Ukončujúce zhrnutie (RUFU-654)

### Čomu táto karta nakoniec čelila

PREDMET KARTY bol touto kartou už raz zamietnutý: obidve vetvy "What This Delivers" splnil iná karta (RUFU-432 \`d971b12d08\` zdvihol pauzu, RUFU-395 \`c7d02a3e54\` znovunabil racet). Overil som to priamo v tomto worktree, nie z predpokladu:

- \`packages/core/src/tasks/manual-retry-reset.ts\` - \`BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON\` je v allowliste \`buildAutoPauseClearPatch\` a \`userPaused !== true\` sa kontrola ako prva (pred tým \`isOperatorClosureDisposition\`). Dnes tam sedia aj \`STUCK_LOOP_EXHAUSTED_PAUSE_REASON\` (RUFU-562) a \`MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON\` (RUFU-588), teda.allowlist rastie rovnakým smerom.
- Veta clucky je vykonatelna: \`packages/engine/src/notification/task-wedge-notification.ts:333\` "Resolve the conflict, then retry or reset to todo."
- \`buildManualRetryResetPatch\` vola stvor produknych suborov: \`packages/cli/src/commands/task.ts\`, \`packages/cli/src/extension.ts\`, \`packages/dashboard/src/routes/register-task-workflow-routes.ts\`, \`packages/engine/src/agent-tools.ts\` (riadky 5630 a 5704).

### Čomu karta realne dodala

Jeden subor, test-only: \`packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts\`. Štrukturická straz RUFU-395 pocitala tri Retry povrchy, product a \`docs/architecture.md\` ("Two of the four retry surfaces...", riadok 260) vyrastli na styri. Štvrty povrch, chatova lane \`createTaskRetryTool\` v \`packages/engine/src/agent-tools.ts\`, bol mimo enumeracie. Susedne straze (\`retry-surface-unclaimed-classification.test.ts\`, \`retry-surface-approval-destroying-guard.test.ts\`) uz tuto surface pocitaju, teda isla o merny drift enumeracie, nie o novu invantivaru. Po rozsireni straz chrani aj dvere, ktorimi RUFU-1195-familia uzavrela pauzu.

Obe polovice noveho prispevku som overil proti zdroju: \`agent-tools.ts\` obsahuje \`buildManualRetryResetPatch(\` (5630, 5704), takže kladna cast sedí, a v subore nie je ani jeden vyskyt \`paused: false\` ani \`recoveryRetryCount: 0\`, takže zaporna cast sa nemoze spustit. Zmena je teda zelená bez toho, aby som zasahoval do produktu. Zmeny sa tykajú iba testov, ziadny changeset nie je potrebný (\`@fusion/*\` su sukromne, \`@runfusion/fusion\` sprava nemeni).

### Overenie, a čomu som nemohel vykonat

Tento krok nema shell, preto tvrdenia o priesvitnosti straze stoja na citani zdroja a na grep merani, nie na behu vitest. Kvantitativne tvrdenia o poctoch testov preto nerobim.

### Jedna otvorena polozka, ktoru by som nenechal zapadnut bez vedomia

Druhy subor nahláseny v diff.scope, \`packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json\`, neobsahuje nic s znamkou tejto karty a jeho odvodene hodnoty nesedia ku zdroju, v ktorom lezia:

- \`agent-tools.ts::createWorkflowCreateTool>created::store.createWorkflowDefinition::#1\` ma \`lineHint: 5690\`, volanie stoi na \`packages/engine/src/agent-tools.ts:6572\`.
- \`createTaskRetryTool::store.updateTask::#2\` ma fingerprint \`{?,?}\`, zdroj ma tri spread vlastnosti (5629-5631) teda \`{?,?,?}\`; \`#3\` ma \`{status,error}\`, zdroj \`{status,error,?,?}\` (5701-5704).
- \`buildInventoryManifest\` prepisuje \`lineHint\` aj \`callSiteFingerprint\` z live scanu a \`merge-orphan-durable-write-inventory-drift.test.ts\` tvrdi \`expect(buildInventoryManifest(manifest)).toEqual(manifest)\`, takze tento test v tomto strome nemoze byt zeleny.

Priecinok nie je tato karta: spready do tychto dvoch volani vložila \`FNXC:RetryPauseLiftParity 2026-12-02-16:39\` bez toho, aby regenerovala inventar. Pred landingom je treba sa rozhodnut, ci inventar regenerovat (\`FUSION_UPDATE_MERGE_INVENTORY=1 pnpm --filter @fusion/engine exec vitest run src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts\`), alebo ho ponechat vlastnikovi tej zmeny; obidva stavy suctelne, ale polovicne obnoveny inventar v tomto diffu nie je jeden z nich.

### Drozna korektura presnosti komentara

Novy FNXC blok pise, ze genericke rameno chatoveho povrchu "was still writing a bare \`{ status: null, error: null }\`". K datumu svojej znamky (2026-12-05-10:59) uz bolo rameno opravene \`FNXC:RetryPauseLiftParity 2026-12-02-16:39\`. Viete teda opisuje istoricky stav ako pritomny a nezarava vlastnika fixu; staci jednu vetu preformulovat na minuly cas s odkazom na tu znamku.
`;

const describeIfGit = hasGit ? describe : describe.skip;

/** One-shot git helper for the throwaway repository under test. */
function git(cwd: string, command: string): string {
  return execSync(command, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface TempRepo {
  dir: string;
  created: string[];
}

const repos: TempRepo[] = [];

function newRepo(prefix: string): TempRepo {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  git(dir, "git init -q -b main .");
  git(dir, 'git config user.email "guard@example.com"');
  git(dir, 'git config user.name "Guard"');
  git(dir, 'git config commit.gpgsign false');
  const repo: TempRepo = { dir, created: [] };
  repos.push(repo);
  return repo;
}

function commitFile(repo: TempRepo, relPath: string, message: string, extraArgs = ""): string {
  const abs = join(repo.dir, relPath);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, `${relPath} ${Date.now()} ${Math.random()}\n`);
  git(repo.dir, `git add -- ${relPath}`);
  git(repo.dir, `git commit -q ${extraArgs} -m ${JSON.stringify(message)}`.replace(/\s+/, " "));
  return git(repo.dir, "git rev-parse HEAD");
}

/** Is `sha` an ancestor of `refs/heads/<ref>`? Used to PROVE a rung does not apply. */
function isAncestor(repo: TempRepo, sha: string, ref: string): boolean {
  try {
    git(repo.dir, `git merge-base --is-ancestor ${sha} refs/heads/${ref}`);
    return true;
  } catch {
    return false;
  }
}

/** Card birth safely before every commit this test makes, so anachronism never refuses proof. */
const CARD_BIRTH = new Date(Date.now() - 60_000).toISOString();

afterEach(() => {
  while (repos.length) {
    const repo = repos.pop();
    if (repo) rmSync(repo.dir, { recursive: true, force: true });
  }
});

describe("completion claim citation parser", () => {
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-09:25 (RUFU-654, reversing RUFU-780's own expectation):
  This replay used to assert that the three files in `… vitest run a b c` ARE citations, and the live door
  refused RUFU-780 over them. RUFU-654 reproduced the same refusal on the same shape — landed work, merge
  confirmed, three hours in `in-review / failed / merge_retries=3` — because the sentence was a command
  telling a later reader how to regenerate an inventory, not an assertion that this card delivered those
  files. Two cards, one shape: harvesting a command's arguments makes the door refuse delivered work.
  The claim's DELIVERY bullet is still harvested, which is what keeps the anti-fabrication purpose intact;
  the accepted cost is written in the paired case below.
  */
  it("replays RUFU-780's claim as a delivery citation plus a command, not three phantom deliverables", () => {
    const claim = [
      "Landed **`packages/cli/src/commands/task-text-intake.ts**` as the typed-description carrier.",
      'The CLI array was ["task","comment","RUFU-677","--body","./notes.md"] and the example used --body-file notes/x.md.',
      "Verified with pnpm --filter @runfusion/fusion exec vitest run src/__tests__/task-text-intake.test.ts src/__tests__/bin.test.ts src/commands/__tests__/task.test.ts.",
    ].join("\n");
    expect(extractCompletionClaimCitations(claim).paths).toEqual([
      "packages/cli/src/commands/task-text-intake.ts",
      "notes/x.md",
    ]);
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-07-09:25 (RUFU-654, measured in production):
  The two halves that make this a contract rather than a workaround. The suppression fires on the command's
  argument list ONLY, so a claim that names a file in prose is still held to it — including the same file a
  command mentions. If the second assertion ever fails, the door has become inert, which is the failure mode
  RUFU-484 exists to prevent.
  */
  it("does not harvest a command's argument, but still harvests the same file named in prose", () => {
    const rufu654Line =
      "Pred landingom je treba sa rozhodnut, ci inventar regenerovat (`FUSION_UPDATE_MERGE_INVENTORY=1 "
      + "pnpm --filter @fusion/engine exec vitest run "
      + "src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts`), alebo ho ponechat vlastnikovi tej zmeny.";
    expect(extractCompletionClaimCitations(rufu654Line).paths).toEqual([]);

    const deliveredForm =
      "Delivered `packages/engine/src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts` "
      + "(regenerate it with pnpm --filter @fusion/engine exec vitest run "
      + "src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts).";
    expect(extractCompletionClaimCitations(deliveredForm).paths).toEqual([
      "packages/engine/src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts",
    ]);
  });

  it("replays RUFU-355's claim and extracts exactly the two SHAs and the one path", () => {
    expect(extractCompletionClaimCitations(RUFU_355_CLAIM_TEXT)).toEqual({
      shas: ["976a2034d", "59c633591"],
      paths: ["packages/engine/src/prompts/heartbeat.ts"],
    });
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-05-18:40 (RUFU-780):
  Measured on the live board: RUFU-780's landing is `{ noOpMerge: true, noOpReason: "no-net-changes",
  mergeConfirmed: true }` — git proved the branch added nothing to `main`, which is itself a containment proof —
  and because a no-op records neither `commitSha` nor `landedFiles`, rung 4 had zero proof entries and refused
  NINE citations, twice, AFTER the RUFU-1345 suffix rung was already deployed (17:16Z refusal against a 17:07Z
  boot). A completion summary is markdown and is persisted at completion, so two things had to stop happening:
  a citation wrapped in the author's emphasis markers may not arrive at git still wearing them, and a token
  harvested out of an argv literal is not a delivery claim.
  */
  it("normalizes a markdown-decorated citation and does not harvest an argv array literal", () => {
    const claim = [
      "Landed **`packages/cli/src/commands/task-text-intake.ts**` as the typed-description carrier.",
      'The discarded shape was ["task","comment","RUFU-677","--body","./notes.md"] on main.',
    ].join("\n");
    expect(extractCompletionClaimCitations(claim).paths).toEqual([
      "packages/cli/src/commands/task-text-intake.ts",
    ]);
  });

  it("does not extract an artifact hash whose line carries no commit keyword", () => {
    expect(extractCompletionClaimCitations("Built artifact de12b133 verified.").shas).toEqual([]);
    expect(extractCompletionClaimCitations("Built artifact de12b133 in commit de12b133.").shas).toEqual(["de12b133"]);
  });

  it("excludes hex inside URLs, 0x literals, issue anchors, and longer hex", () => {
    const claim = [
      "See https://github.com/o/r/commit/de12b1334455667788990aabbccddeeff0011223 for the change.",
      "Overflow constant 0xdeadbeefcafe landed on main.",
      "Follows #1234567 landed on main.",
      "commit de12b133extra landed on main.",
    ].join("\n");
    expect(extractCompletionClaimCitations(claim).shas).toEqual([]);
  });

  it("treats a decimal measurement on a commit line as a number, not a SHA", () => {
    expect(extractCompletionClaimCitations("Merged 1000000 records on main.").shas).toEqual([]);
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
  A sentence-final period is the most common way a claim ends, so it must not silently disarm the door.
  The dot is a boundary only where the token ENDS: a dotted version or a hex-looking filename is not a SHA.
  */
  it("extracts a SHA closed by sentence punctuation but not a dotted version or a hex-shaped filename", () => {
    expect(extractCompletionClaimCitations("Delivered as commit 976a2034d.").shas).toEqual(["976a2034d"]);
    expect(extractCompletionClaimCitations("shas: 59c633591, 976a2034d; landed on main").shas).toEqual([
      "59c633591",
      "976a2034d",
    ]);
    expect(extractCompletionClaimCitations("Released version 1234abc.1 on main.").shas).toEqual([]);
    expect(extractCompletionClaimCitations("commit abc1234.ts shipped on main.").shas).toEqual([]);
  });

  it("extracts a full 40-char SHA and a 7-char abbreviation cited on a commit line", () => {
    const claim = "commit 1d3f5a8c9b0e4f2a6c8d1e3f5a7b9c0d2e4f6a8b and commit abc1234 landed on main.";
    expect(extractCompletionClaimCitations(claim).shas).toEqual([
      "1d3f5a8c9b0e4f2a6c8d1e3f5a7b9c0d2e4f6a8b",
      "abc1234",
    ]);
  });

  it("strips sentence punctuation, quotes, and a ./ prefix from a cited path", () => {
    const claim = [
      "landed packages/engine/src/agents/agent-heartbeat.ts.",
      "landed packages/engine/src/agent-heartbeat.ts, packages/engine/src/merge/merger.ts) and `src/x.ts`",
      "landed ./packages/engine/src/util/run-audit.ts",
    ].join("\n");
    expect(extractCompletionClaimCitations(claim).paths).toEqual([
      "packages/engine/src/agents/agent-heartbeat.ts",
      "packages/engine/src/agent-heartbeat.ts",
      "packages/engine/src/merge/merger.ts",
      "src/x.ts",
      "packages/engine/src/util/run-audit.ts",
    ]);
  });

  it("excludes URLs, domains, and absolute, home, drive and UNC paths from path citations", () => {
    const claim = [
      "docs at https://example.com/index.html and example.com/index.html",
      "scratch in /tmp/verify.png and ~/.fusion/notes.md",
      "windows path C:\\work\\note.ts and unc \\\\server\\share\\note.ts",
      "email me at dev@example.com about packages/engine/src/a.ts",
    ].join("\n");
    expect(extractCompletionClaimCitations(claim).paths).toEqual(["packages/engine/src/a.ts"]);
  });

  it("requires a file extension and at least two segments for a path citation", () => {
    expect(extractCompletionClaimCitations("touched packages/engine and src/index and a/b.txt")
      .paths).toEqual(["a/b.txt"]);
  });

  it("dedupes, preserves order, and caps each citation kind at 20", () => {
    const dupes = "commit abc1234 and commit abc1234 and commit def4567 landed on main.";
    expect(extractCompletionClaimCitations(dupes).shas).toEqual(["abc1234", "def4567"]);
    // Distinct 7-char hex tokens (each carries a hex LETTER, so none is the decimal-count shape).
    const many = Array.from({ length: 30 }, (_, i) => (0xabcdef0 + i).toString(16)).join(" ");
    const claim = `commit ${many} landed on main.`;
    expect(extractCompletionClaimCitations(claim).shas).toHaveLength(20);
    const manyPaths = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`).join(" ");
    expect(extractCompletionClaimCitations(`landed ${manyPaths}`).paths).toHaveLength(20);
  });

  it("returns no citations for prose-free and sentinel summaries, so the doors stay inert", () => {
    expect(extractCompletionClaimCitations("")).toEqual({ shas: [], paths: [] });
    expect(extractCompletionClaimCitations("PREMISE STALE: premise no longer holds")).toEqual({ shas: [], paths: [] });
    expect(extractCompletionClaimCitations("NO-OP: nothing to change in this repository")).toEqual({ shas: [], paths: [] });
    expect(extractCompletionClaimCitations("Implemented the guard and ran the tests.")).toEqual({ shas: [], paths: [] });
  });
});

describe("completion claim door precondition", () => {
  const task = { id: "T-1", column: "in-review" } as Task;

  it("applies only with a repo root and an integration ref, and never to a workspace card", () => {
    expect(completionClaimDoorApplies(task, "/repo", "main")).toBe(true);
    expect(completionClaimDoorApplies(task, undefined, "main")).toBe(false);
    expect(completionClaimDoorApplies(task, "/repo", undefined)).toBe(false);
    expect(completionClaimDoorApplies(task, "/repo", "  ")).toBe(false);
    expect(
      completionClaimDoorApplies(
        { ...task, workspaceWorktrees: { "repo-a": { worktreePath: "/w/a", branch: "fusion/T-1" } } } as Task,
        "/repo",
        "main",
      ),
    ).toBe(false);
  });

  it("fingerprints a claim stably and keys the notice per (card, claim, cooldown window)", () => {
    expect(completionClaimFingerprint(RUFU_355_CLAIM_TEXT)).toBe(completionClaimFingerprint(RUFU_355_CLAIM_TEXT));
    expect(completionClaimFingerprint(RUFU_355_CLAIM_TEXT)).toHaveLength(12);
    expect(completionClaimFingerprint("other claim")).not.toBe(completionClaimFingerprint(RUFU_355_CLAIM_TEXT));
    const window = 6 * 60 * 60 * 1000;
    const first = completionClaimNoticeKey("T-1", "abc123def456", 0);
    expect(first).toBe(completionClaimNoticeKey("T-1", "abc123def456", window - 1));
    expect(completionClaimNoticeKey("T-1", "abc123def456", window)).not.toBe(first);
  });
});

describe("completion claim refusal sentence", () => {
  it("names only blocking items and states which rung failed", () => {
    const sentence = buildCompletionClaimRefusalSentence([
      { code: "sha-landed-via-squash", blocking: false, sha: "corroborated1" },
      { code: "sha-unresolvable", blocking: true, sha: "976a2034d" },
      { code: "sha-not-on-integration-ref", blocking: true, sha: "59c633591" },
      { code: "path-not-on-integration-ref", blocking: true, path: "packages/engine/src/prompts/heartbeat.ts" },
    ]);
    expect(sentence).toContain("976a2034d");
    expect(sentence).toContain("does not resolve in this repository");
    expect(sentence).toContain("59c633591");
    expect(sentence).toContain("not this card's proven landed work");
    expect(sentence).toContain("packages/engine/src/prompts/heartbeat.ts");
    expect(sentence).not.toContain("corroborated1");
  });
});

describeIfGit("completion claim evidence resolver (real git)", () => {
  /** Land `fusion/T-1` exactly as the merger does: squash + the canonical task trailer line. */
  function landBySquash(repo: TempRepo): { squashSha: string; preSquash: string[] } {
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git branch fusion/T-1");
    git(repo.dir, "git checkout -q fusion/T-1");
    const preSquash = [
      commitFile(repo, "src/a.ts", "feat(T-1): first change"),
      commitFile(repo, "src/b.ts", "feat(T-1): second change"),
    ];
    git(repo.dir, "git checkout -q main");
    git(repo.dir, "git merge --squash fusion/T-1");
    git(repo.dir, 'git commit -q -m "feat(T-1): squash land" -m "Fusion-Task-Id: T-1"');
    return { squashSha: git(repo.dir, "git rev-parse HEAD"), preSquash };
  }

  const baseResolve = (repo: TempRepo, over: Partial<Parameters<typeof resolveCompletionClaimEvidence>[0]>) =>
    resolveCompletionClaimEvidence({
      repoDir: repo.dir,
      integrationRef: "main",
      shas: [],
      paths: [],
      taskId: "T-1",
      taskBranch: "fusion/T-1",
      taskCreatedAt: CARD_BIRTH,
      ...over,
    });

  it("accepts an honest squash-landed claim that raw ancestry would refuse", async () => {
    const repo = newRepo("rufu484-squash");
    const { squashSha, preSquash } = landBySquash(repo);
    // Prove rungs A and B genuinely do not apply, so this case cannot pass by accident.
    for (const sha of preSquash) {
      git(repo.dir, `git cat-file -e ${sha}^{commit}`);
      expect(isAncestor(repo, sha, "main")).toBe(false);
    }
    expect(isAncestor(repo, squashSha, "main")).toBe(true);

    const result = await baseResolve(repo, {
      shas: preSquash,
      paths: ["src/a.ts", "src/b.ts"],
      landedSha: squashSha,
    });
    expect(result.disposition).toBe("resolved");
    expect(result.findings.filter((finding) => finding.blocking)).toEqual([]);
    expect(result.squashCorroboratedCount).toBeGreaterThanOrEqual(1);
    expect(result.findings.some((finding) => finding.code === "sha-landed-via-squash")).toBe(true);
  });

  it("refuses a real commit owned by ANOTHER task, and one that merely mentions this card in prose", async () => {
    const repo = newRepo("rufu484-foreign");
    const { squashSha } = landBySquash(repo);
    git(repo.dir, "git checkout -q -b fusion/T-9 main");
    const foreignSha = commitFile(repo, "src/other.ts", "feat(T-9): other card's work\n\nFusion-Task-Id: T-9");
    const prose = await baseResolve(repo, { shas: [foreignSha], landedSha: squashSha });
    expect(prose.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["sha-not-on-integration-ref"]);
    expect(prose.findings.find((f) => f.blocking)?.sha).toBe(foreignSha.slice(0, 40).toLowerCase());

    git(repo.dir, "git checkout -q -b prose-mention fusion/T-9");
    const proseOnlySha = commitFile(repo, "src/prose.ts", "feat: unrelated change\n\nmentions T-1 in a sentence");
    const proseOnly = await baseResolve(repo, { shas: [proseOnlySha], landedSha: squashSha });
    expect(proseOnly.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["sha-not-on-integration-ref"]);
  });

  it("refuses a card-owned pre-squash SHA when the card has NOT landed", async () => {
    const repo = newRepo("rufu484-unlanded");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git branch fusion/T-1");
    git(repo.dir, "git checkout -q fusion/T-1");
    const branchSha = commitFile(repo, "src/a.ts", "feat(T-1): work not yet landed");
    const result = await baseResolve(repo, { shas: [branchSha] });
    expect(result.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["sha-not-on-integration-ref"]);
    expect(result.squashCorroboratedCount).toBe(0);
  });

  it("corroborates an ancestor land (the always-rebase shape) through rung B", async () => {
    const repo = newRepo("rufu484-ancestor");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git checkout -q -b fusion/T-1 main");
    const branchSha = commitFile(repo, "src/a.ts", "feat(T-1): on history");
    git(repo.dir, "git checkout -q main");
    git(repo.dir, "git merge -q --no-ff -m 'merge: fusion/T-1' fusion/T-1");
    expect(isAncestor(repo, branchSha, "main")).toBe(true);
    const result = await baseResolve(repo, { shas: [branchSha], paths: ["src/a.ts"] });
    expect(result.findings.filter((f) => f.blocking)).toEqual([]);
    expect(result.shaOnIntegrationRefCount).toBe(1);
    expect(result.squashCorroboratedCount).toBe(0);
  });

  it("blocks a fabricated SHA at existence-only intake too, while accepting a real branch commit", async () => {
    const repo = newRepo("rufu484-intake");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git checkout -q -b fusion/T-1 main");
    const branchSha = commitFile(repo, "src/a.ts", "feat(T-1): pre-merge work");
    const result = await baseResolve(repo, { integrationRef: undefined, shas: [branchSha, "976a2034d"] });
    expect(result.disposition).toBe("resolved");
    const blocking = result.findings.filter((f) => f.blocking);
    expect(blocking.map((f) => f.code)).toEqual(["sha-unresolvable"]);
    expect(blocking[0]?.sha).toBe("976a2034d");
  });

  it("replays the RUFU-355 claim and refuses both SHAs plus the missing path", async () => {
    const repo = newRepo("rufu484-replay");
    commitFile(repo, "README.md", "chore: baseline");
    const { shas, paths } = extractCompletionClaimCitations(RUFU_355_CLAIM_TEXT);
    const result = await baseResolve(repo, { shas, paths, landedSha: git(repo.dir, "git rev-parse HEAD") });
    expect(result.disposition).toBe("resolved");
    expect(result.findings.filter((f) => f.blocking).map((f) => f.code).sort()).toEqual([
      "path-not-on-integration-ref",
      "sha-unresolvable",
      "sha-unresolvable",
    ]);
    const sentence = buildCompletionClaimRefusalSentence(result.findings);
    expect(sentence).toContain("976a2034d");
    expect(sentence).toContain("59c633591");
    expect(sentence).toContain("packages/engine/src/prompts/heartbeat.ts");
  });

  it("asks intake only about commit existence, so a cited path never refuses an honest completion", async () => {
    const repo = newRepo("rufu484-intake-paths");
    commitFile(repo, "README.md", "chore: baseline");
    const branchOnly = await baseResolve(repo, {
      integrationRef: undefined,
      shas: [commitFile(repo, "src/wip.ts", "feat(T-1): pre-merge work")],
      paths: ["src/wip.ts", "never/committed/anywhere.ts"],
    });
    expect(branchOnly.disposition).toBe("resolved");
    expect(branchOnly.findings).toEqual([]);
  });

  it("satisfies a path from recorded landed files, and exempts a gitignored forensic artifact", async () => {
    const repo = newRepo("rufu484-paths");
    commitFile(repo, "README.md", "chore: baseline");
    writeFileSync(join(repo.dir, ".gitignore"), ".fusion/\n");
    const result = await baseResolve(repo, {
      paths: [
        "packages/deleted/after-landing.ts",
        ".fusion/tasks/T-1/evidence.md",
        "not/landed/either.ts",
      ],
      landedFiles: ["packages/deleted/after-landing.ts"],
    });
    expect(result.findings.map((f) => f.path)).toEqual(["not/landed/either.ts"]);
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-05-14:40 (RUFU-1345):
  The two measured wedges, both landed and both refused at their own finalize door: RUFU-625 cited
  `types/task/task-log.ts` for `packages/core/src/types/task/task-log.ts` (squash `bd79f6d0`), and RUFU-653
  cited `executor/record-main-checkout-landed.ts` for `packages/engine/src/executor/record-main-checkout-landed.ts`
  (squash `eddbfe5830`, 11 refusals, `merge_retries` 3). A completion summary names a file the way an author
  reads it in an editor; the door accepts that only against the landing's own recorded proof.
  */
  it("corroborates a package-relative citation against the landing's own recorded file list", async () => {
    const repo = newRepo("rufu1345-suffix-landedfiles");
    commitFile(repo, "README.md", "chore: baseline");
    const result = await baseResolve(repo, {
      paths: ["executor/record-main-checkout-landed.ts"],
      landedFiles: [
        "packages/engine/src/executor/record-main-checkout-landed.ts",
        "packages/engine/src/merge/other.ts",
      ],
    });
    expect(result.findings.filter((f) => f.blocking)).toEqual([]);
    expect(result.findings.map((f) => f.code)).toEqual(["path-landed-via-suffix"]);
  });

  it("corroborates a suffix from the recorded landed commit when the pass carries no landed list", async () => {
    const repo = newRepo("rufu1345-suffix-commit");
    const landedSha = commitFile(repo, "packages/core/src/types/task/task-log.ts", "feat(T-1): land the nested file");
    const withoutProof = await baseResolve(repo, { paths: ["types/task/task-log.ts"], landedFiles: [] });
    expect(withoutProof.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["path-not-on-integration-ref"]);

    const withProof = await baseResolve(repo, { paths: ["types/task/task-log.ts"], landedFiles: [], landedSha });
    expect(withProof.findings.filter((f) => f.blocking)).toEqual([]);
    expect(withProof.findings.map((f) => f.code)).toEqual(["path-landed-via-suffix"]);
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-06-12:33 (RUFU-1345):
  Rung 4's two proof sources are ONE statement on every real finalize: the door forwards BOTH
  `mergeDetails.landedFiles` and `mergeDetails.commitSha`, and the landed squash commit's file list IS the
  recorded list (measured on RUFU-528 after its 11:08Z land: both 28 paths, byte-identical). A union that
  does not deduplicate then reports TWO matches for a citation that names exactly ONE file, and two matches
  is the blocking `path-suffix-ambiguous` arm — so the rung RUFU-1345 landed to excuse package-relative
  citations manufactured a refusal for them on the one shape neither of its own tests drew (both passed
  `landedFiles` with no `landedSha`, which leaves the second source empty). Six of RUFU-528's ten refused
  citations were this shape, e.g. `core/src/__tests__/workspace-root-shape.test.ts` for the single landed
  file `packages/core/src/__tests__/workspace-root-shape.test.ts`.
  */
  it("does not read one landed file recorded by BOTH proof sources as several files", async () => {
    const repo = newRepo("rufu1345-rung4-union");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git branch fusion/T-1");
    git(repo.dir, "git checkout -q fusion/T-1");
    commitFile(repo, "packages/core/src/__tests__/workspace-root-shape.test.ts", "test(T-1): root shape");
    commitFile(repo, "packages/dashboard/src/routes/register-git-github.ts", "feat(T-1): refusal route");
    git(repo.dir, "git checkout -q main");
    git(repo.dir, "git merge --squash fusion/T-1");
    git(repo.dir, 'git commit -q -m "feat(T-1): squash land" -m "Fusion-Task-Id: T-1"');
    const landedSha = git(repo.dir, "git rev-parse HEAD");
    const landedFiles = git(repo.dir, `git show --name-only --format= ${landedSha}`)
      .split("\n").map((line) => line.trim()).filter(Boolean);
    // The precondition the live door actually arrives with: both sources, carrying the same paths.
    expect(landedFiles.length).toBe(2);

    const result = await baseResolve(repo, {
      paths: ["__tests__/workspace-root-shape.test.ts", "src/routes/register-git-github.ts"],
      landedFiles,
      landedSha,
    });

    expect(result.findings.filter((f) => f.blocking)).toEqual([]);
    expect(result.findings.map((f) => f.code)).toEqual(["path-landed-via-suffix", "path-landed-via-suffix"]);
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-06-12:33 (RUFU-1345):
  The defense the dedupe must not cost: a citation whose trailing segments name two DISTINCT landed files
  proves nothing about which one the claim meant, and stays blocking.
  */
  it("still refuses a citation whose suffix names two distinct landed files", async () => {
    const repo = newRepo("rufu1345-rung4-ambiguous");
    commitFile(repo, "README.md", "chore: baseline");
    const landedFiles = [
      "packages/core/src/lib/util.ts",
      "packages/dashboard/src/lib/util.ts",
    ];
    landedFiles.forEach((rel, index) => commitFile(repo, rel, `feat(T-1): sibling copy ${index}`));
    const landedSha = git(repo.dir, "git rev-parse HEAD");

    const result = await baseResolve(repo, { paths: ["src/lib/util.ts"], landedFiles, landedSha });

    expect(result.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["path-suffix-ambiguous"]);
    expect(buildCompletionClaimRefusalSentence(result.findings)).toContain("several files this card landed");
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-05-18:40 (RUFU-780):
  A landing the merge lane PROVED to be a no-op is git's own containment statement, and it records no
  per-card file list — so the path question has to be answered against the integration ref's tracked tree
  (rung 5) or not at all. Both answers are recorded as notes: the summary is re-read byte-for-byte on every
  re-probe, so a blocking refusal over its wording is a wait no agent in the loop can discharge.
  */
  it("corroborates an abbreviated citation on a proven no-op landing that recorded no landed file list", async () => {
    const repo = newRepo("rufu780-noop-ref-suffix");
    commitFile(repo, "packages/cli/src/commands/task-text-intake.ts", "feat(T-1): typed text intake");

    const withoutRung5 = await baseResolve(repo, { paths: ["src/commands/task-text-intake.ts"], landedFiles: [] });
    expect(withoutRung5.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual([
      "path-not-on-integration-ref",
    ]);

    const noOp = await baseResolve(repo, {
      paths: ["src/commands/task-text-intake.ts"],
      landedFiles: [],
      landingIsProvenNoOp: true,
    });
    expect(noOp.findings.filter((f) => f.blocking)).toEqual([]);
    expect(noOp.findings.map((f) => f.code)).toEqual(["path-landed-via-ref-suffix"]);
  });

  it("records a citation the ref cannot name as a note under a proven no-op, and still refuses it otherwise", async () => {
    const repo = newRepo("rufu780-noop-unmatched");
    commitFile(repo, "README.md", "chore: baseline");

    const noOp = await baseResolve(repo, {
      paths: ["notes/x.md"],
      landedFiles: [],
      landingIsProvenNoOp: true,
    });
    expect(noOp.findings.filter((f) => f.blocking)).toEqual([]);
    expect(noOp.findings.map((f) => f.code)).toEqual(["path-unmatched-on-noop-landing"]);

    // Anti-evasion: a landing git did NOT prove to be a no-op keeps the full refusal — RUFU-355's shape.
    const unproven = await baseResolve(repo, { paths: ["notes/x.md"], landedFiles: [] });
    expect(unproven.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual([
      "path-not-on-integration-ref",
    ]);

    // A fabricated SHA keeps its blocking force even under a proven no-op landing.
    const fabricated = await baseResolve(repo, {
      shas: ["deadbeef1"],
      paths: [],
      landedFiles: [],
      landingIsProvenNoOp: true,
    });
    expect(fabricated.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["sha-unresolvable"]);
  });

  it("requires BOTH noOpMerge and mergeConfirmed before a landing counts as proven", () => {
    expect(hasProvenNoOpLanding({ mergeDetails: { noOpMerge: true, mergeConfirmed: true } } as Task)).toBe(true);
    expect(hasProvenNoOpLanding({ mergeDetails: { noOpMerge: true } } as Task)).toBe(false);
    expect(hasProvenNoOpLanding({ mergeDetails: { mergeConfirmed: true } } as Task)).toBe(false);
    expect(hasProvenNoOpLanding({} as Task)).toBe(false);
  });

  it("refuses a suffix that matches nothing, a foreign sibling, and an ambiguous suffix", async () => {
    const repo = newRepo("rufu1345-suffix-refusals");
    commitFile(repo, "README.md", "chore: baseline");

    const absent = await baseResolve(repo, { paths: ["packages/core/src/definitely/not/real.ts"], landedFiles: [] });
    expect(absent.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["path-not-on-integration-ref"]);

    const foreign = await baseResolve(repo, { paths: ["executor/a.ts"], landedFiles: ["packages/other/myexecutor/a.ts"] });
    expect(foreign.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["path-not-on-integration-ref"]);

    const ambiguous = await baseResolve(repo, {
      paths: ["src/dup.ts"],
      landedFiles: ["packages/a/src/dup.ts", "packages/b/src/dup.ts"],
    });
    expect(ambiguous.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["path-suffix-ambiguous"]);
    expect(buildCompletionClaimRefusalSentence(ambiguous.findings)).toContain("several files this card landed");
  });

  /*
  FNXC:CompletionClaimEvidence 2026-12-07-14:05 (RUFU-1345, measured on RUFU-707 and RUFU-625):
  Rung 6 — a citation for which THIS landing recorded no proof at all, on a card whose own landing IS proven on
  the ref (rung C's `findProvenLandedCommit`, reused rather than re-derived). Two measured citation shapes, both
  delivered cards refused at their own finalize door:
    • package-relative (`types/task/task-log.ts`, `__tests__/executor-test-helpers.ts`) — no root-relative
      literal check and no recorded list can name it;
    • a DELTA landing, where `landedFiles` is the squash's net delta against a ref that already carries this
      card's earlier work, so a truthful summary cites files that are delivered yet absent from this list.
  Rung 6 answers both from the ref's OWN tracked tree and stays NON-BLOCKING and countable. Three refusals must
  survive it, and each is pinned: a path the ref cannot name, a suffix the ref names several times, and a card
  whose landing is NOT proven (rung 6 inert — otherwise the ref would corroborate work the card never did).
  */
  it("replays RUFU-707: a delta landing whose summary cites files an EARLIER landing of the same card put on main", async () => {
    const repo = newRepo("rufu707-delta-landing");
    // The card's first landing (2026-10-22, `e80a71c3d4`): the production sites and the harness it described.
    commitFile(repo, "packages/engine/src/__tests__/executor-test-helpers.ts", "fix(RUFU-707): step 1 harness");
    commitFile(repo, "packages/engine/src/execution/step-session-executor.ts", "fix(RUFU-707): step 1 identity line");
    // The card's second landing (2026-12-07, `6526c52a56`): a DELTA whose recorded file list is ONLY the doc.
    const squash = commitFile(repo, "docs/solutions/x.md", "feat(T-1): witness drift");
    expect(git(repo.dir, "git show --name-only --format= " + squash).trim())
      .toBe("docs/solutions/x.md");

    const result = await baseResolve(repo, {
      paths: ["__tests__/executor-test-helpers.ts", "execution/step-session-executor.js"],
      landedFiles: ["docs/solutions/x.md"],
      landedSha: squash,
    });

    expect(result.findings.filter((finding) => finding.blocking)).toEqual([]);
    expect(result.findings.map((finding) => `${finding.code}:${finding.path}`).sort()).toEqual([
      "path-corroborated-on-integration-ref:__tests__/executor-test-helpers.ts",
      "path-extension-variant-on-integration-ref:execution/step-session-executor.js",
    ]);
  });

  it("replays RUFU-625: a package-relative citation the ref tracks uniquely, on a card whose land is proven", async () => {
    const repo = newRepo("rufu625-package-relative");
    commitFile(repo, "README.md", "chore: baseline");
    commitFile(repo, "packages/core/src/types/task/task-log.ts", "feat(T-1): derived log rows");
    // A later delta is the landing the finalize door holds: its own file list names the cited file nothing.
    const squash = commitFile(repo, "docs/note.md", "feat(T-1): note");

    const proven = await baseResolve(repo, { paths: ["types/task/task-log.ts"], landedFiles: [], landedSha: squash });
    expect(proven.findings.filter((finding) => finding.blocking)).toEqual([]);
    expect(proven.findings.map((finding) => finding.code)).toEqual(["path-corroborated-on-integration-ref"]);

    // Gate 2 with no landed commit: rung 6 is INERT, and the same citation keeps its refusal.
    const unproven = await baseResolve(repo, { paths: ["types/task/task-log.ts"], landedFiles: [] });
    expect(unproven.findings.filter((finding) => finding.blocking).map((finding) => finding.code)).toEqual([
      "path-not-on-integration-ref",
    ]);
  });

  it("keeps refusing a path the ref cannot name, a segment-crossing sibling, and an import extension with no source", async () => {
    const repo = newRepo("rufu1345-rung6-controls");
    commitFile(repo, "README.md", "chore: baseline");
    commitFile(repo, "packages/engine/src/execution/step-session-executor.ts", "feat(T-1): the real module");
    const landedSha = git(repo.dir, "git rev-parse HEAD");

    // Anti-evasion, RUFU-1345's own negative control: a fabricated path is still refused.
    const fabricated = await baseResolve(repo, { paths: ["packages/core/src/definitely/not/real.ts"], landedFiles: [], landedSha });
    expect(fabricated.findings.filter((finding) => finding.blocking).map((finding) => finding.code)).toEqual([
      "path-not-on-integration-ref",
    ]);

    // A segment-boundary sibling is not a delivery: `notexecutor/x.ts` is not `executor/x.ts`.
    const sibling = await baseResolve(repo, { paths: ["notexecutor/step-session-executor.ts"], landedFiles: [], landedSha });
    expect(sibling.findings.filter((finding) => finding.blocking).map((finding) => finding.code)).toEqual([
      "path-not-on-integration-ref",
    ]);

    // The alias resolves ONLY to a source that exists: a `.js` citation with none keeps its refusal.
    const noSource = await baseResolve(repo, { paths: ["execution/never-wrote-this.js"], landedFiles: [], landedSha });
    expect(noSource.findings.filter((finding) => finding.blocking).map((finding) => finding.code)).toEqual([
      "path-not-on-integration-ref",
    ]);
  });

  it("refuses a citation whose trailing segments name several tracked files, naming the ref as the ambiguous set", async () => {
    const repo = newRepo("rufu1345-rung6-ambiguous");
    commitFile(repo, "README.md", "chore: baseline");
    commitFile(repo, "packages/core/src/lib/util.ts", "feat(T-1): core copy");
    commitFile(repo, "packages/dashboard/src/lib/util.ts", "feat(T-1): dashboard copy");
    const landedSha = commitFile(repo, "docs/note.md", "feat(T-1): note");

    const result = await baseResolve(repo, { paths: ["src/lib/util.ts"], landedFiles: [], landedSha });
    expect(result.findings.filter((finding) => finding.blocking).map((finding) => finding.code)).toEqual([
      "path-suffix-ambiguous",
    ]);
    // Nothing was recorded as landed, so the sentence must say the REF is what holds several files.
    expect(buildCompletionClaimRefusalSentence(result.findings)).toContain("that the integration ref tracks");
  });

  it("counts every corroboration arm so a loosened rung is measurable rather than silence", async () => {
    const repo = newRepo("rufu1345-rung6-audit");
    commitFile(repo, "README.md", "chore: baseline");
    commitFile(repo, "packages/engine/src/__tests__/executor-test-helpers.ts", "feat(T-1): harness");
    const landedSha = commitFile(repo, "docs/note.md", "feat(T-1): note");
    const audit: unknown[] = [];
    const store = {
      recordRunAuditEvent: vi.fn(async (event: unknown) => { audit.push(event); }),
      logEntry: vi.fn(async () => undefined),
    } as unknown as TaskStore;

    const held = await enforceCompletionClaimEvidence({
      store,
      task: { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task,
      // One PACKAGE-RELATIVE citation the ref corroborates through rung 6, one the ref cannot name at all:
      // the row must show both arms and block on one only.
      claimText: "Landed `__tests__/executor-test-helpers.ts` and `packages/engine/src/prompts/heartbeat.ts`.",
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      landedSha,
      source: "delivery-finalize",
    });
    expect(held.disposition).toBe("held");

    await new Promise((resolve) => setTimeout(resolve, 10));
    const row = audit[0] as { metadata: Record<string, unknown> };
    expect(row.metadata.pathCorroboratedOnIntegrationRefCount).toBe(1);
    expect(row.metadata.pathNotOnIntegrationRefCount).toBe(1);
    expect(row.metadata.blockingFindingCount).toBe(1);
    // Only the blocking citation is refused on the row: a corroborated one is never listed as unproven.
    expect(row.metadata.refusedPaths).toEqual(["packages/engine/src/prompts/heartbeat.ts"]);
  });


  it("reports retry, never a finding, when the repository or the ref cannot be measured", async () => {
    const missing = await resolveCompletionClaimEvidence({
      repoDir: join(tmpdir(), "rufu484-directory-that-does-not-exist"),
      integrationRef: "main",
      shas: ["976a2034d"],
      paths: [],
    });
    expect(missing.disposition).toBe("retry");
    expect(missing.findings).toEqual([]);

    const repo = newRepo("rufu484-badref");
    commitFile(repo, "README.md", "chore: baseline");
    const badRef = await baseResolve(repo, { integrationRef: "no-such-branch", shas: ["976a2034d"] });
    expect(badRef.disposition).toBe("retry");
    expect(badRef.reason).toBe("integration-ref-missing");
    expect(badRef.findings).toEqual([]);
  });

  it("refuses to measure an enclosing repository through a nested folder (RUFU-425 shape)", async () => {
    const outer = newRepo("rufu484-nested");
    commitFile(outer, "README.md", "chore: baseline");
    const inner = join(outer.dir, "not-a-repo");
    mkdirSync(inner, { recursive: true });
    const result = await resolveCompletionClaimEvidence({
      repoDir: inner,
      integrationRef: "main",
      shas: ["976a2034d"],
      paths: [],
    });
    expect(result.disposition).toBe("retry");
    expect(result.reason).toBe("repository-not-own-toplevel");
    expect(result.findings).toEqual([]);
  });

  it("passes citations through the door: inert without them, held with a refusal row and History line", async () => {
    const repo = newRepo("rufu484-door");
    commitFile(repo, "README.md", "chore: baseline");
    const audit: unknown[] = [];
    const history: string[] = [];
    const store = {
      recordRunAuditEvent: vi.fn(async (event: unknown) => { audit.push(event); }),
      logEntry: vi.fn(async (_id: string, message: string) => { history.push(message); }),
    } as unknown as TaskStore;
    const task = { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task;

    const inert = await enforceCompletionClaimEvidence({
      store,
      task,
      claimText: "Implemented the guard, no citations here.",
      repoDir: repo.dir,
      integrationRef: "main",
      source: "delivery-finalize",
    });
    expect(inert.disposition).toBe("inert");

    const held = await enforceCompletionClaimEvidence({
      store,
      task,
      claimText: RUFU_355_CLAIM_TEXT,
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      source: "delivery-finalize",
    });
    expect(held.disposition).toBe("held");
    if (held.disposition !== "held") return;
    expect(held.refusal).toContain("976a2034d");
    expect(held.refusal).toContain("59c633591");
    expect(held.refusal).toContain("packages/engine/src/prompts/heartbeat.ts");
    expect(history).toHaveLength(1);
    expect(history[0]).toContain("completion-claim-evidence-unproven:");

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(audit).toHaveLength(1);
    const row = audit[0] as { mutationType: string; metadata: Record<string, unknown> };
    expect(row.mutationType).toBe("task:completion-claim-evidence-refused");
    expect(row.metadata.source).toBe("delivery-finalize");
    expect(row.metadata.outcome).toBe("refused");
    expect(row.metadata.shaUnresolvableCount).toBe(2);
    expect(row.metadata.pathNotOnIntegrationRefCount).toBe(1);
    expect(row.metadata.citedShaCount).toBe(2);
    expect(row.metadata.claimFingerprint).toHaveLength(12);
    expect(row.metadata.refusedPaths).toEqual(["packages/engine/src/prompts/heartbeat.ts"]);
    // The row describes citations, never the claim: no sentence fragment of the claim may appear.
    expect(JSON.stringify(row.metadata)).not.toContain("false REVISE");
    expect(JSON.stringify(row.metadata)).not.toContain("card done");
  });

  it("records a deferral instead of a refusal when a citing claim's repository is unreadable", async () => {
    const audit: unknown[] = [];
    const store = {
      recordRunAuditEvent: vi.fn(async (event: unknown) => { audit.push(event); }),
      logEntry: vi.fn(async () => undefined),
    } as unknown as TaskStore;
    const outcome = await enforceCompletionClaimEvidence({
      store,
      task: { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task,
      claimText: "commit 976a2034d landed on main.",
      repoDir: join(tmpdir(), "rufu484-door-unreadable"),
      integrationRef: "main",
      source: "delivery-finalize",
    });
    expect(outcome.disposition).toBe("retry");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(audit).toHaveLength(1);
    const row = audit[0] as { metadata: Record<string, unknown> };
    expect(row.metadata.outcome).toBe("deferred");
    expect(typeof row.metadata.reason).toBe("string");
    expect(store.logEntry).not.toHaveBeenCalled();
  });
});

/*
FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654, operator choice A, measured on board
proj_9326d74a133b421a): a path cited in a closing summary counts as a delivery claim ONLY when the card
declared that path (or its parent directory) in `## File Scope`. The anchor restricts WHICH paths are
claims; it never weakens the corroboration ladder for the claims the card did make, never touches the SHA
arm, and fails closed: no resolvable scope, an empty scope, or `scopeOverride === true` keep today's
behaviour of harvesting and corroborating every path.
*/
describe("File Scope anchor unit contract", () => {
  it("matches only the declared path, a declared parent directory, or a glob — never a same-directory sibling", () => {
    const scope = [
      "packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts",
      "packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json",
    ];
    expect(citedPathIsDeclaredInFileScope(scope[0]!, scope)).toBe(true);
    expect(citedPathIsDeclaredInFileScope(scope[1]!, scope)).toBe(true);
    // The misattribution guard: a SIBLING of a declared file is not declared.
    expect(
      citedPathIsDeclaredInFileScope("packages/cli/src/__tests__/retry-surface-other.test.ts", scope),
    ).toBe(false);
    // A declared parent directory declares every file inside it, with or without the trailing slash.
    expect(citedPathIsDeclaredInFileScope("docs/architecture.md", ["docs/"])).toBe(true);
    expect(citedPathIsDeclaredInFileScope("docs/deep/architecture.md", ["docs"])).toBe(true);
    // Globs keep the merger's glob semantics.
    expect(citedPathIsDeclaredInFileScope("packages/engine/src/x/y.ts", ["packages/engine/src/**"])).toBe(true);
    expect(citedPathIsDeclaredInFileScope("packages/core/src/x/y.ts", ["packages/engine/src/**"])).toBe(false);
    expect(citedPathIsDeclaredInFileScope("src/a.ts", [])).toBe(false);
  });

  it("resolves the anchor from the store seam, falls back to the prompt, and fails closed", async () => {
    const withSeam = { parseFileScopeFromPrompt: vi.fn(async () => ["src/a.ts"]) } as unknown as TaskStore;
    await expect(readDeclaredFileScopeAnchor(withSeam, { id: "T-1" } as Task)).resolves.toEqual(["src/a.ts"]);
    // scopeOverride === true: no anchor, whatever the scope section says.
    await expect(
      readDeclaredFileScopeAnchor(withSeam, { id: "T-1", scopeOverride: true } as Task),
    ).resolves.toBeUndefined();
    // A refusing seam is not an anchor: the door keeps today's behaviour.
    const throwing = {
      parseFileScopeFromPrompt: vi.fn(async () => { throw new Error("PROMPT.md unreadable"); }),
    } as unknown as TaskStore;
    await expect(readDeclaredFileScopeAnchor(throwing, { id: "T-1" } as Task)).resolves.toBeUndefined();
    // No seam: the card's own prompt text is the fallback, parsed by the shared reader.
    const promptTask = {
      id: "T-1",
      prompt: "## File Scope\n\n- `src/a.ts`\n",
    } as unknown as Task;
    await expect(readDeclaredFileScopeAnchor({} as TaskStore, promptTask)).resolves.toEqual(["src/a.ts"]);
    // No seam and no prompt: nothing to anchor to.
    await expect(readDeclaredFileScopeAnchor({} as TaskStore, { id: "T-1" } as Task)).resolves.toBeUndefined();
  });
});

describeIfGit("File Scope anchor at the finalize door (RUFU-654 symptom verification)", () => {
  /*
  FNXC:CompletionClaimEvidence 2026-12-07-22:49 (RUFU-654):
  The card's ACTUAL closing summary (read verbatim from the board's persisted `task.summary`), its ACTUAL
  declared `## File Scope`, and its ACTUAL landing shape: one delivered test file, squash-landed with the
  canonical trailer. The replica repo keeps the two repo files the real `main` already carried and this card
  did not change — the in-scope inventory fixture — and deliberately does NOT carry the files the summary
  merely cited while diagnosing, because their absence from the ref is exactly what made the pre-anchor door
  refuse a claim the card never made. With the anchor, the 6 out-of-scope citations are not claims, the
  delivered file and the untouched in-scope fixture corroborate, and the door allows.
  */
  function rufu654Replica(): { repo: TempRepo; landedSha: string } {
    const repo = newRepo("rufu654-doorb-anchor");
    commitFile(repo, "README.md", "chore: baseline");
    // The in-scope-but-untouched fixture: on the real main before this card, unchanged by it.
    commitFile(repo, "packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json", "chore: baseline fixture");
    git(repo.dir, "git branch fusion/T-1");
    git(repo.dir, "git checkout -q fusion/T-1");
    commitFile(repo, "packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts", "RUFU-654: scan the chat-lane retry tool");
    git(repo.dir, "git checkout -q main");
    git(repo.dir, "git merge --squash fusion/T-1");
    git(repo.dir, 'git commit -q -m "RUFU-654: scan the chat-lane retry tool" -m "Fusion-Task-Id: T-1"');
    return { repo, landedSha: git(repo.dir, "git rev-parse HEAD") };
  }

  const R654_SCOPE = [
    "packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json",
    "packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts",
  ];
  const R654_DELIVERED = "packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts";

  function storeWithScope(scope: string[]): TaskStore {
    return {
      parseFileScopeFromPrompt: vi.fn(async () => scope),
      recordRunAuditEvent: vi.fn(async () => undefined),
      logEntry: vi.fn(async () => undefined),
    } as unknown as TaskStore;
  }

  it("pins the harvest: the real summary cites 8 paths and no SHAs, the command argument suppressed", () => {
    const { paths, shas } = extractCompletionClaimCitations(RUFU_654_CLOSING_SUMMARY);
    expect(shas).toEqual([]);
    expect(paths).toEqual([
      "packages/core/src/tasks/manual-retry-reset.ts",
      "packages/cli/src/commands/task.ts",
      "packages/cli/src/extension.ts",
      "packages/dashboard/src/routes/register-task-workflow-routes.ts",
      "packages/engine/src/agent-tools.ts",
      "packages/cli/src/__tests__/retry-surface-clears-recovery-register.test.ts",
      "docs/architecture.md",
      "packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json",
    ]);
  });

  it("no longer refuses RUFU-654's real closing summary: the 6 read-only citations are not claims", async () => {
    const { repo, landedSha } = rufu654Replica();

    // Resolve level: the anchor counts the suppressed non-claims instead of silencing them.
    const resolved = await resolveCompletionClaimEvidence({
      repoDir: repo.dir,
      integrationRef: "main",
      shas: [],
      paths: extractCompletionClaimCitations(RUFU_654_CLOSING_SUMMARY).paths,
      taskId: "T-1",
      taskBranch: "fusion/T-1",
      taskCreatedAt: CARD_BIRTH,
      landedFiles: [R654_DELIVERED],
      landedSha,
      declaredScopePatterns: R654_SCOPE,
    });
    expect(resolved.disposition).toBe("resolved");
    expect(resolved.findings.filter((f) => f.blocking)).toEqual([]);
    expect(resolved.outOfScopePathCount).toBe(6);

    // Door level: the real summary against the real scope no longer refuses the card.
    const outcome = await enforceCompletionClaimEvidence({
      store: storeWithScope(R654_SCOPE),
      task: { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task,
      claimText: RUFU_654_CLOSING_SUMMARY,
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [R654_DELIVERED],
      landedSha,
      source: "delivery-finalize",
    });
    expect(outcome.disposition).not.toBe("held");
    expect(outcome.disposition).toBe("allow");
  });

  it("still refuses a DECLARED path that was not delivered — the anchor narrows claims, it does not excuse them", async () => {
    const repo = newRepo("rufu654-anchor-in-scope");
    commitFile(repo, "README.md", "chore: baseline");
    const outcome = await enforceCompletionClaimEvidence({
      store: storeWithScope(["src/declared-but-missing.ts"]),
      task: { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task,
      claimText: "Landed `src/declared-but-missing.ts` as the deliverable.",
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      source: "delivery-finalize",
    });
    expect(outcome.disposition).toBe("held");
    if (outcome.disposition !== "held") return;
    expect(outcome.refusal).toContain("src/declared-but-missing.ts");
    expect(outcome.refusal).toContain("not present on the integration ref");
  });

  it("fails closed: an empty or absent File Scope keeps today's behaviour and still refuses non-delivered paths", async () => {
    const repo = newRepo("rufu654-anchor-empty-scope");
    commitFile(repo, "README.md", "chore: baseline");
    const task = { id: "T-1", column: "in-review", createdAt: CARD_BIRTH } as Task;
    const claim = "Landed `src/never-landed.ts` as the deliverable.";

    // The seam answered, and the section is empty: NOT "nothing to check".
    const empty = await enforceCompletionClaimEvidence({
      store: storeWithScope([]),
      task,
      claimText: claim,
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      source: "delivery-finalize",
    });
    expect(empty.disposition).toBe("held");

    // No seam and no prompt on the row: nothing to anchor to, the door keeps harvesting every path.
    const seamless = {
      recordRunAuditEvent: vi.fn(async () => undefined),
      logEntry: vi.fn(async () => undefined),
    } as unknown as TaskStore;
    const absent = await enforceCompletionClaimEvidence({
      store: seamless,
      task,
      claimText: claim,
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      source: "delivery-finalize",
    });
    expect(absent.disposition).toBe("held");
  });

  it("keeps today's behaviour under scopeOverride: out-of-scope citations are still claimed and refused", async () => {
    const repo = newRepo("rufu654-anchor-override");
    commitFile(repo, "README.md", "chore: baseline");
    const outcome = await enforceCompletionClaimEvidence({
      store: storeWithScope(R654_SCOPE),
      task: { id: "T-1", column: "in-review", createdAt: CARD_BIRTH, scopeOverride: true } as Task,
      claimText: "Landed `src/outside-the-declared-scope.ts` as the deliverable.",
      repoDir: repo.dir,
      integrationRef: "main",
      landedFiles: [],
      source: "delivery-finalize",
    });
    expect(outcome.disposition).toBe("held");
    if (outcome.disposition !== "held") return;
    expect(outcome.refusal).toContain("src/outside-the-declared-scope.ts");
  });

  it("leaves the SHA arm untouched: a cited SHA the card did not deliver still refuses under an active anchor", async () => {
    const repo = newRepo("rufu654-anchor-sha");
    commitFile(repo, "README.md", "chore: baseline");
    git(repo.dir, "git checkout -q -b fusion/T-9 main");
    const foreignSha = commitFile(repo, "src/other.ts", "feat(T-9): other card's work\n\nFusion-Task-Id: T-9");
    const result = await resolveCompletionClaimEvidence({
      repoDir: repo.dir,
      integrationRef: "main",
      shas: [foreignSha],
      paths: [],
      taskId: "T-1",
      taskBranch: "fusion/T-1",
      taskCreatedAt: CARD_BIRTH,
      declaredScopePatterns: R654_SCOPE,
    });
    expect(result.findings.filter((f) => f.blocking).map((f) => f.code)).toEqual(["sha-not-on-integration-ref"]);
    expect(result.outOfScopePathCount).toBe(0);
  });
});
