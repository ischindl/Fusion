/*
FNXC:VitestCollectionScope 2026-11-21-04:50 (RUFU-618):
Vitest does not honor `.gitignore`, so a run rooted above Fusion's ignored scratch trees executes
whole-repository test copies that belong to other cards' worktrees (`.fusion/worktrees/**`,
`.fusion/recovery/worktrees/**`, repo-root `.worktrees/**`, `.tmp-fn-*`/`.tmp-kb-*` acquisition
strays). Measured 2026-10-10: one filtered run reported 23 failures, every one such a copy, while
the real file passed on `main`. That output is NOT flake evidence — it is a collection defect.

Required #4 of RUFU-618 closes the destruction path: the AGENTS.md "quarantine on sight" and
deletion ratchet tell agents to evict tests that fail without a real bug, so a phantom failure read
off scratch-copy output would evict a GREEN test. Consumers that turn run output into a ledger row
or a gate selection must reject evidence paths inside these trees:

- Gate/allow-list MEMBERS are package-relative test paths; none can legitimately live under a dot
  scratch tree, so any `.fusion/`, `.worktrees/`, or `.tmp-fn-*`/`.tmp-kb-*` SEGMENT in a member
  path is collection-defect evidence (`isCollectionDefectPath`).
- Quoted run output in free text (a quarantine `reason`) needs a narrower rule: a test may
  legitimately read `.fusion/tasks/...` data at runtime, so only citations of the WORKTREE-COPY
  trees — `.fusion/worktrees/`, `.fusion/recovery/`, `.worktrees/`, `.tmp-fn-*`, `.tmp-kb-*` —
  mark an output as produced by a defective collection (`findScratchWorktreeCitations`).
*/

const PATH_CHARS = "[A-Za-z0-9_.:@~+/\\\\-]";

/** A list-member path (repo- or package-relative) living under any Fusion scratch/working-copy tree. */
export function isCollectionDefectPath(value) {
  const normalized = String(value ?? "").replaceAll("\\", "/");
  return (
    /(?:^|\/)\.fusion\/|(?:^|\/)\.worktrees\/|(?:^|\/)\.tmp-fn-[^/]+|(?:^|\/)\.tmp-kb-[^/]+/.test(normalized) ||
    normalized === ".fusion" ||
    normalized === ".worktrees"
  );
}

/**
 * Citations of WORKTREE-COPY trees inside free text (quarantine `reason`s). Matches path-like
 * tokens rooted at or passing through `.fusion/worktrees/`, `.fusion/recovery/`, `.worktrees/`,
 * `.tmp-fn-*`, `.tmp-kb-*` — the trees that hold whole-repository copies. A bare mention of
 * `.fusion/tasks` or other runtime data paths is NOT a citation: only copy-bearing trees are.
 */
export function findScratchWorktreeCitations(text) {
  const pattern = new RegExp(
    `${PATH_CHARS}*(?:\\.fusion\\/(?:worktrees|recovery)\\/|\\.worktrees\\/|\\.tmp-fn-${PATH_CHARS}*\\/|\\.tmp-kb-${PATH_CHARS}*\\/)${PATH_CHARS}*`,
    "g",
  );
  return String(text ?? "").match(pattern) ?? [];
}
