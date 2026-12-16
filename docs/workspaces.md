# Workspaces (Multi-Repository Projects)

## Overview

A workspace is one Fusion project whose root is **not** a Git repository and whose direct child directories are Git repositories. Use it when one task regularly changes several repositories that must be reviewed and landed together. Use separate Fusion projects when the repositories have independent task queues, settings, or lifecycle ownership.

| Concern | Single-repository project | Workspace project |
| --- | --- | --- |
| Project root | Git repository | Browse-only non-Git parent directory |
| Task checkout | One task-ID worktree | One task-ID worktree per configured sub-repository |
| Landing | One merge | Per-repository, non-atomic land loop |
| Recovery | Single merge recovery | Per-repository landing proof and partial-land recovery |

## Setup and detection

You can register a workspace from three surfaces:

- In the **Setup Wizard**, choose **Use Existing Directory**. Fusion calls `POST /api/projects/detect-workspace` while you select the directory and pre-checks **Workspace mode (multi-repo)** when it finds candidates. The checkbox applies only to an existing directory.
- The project registration API accepts `workspaceMode`. An explicit `true` requests detection; an omitted value also permits automatic detection. The detection endpoint returns `{ repos, isWorkspace }`.
- The interactive CLI project resolver detects candidates, asks you to confirm workspace mode, initializes the store, then writes the workspace configuration.

`detectWorkspaceRepos` scans only direct children of the selected root. It excludes `node_modules`, `.fusion`, `.git`, and `.pi`; a child must have a `.git` marker and pass a real Git work-tree probe. Nested repositories are not discovered. Registration then prepares every configured or detected member: each member must have a verifiable `HEAD` and the managed `.gitignore` rules (`.fusion/`, `.pi/`, `.worktrees/`, `fusion.db`, `fusion.db-wal`, and `fusion.db-shm`). Each member independently reconciles its own local integration ref from its own settings and Git refs; a workspace root never supplies one shared default branch. If a member is non-Git or unborn, Fusion initializes it and creates a baseline; if preparation fails, no workspace project row is registered or activated. When workspace configuration is present, `ensureGitRepositoryForProjectPath` intentionally skips `git init` at the root: do not create a root repository just to make workspace mode work.

### The root must not be a Git repository (enforced)

The definition above is an enforced invariant, not a convention. Before any surface that creates or grows a workspace configuration writes, Fusion asks the root one question with two parts: does Git consider it inside a work tree, and is that work tree **the root itself** (`git rev-parse --show-toplevel` equals the root, compared after resolving symlinks). Only "yes, and it is not the root itself" is a supported workspace.

The second half is not decoration. `--is-inside-work-tree` walks **up**, so a plain parent directory that merely happens to sit inside somebody else's repository answers `true` while owning no repository of its own — demanding the first answer alone would refuse the one layout this invariant protects. See [Lane geometry: a lane folder is not always a repository](#lane-geometry-a-lane-folder-is-not-always-a-repository).

When the root **is** its own repository, each boundary refuses and names the supported shape and the remedy:

| Boundary | Behaviour |
| --- | --- |
| Enabling workspace mode (setting, CLI, or any settings writer) | refused, nothing written (no `workspace.json`, no `config.json` mirror) |
| Adding a member (`addWorkspaceRepo`, `POST /api/git/workspace-repos`) | refused, including an add that would leave the list unchanged |
| Registering a project with `workspaceMode: true` | refused and logged; automatic detection is skipped and logged |
| Reading members (`GET /api/git/workspace-repos`) | reports `rootRepository` with the same sentence, shown as a warning in **Settings → General → Workspace repositories** |

One reason code (`root-is-git-repository`) and one sentence are shared by all of them, so a refusal, a documentation page, and the settings card cannot disagree.

A project saved before this invariant existed is **not** disabled: its configuration keeps loading so the board keeps working, and the notice above is how you learn the shape. The remedy is structural and deliberately never automatic — move the project root up to the plain parent directory, or remove the root's stray `.git`, then re-add the members. Deleting a `.git` directory discards a repository, so Fusion never does it for you.

Full measured background, including the merge-lane gitlink finding this work came out of: [docs/solutions/architecture/workspace-root-is-not-a-git-repository-and-the-unreachable-gitlink-guard.md](solutions/architecture/workspace-root-is-not-a-git-repository-and-the-unreachable-gitlink-guard.md) and [docs/solutions/reliability/legacy-merge-lane-gitlink-guard-unreachable.md](solutions/reliability/legacy-merge-lane-gitlink-guard-unreachable.md).

## The workspace config file

Fusion records members in:

```text
<workspace-root>/.fusion/workspace.json
```

For example:

```json
{
  "repos": ["api", "web"]
}
```

Each `repos` entry is relative to the workspace root and must stay inside it. Absolute paths, `..` escapes, empty values, and non-string values are rejected or filtered when `loadWorkspaceConfig` reads the file. Keep member repositories as direct children so they remain discoverable and easy to operate.

The configuration file is written by registration, repository initialization, the interactive CLI resolver, and `addWorkspaceRepo`. The configuration file makes the root a workspace at repository-initialization time. The automatic path prepares members before publishing the workspace decision, then writes the `workspaceMode` setting before `workspace.json`, preventing a partially written configuration from making the next registration incorrectly treat the root as a workspace. The root remains browse-only and non-Git throughout.

## Adding a repository to an existing workspace

In **Settings → General → Workspace repositories**, choose a detected candidate or enter a direct-child directory and select **Add**. The same operation is available to integrations as `POST /api/git/workspace-repos` with `{ "repo": "api" }`. Adds are idempotent. Fusion requires an in-root direct child that is a real Git work tree and rejects excluded names (`node_modules`, `.fusion`, `.git`, `.pi`, `.worktrees`), absolute paths, and escapes. An add is also refused on a root that is itself a Git repository — including one that merely re-confirms an already-listed member — so an unsupported membership list cannot be renewed by an ordinary edit.

Workspace membership is captured when a task begins. Fusion acquires every configured member for that task, so adding or removing a repository affects later tasks rather than changing a running task's checkout set. Create a follow-up task when newly configured repository work is needed.

## The workspaceMode setting

