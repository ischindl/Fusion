---
title: "A workspace root that is itself a Git repository was accepted everywhere and diagnosed nowhere"
date: 2026-12-05
category: architecture
problem_type: logic-errors
module: "@fusion/core / @fusion/dashboard"
component: workspace configuration write boundaries
tags:
  - workspace
  - worktree
  - gitlink
  - submodule
  - invariant
  - refusal
  - settings
symptoms:
  - "a workspace member directory is empty or its HEAD is lent by the enclosing repository (RUFU-425 shape)"
  - "acquisition refuses a member with a gitlink/HEAD mismatch (RUFU-379)"
  - "member evidence is probed in the wrong object store (RUFU-466 / RUFU-519)"
  - "`git worktree add` for a member leaves an uninitialised submodule directory"
  - "enabling workspace mode or adding a member is refused with `root-is-git-repository`"
root_cause: "docs/workspaces.md declares that a workspace root is not a Git repository, but no write boundary checked it, so a Git-rooted or superproject-shaped root was persisted and every downstream per-repository assumption then failed one card at a time"
resolution_type: product-fix
applies_when: "enabling workspace mode, registering a project, or editing workspace membership"
---

## The invariant, stated once

`docs/workspaces.md` defines a workspace as **one project whose root directory is not itself a Git
repository** and whose direct children are independent Git repositories. Landing is a per-repository
loop and recovery is per-repository landing proof, so the model has **no root land step at all**. A
Git-rooted or superproject-shaped workspace is therefore not a supported variant, not a
to-be-polished variant, and not something a later lane repairs.

Why refusing the shape at write time is the honest fix rather than a convenience: for a gitlink
(submodule) member the owning registration is the **enclosing superproject worktree**, at
`<root>/.git/worktrees/<taskwt>/modules/<member>`. The member directory itself owns no git
directory, and the member model here stores only `{ repos: string[] }` — there is no identity the
current member model can express for a submodule member. That is RUFU-379's learned trap.

## What was measured before the fix

- The declared invariant existed only as prose. `applyWorkspaceModeToggle`, `addWorkspaceRepo`, the
  settings-publish preflight, the membership POST, and project registration all accepted a Git root.
  Registration was the productive one: a new registration with `workspaceMode: true` (or with the
  flag unset and detection finding children) wrote `workspace.json` unconditionally.
- `gitmodules` appeared **zero** times in product source (`packages/core/src`,
  `packages/engine/src`, `packages/dashboard/src`). Nothing in the product ever read a submodule
  declaration, so every workspace decision was made without the fact the sentence below claims.
- The mode's own validator required each member to answer as a git work tree of its own, which a
  submodule entry inside a superproject root does not satisfy in the sense the member model needs.

## What landed (RUFU-528)

One probe, one reason code, one operator sentence, enforced at each boundary that creates or grows
the configuration:

| Boundary | Refusal |
| --- | --- |
| `applyWorkspaceModeToggle` (core) | reason `root-is-git-repository`, writes nothing |
| `addWorkspaceRepo` (core) | same reason, inside the mode lock, including the idempotent path |
| settings publication preflight (dashboard) | HTTP 400 carrying the core sentence |
| `POST` workspace members (dashboard) | HTTP 400 carrying the core sentence |
| project registration (dashboard) | explicit request refused, auto-detection skipped, both logged |

The probe is `isWorkspaceRootGitRepository`: it requires BOTH `rev-parse --is-inside-work-tree` and
`rev-parse --show-toplevel` equal to the realpath'd root. The second half is not decoration —
`--is-inside-work-tree` walks **up**, so a plain parent directory that merely happens to sit inside
someone else's repository answers `true` while owning no repository. Demanding the first answer
alone would have refused the one layout this invariant exists to protect. The same walk-up class is
documented in `docs/workspaces.md` (lane geometry) and RUFU-390 / RUFU-425.

Deliberate non-bricking: the probe guards the **create** path only. An already-persisted
nonconforming configuration keeps reconciling byte-for-byte, because refusing there would take the
board down (settings publication, acquisition, and landing all read that file) instead of naming the
shape. Visibility for already-saved state is the read side: the members GET reports
`rootRepository` with the same sentence, and the settings card quotes it.

## The merge-lane half: recorded elsewhere, changed nowhere

The original report claimed the merger's `160000` (gitlink) staging guard was what killed such a
project's root land. That claim is measured away in
[../reliability/legacy-merge-lane-gitlink-guard-unreachable.md](../reliability/legacy-merge-lane-gitlink-guard-unreachable.md):
the guard sits in the soft-deprecated `aiMergeTask` body no production merge dispatches, the live
`runAiMerge` → `landOneRepo` → `landSquash` lane has no gitlink handling at all, and the three cards
that motivated the report carried zero `160000` entries on their root branches, so their root land was
an ordinary file-only merge held by RUFU-379 and RUFU-519. RUFU-528 edited no merge file: the invariant
above is what shipped, and the live-lane filter question is a decision with its own owner.

## Reading the shape of an existing project

```bash
git -C <project-root> rev-parse --show-toplevel   # prints <project-root> => the root IS a repository
ls -a <project-root>                               # a stray .git here is the whole defect
cat <project-root>/.fusion/workspace.json          # members saved under that root
```

If the first command prints the path you passed, the settings surface shows the warning sentence and
the remedy is structural: move the project root up to the plain parent directory, or remove the
root's stray `.git`, then re-add the members. Nothing in Fusion performs that repair automatically —
deleting a `.git` directory is discarding somebody's repository.
