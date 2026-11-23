---
title: "Schema drift repair: what to run when the database is newer than the build"
date: 2026-11-23
problem_type: database_issue
module: "@runfusion/fusion"
component: cli/db-schema
tags:
  - schema-drift
  - stale-binary-schema
  - migrations
  - install-method
  - operator-action
  - read-only
symptoms:
  - "`fn db schema` exits 2 and prints `database-ahead`"
  - "the boot log carries `[stale-binary-schema] Database has schema migration <N> applied; this binary's ceiling is <M>`"
  - "an operator facing the state starts writing SQL to patch tables by hand"
  - "a card is retried repeatedly against a database newer than the installed build"
root_cause: "the installed program's schema ceiling is below the highest numeric marker in public.fusion_schema_migrations. No build can apply a migration it does not contain, so this direction never self-heals; the only repair is to replace the program, which is an action a diagnostic must not take and a person must"
resolution_type: operator_procedure
---

## The two directions are not the same problem

Fusion's migration history is **forward-only**. `public.fusion_schema_migrations`
records which numbered migrations have run, and each build ships the ceiling
`SCHEMA_BASELINE_VERSION` — the highest slot it contains.

| State | Who is newer | What happens |
| --- | --- | --- |
| aligned | equal | Nothing to do. |
| `database-behind` | the build | **Self-heals.** The next store boot applies pending migrations, automatically. |
| `database-ahead` | the database | **Never self-heals.** Fusion continues warn-only, feature-reduced, and an operator must upgrade the program. |

The middle row is why an install that has not been started in weeks boots without
complaint: the newer program migrates the older data. The last row is the dead end,
and it is dead for a structural reason: the migration file that would bring the data
into agreement lives in the build that is not installed.

## Start here

```bash
fn db schema          # human report, including the repair for this install
fn db schema --json   # machine-readable; --json bypasses --quiet so it pipes
```

Read-only by construction: it opens one throwaway connection, reads the marker, and
closes it. It boots no board, applies no migration, never starts an embedded cluster,
and executes nothing it prints. That is what lets it answer when starting Fusion is
the thing that fails.

Exit codes: `0` aligned or database behind, `2` database ahead, `1` cannot read
(no reachable database, no credentials, failed read).

## The repair, per install method

The command detects the install method and prints exactly one command. Use that one;
the point of the detection is that these are genuinely different repairs.

| Install method | Repair |
| --- | --- |
| npm global | `npm install -g @runfusion/fusion@latest` |
| Homebrew | `brew upgrade fusion` |
| source checkout | `git pull` then `pnpm install && pnpm build` **inside that checkout** — a global npm install will not change what a checkout runs |
| packaged desktop app | the app's own updater (electron-updater) |
| externally managed (`FUSION_UPDATES_EXTERNALLY_MANAGED`) | nothing Fusion prints — ask whoever owns that deployment's release process |

Then **restart Fusion**. A running process does not become the upgraded artifact by
itself, and `fn update` restarting its own process cannot replace the file it is
running from — which is why an automatic updater never performs this repair and a
person at a terminal does.

Homebrew has one fallback, and only when the bin links are still broken after the
upgrade — not as a first move:

```bash
brew uninstall fusion && brew install runfusion/fusion/fusion
```

The fully-qualified form auto-taps. `fn db schema` prints only `brew upgrade fusion`
for a Homebrew install, and the tests on both update surfaces assert that exactly one
brew command is ever recommended, so the two texts cannot drift apart again.

## Never a repair

`fn db schema` prints these prohibitions in every state, because the tempting
shortcut is the destructive action:

- **Never edit, insert, or delete rows in `fusion_schema_migrations`.** A marker that
  says a migration ran when its schema is absent — or a deleted marker that makes a
  future build re-run a migration whose objects already exist — corrupts the history
  every later upgrade depends on.
- **Never hand-write patch SQL.** Whatever you can reconstruct by hand, the next real
  build contains as a migration, and it will refuse to run over your invention.
- **Never write a down-migration.** This product line does not migrate backwards.
- **Do not retry the card.** A card that failed against this state cannot be fixed by
  re-running it; see [the warning class this procedure answers](./stale-binary-schema-warning-is-an-operator-class.md).

The reason a hand-patched marker is worse than the original state: the condition is
survivable — Fusion runs warn-only and ignores tables and columns it does not know —
while a false marker makes a later, legitimate upgrade skip the schema it was waiting
for. The old, honest warning is recoverable; a rewritten history is not.

## If the numbers themselves are the problem

A migration whose file is missing from the roster, or a `SCHEMA_BASELINE_VERSION` that
does not equal the highest numbered slot, is a build defect rather than drift. See
[schema-version-constant-must-equal-highest-migration.md](./schema-version-constant-must-equal-highest-migration.md)
and [postgres-migration-number-is-the-identity.md](./postgres-migration-number-is-the-identity.md).

## Who owns this

`classifySchemaDrift()` and `planSchemaRepair()` in
`packages/core/src/config/schema-repair.ts` are the single authority for both the
verdict and the repair plan. The store-boot guard, `fn db schema`, the dashboard
update-check refusal, and the CLI update hint all read that one module, so no surface
can recommend a repair another surface forbids. A new surface must consume it rather
than restating it.