`workspaceMode` is a project-scoped boolean. Its default is unset, which is disabled: when enabled, the project root is treated as a workspace containing multiple Git sub-repositories; tasks run per sub-repository and Fusion does not create a root Git repository. You can set it during existing-directory registration through the Setup Wizard.

An explicit `workspaceMode: false` in `.fusion/config.json` prevents `ensureGitRepositoryForProjectPath` from automatically detecting and re-enabling workspace mode. The setting is not itself the member list: the workspace-config writers are registration, repository initialization, and the interactive CLI flow. If you change the setting and need to create, remove, or refresh `.fusion/workspace.json`, re-register the project or manage that file deliberately; toggling alone may not create or remove it.

## How a workspace task executes

A workspace task owns one task directory containing a child Git worktree for **every repository configured in** `.fusion/workspace.json`. Fusion acquires that complete set when the task starts, using the task ID for each checkout name, and keeps the set stable for the task lifetime. That directory is the session cwd, the single isolation-boundary root, and (when enabled) the sandbox writable root; there is no positional coordinator repository. Repository-relative paths such as `api/src/server.ts` therefore work naturally in one session. The singular `task.worktree` field remains unset for workspace tasks.

<!--
FNXC:WorkspacePathMigration 2026-12-13-00:20:
Member checkout locations are derived from the project root at acquisition, so a project path
repoint invalidates any persisted member path that still points at the old root (RUFU-569). The
paragraph below records that this is a named stale-path condition with an automatic repair, not a
per-card git failure and not a deletion target.
-->

Because member checkout locations are derived from the project root at acquisition, repointing a workspace project's path invalidates any persisted `task.workspaceWorktrees.*.worktreePath` still pointing at the old root. The next acquisition of an affected card treats such an out-of-root entry as "no checkout", re-derives the member path under the current root, and rewrites the entry inside the acquiring transaction — keeping `branch`, `baseCommitSha`, and `landedSha` untouched. The old directory is never deleted or moved by Fusion; deletion is an operator decision taken after the rows are repointed. Execute, review, merge, and land refuse this state under the named class `workspace-member-worktree-outside-project:<member>`, never as a per-card git problem.

Planning, prompt-based Plan Review, implementation, and read-only graph gates run from that task directory under a `workspace-task-dir` boundary. The boundary declares every configured child repository and never permits a session to fall back to the operator checkout. Workspace Plan Review scripts remain unsupported because the script runner cannot yet receive this multi-root boundary.

Agents do not choose, acquire, or extend individual repository checkouts. `.fusion/workspace.json` is the single source of membership; the durable repository scope is a confirmed snapshot for review evidence and landing, not a planner heading or an operator selection.

### Dispatch-time base refresh

At implementation dispatch, Fusion refreshes each configured repository checkout onto that repository's recorded base branch. This also runs after a task is released from a file-overlap hold, so work resumes from the latest landed base rather than the one captured when its checkout was first acquired. A dirty checkout, rebase conflict, or unresolvable base keeps its local base unchanged and defers rebase/conflict handling to the merge lane; these refresh outcomes do not block execution. Worktrunk-backed checkouts are not refreshed.

### File overlap in workspace mode

A workspace task retains its file-scope claim while any per-repository checkout exists, including while it waits in a review or hold lane. Prefer repository-qualified `## File Scope` entries such as `api/src/server.ts`. An unprefixed entry such as `src/server.ts` is conservatively interpreted as applying inside every configured repository, so it still serializes work against a repository-qualified peer.

### Dependency readiness before Plan Review

Every fresh member worktree performs a bounded root-level dependency bootstrap. Fusion recognizes Node (`pnpm`, npm, Yarn, Bun), Python (`uv`, Poetry, Pipenv, pip), Rust, Go, PHP, Ruby, .NET, Maven, Gradle, Elixir, Dart/Flutter, and Swift manifests. A row runs only when its required binary is available on `PATH`; a plain static repository with no manifest or lock evidence starts no command and is `not-needed`.

Fusion records readiness in `<private-git-dir>/fusion-dependency-install.json`, including the chosen command and rationale, and also writes that rationale to the task log. A configured `worktreeInitCommand` is authoritative in planning, execution, review, AI merge, and direct merge verification: it replaces all inference and is the operator escape hatch for a project-specific setup command. For inferred `uv`, Fusion reads only root `pyproject.toml`, `.python-version`, and bounded PATH launcher names. An unsatisfied `requires-python` with managed downloads disabled is `environment-incompatible`; declared extras or non-default dependency groups are `configuration-required` rather than guessed. The diagnostic records the required version, discovered versioned launchers (and unversioned uncertainty), inferred/refused command, and `worktreeInitCommand` resolution. A configuration-required row can otherwise clear only after an engine-observed successful command explicitly selecting extras or groups, never bare `uv sync --frozen` or a reasoned `none` decision. Unknown package-manager evidence (named manifests such as `flake.nix` and a bounded root-level lockfile/declaration shape rule) is `unrecognized`, not dependency-free. The planner receives the affected repository and evidence, then uses the planning-only `fn_install_worktree_dependencies` tool to run an engine-observed install or record a reasoned `none` decision.

Before prompt Plan Review dispatches, Fusion retries ordinary unresolved rows once. A deterministic runtime/group configuration refusal instead holds Plan Review in place without consuming the revision or replan budget, because repeating the same inferred command cannot resolve declared metadata. Transient command exits, timeouts, spawn failures, and registry/network failures retain the ordinary `Dependencies are not installed.` REVISE and bounded replan behavior. A missing or unreadable probe is `not-determined`, logged, and does not block review.

### Custom working branches

In the task form's **Advanced** branch controls, an operator can enter one branch name for a workspace task. Fusion validates the name as a safe Git branch/ref name: it rejects empty or whitespace-padded names, spaces or control characters, `..`, `@{`, a leading `-`, empty path segments, dot-prefixed segments, and trailing `.` or `.lock` segments. Fusion applies the exact valid name in every acquired sub-repository. If the branch already exists in a member repository, Fusion attaches to it without recreating it; it still refuses a branch that is checked out by another live worktree.

Fusion records whether a branch was written by an operator or by Fusion. An operator-supplied branch is retained after merge, teardown, and recovery, including a name under the `fusion/` namespace, and PR creation uses it as the head branch. Fusion continues to clean up branches it created itself, including canonical `fusion/<task-id>` branches and entry-point-derived branch-group branches. Ownership follows recorded write provenance, not a branch-name prefix: editing a branch-group task transfers the selected branch to the operator; a later Fusion group reassignment takes ownership back. Shared-group members still work on their canonical task branch. Older tasks without a provenance marker retain their existing behavior.

## Choosing the base branch

Set a task's `baseBranch` in the New Task form or Task Detail to choose the base for a workspace task. At acquisition, Fusion verifies that ref independently in every sub-repository. Where it resolves, it is that worktree's start point, base-SHA anchor, land target, and revert target. Where it does not resolve, Fusion safely falls back to that repository's own integration branch rather than failing acquisition; the requested and selected refs are recorded in the task log and Task Detail, while run audit stores only the task/repository identifiers and fixed decision outcome.

The choice is pinned per repository at acquisition. The recorded `WorkspaceWorktreeEntry.baseBranch` wins for land, self-healing, and revert even if `task.baseBranch` is later edited. If a recorded ref disappears, those operations fall back to that repository's integration branch and leave a breadcrumb. Legacy entries without a recorded base (including worktrees acquired before this feature or a restored task) continue to target their own integration branch and ignore `task.baseBranch`; Fusion does not backfill them, and mixed legacy/recorded workspaces are valid. Checking out a desired branch first is not required: the task field is authoritative when it verifies in that member repository.

## Review and verification

Fusion captures changes per acquired sub-repository, not from the non-Git root. Modified file paths are repository-prefixed, such as `api/src/server.ts`, and each member is diffed against its own base. Per-repository branch attribution, contamination, and worktree-invariant checks apply to those member worktrees. A workspace Code Review evaluates every modified in-scope repository before returning one aggregate verdict, with repository-qualified findings and an outcome for each reviewed member. `fn_run_verification` can select a repository explicitly and records the selected repository with its command result.

## Merging: the per-repo land loop

`landWorkspaceTask` processes configured/acquired repositories in a deterministic per-repository loop. Each repository lands on **its own local integration ref**; a shared workspace integration branch is not used. This means the operation is non-atomic: an earlier repository can land before a later repository fails.

Each repository uses the same `landOneRepo` / `landSquash` mechanic as a single-repository project, with that repository's main checkout as `projectRootDir`. When the integration branch is checked out with local edits, `merger.allowDirtyLocalCheckoutSync` applies identically: enabled stashes tracked and untracked edits, fast-forwards, then restores them; disabled refuses the land before the ref advances.

`pushAfterMerge` also governs workspace publication. When it is off, every member lands only on its local integration ref: Fusion does not create fence refs, land intents, or remote branch writes. When it is on, each member resolves and publishes to its own selected remote under the normal workspace fence contract; `pushRemote` remains a direct-merge setting and does not select a workspace member remote.

The CLI command `fn task merge` reports each repository as `landed`, `empty`, or `failed`, and exits non-zero for a partial land. Fusion finalizes the task to `done` only after every member has either landed or has no changes to land. A partial result remains recoverable and must be treated as an operator-visible state, not as one atomic merge.

Because a supported root is not a Git repository, the land loop never encounters a root-level gitlink (submodule) entry: there is no root repository to stage one. The live merge lane (`runAiMerge` → `landOneRepo` → `landSquash`) nevertheless decides explicitly what a mode-`160000` entry means when one does appear on a squash candidate (RUFU-1365, operator decision A, 2026-12-15): at the single pre-land seam `enforceAiMergeSquashGates`, every `160000` destination entry of the approved candidate range is classified against the squash tree's `.gitmodules`. A **declared** submodule bump passes through untouched and lands — its member-repository reachability is measured as a logged tri-state (`reachable` / `proven-absent` / `unknown`) and never refused, because an uninitialized submodule in a clean-room worktree reads `unknown` and absence of evidence is not evidence of absence. An **undeclared** entry (no `.gitmodules`, or `.gitmodules` not naming the path — the stray-nested-worktree shape) raises `UndeclaredGitlinkError`: the integration ref never moves, the clean room is reset, and the durable reconciliation record is dropped so a retry cannot re-select the candidate. The legacy `160000` unstage filter still exists only inside the soft-deprecated `aiMergeTask` body that no production merge dispatches; its sentence was reworded (RUFU-1365) so it no longer asserts "project uses no submodules" while reading nothing. The decision record and measurements live in [the legacy merge-lane gitlink guard solution doc](solutions/reliability/legacy-merge-lane-gitlink-guard-unreachable.md).

## landedSha idempotency

After a repository's integration ref advances, Fusion persists that repository's `landedSha`. `isRepoLanded` first proves that recorded SHA is an ancestor of the repository integration ref. If the ref advanced but persistence was lost in that narrow window, `findProvenLandedCommit` can instead prove the task's `Fusion-Task-Id` trailer on the integration history.

On a re-run, a proven landed repository is skipped and its exact proven SHA is retained. This prevents a partial-land retry from creating a second squash commit for a repository that already landed.

## Partial-land recovery and self-healing

The non-atomic land loop has a partial-land window. The `task:reconcile-workspace-partial-land` self-healing sweep re-enqueues an eligible task so it can retry unlanded repositories while skipping proven ones. It takes no action when auto-merge is off, the user paused the task, or a live member worktree/merge owner proves work is still active.

If a member task branch is gone and Fusion has no recorded or otherwise proven `landedSha`, the sweep parks the task as failed with a manual-intervention-required error. Inspect the per-repository integration history and task logs, establish whether the missing work landed or must be recovered, then repair/retry the task only after the workspace is safe. Do not assume a partial land rolled back repositories that already landed.

Containment is a landing proof. A member whose task branch is fully contained in that member's integration
branch — with at least one commit of its own over the recorded base — is credited as landed even when no
`landedSha` was ever persisted (arm C of `findProvenLandedCommit`). Arm C fires only on all four proofs:
the branch ref resolves, its tip is an ancestor of the integration ref, the recorded base is an ancestor of
the tip with at least one commit between them (a branch still at base, or a zero-diff class, is NOT
landed), and the tip is not at or behind the revert boundary. It uses the same ancestry measurement as
`createTipAncestryProbe`, so the sweep and `fn task reconcile` cannot disagree; with no recorded base it
stays inert (fail-closed) and the member is named `unproven-no-base-commit`.

Every member the sweep does not credit carries a fixed reason code — `unlanded-branch-ahead`,
`unlanded-base-unresolvable`, `unlanded-branch-absent`, `unproven-git-unreadable`,
`unproven-no-base-commit`, or `member-worktree-missing` — written to the card's History as one sentence
per episode and projected (capped at 8) into the audit row's `memberReasons`. A repeating re-enqueue with
no stated missing member is the failure this replaces. The NUMBER of re-enqueues is not bounded here:
the ceiling on this loop is a separate, explicitly owned deliverable, and this card adds no second
counter, ceiling, or charge.

A card explicitly marked **No commits expected** is the exception: its plan states that delivery leaves no
commits, so "no branch and no landedSha" is the expected delivery shape rather than lost work. For that card
the sweep records `task:reconcile-workspace-partial-land-no-action` with reason `no-commits-expected` (once
per candidate episode), writes no failure breadcrumb, and clears in place any such park an earlier build
already wrote — it does not finalize the card itself, because accepting a git-invisible delivery is a door
that judges content. The same authorization also stops that park from refusing the card at the merge door,
the stall classifiers, or an operator's manual move to the completion lane.

Additional sweeps emit `task:reconcile-orphaned-workspace-worktree` when they remove a recorded dead member worktree and `task:reclaim-phantom-workspace-land-lease` when they reclaim a leaked member landing lease. Acquisition exclusivity is decided by a renewable durable lease; owner deletion or an execution-lane exit releases its acquire claim, while `task:reclaim-phantom-workspace-acquire-lease` and `worktree:workspace-repo-acquire-reclaimed` diagnose defensive leaked-entry recovery. Search run-audit records for these event IDs and `task:reconcile-workspace-partial-land` when diagnosing recovery.

A reclaimed member worktree has an owned restoration, so the reclaim sweep is no longer a one-way door.
`SelfHealingManager.restoreWorkspaceMemberWorktrees` — called by the `reconcileWorkspaceMemberWorktreeRestorations`
sweep and by the operator verb `fn task workspace-restore <id>` — proves each recorded entry is dead, then
re-creates the checkout by attaching the card's EXISTING `refs/heads/fusion/<id>` at the derived member
path. The branch-preservation rule is the contract: it never re-derives a branch from base, never creates
a fresh branch, never moves the card, and performs git + record work only (no dependency bootstrap, no
configured init command) because its consumer is evidence capture, which reads git alone. A missing branch
ref refuses with `member-branch-absent` rather than inventing a branch; a live checkout, a user pause,
another owner's acquire lease, an unsafe path, or a git failure each refuse with their own fixed code
(`WORKSPACE_MEMBER_RESTORE_REFUSAL_CODES`). Every verdict emits
`worktree:workspace-member-worktree-restored` (ids and fixed enums only), and a restored member writes a
History line naming the branch it attached unchanged.

The worktree-reclaim sweep reports exactly what it did, and an already-reclaimed entry is terminal. An entry
whose recorded directory is gone, whose canonical `fusion/<id>` branch is proven absent, and whose
`git worktree prune` succeeded is recorded once as `reason: "already-clean"` with `success: true`, and its
disposable `worktreePath` is blanked durably — so no later pass re-examines it, spends git work on it, or
writes another row for it. Branch presence is probed with `git show-ref` *before* the branch name is handed
to any land-proof command, which is why an already-deleted branch reads as absent instead of failing the
command that consumed it; an unreadable answer is recorded as `evidence-unknown` and deletes nothing, because
missing evidence is never proof of absence. A genuine failure keeps its own reason code so it stays
distinguishable from a clean entry: `git-teardown-failed` for the worktree list/remove/prune phase,
`branch-evidence-failed` for the land-proof phase, and `branch-evidence-unknown` for unreadable ref evidence.
A card whose every recorded path is blank and whose per-task directory is gone holds nothing reclaimable and
is skipped outright, with no git call, no merge-queue query, and no audit row. The full field-by-field
contract lives with the `task:reconcile-orphaned-workspace-worktree` declaration in
`packages/engine/src/util/run-audit.ts`.

### A recorded path is a pointer, not an address

A persisted member path says where a checkout was created, not where it lives now. Editing
`central.projects.path` therefore leaves every terminal workspace card holding an absolute path into a root the
project no longer uses, and a sweep that treats that string as an address must fail — which is what this sweep
historically did, ~62 `git-teardown-failed` and ~114 `task-directory` rows per 90 minutes on one board, on
cards that held nothing left to reclaim. Every persisted path is now classified against the CURRENT root
*before* any git command or deletion is derived from it, and the classifier returns exactly one of five
verdicts, each a different answer to "may this directory be deleted":

| Verdict | What it means | What the sweep does |
| --- | --- | --- |
| `in-root` | the path is inside the current root | unchanged teardown, land-proof and ownership rules as before |
| re-anchor | the recorded directory is gone and a real checkout exists at the path the current root derives | re-points the entry, deletes nothing, and disposes of it on the next pass (`reason: "path-reanchored"`) |
| retire | the recorded directory is gone and nothing derives in its place | blanks the pointer and runs one `git worktree prune` of the surviving clone to drop its stale `.git/worktrees` entry (`reason: "stale-path-retired"`, `pruned: true`); **zero removals** — no `git worktree remove` runs at an address that is not there. The card stops being a candidate |
| refuse | the directory still exists outside the current root | touches nothing and parks it (`out-of-root-existing`) |
| refuse | the repository itself is missing | touches nothing and parks it (`repo-root-missing`) — no `git worktree` command can run at a cwd that is not there |

A re-anchor never names a shared repository: a candidate equal to the workspace root or to a member's source
checkout is rejected by the classifier itself, because under root-member reuse those directories legitimately
appear in an entry and deleting one would destroy the user's own clone. Such a pointer, and one that git's own
`worktree list` attributes to a different repository, are refused and **announced** — one audit row plus one
card sentence — rather than skipped silently, which is what made the condition invisible for a full maintenance
interval at a time.

A parkable refusal is charged to a durable register keyed **per repository**
(`sourceMetadata.workspaceWorktreeTeardownStall.repos`) and parks after `WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS`
identical passes, writing exactly one `outcome: "parked"` row and one History line per member, naming the
repository, the path, and the code. The per-repository key is not a refinement: the sweep charges the register
once per repository ENTRY of the same card inside one pass over a key-level patch, so one episode per card meant
a sibling's charge replaced the register read at the pass head — no member of a multi-clone card could reach the
bound, and the one that did had its park destroyed and re-announced forever. Each charge therefore carries every
sibling and threads an in-pass overlay of the episodes that pass already accepted. The park writes no lifecycle
field: no status change, no pause, no column move. The register lives on the card rather than in memory because
the sweep runs at startup recovery as well as on the interval, so a process-local counter restarts every card at
attempt 1 on every boot. Manual Retry nulls the single key, clearing every member's park at once — a park whose
number Retry cannot reset has no exit — and the refusal sentence is written where an operator reads it, never
into audit metadata, which carries ids, counts and fixed enums only.

The same rule ends the retained-state noise. A disposition the sweep *reached* (a leftover per-task directory it
will not delete, a settled entry) is announced when it CHANGES and remembered on the card
(`sourceMetadata.workspaceTeardownNotice`), keyed per repository so two surfaces on one card cannot erase each
other's memory. It was previously deduped in process memory, which made the row once-per-boot and returned the
whole retained backlog of every terminal workspace card on every restart — the state did not change across a
restart, so the row should not have either.

### The rebase sweep and the acquire-side reading (RUFU-538)

The teardown sweep above only visits rows it already owns. The same dead pointer also lives on the singular
`task.worktree` column, on rows the reclaim sweep never visits, and inside the acquire decision itself — and
there it is more than noise: after `central.projects.path` moved, a real first acquire read the stale
bookkeeping as evidence that the card's own branch belonged to somebody else (SANE-480: "Branch fusion/sane-480
is already checked out at <old root path>" while the card's directory already existed under the new member with
the identical tip), and the collision guard terminalized a card that only needed a prune.

Two layers close it, one invariant each, and neither reimplements the classifier above:

- **A bounded rebase sweep** (`reconcileStaleWorktreePaths`, registered at startup recovery and maintenance
  batch 2) rewrites a *dead* Fusion-managed pointer — the singular `task.worktree` or one
  `workspaceWorktrees[repo].worktreePath` entry — to the same location under the **current** root, once, durably,
  and records one `task:reconcile-stale-worktree-path` row per rebase. Every candidate passes the same
  RUFU-537 classifier first: a live directory, a worktrunk-shaped path, an ambiguous claim, or any veto the
  teardown sweep carries (paused, merge-pending, live session) is skipped untouched. The sweep writes pointers
  and nothing else — no status, column, pause, or error write, no lifecycle move, and zero git subprocesses —
  and its audit metadata is ids and fixed enums only; the paths ride the engine log and the card's History line.
  A clean board writes nothing at all.
- **The acquire side stops reading a persisted pointer as its address.** The collision judgement derives the
  destination from the current member layout, so a superseded-root registration no longer proves a live foreign
  checkout (`live-foreign` / `refused-foreign-unmerged` remain reachable only for a conflict that survives that
  reading). A dead managed registration under the superseded root is cleared with **prune only** — `git worktree
  prune` at the real repository, never a widened `git worktree remove --force` — and the acquire retries with the
  attach form of the branch. A checkout that already exists at the derived destination is adopted after the tip
  is measured equal, not refused. Every new arm is bounded to one recovery per acquire, and the existing
  foreign-history protection (RUFU-568) is unchanged: an unattributed dead registration is pruned and names no
  checkout, it never adopts one.

The conservatism table — every shape that stays byte-identical to today on all three surfaces (rebase sweep,
prune/retry, destination choice):

| Shape | Never rebased | Never pruned/adopted | Never chooses a destination |
| --- | --- | --- | --- |
| Pointer whose directory exists (live) | yes | yes | yes (it is a live checkout, judged on its own) |
| Path inside the current root | yes | yes | yes |
| Configured `worktreesDir` the sweep cannot expand identically to acquisition | yes | yes | yes |
| Container directory (`.ai-merge`, `.fusion-recovery`, `.fusion-worktree-locks`) | yes | yes | yes |
| Tree whose group segment names another card (sibling) | yes | yes | yes |
| Worktrunk-shaped / non-Fusion-managed path | yes | yes | yes |
| Ambiguous claim (another repository's registration owns the path) | yes | yes | yes |
| Any teardown veto (paused, user-paused, merge-pending, live session, `nextRecoveryAt`, RUFU-390 workspace-root reuse) | yes | yes | n/a (veto, not a destination question) |
| Genuine pre-group layout | n/a | n/a | yes — keeps its positional destination |
| Live remembered entry | n/a | n/a | yes — short-circuits with that entry verbatim |

A shape appears in a column only where the invariant has something to say about it: the rebase sweep and the
prune arms act on the SAME RUFU-537 classification, so a shape one refuses the other refuses too; the
destination column is the acquire side's own judgement and refuses only the shapes that are not the current
layout's business to move.

## A card that owes no commit

A card whose plan changes no tracked file — a memory-only card, an investigation card, a documentation card whose
home is git-ignored — states that contract as **No commits expected** (`noCommitsExpected`). The declaration is
written by the planner, and it is also derived automatically when a card's `## File Scope` names only board-owned
ignored paths (`.fusion/tasks/`, `.fusion/memory/`, `.fusion/memory-archive/`, `.fusion/agent-memory/`), so a card
is never told to author a commit it was forbidden from authoring.

For such a card the land step is genuinely not applicable, and both delivery doors close it on proof rather than on
a commit:

- **The obligation set** is what the card must answer for. A non-empty confirmed scope names the obligations. An
  empty confirmed scope on an authorized card substitutes the checkouts the card actually holds, because those are
  the only repositories where its work could sit. Zero declared and zero acquired means there is nothing to
  measure per repository, and the card-level zero-commit door speaks instead. One rule answers the question for both
  doors — the workspace land step and `fn task reconcile` read the same set (`workspaceObligationRepositories`), and
  neither may close a card while an obligation in it is unmeasured: a card holding three checkouts is not
  obligation-free just because its scope named none.
- **Absence is measured, never assumed.** A declared member the card never acquired counts as discharged only when
  a ref read answers "no such ref". A member whose task branch exists is not absent — whether it ever carried work
  is a question an absence read may not answer. An acquired member is discharged only on a proven zero-ahead base,
  and a branch that has vanished after being named is treated as lost work, not as delivery.
- **Nothing happens before the proof door.** For a card that owes no commit, the close writes no `merging` status,
  publishes no dispatch fence or land intent, takes no lease, creates no checkout, and runs no Git write. Git state
  is byte-identical: no ref moves, no commit is authored, and no landing SHA is recorded — `commitSha` stays
  absent because an absent member never had one.
- **Uncommitted work is never discarded.** The shared zero-commit door is asked the content question about the tree
  the card owns, and a card whose row still records modified files is refused: that card owes a landing, and owes
  it in the arm that performs one. A refusal here is a wait, not a failure — no `failed` status, no move, and the
  tree is left exactly where it is.
- **The operator's reconcile door is still a door.** `fn task reconcile <id>` (and the dashboard route) can close a
  commit-free workspace card on the same absence proof; it refuses, unchanged, when any obligation is unproven, and
  its refusal sentence names which of the three conditions failed. It is proof-gated, never a bypass.
- **A closed card stops reporting itself broken.** A successful commit-free close clears the per-repository
  "landing failed" breadcrumbs written by earlier attempts that expected a land, strictly after the terminal write,
  so a refused delivery keeps the evidence an operator needs.

What is unchanged: a card that owes tracked changes still gets the per-repository land loop, still lands on each
member's own integration ref, and still blocks — with zero commits, with a vanished branch, or with an unacquired
member — exactly as before. Removing the commit requirement is a change to what the card promised, never to what
Fusion will accept as delivered.

## Reverting a workspace task

Workspace Git revert is all-or-nothing across member repositories: Fusion classifies every repository before committing. If every repository is clean or already reverted, the response has the shape:

```json
{
  "mode": "git",
  "clean": true,
  "workspace": { "repos": [{ "repo": "api", "classification": "clean" }] }
}
```

If one member conflicts, Fusion rolls every touched member back to its pre-call state and commits no member revert. The `granularity` field applies only to the single-repository Git path, not workspace tasks. For the complete task revert contract, see [Reverting completed tasks](./task-management.md#reverting-completed-tasks-git-path--ai-undo-fallback).

There is an important route/helper distinction when auto-merge is off. `revertWorkspaceTask` refuses the direct integration-branch path, but the task route uses `prepareWorkspaceRevertPrBranches` for a clean classification and opens one PR per repository, returning `mode: "pr"` with the member PR details. Under `auto` mode, a conflicting workspace Git revert can instead create an AI-undo task.

## Completion cleanup

A successful workspace merge cleans up after itself. When every acquired sub-repository lands, finalization removes each recorded member worktree under the same landing proof the single-repository lane uses, then removes the emptied workspace task directory (and emptied intermediate parents for nested repository keys), so a merged, done task leaves no orphan folder under `.fusion/worktrees/<task-id>/`. The gate is conservative in the direction that protects work: a member holding uncommitted or unverifiable content is preserved with its reason written to the task log, and a preserved member keeps the parent directory. A partial land removes nothing, because the retry still needs those checkouts. Cleanup failures are recorded and never turn a proven landing into a merge failure; the periodic sweep converges anything left behind, including tasks that completed before this behavior shipped. Deleting a task uses the same safety-first worktree disposal rules; there is no separate archive lifecycle.

## Task Reset

Reset returns a workspace task to fresh planning. It fences active task runtime owners, removes every recorded per-repository worktree, removes the empty workspace task directory when possible, replaces the current plan with a bootstrap prompt containing the confirmed original request, and clears the task's workspace coordination leases and land intents. It then publishes the same task with no steps or lifecycle status into the lane where a new idea starts: the Planning/hold lane for a manual-intake workflow, or the intake lane otherwise.

Reset retains the task ID, title, confirmed description, dependencies, workflow selection, comments, attachments, operator-authored documents, and logs. It deletes task-owned local branches in each repository while preserving operator-supplied and shared-group branches, and clears discarded-run presentation state such as size, pull-request information, token spend, step reports, and transition markers. A live, foreign, unsafe, or unprovable repository is reported as an actionable per-repository conflict, and the same live and foreign-holder checks cover the workspace task directory itself. If a holder appears at that directory during repository cleanup, Fusion retains the directory and current plan, reports incomplete cleanup, and does not publish fresh Planning state.

## Limitations and known sharp edges

- Landing is non-atomic. A later failure does not undo earlier local integration-ref advances; use task logs, per-repository history, and `landedSha` proof before retrying or manually recovering.
- A requested base can resolve in some members and not others. Inspect the per-repository Task Detail base/fallback marker and task log before manually coordinating a mixed workspace.
- Acquisition exclusivity is per sub-repository and short-lived. The durable lease covers only the `git worktree add` critical section, then releases, so tasks may work concurrently in their own member worktrees after startup.
- With `pushAfterMerge` off, cross-node land exclusivity rests on the durable per-repository lease and local ref compare-and-swap because no shared remote write occurs.
- Detection is intentionally shallow. A Git repository nested below a non-repository direct child is not a workspace member until you restructure or configure a valid direct-child entry.
- A root that is itself a Git repository, including a superproject that declares its members as submodules, is not a supported variant and is refused at every write boundary with `root-is-git-repository`. The member directories of such a shape own no git directory of their own, so member acquisition, per-member evidence, and root refresh all reason against the enclosing repository — see [Lane geometry: a lane folder is not always a repository](#lane-geometry-a-lane-folder-is-not-always-a-repository) and the RUFU-379 owning-repository rule.
- A member may be a submodule gitlink rather than an ordinary clone. Detection neither requires nor forbids it, and nothing reads `.gitmodules`, so the shape is admitted by configuration. Its identity is resolved against the enclosing superproject worktree that owns the registration, and a member whose HEAD disagrees with its recorded gitlink is judged by the DIRECTION of that disagreement: a member purely behind the gitlink is synced forward, while one that is ahead, diverged, or on a named branch is reused exactly where it stands, because Fusion never rewinds commits a task produced. See `docs/solutions/reliability/workspace-gitlink-member-identity-loop.md`.

## Troubleshooting

### A sub-repository was not detected

`detectWorkspaceRepos` only scans one level. Ensure the repository is a direct child, is not named `node_modules`, `.fusion`, `.git`, or `.pi`, has a `.git` marker, and succeeds as a real Git work tree. Remove or investigate a stray `.git` at the workspace root rather than initializing it: the root should remain non-Git.

### A configured repository is unavailable or busy

Fusion acquires the complete configured member set when the task starts. If a member is unknown, invalid, or leased by another task, startup waits or fails visibly without silently dropping that repository. Repair workspace configuration or wait for the holder to release the member, then retry the task; do not edit the shared repository checkout.

### A task is failed after partial land

A branch-gone member without landing proof requires manual intervention. Inspect every member's integration history and the task log; determine which work landed, restore or recreate any missing task branch as appropriate, and then retry only when repository state is consistent.

### A member checkout is called missing although it is present

A member that is populated and clean but whose HEAD disagrees with the gitlink its superproject records is normal after the base branch moved, and the direction of the disagreement decides the remedy: a member that is purely BEHIND the recorded gitlink with a detached HEAD is synced forward and reused, while one that is ahead, diverged, on a named branch, or whose direction cannot be proven is reused where it stands and its commits reach the review diff. When no automatic repair applies, the card parks once under a named external block that states the remedy (initialize the member, correct the member layout, reconcile the gitlink, or release a holder Fusion cannot claim a right to) and keeps its column, steps, worktree, and branch, so Retry resumes instead of restarting. The same state produces the same code every time and is recorded as one `worktree:workspace-member-blocked` audit row naming the two commits it compared; a later dispatch that finds the identical condition standing adds no second row, no second History line, and no card update.

### Workspace mode appears to re-enable after being toggled off

Check `.fusion/config.json`: explicit `workspaceMode: false` is the guard that suppresses automatic detection. Also inspect `.fusion/workspace.json`; the setting and member configuration are separate artifacts. Re-register or update the configuration deliberately if the project was previously detected as a workspace.

### Adding a repository or enabling workspace mode is refused with `root-is-git-repository`

Every write boundary that creates or grows a workspace (Settings → General → Workspace repositories, `PUT /settings` with `workspaceMode`, `POST /git/workspace-repos`) refuses with the sentence beginning `Workspace mode requires a project root that is not itself a Git repository` and reason code `root-is-git-repository`, and writes nothing. The root is either a Git work tree of its own or a superproject-shaped root whose direct children are all repositories; the check never reads `.gitmodules`, so an empty `submodules` list does not talk it out of the refusal. Repair the shape as described in [The root must not be a Git repository (enforced)](#the-root-must-not-be-a-git-repository-enforced). A project saved before this check existed keeps loading, and the same card warns about it; that notice is advisory and blocks nothing.

### A member's git command describes the project root instead of the member

Run `git -C <project-root> rev-parse --show-toplevel`. If it prints the project root, the root is itself a Git repository (or a superproject declaring members as submodules), which is not a supported workspace shape: the member directories then own no git directory of their own, and reads taken at a member path answer for the enclosing repository. **Settings → General → Workspace repositories** states this on the card. Repair the shape as described in [The root must not be a Git repository (enforced)](#the-root-must-not-be-a-git-repository-enforced); do not work around it by probing the root on a member's behalf.

## Worktree layout

When `worktreesDir` is unset, workspace tasks use `<workspace>/.fusion/worktrees/<lowercased-task-id>/<repo>` for every member checkout. A pre-existing member `.worktrees/` root remains honored by containment and cleanup sweeps while the setting stays unset, and recorded paths are never migrated. When it is configured, Fusion resolves the configured root once from the workspace root and creates each native member checkout at `<configured-root>/<workspace>/<repo>/<lowercased-task-id>`. A safe workspace directory basename is preserved verbatim; unsafe names use a sanitized segment plus a deterministic eight-character hash. Nested or unsafe member paths use the same sanitized-and-hashed rule, preventing flattened-name collisions.

Fusion writes `.fusion-workspace-root` only while acquiring an external shared root. It rejects a second, different workspace root with the same safe basename rather than sharing the group; configure another root or rename one workspace. The marker never resolves paths and is only a deletion veto. Recorded worktree paths remain authoritative, so existing checkouts are not migrated. Grouped paths are forward-derived and never converted back to a project root by parent trimming. `.ai-merge` remains at the ungrouped configured root. Workspace directory sweeps do not reclaim by walking groups; the self-healing `reconcileOrphanedWorkspaceWorktrees` sweep reclaims recorded member paths addressably.

### Lane geometry: a lane folder is not always a repository

<!-- FNXC:LaneRootOwnership 2026-12-03-22:59 (RUFU-426): two lane shapes share one container and only one
     of them can answer a git question about itself. Recorded here because the rule was prose and every
     measurement taken at a flat lane path described a different checkout. -->

<!-- FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332): the row table and the exit-status sentence below
     name the refusal value. An empty captured value stopped being evidence of absence: every git failure
     used to be printed as NO-REPO, so an unreadable .git or a dubious-ownership refusal read as "there is
     no repository here". The protocol now separates an answer from a refusal, and NO-REPO stays reserved
     for the cases where git itself answered absence. -->

Two lane shapes live in the same container and only one of them is a repository. Both were read on this
host on 2026-12-03, and the distinction is not cosmetic: it decides which checkout a measurement
describes.

| Shape | What sits at `<container>/<lowercased-task-id>` | What a toplevel query answers there |
| --- | --- | --- |
| Singular lane, one repository | the checkout itself. Its `.git` entry is a FILE naming the main store; measured at `.fusion/worktrees/rufu-426/.git` -> `gitdir: <checkout>/.git/worktrees/rufu-426` | the lane, which is correct |
| Workspace lane, members nested one level down | a plain directory with NO `.git` entry at all. Each member checkout is at `<lane>/<repo>`, the spelling above | the checkout that encloses the container, never the lane |

Git resolves the repository for a path operand by walking **up** from it. A directory that owns no git
directory therefore has no way to answer for itself: the first ancestor that owns a repository replies,
and it replies with its own dirt, its own HEAD, and its own refs. The answer is well-formed, so nothing
in the output says the reply came from somewhere else.

The consequence was measured, not imagined. On 2026-09-27T02:14:44Z a reviewer measured
`.fusion/worktrees/sane-494` in a workspace project and got the operator's primary checkout back, four
modified and untracked rows of that checkout's dirt included, and published them as findings against a
card whose real lane had zero rows; the finding was retracted and a 20-card census had to be re-taken for
the same reason, because the reported HEAD had been the primary's. The identical mechanism on this board
is recorded as RUFU-390 in `docs/run-audit.md`: 42 cards carried `Workspace repository preparation failed
for saneca during acquire` because acquisition asked a member directory which repository it belonged to,
received the workspace root, and then requested a worktree for a branch that root already had checked
out. `resolveWorkspaceRootMembership` in `packages/engine/src/worktree/workspace-root-member.ts` is the
engine-side predicate that refuses that shape, and it is deliberately internal to acquisition.

**Asking which repository will answer.** `scripts/lane-root-check.sh <path>` answers that question before
a measurement is taken. It is two read-only `rev-parse` calls and a comparison, and it writes nothing.

```sh
sh scripts/lane-root-check.sh .fusion/worktrees
```

| Row | Meaning |
| --- | --- |
| `requested=` | the physical operand path, after symlink resolution |
| `toplevel=` | the physical repository root that answered, empty when none did |
| `git_common_dir=` | the physical shared git store, empty when unreadable |
| `probe_refused=` | `toplevel` or `git-common-dir`: a read git REFUSED; on the store read the verdict is unchanged |
| `probe_error=` | git's first refusal line, capped at 200 chars; refusals only, never on a proven absence — git's full words go to stderr |
| `note=enclosing-checkout` | the operand sits strictly inside the checkout that answered |
| `note=operand-missing` | the operand is absent or is not a directory |
| `note=operand-unreadable` | the operand directory exists but could not be entered |
| `remedy=` | printed on every non-OWNED run; names a path to re-run against, never a command to run |
| `verdict=` | last row: `OWNED`, `WALKS-UP(<toplevel>)`, `NO-REPO`, or `UNKNOWN` |

Exit status is the machine-readable half: `0` only for `OWNED`, `1` for `WALKS-UP`, `NO-REPO`, and
`UNKNOWN`, and `2` when the operand count is wrong, with `usage:` on stderr, so a caller can tell "you asked the wrong
question" apart from "this path escapes the lane". A missing operand, a file operand, and a directory
inside no repository are all `NO-REPO` with `1`, never a crash and never a silent `0`. `UNKNOWN` is not
a claim about the folder's geometry: it says the probe could not ask, because git refused or answered
with nothing usable. `NO-REPO` is printed only when git itself answered absence with its own sentence,
or the operand was proven absent without git ever being asked; a refusal never takes that name. A
store-read refusal names itself (`probe_refused=git-common-dir`) without changing the verdict, because
that read is informational and flipping a proven `OWNED` would change what `OWNED` means for callers.
Run
`pnpm test:scripts -- scripts/__tests__/lane-root-check.test.mjs` for the fixture that builds both shapes
in a throwaway directory, proves the instrument mutates nothing, and proves the fixture itself can fail.

The instrument is a **consultable** check and nothing more. It is not a git wrapper, not an alias, not a
hook, and not an automatic gate, so it cannot intercept an invocation that is already written; the check
happens only because a card, a gate, or a person runs it first. `AGENTS.md` names it in the worktree
standing rule for exactly that reason, and `docs/agents.md` governs the agent working-directory contract
while leaving the `git -C <path>` operand to this page.

### JIRA-derived branch names

Workspace tasks retain the operator-supplied shared branch-name flow. When JIRA integration is enabled, enter an issue key and choose **Derive** to fill the editable branch field using `feature/{key}-{summary}` by default. Failed lookup or authentication leaves the existing branch untouched, so manual branch naming remains available.

## Task repository scope

Every configured repository is acquired for the task; checkout acquisition is not task intent. Planning proposes and Plan Review confirms the final repository scope in `## Repository Scope`, including the dependency assessment required before execution. A clean scoped repository is reported as **No changes — not reviewed** and creates no review, landing, or partial-land obligation. Reviews and landing use only scoped repositories with qualified modified-file evidence.

A task that needs work in a repository added after it started requires a follow-up task. A workspace task normally has no singular `task.worktree`: member worktrees are the only routing authority, so Fusion never creates a worktree at the non-Git workspace root.

## Workspace review evidence and landing

Code Review captures the complete binary diff from each repository's recorded base to its task branch. One episode reviews every modified in-scope repository and reports one verdict covering all per-repository outcomes and findings; clean acquired repositories are recorded as `NOT_REVIEWED`. An ordinary repository reviewer failure is named as not covered by a verdict while other repository findings remain visible. An approval carrying non-blocking notes still approves without another remediation round. An approving workspace Code Review publishes durable per-repository evidence through the dedicated store writer together with its qualified modified-file capture; if that publication cannot be persisted, Fusion reports the review as unavailable rather than approved. A reviewer provider failure, such as a rate limit or transient outage, ends the episode as unavailable and the bounded retry reruns the whole episode rather than publishing a rejection assembled from only part of the workspace. Landing consumes that same repository-qualified file list and fingerprint. Acquiring a checkout alone never creates a landing or approval obligation.

If a modified repository lacks approval, Fusion reports `approval-missing`; if its approved diff no longer matches, it reports `content-changed`. Both diagnostics identify the repository and files, preserve completed work, and automatically route the task back through Code Review rather than exhausting merge retries. Repository/base-ref preparation errors are environment failures: Fusion keeps the Git cause, retries the environment lane only, and Retry resumes that lane without charging a reviewer provider.
