# CLI Reference

[← Docs index](./README.md)

Fusion’s command-line interface is exposed through the `fn` command.

## `fn computer` — local desktop automation

`fn computer` discovers and operates local desktop application windows through an enforced **snapshot → act → snapshot** loop: each successful action consumes its capture, so a fresh `get-app-state` is required before the next element action. It is supported on macOS only; other platforms report an honest unsupported capability. Every command supports `--json` and returns the versioned computer-use envelope. See the full [Computer Use reference](./computer-use.md) for setup, permissions, output shapes, snapshot safety, and error handling.

```bash
fn computer capabilities --json
fn computer permissions --json
fn computer list-apps --json
fn computer list-windows --app <app> --json
fn computer get-app-state --app <app> [--window-id <id> | --window-index <n>] [--no-screenshot] [--restore-window] --json
fn computer click --app <app> --element-index <n> [--snapshot-id <id>] [--window-id <id> | --window-index <n>] --json
fn computer set-value --app <app> --element-index <n> (--value <text> | --value-stdin) [--snapshot-id <id>] --json
fn computer type-text --app <app> (--text <text> | --text-stdin) [--element-index <n>] [--snapshot-id <id>] --json
fn computer press-key --app <app> --key <name> [--element-index <n>] [--snapshot-id <id>] --json
fn computer hotkey --app <app> --keys <combo> --json
fn computer scroll --app <app> --direction <up|down|left|right> [--amount <n>] [--element-index <n>] [--snapshot-id <id>] --json
fn computer drag --app <app> (--from-x <n> --from-y <n> --to-x <n> --to-y <n> | --from-element-index <n> --to-element-index <n>) [--snapshot-id <id>] --json
```

Element actions use the latest persisted app snapshot unless `--snapshot-id` supplies a current-snapshot concurrency fence. Element indexes are sparse and snapshot-scoped; read `snapshot.elements[].index`, then re-snapshot after UI changes. Use `--value-stdin` and `--text-stdin` for secrets. Screenshots return a filesystem path, never image bytes.

<!--
FNXC:AgentTools 2026-06-29-22:31:
The published CLI/pi extension must document its agent-facing workflow authoring surface so operators know agents can inspect, create, update, configure, and delete custom workflows without using the dashboard editor.

FNXC:AgentTools 2026-06-30-09:25:
The extension docs must list workflow selection and task-creation forwarding alongside CRUD/settings tools so operators do not assume only discovery and selection exist or that agents may reroute arbitrary tasks.

FNXC:WorkflowCli 2026-07-12-00:00:
Workflow authors need a published CLI dry-run that validates the same IR contract as create/update while performing zero persistence, so scripts can fail before attempting a save.
-->

## Published agent extension workflow tools

The published `@runfusion/fusion` CLI bundle also exposes the pi extension tool surface used by external agents. Alongside task and coordination helpers, agents can now author and manage workflow definitions:

- `fn_workflow_list` / `fn_workflow_get` — discover built-in and custom workflows and inspect a workflow's IR before editing.
- `fn_workflow_validate` — dry-run validate a workflow IR without creating or mutating it. It accepts an existing workflow id or inline IR through the tool surface and returns the same typed validation errors that create/update would reject.
- `fn_workflow_create` / `fn_workflow_update` — create or revise custom workflow definitions through Fusion's central workflow validator. Built-in definitions are read-only, and broader-than-default column permission bindings require explicit policy-escalation confirmation.
- `fn_workflow_settings` — read and write typed per-project values for a workflow's declared settings. `get` returns stored and engine-effective values; `set` validates atomically and treats `null` as deleting a stored override.
- `fn_workflow_delete` — delete custom workflows; built-in workflows remain protected.
- `fn_trait_list` — list the column trait vocabulary used when authoring workflow columns.
- `fn_workflow_select` — assign a workflow to the current task in task-bound lanes or to an explicit `task_id` when the lane has no ambient task. Published/pi extension calls, dashboard chat/planning, and no-task heartbeat lanes must pass `task_id`; executor paths may omit it only for the task currently under execution.
- `workflow_id` on task creation/delegation tools — create or delegate a task onto a real workflow id from the start.

Agents should still use `fn_workflow_select` only when the user explicitly requested that workflow or when assigning a workflow to a task they created; they must not reroute arbitrary existing tasks just because another workflow appears more suitable. Prompt-injectable lanes strip workflow approval-bypass flags during `fn_workflow_create` / `fn_workflow_update`; executor-owner paths are the only authoring path that may preserve those flags.

## Runtime task-document publication

`fn_task_document_write` is an agent-extension/runtime tool, not an `fn task` binary subcommand. Task-bound lanes supply `key`, `content`, optional `author`, and optional `expected_revision` / `expected_content_hash`, plus an optional `task_id` (or its `id` alias) to publish onto a named sibling card; omitting the target (or passing the documented empty-string sentinel) keeps the session's own card, and a target that names two different cards, is only whitespace, or is not a single safe id is refused with an error and nothing written (RUFU-281, blank rule added by RUFU-663). Dashboard chat and planning use the same fields plus required `task_id` for explicit cross-task publication.

For safe publication, first call `fn_task_document_read`, then write with the returned revision and hash:

```json
{
  "task_id": "FX-002",
  "key": "evidence",
  "content": "rebased evidence",
  "expected_revision": 3,
  "expected_content_hash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
}
```

Revision zero means create only if absent. On success the tool returns the new revision and content hash. A stale expectation returns an error result with code `TASK_DOCUMENT_PRECONDITION_FAILED` and current revision/hash; re-read, reconcile the newer content, and submit a deliberate rebased write. The tool never retries or overwrites automatically. Omitting both expectations retains the legacy unconditional contract. These ordinary tools reject soft-deleted parents and historical sentinel rows; there is no task-archive publication path.

## Workflow commands

```bash
fn workflow validate <id> [--json]
fn workflow validate --file <path> [--json]
```

`fn workflow validate` runs the server-side workflow IR dry run without creating, updating, deleting, or emitting workflow events. The command exits `0` when the IR is valid, exits non-zero for invalid IR or usage errors, and `--json` prints `{ "valid": true }` or `{ "valid": false, "errors": [...] }` for automation.

## Global Usage

```bash
fn <command> <subcommand> [options]
```

### Global options

| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | Target a specific registered project. |
| `--quiet`, `-q` | Suppress informational stdout chatter for non-interactive commands. |
| `FUSION_QUIET=1` | Enable quiet mode from the environment (`1`, `true`, `yes`, or `on`). |
| `FUSION_DOTENV_BACKEND=1` | Opt in to letting the cwd `.env` choose the Fusion backend (`DATABASE_URL` / `DATABASE_MIGRATION_URL`). Set it in the shell or service environment, never in the `.env` itself. Without it, backend keys in a cwd `.env` are ignored with a stderr notice. |
| `--help`, `-h` | Show help output. |

### Bundle source stamp and the entry drift notice

Every `packages/cli` bundle (`dist/bin.js`, `dist/skills-get-bin.js`, `dist/extension.js`,
`dist/child-process-worker.js`, `dist/knowledge-graph-worker.js`) carries the source identity it was
built from inside its own bytes, as the first comment line after any hashbang:

```
/* fusion-build-stamp sourceCommit=<40-hex-commit-or-null> builtAt=<ISO instant> */
```

On every entry, the launcher shim (`packages/cli/bin.mjs`, via the published
`packages/cli/launcher-build-stamp.mjs`) re-proves that identity against the checkout's live `HEAD`
with exactly one bounded, time-boxed `git rev-parse HEAD` read. When the two disagree, it prints one
**stderr** line carrying the class token `stale-bundle-source-stamp`, both full commit shas, and the
remedy:

```
[stale-bundle-source-stamp] Fusion CLI bundle was built from source commit <a> but this checkout is at <b> - run pnpm build to rebuild the CLI bundle.
```

The notice is **advisory**: the command still runs, stdout and exit codes are untouched, and nothing
is cached or memoized, so a fixed checkout answers on the next invocation. It never appears in a
published install: a package under `node_modules` has no Fusion `HEAD` to compare against, and the
probe requires both Fusion workspace markers, a `.git` at the proven workspace root, a stamped
bundle, and a readable `HEAD` before it says anything - any unknown is silence. `--version`, `-v`,
`--help`, and `-h` skip the probe entirely. This claim is distinct from the boot-time build
provenance line (artifact mtime vs `HEAD`, documented under `fn dashboard` / `fn daemon`) and from
`verify:build-output` (artifact existence, named marker, mtime-newer-than-build); see
[testing.md](./testing.md) for the split.

### Quiet mode

`fn --quiet <command>` (or `FUSION_QUIET=1 fn <command>`) suppresses console chatter and raw stdout progress writers without changing exit codes. Stderr, every interactive prompt, and command output whose stdout is the machine-consumable result (such as IDs, paths, and exported payloads) always remain visible. An explicit `--quiet` flag wins over the environment.

Quiet suppression is disabled for `--json`, help/version requests (including delegated subcommand help), and the live `serve`, `daemon`, `dashboard`, `desktop`, `chat`, and Ink dashboard-TUI surfaces. These commands still accept either quiet flag and strip it before command routing.

### Project resolution order

When `--project` is not supplied, Fusion resolves project context in this order:

1. Explicit `--project` flag — a registered project name, or the `@default` token to dereference the stored default project
2. Current-directory auto-detection (`.fusion/project.json` lookup upward; legacy `fusion.db` is recognized only for migration)
3. No match: the command fails with `No fusion project found…`. A configured default project is **not** an implicit fallback for a one-shot command.

### Project routing visibility

<!--
FNXC:ProjectRoutingVisibility 2026-09-23-00:12:
RUFU-269: the precedence above silently moved cards in practice — an operator stood in project A with a
project-B default set, ran `fn task create`, and the card landed in B because the confirmation printed
nothing about the target. Every card-creating command now names its landing target, and the one route
where the decision is not obvious (a default project other than the current directory's project) asks for
confirmation before any row is written. Documented precedence itself is unchanged.

FNXC:DefaultProjectNotARouter 2026-10-20-20:06 (RUFU-572):
SUPERSEDED by RUFU-572. The confirmation this block introduced no longer exists, because the route it
guarded is gone: the stored default is no longer a router input, so a card can only land in a project the
operator named with `--project` (or `@default`) or in the one their shell sits in. Keeping a prompt to
second-guess a target the operator typed themselves is noise, not safety. The target line and the
absolute card path are what remain of RUFU-269.
-->

Resolution is silent when it is what the operator already asked for: an explicit `--project` and a current-directory match are never second-guessed, and **no command asks for confirmation**. What gets announced is the target.

**The target is always printed.** `fn task create`, `fn task duplicate`, and `fn task refine` state where the card landed, before the write happens:

```bash
$ cd ~/code/Fusion && fn task create "Fix checkout button"

  Project: Fusion  /home/me/code/Fusion  (resolved via current-directory detection)
  ✓ Created FN-042: Fix checkout button
    Column: triage
    Path:   /home/me/code/Fusion/.fusion/tasks/FN-042/
```

- The `Project:` line carries the **absolute project path** plus its resolution source: `(resolved via the --project flag)`, `(resolved via current-directory detection)`, or `(resolved via an unregistered local project in the current directory)`. `--project @default` reports as `the --project flag`, because that is what the operator typed. A hand-built or plugin-supplied context with no recorded source prints the bare `Project: <name>` line, exactly as before.
- `Path:` is the **absolute** card directory (`<projectPath>/.fusion/tasks/<id>/`), so it can be pasted into another shell; it used to be the cwd-relative `.fusion/tasks/<id>/`, which was simply false for a card filed into another project.
- An invalid `--project` value is an error and creates **nothing** — routing is evaluated while resolving the project, before any row is written. `--project @default` with no default set is an error naming the fix (`fn project set-default <name>`), and a default naming an unregistered project is reported as stale rather than silently ignored.

**The stored default project is read in two places only.** `fn project set-default <name>` writes `defaultProjectId` into the global settings file, `fn project clear-default` removes it again, and the dashboard writes the same setting through `PUT`/`DELETE /api/projects/default` (the "Set as default" / "Clear default" controls in the project switcher and the project card grid — same authority, no restart needed). Boot-time runtime-directory resolution (`resolveHostRuntimeProjectPath()`) reads it once at startup, and `--project @default` dereferences it on request. It never picks a target for a one-shot command.

Every card-minting command builds the `Project:` line through one shared routing module, so the wording cannot drift between them, and every `fn` command resolves its project through the one `resolveProject()` helper in `packages/cli/src/project-context.ts` — precedence is decided in exactly one place. The pi extension's `fn_task_create` tool resolves the session's own working directory, so a configured default never reroutes its cards.

<!--
FNXC:BoardBackendIdentity 2026-12-12-19:10 (RUFU-997):
Measured incident: `fn task create` in the production checkout with DATABASE_URL unset booted the
per-user embedded PostgreSQL, minted ids the production board already used, printed `Created …` plus
the production checkout's card path, and overwrote those ids' task.json mirrors with foreign card
bodies while the authoritative production rows stayed intact. Nothing in the output distinguished it
from the good run; only an env var differed.
-->

**The board backend is named on every write.** Every `fn task` command that writes a card prints which board database it actually resolved to, on **stderr** (so `--quiet` keeps its stdout contract), before the mutation:

- An external backend prints `Board: external backend resolved (DATABASE_URL set): <redacted connection string>` — the redaction never includes the password.
- The personal per-user embedded cluster (printed only when `DATABASE_URL` is unset) prints `Board: embedded backend - the personal per-user PostgreSQL cluster …: <redacted runtime URL>` — naming the instance the store actually booted with, never a fresh resolution that could disagree with the opened store.
- A context that genuinely does not know its board (a test-injected or hand-built store with no recorded backend) prints no line and is never gated — unknown is not evidence of a foreign board.

**A write into a foreign board is refused.** If the folder you are standing in clearly belongs to a different board than the database the command resolved to — every sampled card mirror in this tree's `.fusion/tasks/` is unknown to the resolved store (and the store's id allocator is not past the tree's newest sequence) — the command **stops before mutating anything** with an error naming the resolved backend, the tree path, the disagreeing card ids, the allocator's high-water mark, and the remedy: run the command with the same environment as the service that owns this board (its `EnvironmentFile`, meaning `DATABASE_URL`, and `DATABASE_MIGRATION_URL` when the runtime URL is a pooler), then verify with `fn task list`. The same 1-of-1 refusal fires when a freshly minted card finds a different card's body already sitting in its own folder.

- `--yes` does **not** override this refusal (it is inert on card minting since RUFU-572).
- `FUSION_ALLOW_FOREIGN_BOARD_TREE=1` is the explicit override for the rare deliberate case: it degrades the refusal to a warning naming the disagreeing ids and proceeds.
- The gate only fires for embedded backends. External backends, fresh projects (no `.fusion/tasks/`), trees with partially disagreeing mirrors (the soft-delete/archive straggler shape), and contexts with an unknown backend always proceed.
- Reads (`fn task list`, `fn task logs`, `fn task show`, …) never pay the gate and never print the `Board:` line.

Separately, the core mirror-write seam refuses to write one card's body into another card's `task.json` folder (leaving the existing mirror untouched, with a `MIRROR-AUTHORITY-REFUSAL` warning) and announces `MIRROR-AUTHORITY-DISAGREEMENT` before converging an id-matched mirror whose creation time disagrees with its row. See [storage.md](storage.md) for the invariant.

### Timestamp format

Machine-facing timestamps are **UTC and locale-independent**, on every surface an agent or a script reads. Absolute stamps are always:

```
YYYY-MM-DD HH:mm:ss UTC
```

Examples: `2026-09-26 20:04:17 UTC` for the instant that a `UTC+02:00` host shows as `22:04:17`, and the same instant's calendar day as `2026-09-26`.

Where it applies:

| Surface | Absolute form used |
| --- | --- |
| `fn task logs`, `fn task show` history tail, `fn task comment` listing | `YYYY-MM-DD HH:mm:ss UTC` |
| `fn message inbox` / `outbox` (recent items), `fn message read` | `YYYY-MM-DD HH:mm:ss UTC` |
| `fn message inbox` / `outbox` items older than 7 days | UTC calendar day `YYYY-MM-DD`, so a two-column listing stays compact |
| A comment or log entry older than 7 days | `YYYY-MM-DD HH:mm:ss UTC` |
| pi extension `fn_task_logs` output | `YYYY-MM-DD HH:mm:ss UTC` |
| Agent heartbeat prompt stamps (pending messages, steering comments, `fn_read_messages`, and the authoritative `- execution time (authoritative, UTC):` line in `## Wake Delta`) | `YYYY-MM-DD HH:mm:ss UTC` |
| Relative durations under 7 days (`2m ago`, `3d ago`) | unchanged — a duration has no timezone |

Two rules hold behind that table. First, the digits come from UTC components, so a host set to `Europe/Bratislava` and a host set to `UTC` print the identical string: the format never depends on the machine's locale or timezone, and a label that says `UTC` never carries host-local digits. Second, the ordering of relative labels is computed against the UTC day boundary, so a message at `2026-09-26 23:30 UTC` is labelled `2026-09-26` and never the next day that a `+02:00` host wall clock has already reached.

This convention exists because an agent treats a printed stamp as its own clock. A host-locale value reached a heartbeat prompt labelled `UTC` while reading two hours ahead, and the same instant changed shape between host locales (`22:04:17` versus `10:04:17 PM`), which made a reported "~2 hours ahead" clock defect unresolvable from the evidence an agent was given. Every surface above now renders through one shared helper, `formatAgentTimestamp` in `@fusion/core`, and a ratchet test refuses host-locale formatting in the agent-facing prompt sources.

Timestamps an operator reads only in the **dashboard** are unchanged and keep the viewer's local formatting; the dashboard is not an agent's clock.

---

## `fn init`

Initialize a new Fusion project in the current directory.

```bash
fn init
fn init --name my-project --path /absolute/path/to/project
```

Project initialization is always execution-ready. When the target directory is not already a Git repository, Fusion runs `git init`, creates a verifiable baseline `HEAD` containing only the managed `.gitignore`, and verifies that task worktrees can be created. An existing committed repository keeps its history, branch, remotes, configuration, index, and user changes; missing managed ignore rules are left visible as user changes rather than committed automatically.

The managed ignore entries are `.fusion/`, `.pi/`, `.worktrees/`, `fusion.db`, `fusion.db-wal`, and `fusion.db-shm`. Git readiness is required before registration or activation, so Git and filesystem failures fail the command instead of reporting a usable local project. For a single repository, successful readiness also prints `✓ Integration branch: <branch> (<action>)`, where the action is `existing`, `created-from-remote`, `created-from-head`, or `unavailable`; this shows the local ref Fusion adopted or attempted to materialize. `fn init --git` remains accepted for script compatibility and has the same behavior as the default; it is no longer a separate Git initialization path.

During fresh initialization, Fusion also installs the bundled `fusion` skill into supported local agent homes when the target skill does not already exist:

- `~/.claude/skills/fusion`
- `~/.codex/skills/fusion`
- `~/.gemini/skills/fusion`

`fn init` is non-destructive for these installs:
- Existing `fusion` skill directories are preserved (not overwritten).
- Per-target filesystem/permission failures are reported as warnings and do not fail project initialization.

---

## `fn onboard`

Run the interactive CLI onboarding wizard. It walks through central DB setup,
API-key provider setup, optional first-project init, core settings defaults, and
a short next-steps tour. Each step can be individually skipped while staying in
the onboarding flow.

```bash
fn onboard
fn onboard --force
fn --skip-onboarding dashboard
FUSION_SKIP_ONBOARDING=1 fn dashboard
```

| Option | Description |
|---|---|
| `--force` | Re-run onboarding even when `cliOnboardingCompletedAt` is already set. |
| `--skip-onboarding` | Global escape hatch that bypasses onboarding auto-launch for this invocation. |
| `FUSION_SKIP_ONBOARDING` | Environment-variable escape hatch (`1`, `true`, `yes`, or `on`) that bypasses onboarding auto-launch. |

On successful completion, Fusion records `cliOnboardingCompletedAt` in global
settings.

### Custom / Local OpenAI-compatible providers

The **AI provider setup** picker includes **Custom / Local (OpenAI-compatible)**,
for llama.cpp server, vLLM, LM Studio, and other OpenAI-compatible endpoints. The
wizard collects a provider ID/name, an absolute `http:` or `https:` base URL, an
optional API key, comma-separated model IDs, and optional reasoning/Qwen
chat-template compatibility. Blank API keys remain absent for unauthenticated
local servers. The entry is merged safely into the path selected by the existing
registry compatibility resolver: `~/.fusion/agent/models.json`, or an existing
legacy `~/.pi/agent/models.json` / `~/.pi/models.json`. Re-running onboarding
preserves unrelated providers and unknown fields; malformed registry JSON stops
without overwriting it.

Auto-launch behavior: before interactive commands, Fusion auto-launches onboarding
only when the central DB at `getDefaultCentralDbPath()` is missing and CLI
onboarding has not already completed. Auto-launch is skipped for `serve`,
`daemon`, non-TTY runs, `--skip-onboarding`, `FUSION_SKIP_ONBOARDING`, and once
`cliOnboardingCompletedAt` is set.

Backward-compatibility guard: existing setups are never blocked — when central DB
already exists (including the central-DB + registered-project case), or when the
CLI onboarding completion marker exists even if the central DB step was skipped,
onboarding does not auto-launch.

Bundled llama.cpp extension: when the `useLlamaCpp` global setting is on and a
`llama-server` is reachable, the bundled `@fusion/pi-llama-cpp` pi extension
registers each local model with the real per-model context window auto-detected
from the running server (per-model `meta.n_ctx` from the model list, then the
`/props` defaults, then the 128000 fallback) plus the best available max-output
default (32000 fallback). The registered `maxTokens` is capped at half the
resolved window so the chat pre-overflow compaction gate keeps a positive
headroom; older server builds that expose no window metadata keep today's
128000/32000 behavior.

---

## `fn update`

<!--
FNXC:UpdateChannels 2026-07-19-16:20:
User-facing update-channel contract: `--channel` persists the chosen track to the shared `updateChannel` global setting; stable resolves the npm `latest` dist-tag only while beta resolves the newer of `latest` and `beta`; switching beta → stable never downgrades and `--force` is the sole explicit downgrade path; installs always pin the exact resolved version, never a dist-tag.
Keep this comment in sync with packages/cli/src/commands/update.ts when the contract changes.
-->

Check for and install the latest `@runfusion/fusion` CLI release from npm, on the configured release channel.

```bash
fn update
fn update --check
fn update --global
fn update --json
fn update --channel beta      # switch to the beta track and update onto it
fn update --channel stable    # switch back to stable (no downgrade; see --force)
fn update --channel stable --force   # explicit downgrade onto the current stable
fn upgrade
```

| Option | Description |
|---|---|
| `--check` | Check only. Does not install. Exit code `1` when an update is available. |
| `--global` | Explicitly install globally (`npm install -g @runfusion/fusion@<version>`). This is the default behavior. |
| `--json` | Output machine-readable status: `currentVersion`, `latestVersion`, `updateAvailable`, `updated`, `channel`. |
| `--channel <stable\|beta>` | Select the release track and persist it to global settings (`updateChannel`), shared with the dashboard and desktop updater. `stable` follows the npm `latest` dist-tag; `beta` follows the newer of `latest` and `beta`. |
| `--force` | Install the resolved channel target even when it is not newer than the current version — the explicit beta → stable downgrade path. |

Unknown options and positional arguments are rejected with an error and non-zero exit code. Repeating any option, including `--channel`, is also rejected rather than silently choosing a value.

If your installed CLI predates `--channel`, bootstrap onto beta with `npm install -g @runfusion/fusion@beta`. Once installed, use `fn update --channel beta` to persist the beta track.

`fn upgrade` is an alias for `fn update`. Installs always pin the exact resolved version rather than a dist-tag, so a beta-channel install can never silently land on stable (or vice versa). When `FUSION_UPDATES_EXTERNALLY_MANAGED` is `1`, `true`, `yes`, or `on`, `fn update` refuses installation so a deployment-owned release pipeline remains authoritative; use the deployment's normal update process instead.

---

## `fn experiment finalize`

Group kept experiment-session commits into reviewable branches that share a merge-base with your integration branch. This command consumes a finalized experiment session produced by the experiment executor and can either preview the finalize plan or create branches.

```bash
fn experiment finalize ES-001
fn experiment finalize ES-001 --dry-run
fn experiment finalize ES-001 --dry-run --json
fn experiment finalize ES-001 --summary "Finalize experiment branches for review"
fn experiment finalize ES-001 --plan-file ./plan-override.json
```

| Option | Description |
|---|---|
| `<sessionId>` | Required positional session ID to finalize. |
| `--integration-branch <name>` | Integration branch used for merge-base calculation (default: `main`). |
| `--dry-run` | Preview the finalize plan without creating branches. |
| `--json` | Emit machine-readable output (`{ plan }` for dry-run, `{ result }` for finalize). |
| `--summary <text>` | Optional finalize summary stored with the session result. |
| `--plan-file <path>` | JSON file containing a plan override payload. |

| Exit code | Meaning |
|---|---|
| `0` | Success. |
| `1` | Generic error. |
| `2` | `state_error`. |
| `3` | `no_kept_runs`. |
| `4` | `plan_error`. |
| `5` | `merge_base_error`. |
| `6` | `cherry_pick_conflict` (also prints `{ groupId, commit, stderr }` JSON to stderr). |
| `7` | `branch_exists`. |

For plan-override schema, finalize algorithm details, and the full error taxonomy (including HTTP-status and CLI-exit mappings), see [`docs/research/experiment-finalize.md`](./research/experiment-finalize.md).

---

## `fn dashboard`

Start the web dashboard (default port `4040`, bound to `127.0.0.1`).

```bash
fn dashboard
fn dashboard --port 5050
fn dashboard --host 0.0.0.0                # expose on LAN (use with care)
fn dashboard --token fn_yourStaticToken    # reuse a fixed token
fn dashboard --no-auth                     # disable bearer auth (local only)
fn dashboard --interactive
fn dashboard --paused
fn dashboard --dev                       # development-mode dashboard + engine
fn dashboard --no-engine                 # dashboard/API only
fn dashboard --lang zh-TW                   # force a UI locale for this run
```

The terminal UI is localized. `--lang <code>` (one of `en`, `zh-CN`, `zh-TW`,
`fr`, `es`, `ko`, `pt-BR`) takes precedence over the saved dashboard language setting and the
`LC_ALL`/`LC_MESSAGES`/`LANG`/`LANGUAGE` environment. See
[Localization contributor guide](./i18n-contributing.md).

| Option | Description |
|---|---|
| `--port`, `-p` | Dashboard HTTP port (default `4040`). A port you name is a promise: if it is already in use the command exits with code `87` naming the process that holds it, instead of switching to a random port. The unnamed default (`4040`) still rebinds silently, and `--port 0` still asks the OS for any free port. |
| `--allow-multiple-engines` | Start engine lanes even when another running process owns this database's single engine claim. Records `engine:database-claim-waived`; the env form is `FUSION_ALLOW_MULTIPLE_ENGINES=1`. This waives boot contention only and does not make overlapping lane sets safe or provide runtime claim enforcement. |
| `--host` | Host to bind (default `127.0.0.1`, localhost only). Pass `0.0.0.0` to expose on all interfaces. |
| `--token <token>` | Bearer token to use. Default: `$FUSION_DASHBOARD_TOKEN` → `$FUSION_DAEMON_TOKEN` → auto-generated. |
| `--no-auth` | Disable bearer-token auth. Not recommended when binding to `0.0.0.0`. |
| `--paused` | Start with the engine paused (automation disabled). |
| `--interactive` | Interactive port selection. |
| `--dev` | Start dashboard in development mode. The AI engine still starts unless `--no-engine` is also passed. |
| `--no-engine` | Start dashboard/API only with no AI engine, planning, or scheduler runtime. |

<!--
FNXC:DashboardRestart 2026-11-18-19:43:
Documented on the CLI side because the two facts an operator needs after a failed restart are process facts: who is expected to bring the process back, and what exit status a normal stop now produces.
FNXC:DashboardRestart 2026-11-18-19:43:
The `--inspect` skip of supervision is deliberate (the debugger port is already owned by the launch), so the self-restart path must carry execArgv itself; stating the skip here is what stops the old 409 remedy text from looking correct.
-->
<!--
FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166):
Documented on the CLI side because the refusal is the only thing an operator sees when their second launch
stops, and the two facts that make the wait interpretable - the lease lifetime and the release-on-stop rule -
were previously readable only in the engine source.
-->
#### One engine per database

Every launch that starts AI engine lanes - `fn dashboard`, `fn serve`, `fn daemon`, and `fn desktop` - first takes the single **engine claim** on the database it resolved to, before any scheduler, executor, or notifier is constructed. Two engine owners on one database means two schedulers, provers, memory keepers, and self-healing sweeps writing the same rows, and no port or health check reveals it.

- A refused launch exits with code `87` and names the holder as a process (`pid 4242 (a running fn serve)`) plus the remaining lease lifetime. It never prints a connection string, and it records `engine:database-claim-refused`.
- The claim is a lease with a **90-second** lifetime, renewed every 30 seconds. A graceful stop hands it back first, ahead of the engine-lane teardown, so a `systemctl restart` following a clean `systemctl stop` is never refused by the lease its own predecessor still held. A `kill -9` never reaches that release, and the lease expires on its own inside the TTL.
- While a process is running, every renewal is checked. If PostgreSQL is unreachable past the lease, a proven foreign owner makes the surface stop its lanes, exit `87`, and record `engine:database-claim-lost`; a lapsed lease that re-acquires keeps running, and an unaskable backend keeps running with a loud row because no competitor was proven. `--allow-multiple-engines` waives only the boot refusal: it deliberately accepts overlapping owners and does not protect against the runtime collision.
- The replacement process a supervising parent spawns for the dashboard's **System** restart may wait a short bounded window (10 seconds) for the exiting parent's lease, because that handover is expected. No other launch waits: a collision elsewhere is a real overlap, and sitting out a 90-second lease inside a `Restart=always` loop is an outage, not a retry.
- Accept the overlap deliberately with `--allow-multiple-engines` or `FUSION_ALLOW_MULTIPLE_ENGINES=1`; that path records `engine:database-claim-waived`, so the boot overlap stays visible after the fact. It does not disable the dangers of two live lane sets or substitute for runtime claim enforcement.
- `fn dashboard --no-engine` starts no lanes, contends for nothing, and therefore claims nothing: an engine-less HTTP companion is never refused on this ground and keeps running beside the engine host.
- The database is identified by `host:port/database` (or an embedded-cluster marker), so the claim follows the database and never the port. Two launches on different databases may share a host in peace; two pointed at one database collide even when they bind different ports - which is exactly the shape that used to boot silently.

#### Restart, supervision, and exit status

`POST /api/system/restart` schedules the same graceful shutdown the dashboard **System** panel uses and answers `202` when it was scheduled. A `409` means this launch cannot restart itself and its text names the actual missing piece: an explicit `--no-supervise` launch, an unresolvable entry point, or a host with no restart wiring. `--supervise` and `--no-supervise` are compatibility flags; they do not decide the outcome.

The replacement process is spawned at the process-exit choke point, never from inside the request handler, with the same argv, `execArgv`, and environment, so `NODE_OPTIONS` and `FUSION_PG_POOL_MAX` of the running process survive the restart. It retries the original port and exits non-zero rather than silently binding an ephemeral one.

A launch carrying an `--inspect` flag in `execArgv` is never supervised, because the debugger port is already owned by that launch; the in-process self-restart is what keeps such a host restartable and it passes `execArgv` through, so the inspector flag itself crosses the restart.

The one thing a restart cannot promise is a *free* debug port. If the dying parent still holds it when the replacement boots, Node logs `Starting inspector on <host>:<port> failed: address already in use` and the replacement keeps serving **without** a debugger attached — measured on Node 26 with two processes given the same explicit port, where the second one ran to completion with exit code 0 and never auto-incremented to the next port. So after a restart, expect either the debugger to still be attached on the same port or a warning line plus no debugger at all; the dashboard, its port, and its environment are unaffected either way. Attach the debugger from a fresh `fn dashboard --inspect=…` launch when you actually need a session.

The supervising parent no longer outlives a child whose service is gone: an operator stop exits the parent with `128 + signum`, and a child that never served `GET /api/health` on its port exits the parent with `1`. Practical consequence: `pnpm dev` and `fn dashboard` now finish with a non-zero status after a normal stop, where they previously returned success.

#### Startup banner token display

The startup banner prints the launch URL and the bearer token so you can open your own dashboard.
**Where that output goes decides how much it reveals:**

- **Interactive terminal** — the raw token and a clickable `?token=…` URL, because the value is
  ephemeral and faces you.
- **Redirected or piped stdout** (`… | tee`, `nohup`, `systemd`, a watchdog script, CI) — a mask
  (`****<last4>`) plus a hint instead. A banner written to a log file is an archive of a live
  credential: `fn serve` under a watchdog previously persisted the working dashboard token hundreds
  of times in one log, and log shipping, rotation, backups and support bundles carry it away.

This affects display only. `--token <value>` still sets a known token, `$FUSION_DASHBOARD_TOKEN` /
`$FUSION_DAEMON_TOKEN` still supply one, and `fn daemon --token-only` still prints the daemon's
token on demand — so masking the banner cannot lock you out of your own UI. If you ran a
non-interactive `fn serve`/`fn dashboard` before this rule, treat the token in that log as exposed
and rotate it: `fn daemon --rotate-token` mints a fresh credential and prints it, then restart the
server, because a running process keeps accepting the value it resolved at boot. See
[Secrets → Dashboard bearer token](./secrets.md#dashboard-bearer-token-daemontoken) for the full
lifecycle and the cross-machine effect on stored node keys.

#### Build freshness at boot

`fn dashboard` compares the file it actually loaded against the git checkout that owns it and, when the
repository is more than 60 seconds newer than that build, prints one line at startup:

```
build provenance: bundle 2026-10-08T02:11:07Z vs HEAD 4f9c2a1be (2026-10-31T09:14:22Z) — HEAD is 23d 7h newer (~5 commits). STALE — the running code is not this checkout's newest work. Operator action: pnpm build (then restart Fusion).
```

The line goes through the dashboard log sink, so it reaches the terminal UI, a redirected or piped log
(a watchdog-supervised launch is the case it was written for), and the dashboard **System** panel's log
view. It never rebuilds, installs, restarts, or blocks anything: the daemon and dashboard keep starting
exactly as they did, and only the operator can rebuild across the shutdown boundary.

It prints **only** when all of these hold, and says nothing otherwise:

- the running copy belongs to a Fusion source workspace (`pnpm-workspace.yaml` plus a root `package.json`
  named `fusion-workspace`), so a package-installed Fusion under another project's `node_modules` never
  measures that project's `HEAD`; and
- that checkout's `HEAD` is newer than the loaded bundle by more than the grace window.

A fresh build, a CI clone whose bundle is newer than its HEAD, a copy installed from a package, a missing
`git`, or an unreadable `HEAD` all stay silent — one quiet line per start, which is what makes `STALE`
mean something. Each stale boot also records one `build:provenance-stale` row for later querying; see
[run-audit → Build provenance at boot](./run-audit.md#build-provenance-at-boot). `fn daemon` reports the
same verdict on its `[engine]` console channel; `fn serve` deliberately does not print it.

### Interactive Terminal UI (TTY Mode)

When running in an interactive terminal (TTY), `fn dashboard` starts an
interactive TUI with sectioned views for system status, logs, settings, and
remote-access controls.

Remote controls are available inside **Interactive → Settings** in the detail pane.
Remote actions support:
- Switching active provider (`tailscale` / `cloudflare`) and explicit activation
- Manual tunnel lifecycle (`start` / `stop`)
- Persistent token regeneration (masked token display)
- Short-lived token generation with TTL input and expiry display
- URL + QR hand-off (always shows full authenticated URL)

> ⚠️ Remote URL/QR payloads include tokenized query data. Treat them like credentials and avoid sharing them in screenshots/chat/logs. Prefer short-lived links for ad-hoc phone login.

Settings pane navigation and editing:
- The TUI shows the live project **Max Concurrent Tasks** and **Max Worktrees** values. Max Concurrent Tasks defaults to 2; when worktree limiting is on, admission uses the lower value and dashboard status surfaces identify the binding setting.
- `Tab` switches focus between the settings list and the detail/edit pane.
- In the settings list, `↑`/`↓` or `k`/`j` moves the selected setting.
- In the detail/edit pane, `←`/`→` or `h`/`l` cycles enum values such as **Remote Provider**; `Space` toggles booleans; `+`/`-` adjusts numbers.

Remote action keys in Settings detail pane:
- `C` activate selected provider
- `V` start tunnel
- `X` stop tunnel
- `P` regenerate persistent token
- `L` enter TTL input mode and generate short-lived token
- `U` generate authenticated URL hand-off
- `K` request QR payload hand-off
- `R` refresh remote status/snapshot

Engine/runtime remote tunnel semantics used by dashboard + serve + TUI:
- Lifecycle states: `stopped → starting → running → stopping` (or terminal `failed`)
- Start/stop is process-supervised (`spawn`, `SIGTERM`, 5s default timeout, then `SIGKILL`)
- Provider switch is stop-first: the current provider is fully stopped before target startup is attempted
- Failed switch/start emits explicit failure status (`switch_failed` / `invalid_config` / `start_failed`) and never runs both providers concurrently
- Status/log subscribers receive redacted events (token-bearing args/env/log text masked)

QR hand-off behavior in TUI:
- `format="text"`: renders the text payload directly
- `format="image/svg"`: does not render raw SVG in terminal; shows the authenticated URL, expiry metadata, and a fallback instruction to open the URL on phone/browser

On startup, the TUI opens on the **System** section by default so you can
immediately see host/port and access-token details.

Mouse reporting auto-toggles with focus on the main screen: selecting
**Logs** enables wheel scrolling, while selecting **System** turns mouse
reporting back off so native click-drag text selection works.

**Keyboard Navigation:**

| Key | Action |
|---|---|
| `1-5` | Switch to tab by number |
| `n` or `→` | Next tab |
| `p` or `←` | Previous tab |
| `r` | Refresh stats (in Utilities tab) |
| `c` | Clear logs (in Utilities tab) |
| `t` | Toggle engine pause (in Utilities tab) |
| `k` | Kill all vitest processes (in Utilities tab) |
| `v` | Toggle auto-kill vitest on memory pressure (in Utilities tab) |
| `?` or `h` | Toggle help overlay |
| `q` | Quit |
| `Ctrl+C` | Force quit |

<!--
FNXC:VitestKillScopeAttribution 2026-12-04-01:33 (RUFU-1136):
The vitest kill keys are documented here because the key now tells the operator something it did not
before: which machine the SIGKILL covered. RUFU-760 scoped the kill to the project's own checkout and
managed worktrees by each process's working directory, and kept an unreadable working directory
killable on purpose, so on a host with no readable process table (macOS, a restricted container) the
set is every vitest on the machine again. Both kill lines now say which of those two they just did.
-->

**Vitest kill lines and process attribution:**

Each vitest candidate is attributed to a project by its working directory, and both kill lines report
whether that attribution could be applied. When it applied and every candidate resolved, the line is
unchanged. Otherwise the line carries one clause: `partially scoped` when at least one candidate had no
readable working directory and therefore stayed killable (an unknown owner is not a foreign owner), or
`NOT scoped to this project` when the host exposes no readable process table or this project's checkout
could not be resolved, in which case the kill reached every vitest process on the machine and not only
this project's. `No vitest processes found.` carries the same clause, so a press always states the scope
it used.

The memory-pressure auto-kill appends the same clause to its `Auto-killed N vitest processes (system
memory at X%, threshold Y%)` line, because that path fires with nobody at the keyboard and the line it
writes is the only trace of an over-broad kill. A kill that signalled nothing because every candidate
provably belonged to another checkout is reported as a spare with the reason, not as a failure. Every
kill performed while attribution was off records one `process:vitest-attribution-unavailable` audit row
per 15-minute window (see `docs/run-audit.md`); what the state means for the host you are on is covered
in `docs/solutions/performance/dashboard-process-attribution-runbook.md`.

**Logs Tab Navigation:**

| Key | Action |
|---|---|
| `↑` or `k` | Move selection to older log entry |
| `↓` or `j` | Move selection to newer log entry |
| `Home` | Jump to first log entry |
| `End` | Jump to last log entry |
| `Enter`, `Space`, or `e` | Toggle expanded view for selected entry |
| `Esc` | Close expanded view |
| `w` | Toggle wrap mode (long messages wrap vs. truncate) |
| `f` | Cycle severity filter (`all → info → warn → error → all`) |

The Logs list uses a scrollable viewport across the full in-memory ring buffer.
As long as an entry is still inside the buffer, you can reach it with
`↑`/`↓` (or `k`/`j`) and jump to absolute bounds with `Home`/`End`.

Severity filtering is a view-only control for the current Logs pane. Cycling with
`f` narrows the rendered list to the selected level (`info`, `warn`, or `error`),
but all entries remain in the ring buffer and are shown again when you return to
`all`.

In wrapped mode, long log messages are displayed with word wrapping. Long
unbroken tokens (such as URLs or stack traces) are hard-wrapped at the
available width. In expanded view, the full message is shown with complete
wrapping for inspection.

During interactive TTY mode, streamed runtime text (including merge-session
agent output) is routed into the Logs tab as stable line entries instead of
being written directly into the alternate-screen terminal surface.

In non-TTY mode (CI, piped output, scripts), the dashboard falls back to
plain console output to maintain compatibility with automated workflows.

### Authentication

Unless `--no-auth` is passed, the dashboard API (including the terminal
WebSocket) is protected by a bearer token. On first authenticated startup,
Fusion resolves a token via the daemon-token manager and persists it in the
existing global settings file (`~/.fusion/settings.json`, owner-only when
supported). Later dashboard startups reuse the same stored token unless you
explicitly override it.

On startup, Fusion prints both the resolved token and a click-to-open URL that
embeds `?token=<token>`:

```
fn dashboard
────────────────────────
→ http://localhost:4040
Auth:    bearer token required
Token:   fn_8f3a...
Open:    http://localhost:4040/?token=fn_8f3a...
         (the browser stores the token so you only need to click once)
```

On first visit the dashboard captures the token from the URL into
`localStorage` (key `fn.authToken`) and strips it from the visible URL so the
secret does not end up in browser history. Subsequent loads (including
closing and reopening the tab) reuse the stored token.

Precedence when resolving the token:

1. `--no-auth` (disables auth middleware entirely)
2. `--token <token>` flag
3. `FUSION_DASHBOARD_TOKEN` environment variable
4. `FUSION_DAEMON_TOKEN` environment variable (back-compat with `fn daemon`)
5. Stored token in `~/.fusion/settings.json`
6. New generated token persisted to `~/.fusion/settings.json` (first authenticated run)

To override defaults without changing stored settings, export one of the env vars:

```bash
export FUSION_DASHBOARD_TOKEN=fn_my_override_token
fn dashboard
```

To revoke/reset access, choose the behavior you want:
- **Temporary override:** set `--token` / env var for the current run.
- **Persistent reset:** `fn daemon --rotate-token` replaces the stored credential with a freshly minted
  one and prints it (masked when stdout is not a terminal), then restart the server. Do not hand-edit the
  settings file — the command exists precisely so rotation is one step instead of an edit-and-pray.

<!--
FNXC:BearerTokenRotation 2026-11-29-07:33 (RUFU-687):
The rotation advice used to read "clear daemonToken from ~/.fusion/settings.json (or rotate it via the
token rotation workflow)" while the only rotation routine in the codebase, DaemonTokenManager.rotateToken(),
had no caller at all. A measured production exposure (175 cleartext occurrences of the working credential in
one watchdog log, one of which authenticated a privileged waiver route with HTTP 200) therefore had no
executable remedy. `fn daemon --rotate-token` is that caller; restart is part of the remedy because
resolveDashboardAuthToken reads the credential once at boot, and the hub-side effect on stored node api-key
registrations is documented in docs/secrets.md rather than repeated here.
-->

Read the current value back at any time with `fn daemon --token-only`; see
[Secrets → Dashboard bearer token](./secrets.md#dashboard-bearer-token-daemontoken) for the sink rule
(raw only at an interactive terminal) and the restart and node-registration consequences of rotating.
- **Client logout:** clear `fn.authToken` in browser localStorage so clients must re-authenticate with the current server token.

### Optional provider: Factory AI via Droid CLI

When the published CLI bundle includes the vendored `@fusion/droid-cli` extension, users can enable **Factory AI — via Droid CLI** in **Settings → Authentication**.

Requirements:
- a working Droid CLI binary (`droid` on `PATH` by default, or a custom plugin `droidBinaryPath`)
- successful local login (`droid auth login`)
- Fusion restart after toggling the provider on (to reload extensions)

Authentication status checks in **Settings → Authentication** use the same effective Droid binary path as the Droid runtime plugin, so custom binary-path installs are detected correctly.

---

## `fn serve`

Start Fusion as a headless node (API server + AI engine, no frontend UI).

```bash
fn serve [--port <port>] [--host <host>] [--paused] [--daemon]
fn serve --interactive
```

| Option | Description |
|---|---|
| `--port`, `-p` | Port for the API server (default `4040`). A port you name is a promise — busy means exit `87` naming its holder, never a random port. |
| `--host` | Host to bind (default `127.0.0.1`, localhost only). Pass `0.0.0.0` to expose on all interfaces. |
| `--paused` | Start with engine paused (automation disabled). |
| `--interactive` | Interactive port selection. |
| `--daemon` | Enable bearer token authentication for CLI client connections. |

`fn serve` uses the same project-scoped Remote Access manager as `fn dashboard`.
When remote access is enabled/configured, the headless server exposes `/api/remote/*`
control/status endpoints and applies the same hybrid token validation rules for
remote routes (persistent token + optional short-lived token registry).

Headless operators should use the same lifecycle/API flow as dashboard mode:

- `POST /api/remote/provider/activate`
- `POST /api/remote/tunnel/start`
- `POST /api/remote/tunnel/stop`
- `GET /api/remote/status`
- `POST /api/remote-access/auth/login-url`

`GET /remote-login?rt=<token>` is intentionally public for phone-link handoff,
but token validity is still enforced server-side.

For end-to-end setup, risk guidance, and troubleshooting, see
**[docs/remote-access.md](./remote-access.md)**.

For programmatic consumers, these endpoints map to the engine tunnel manager contract:
- `getStatus()` for current snapshot
- `start(provider, config)` / `stop()` / `switchProvider(...)`
- subscription hooks for live status and log updates (used by stream/poll clients)

---

## `fn daemon`

Start Fusion daemon (API server + AI engine, always requires bearer token authentication).

```bash
fn daemon [--port <port>] [--host <host>] [--token <token>] [--paused] [--interactive] [--token-only] [--rotate-token]
```

| Option | Description |
|---|---|
| `--port`, `-p` | Port for the daemon server (default: auto-assigned). An explicitly named port is a promise — busy means exit `87` naming its holder. |
| `--host` | Host to bind (default `127.0.0.1`, localhost only). Pass `0.0.0.0` to expose on all interfaces. |
| `--token` | Set a specific daemon token. If not provided, a random token is generated and printed. |
| `--paused` | Start with engine paused (automation disabled). |
| `--token-only` | Only generate/show the token without starting the server. |
| `--rotate-token` | Replace the stored bearer token with a freshly minted one, print it, and exit without starting a server. Rotate **and restart**: a running server keeps accepting the value it resolved at boot. See [Secrets → Dashboard bearer token](./secrets.md#dashboard-bearer-token-daemontoken). |
| `--interactive` | Interactive port selection. |

#### Build freshness at boot

`fn daemon` prints the same one-line build-freshness verdict on its `[engine]` console channel when the
loaded bundle is more than 60 seconds older than the `HEAD` of the Fusion source checkout that owns it, and
says nothing for a fresh build, a package-installed copy, or an unverifiable checkout. It never rebuilds or
restarts anything; the remedy line is for the operator. Each stale boot also records one
`build:provenance-stale` row — see
[run-audit → Build provenance at boot](./run-audit.md#build-provenance-at-boot) — and `fn serve`
deliberately prints nothing. `fn dashboard` documents the full rule.

---

## `fn desktop`

<!--
FNXC:DesktopCLI 2026-06-21-12:00:
`fn desktop` now starts the same local AI engine lifecycle as CLI dashboard mode by default.
Document `--paused` as automation-paused startup and explicitly note that desktop does not expose a `--no-engine` mode so users do not infer dashboard-only flags exist here.

FNXC:DesktopCLI 2026-07-01-21:12:
Installed `fn desktop` / `fusion desktop` must launch packaged desktop runtime assets instead of treating the shell cwd as a Fusion source checkout. This keeps unrelated invalid JSON in user directories from blocking desktop startup; `--dev` is the explicit source-checkout path.
-->

Launch the Fusion desktop app (Electron) with a local AI engine running by default, mirroring `fn dashboard` engine-on startup. In normal installed usage, both `fn desktop` and `fusion desktop` resolve the packaged desktop runtime from the installed `@runfusion/fusion` package; they do not build `@fusion/desktop`, inspect a source workspace, or validate `package.json` files from the current directory or its ancestors.

Use `--dev` only from a Fusion source checkout after building the desktop entrypoint. It points Electron at the checkout's `packages/desktop/dist/main.js` and Vite dev server.

```bash
fn desktop
fusion desktop --no-auth
fn desktop --dev
fn desktop --paused
fn desktop --interactive
```

| Option | Description |
|---|---|
| `--dev` | Launch from a source checkout with hot-reload (connects to Vite dev server). |
| `--paused` | Launch with the AI engine paused (automation disabled). |
| `--interactive` | Interactive port selection. |
| `--no-auth` | Disable bearer-token auth for the embedded local dashboard server. This matches `fn dashboard --no-auth` for local desktop compatibility and does not change runtime asset resolution. |

`fn desktop` does not support `--no-engine`. Unlike `fn dashboard`, which can run in dashboard/API-only mode, desktop always starts the local AI engine; use `--paused` when you want the engine process running without automation doing work.

---

## `fn task`

Task lifecycle and task operations.

### Creation and planning

```bash
fn task create "Fix login race condition"
fn task create "Fix bug" --attach screenshot.png --depends FN-010
fn task create "Investigate flaky runner" --node edge-runner
fn task create "Fix workspace revert" --github --github-repo acme/kb
fn task create "Sweep stale branches" --project ./gedapp --yes
fn task create "$(cat spec.md)" --title "Rename affordance must reach board cards"
fn task plan "Design a new authentication flow"
```

`--yes` keeps its other meanings (non-interactive prompts in `task plan`, `settings import`, git pull/push, and destructive confirmations); it no longer answers a routing question, because card routing has no prompt to skip. Every create prints the resolved project (with its source) and the absolute card path — see [Project routing visibility](#project-routing-visibility).

For AI-guided task specification, see [Planning mode](#planning-mode).

**A card's one-line label is either the title you give it or one derivation from the description.** The
derivation skips fenced code blocks, table rows, thematic breaks and frontmatter delimiters; a line that
is only a markdown heading is section furniture, so the prose under it becomes the label and the heading
text is used only when it is all the card contains; blockquote, list, and task-list markers are stripped;
the label stops at the first sentence terminator (`.`, `!`, `?`, `…` followed by a space or the end, with
`e.g.`/`i.e.`-style abbreviations and single-letter initials exempted); and it is capped on a word
boundary at 220 characters, hard-truncated with no ellipsis when the text offers no boundary at all. This
replaces the older "first line, or first 220 raw characters" slicing, which is why a spec-shaped
description used to freeze `## Pôvodný popis` — the PROMPT.md section heading — onto the board card.

| Option | Description |
|---|---|
| `--title <text>` | Set the card's explicit one-line label. The positional argument stays the description — which is what the duplicate-detection fingerprint is computed from — so `--title` never rewrites it. |

| `--body-file <path>`, `--body-stdin` | Read the card's description from a file or stdin verbatim instead of from argv (RUFU-780). One source per invocation; see [Text from a file or stdin](#text-from-a-file-or-stdin). |

A title is validated on every creation path (CLI, `fn_task_create`, `fn_delegate_task`, the REST routes):
blank, markdown-heading, multi-line, or over-220-character input is refused with an actionable message
instead of being silently replaced by a derived label.

**Card argv is parsed strictly, on every text-taking `fn task` subcommand (RUFU-864, extended to the rest of
the family by RUFU-780).** Measured 2026-11-02, an unrecognised flag used to become the card's own text:
`fn task create --title X --body-file f` stored the
literal `--body-file /tmp/newcard.md` as the card BODY, and the card created by that typo (RUFU-863) had to
be replaced by the one that removed the behaviour. So a token beginning with `--` that the command does not
know is a hard error naming that flag and printing the flags that do exist, and so is:

- a value flag with nothing after it (`--title`, `--depends`, `--node`, `--github-repo`, `--base-branch`, `--resume`);
- a switch given a value (`--yes=1`, `--no-dedup=true`);
- `--title` whose text is empty or whitespace — omit the flag to let the card be named from its body.

A bare `--` ends flag parsing, so a body that genuinely starts with a dash stays reachable
(`fn task create --title "Label" -- "--body-file is named in this spec"`). Single-dash words are text, not
flags. `fn task plan` reads the same flag table as `fn task create`, so the two cannot disagree about what
is a flag.

**The same strictness now covers `comment`, `steer`, `log`, `rename` and `refine` (RUFU-780).** Before this,
those five knew only their own one or two flags, so any other `--switch` was pushed into the text: a typoed
`--messge` became the log entry the operator believed they had written, and `fn task comment FN-1 --author`
consumed the message as the author name and posted the literal `--author`. The guard runs on argv, before the
command resolves a store or writes anything, so a refused invocation has no side effect at all — no row, no
inbox message, and therefore no agent woken to read text that was never the operator's. Every such refusal
names the flag, prints the flags that command accepts, names a sibling command that does accept the flag where
one exists, and ends with `Nothing was written.`

### Text from a file or stdin

A multi-line body cannot be typed on a command line: it goes through a shell, and a shell interprets backticks
and quotes (RUFU-259 lost an operator's real comment that way). Both flags are accepted by `comment`, `steer`,
`log`, `create`, `plan` and `refine`:

```bash
fn task comment FN-001 --body-file notes/repro.md
fn task create --body-file notes/spec.md --title "Fix lockfile drift"
cat notes/spec.md | fn task plan --body-stdin
```

- The bytes are handed over **verbatim**: no trimming, no newline normalisation, no truncation. Each command
  keeps its own pre-existing `trim()` and length bound, so a body over `MAX_TASK_MESSAGE_LENGTH` still refuses
  — and now names the source that overflowed (`... characters (source: --body-file notes/repro.md) Nothing was written.`).
- One source per invocation. A positional message and a body flag together, or two body flags, are a refusal.
- `--body-file -` is refused rather than guessed: the stdin convention this CLI has is `--body-stdin`.
- `--body-stdin` refuses when stdin is an interactive terminal, because the alternative is a command that hangs.
- A missing, unreadable, or empty (whitespace-only) file refuses and names the exact path.
- **`fn task rename` is the exception.** A title is one line by contract, so it offers no body source and
  refuses both flags while naming the commands that do take them; its own bound stays 220 characters and its
  refusal names both the bound and the offending length.

### Renaming a card

```bash
fn task rename FN-001 "Authored code-review REVISE must not become a stall deadlock park"
fn task rename RUFU-042 "Stranded-continuation reclaim must sustain-defer" --project ./gedapp
```

Renames an existing card's label. The description is never touched, and the card's `PROMPT.md` first line
is rewritten to match so the spec heading and the board label stay consistent. The multi-line positional
form is accepted the way `fn task log` accepts it — remaining arguments are joined — so a title with
spaces needs quotes, not escaping. The same validation as `--title` applies: a blank, markdown-heading,
multi-line, or over-220-character title exits non-zero naming the reason and leaves the card unchanged.
Agents reach the identical rule from `fn_task_update`'s optional `title` parameter, where a blank value
clears the title as it did before this command existed.

### Planning mode

Use planning mode to turn a rough idea into a triage task through an interactive AI-guided Q&A flow.

When supported by your configured runtime/model provider, planning sessions can also use builtin `WebSearch` and `WebFetch` tools for live context gathering.

Planning sessions also have read-only board tools: `fn_task_list` (list active backlog tasks) and `fn_task_show` (read full task details, including PROMPT.md) so interviews can avoid duplicate in-flight plans and anchor questions to existing work. `fn_task_list` output is bounded and falls back to a defensive formatter if the runtime task-list clamp helper is unavailable, so board reads return text instead of failing during ambient planning or heartbeat checks. `fn_task_list` also accepts `includeDeleted: true` to surface soft-deleted blockers when diagnosing stalled dependency chains, and `fn_task_show` now auto-falls back to include soft-deleted tasks with a `[SOFT-DELETED at ...]` marker.

A board row is `ID (column): label`, and that label is the card's title or, for a card with no title, the first 80 characters of its raw intake description (the intake stub). It is never the card's plan, so every board-read registration (`fn_task_list` and `fn_task_search` across the engine, triage, planning-board, and pi surfaces) states the truncation and points at `fn_task_show` for the full description and `PROMPT.md` before a caller judges duplicates, status, or scope. The generated pi skill catalog mirrors the same sentence because the pi registration carries it as an inline string literal.

The companion stall-facts read `fn_task_stall_facts` (RUFU-1205) is engine-lane only: it is mounted on the shared heartbeat work-tools surface and the post-merge evidence lane, and is deliberately NOT registered on the pi/CLI extension or dashboard-chat surfaces, so it does not appear in this reference or the generated skill catalog. Its parameters and three-way absence vocabulary are documented in [docs/agents.md](./agents.md).

Narrowing is real on every surface that advertises it (RUFU-1338): all four `fn_task_list` surfaces — engine heartbeat, triage, planning-board, and pi — accept `column` (an exact column id; a project may rename its lanes) and `limit` (omit to list every active card). The engine heartbeat, triage, and planning-board copies execute both through the one shared `applyTaskListNarrowing` helper; the pi surface, the original reference implementation, declares and honors the same parameters natively. A `fn_task_list` call with no parameters stays byte-identical to the unbounded listing; a narrowed call prints its measured totals (`Active tasks in <column> (N of M):`) and never returns empty text for a filter that matched nothing. `fn_task_search` narrows by `query` and `limit` only, and its oversized output names those two parameters, never `column`.

```bash
fn task plan [description]
```

`description` is optional. If you omit it, the CLI prompts for an initial idea (`Describe your idea:`) before creating the planning session.

Planning questions are interactive and use these types:
- `text` (multi-line; finish with `DONE` on its own line)
- `single_select` (pick one option)
- `multi_select` (pick one or more comma-separated options)
- `confirm` (`[Y/n]`, Enter defaults to yes)

Planning flow:
1. Create planning session from your description/idea.
2. Answer the current question.
3. Receive either a follow-up question or completion summary.
4. Review summary (title, description, suggested size, dependencies, key deliverables).
5. Confirm creation (or skip confirmation with `--yes`).
6. Task is created in `triage` when confirmed.

- With `--yes`, final confirmation is skipped and the task is created immediately.
- Without `--yes`, the CLI asks `Create this task? [Y/n]:`; answering no cancels creation.

| Option | Description |
|---|---|
| `--yes` | Skip final confirmation before creating the planned task. |
| `--base-branch <branch>` | Base branch for the task the session creates. A value is required; a bare `--base-branch` is refused rather than planned with. |
| `--resume <session-id>` | Reopen an existing planning session (even a validated one whose task exists) to keep refining and create another task. |
| `--body-file <path>`, `--body-stdin` | Read the idea text from a file or stdin verbatim instead of from argv (RUFU-780). |
| `--json` | Global output flag; consumed by planning and inert for it — it is never read as the idea text. |
| `--project <name>`, `-P <name>` | Run planning mode against a specific registered project. |

Planning argv is as strict as `fn task create`'s and shares its flag table (RUFU-864): an unknown `--flag`,
a value flag with no value, and a switch given `=value` all exit non-zero naming the flag, and a bare `--`
ends flag parsing. Before this, `fn task plan --body-file /tmp/x build the thing` seeded the session with
the literal text `--body-file /tmp/x` — the same silent substitution that cost the card RUFU-863. As of
RUFU-780 `--body-file <path>` and `--body-stdin` are real flags here, so the idea behind a planning session
can be a file rather than a shell-quoted one-liner; the strictness is what makes that addition safe.

Planning session limit: maximum **1000 planning sessions per hour**.

### Query and logs

```bash
fn task list
fn task lock-census [--json]
fn task stale-verdict-census [--json]
fn task untitled [--fix] [--json] [--all]
fn task show FN-001
fn task logs FN-001 --follow --limit 50 --type tool
fn task logs FN-001 --exclude-lane heartbeat
```

`fn task logs` exposes full agent-log content for each entry type. Tool argument rows, successful `tool_result` rows, and `tool_error` rows preserve complete bounded detail, including stderr and stack details. Short single-line values stay inline beside the tool name; longer or multiline values render as an indented block under the same CLI log entry. Each row also carries a dim lane label after the agent name when the stored row records one (`[EXECUTOR]`, `[HEARTBEAT]`, …), so an idle heartbeat poll appended into the card's log is distinguishable from the lane's own work; rows written before lane attribution existed carry no label and render as they did before.

`--exclude-lane <lane>` removes one session lane's rows from the read, and `--follow` applies the same rule to the rows it tails after attaching, so a poll that starts printing later cannot slip back in under the exclusion. Valid lanes are `executor`, `triage`, `reviewer`, `merger`, `heartbeat`, and `validation`; a missing value or an unknown lane is refused with the valid list and exit 1 rather than being read as "no filter". Matching is exact-lane equality, so a row with no `lane` - every row written before attribution existed - stays in the output under **any** exclusion: `--exclude-lane heartbeat` cannot empty a legacy card. See [storage](storage.md) for what `lane` means on a stored row.

`fn task show <id>` includes routing and provenance context when available:
- task node override
- project default node fallback
- unavailable-node policy value
- source provenance line (`Source: <origin>`), including parent task / GitHub issue URL context when present

#### Gate & merge evidence block (`fn task show`)

<!-- FNXC:GateEvidenceRead 2026-12-01-21:26 (RUFU-606): the block is always on, before the large content,
     and its vocabulary is the operator-facing contract. -->

Every `fn task show` — the CLI and all four agent tool surfaces — prints one **always-on, bounded**
`Gate & merge evidence` block right after the identity header and strictly before the steps list, the log
tail, or any `PROMPT.md` body, so the fields that decide retry / handoff / bypass never fall behind a
truncation cut. It is plain ASCII `key=value`, no colour, and is rendered by one shared
`@fusion/core` function, which is why the CLI and the agent tools cannot state these facts differently.
The block is capped at 40 gate lines and ends with `... and N more gate line(s) (bounded projection)`
when a card has more; a truncated block still reports the merge keys.

| Line | Meaning |
| --- | --- |
| `merge: mergedAt=<ISO\|null> mergeConfirmed=<true\|false> commitSha=<sha\|null>` | The merge record, read **only** from the card's `mergeDetails`. These three keys are printed on every card, including a fresh one that reads `mergedAt=null mergeConfirmed=false commitSha=null` — an absent key and an unproven merge look different. A trailing `noOpMerge=true` explains a confirmed merge with no landing SHA. |
| `enabledGates: <id>, <id>, …` | The gates this card's workflow has enabled, in declaration order. |
| `enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)` | Enablement was never recorded. This is deliberately **not** the same statement as "the card has no gates". |
| `gate <id>: status=… phase=… verdict=…` | One recorded gate row. `phase=unset` is printed explicitly when the row omits a phase rather than defaulting it. |
| `gate <id>: enabled, no-result (zero result rows - gate has not run)` | An enabled gate that has produced **nothing**. Distinct from `enabledGates: unknown`, and the case that a byte-grep of the disk mirror cannot show you. |
| `gate <id>: result-only (not in enabledWorkflowSteps): …` | A row exists for a gate that is not currently enabled. Its evidence is printed rather than hidden. |
| `verdict=absent verdictRequired=true` | A required verdict that was never captured — the "(no feedback captured)" wedge, named instead of silently blank. |
| `superseded (not current evidence) status=passed …` | A **retired** episode (a replanned plan review). The marker is printed ahead of `status=`, so a left-to-right read cannot mistake a stale approval for a live one. A superseded row satisfies no gate even though it still carries its old `status`/`verdict`. |
| `archivedAt=<ISO>` | Automatic remediation archived this row. This is **not** an operator waiver and prints no bypass tokens. |
| `bypassedAt=<ISO> bypassedBy=<who> bypassedFrom=<status>` | An operator waived this gate. These three tokens appear on a bypassed row **only** — never in a header, a description, or a card that was not bypassed — so grepping the returned text for them is honest. The operator's free-text reason stays on the card and in the dashboard, not in this block. |

The block never prints payload prose (`output`, `notes`, `findings`, `bypassReason`) so it stays bounded
and cheap for heartbeat lanes. `GET /api/tasks/:id/workflow-results` remains the dashboard UI's route; it
requires an authenticated browser session and is not the agent read path — `fn task show` is.

#### Spec-lock census (`fn task lock-census`)

A spec whose plan cannot be locked can never be plan-approved, and until RUFU-535 nothing on the board
answered which cards were stuck that way or why. The plan lock requires exactly one section — `## Mission`
— and refuses the lock when it is absent, empty, duplicated, or when a duplicate-redirect sentinel has
replaced the spec. The park names the parser code (`mission-missing`); the census names the real cause.

`fn task lock-census` is **read-only**: it never moves, pauses, edits, or re-parks a card. It classifies
every live card outside a terminal lane through the same core probe the approval funnel uses, so a card
cannot read healthy here and refuse to lock on the next approval attempt.

```bash
fn task lock-census                    # one table row per card whose lock is unavailable
fn task lock-census --json             # one object per card, for scripts and CI pre-flight
```

Each row carries: `id`, `disposition`, `reason`, `missing section`, `expected heading`, `recovery owner`,
`path` — plus a one-sentence summary naming the heading to write, the exact `PROMPT.md` to open, and who
owns the fix.

| Disposition | Meaning | Recovery owner |
|---|---|---|
| `unapprovable` | the spec's own authoring shape can never lock | `planner-respec` (or `operator` while the card is held) |
| `intentionally-inert` | the spec is a `DUPLICATE: <ID>` redirect by design | `none` — nothing is owed |
| `prompt-file-missing` | there is no readable spec to lock | `operator` |

Exit code is **1** when any row is `unapprovable` or `prompt-file-missing`, and **0** otherwise — so a
board holding only intentional duplicate parks stays green while one genuinely stuck card trips the
tripwire. Cards in a terminal lane are excluded; if the project's lane vocabulary cannot be resolved the
census fails **open** (nothing excluded, with a printed warning) rather than silently hiding a stuck card.

#### Stale verdict census (`fn task stale-verdict-census`)

A card whose merge re-reads its own task branch **after** finalization deleted it used to be written as a
failed merge, and because the card had already moved into its complete column, no recovery sweep ever read
that badge again (RUFU-1112; measured on `refs/heads/fusion/rufu-535` — gone from disk, commit `1276e7e9b8`
present on `main`, `status:"failed"` still current). The writer is fixed at the source, but the rows the
defect already wrote need a way to be found, and no board surface reads run-audit.

`fn task stale-verdict-census` is **read-only**: its only store reads are `listTasks`, `getSettings` and
`getRootDir`. It clears no `status`, moves no column, and writes no history line — a wiped row would read
as delivered without its merge ever having been re-attempted, which is the same lie in the other direction.
It answers through the **same** evaluator `drainMergeQueue` now consults (`readLandedRefVanishedVerdict`),
so a card can never be forgivable at the writer and reportable at the census.

```bash
fn task stale-verdict-census              # one table row per card carrying status:"failed" with an error
fn task stale-verdict-census --json       # one object per card, for scripts and CI pre-flight
```

Each row carries `id`, `verdict`, `column`, `completeColumn`, `branchPresence`, `landedEvidence`,
`integrationBranch`, and a one-sentence `summary` naming the measured fact that decided it.

| Verdict | Meaning | Recovery owner |
|---|---|---|
| `false-verdict` | delivery is structurally attributed on the integration branch, the card's branch is **proven gone**, and the card rests in its complete-role column, yet the row still reads failed | `operator` — Retry on that card (no sweep may reach a complete-lane failed row) |
| `legitimate-failure` | the failure stands: the work is not attributed on the integration branch, or the branch is present, or the card does not rest in its complete column | the lane that owns the card |
| `undecidable` | a measured fact could not be read (git unreadable, lane vocabulary unresolved) | `operator` — `unknown` is never resolved into a repair |

Exit code is **1** when any row is `false-verdict`. Measured on this board on 2026-11-28: 9 candidate rows,
**2 false verdicts** (RUFU-535, RUFU-551), 7 legitimate failures, 0 undecidable. One of those legitimate
failures is the boundary made visible: a card in `done` with its branch absent and **nothing** attributed on
`main` reports `no-changes-finalized` — with a deleted branch that classification means *no comparison was
possible*, not *the work arrived* — so it is reported as a standing failure rather than forgiven. That card
is the first case that would be laundered if delivery were ever inferred from a quiet git command.

#### Untitled-card census (`fn task untitled`)

A card with no title is a card no listing can identify. Measured 2026-11-02 on a 772-card board, 82 cards
(11%) had none, and the only way to find them was a database query. `fn task untitled` is the board-level
answer, and the same command with `--fix` closes the backlog it reports.

```bash
fn task untitled                     # one table row per card with no title, exit 1 while any remain
fn task untitled --json              # machine-readable census for scripts and CI pre-flight
fn task untitled --all               # include soft-deleted and archived cards
fn task untitled --fix               # name each one from its own body
```

A card counts as untitled when its title is absent, empty, or whitespace only — all three shapes are
reported as such (`absent`, `empty`, `whitespace`) because they arrived through different holes.

| Flag | Effect |
|---|---|
| `--fix` | Write the derived title into each listed card. Without it the command is **read-only**. |
| `--json` | Print one object instead of a table: `count`, `fixed`, `remaining`, `duplicateDerivedTitles`, `normalizedTitles`, `failures`, and `cards[]` (`id`, `column`, `lifecycle`, `titleState`, `bodyChars`, `derivedTitle`, `fixed`, and `storedTitle` for a card whose title the store rewrote). |
| `--all` | Include soft-deleted and archived cards, whose row also carries its lifecycle (`deleted`, `archived`). |

Each row carries the card's ID, its lane, which blank shape it holds, the size of its body, and the title
`--fix` would write. That replacement name comes from the same core derivation the create seam uses, so a
remediated card and a card created after RUFU-864 satisfy one invariant: non-blank, one line, never a
markdown heading, at most 60 characters, and a body with no words at all names the card by its own ID. The
proposal is also put through the same title canonicalisation the store applies to every title write, so the
printed name is the string the board will actually hold: a title that names **another** card is shortened by
the store on write, and five of these bodies open with exactly such a reference.

`--fix` is guarded against racing another writer: every card is re-read immediately before its write and
skipped if a title arrived in the meantime, and success is counted from the stored row rather than from the
write's return value, so a second pass over an already-named card writes nothing. A card is **named** when
the stored row carries a title; if that title differs from the proposal the store rewrote it and the run
prints a `NOTE <id>: the store rewrote the title as it saved it` line naming what the row now reads, which
is not a failure. A derived title that collides with another card's is **warned about, not withheld** — a
duplicated name is still a name, and refusing to write it would leave the card undispositional; separate the
ones that matter with `fn task rename <id> "<title>"`.

The exit code is a tripwire: **1** while any card in scope still carries no title (including after a `--fix`
that failed on some of them), **0** when the census is clean. `failures[]` names only a card the write could
not land on — a row still blank after the write, or gone from the board — and why.

Measured on this project's own board when the command landed: 76 cards, every one of them `absent`, 71 in
`done` and 5 in `todo`, the largest body 45,991 characters. The 6 fewer than the 2026-11-02 count were
disposed of, not repaired — which is exactly the operation the census makes possible. Running `--fix` here
moved that census from **76 to 0**: every card ended with a non-blank one-line title, 71 of them stored
byte-for-byte as proposed and 5 stored in the store's shortened form because their body opens with a
reference to a different card.

Every `fn task` subcommand that touches the board retries transient storage

failures (FN-7731, generalized to all subcommands in FN-7734): if PostgreSQL
reports a retryable transaction or availability error, the command retries
with bounded exponential backoff instead of failing
outright. If the lock hasn't cleared once the retry deadline (default 15s)
is reached, the command fails fast with a clear, actionable, non-zero-exit
error naming the task and operation rather than hanging. Override the
deadline with `FUSION_CLI_LOCK_RETRY_MS` (milliseconds). The resolved
`TaskStore` is always closed on exit (success, not-found, or lock-exhaustion)
so the CLI process exits promptly, for both a registered/cached project
store and the uncached CWD-fallback resolution branch.

Multi-step commands (`fn task create`, `fn task retry`, `fn task delete`,
`fn task merge`, the GitHub/GitLab bulk-import commands) retry each discrete
board write independently rather than retrying the whole flow, so a lock
error on a later step never redoes an already-committed earlier write (e.g.
double-creating a task). Long-lived/interactive commands (`fn task plan`,
interactive GitHub import, `fn task logs --follow`) keep their interactive
prompt loop or tail session un-retried by design but still close the
resolved store on every exit path, including on `Ctrl+C`.

The same retry-on-lock and deterministic-teardown behavior extends to
`fn branch-group *` (`list`/`show`/`abandon`/`promote`) and `fn pr *`
(`create`/`list`/`show`/`approve`/`respond`/`retry`/`merge`/`close`/
`automerge`/`automerge-cleanup`) (FN-7738). Discrete board reads/writes
retry through a momentary `database is locked` (subject to the same
`FUSION_CLI_LOCK_RETRY_MS` deadline override); external GitHub API calls and
workflow-release side effects are not retried, to avoid re-issuing an
already-completed side effect. The resolved `TaskStore` — whether resolved
from the registered project or the uncached CWD-fallback project —
is always closed on exit so the CLI process exits promptly.

FN-7739 extends the same pattern to `fn backup *` (`create`/`list`/
`restore`/`cleanup`), `fn memory-backup *` (`create`/`list`/`restore`),
`fn mcp *` (`list`/`add`/`edit`/`remove`/`enable`/`disable`/`import`/
`export`/`validate`), `fn db vacuum`, and `fn db neutralize-run-ids`. `fn backup`/`fn memory-backup`
retry their `getSettings()` board read; `fn mcp` retries project-scope
`updateSettings` writes (mutations) and reads, and closes BOTH the cached
project `TaskStore` and the ad-hoc uncached secrets `TaskStore` opened by
`--secret-ref`/`--create-secret-*` resolution when no project is in scope;
`fn db vacuum` retries the VACUUM call itself (VACUUM requires an exclusive
lock, the canonical transient-lock case) and closes the resolved store
BEFORE each `process.exit()` call, since `runDbVacuum` always exits
explicitly and a pending `finally` does not run after `process.exit()`.
`fn db neutralize-run-ids` retries the whole open-window pass on PostgreSQL
contention within the same deadline — safe because the pass is idempotent and
count-only — and closes the resolved store on every exit path before exiting. MCP
global-scope settings live in the file-backed `GlobalSettingsStore`
(`~/.fusion/settings.json`, no database handle) and are intentionally left
with no close and no lock-retry. All of the above honor the same
`FUSION_CLI_LOCK_RETRY_MS` deadline override.

RUFU-1162 changed what `fn memory-backup` reports, not which flags it
accepts (no new flags): `--create` may now report
`skipped-already-covered` when an existing snapshot already holds the
target file's exact bytes instead of pretending a new copy exists, and a
snapshot that cannot be written says so before it starts copying - a
capacity refusal carries the resolved backup dir, the reason
(`retention-over-bytes`, `insufficient-free-space`, or
`statfs-unavailable`), and the bytes at stake, together with the shared
`memory-backup-refused-disk-space` token, on both the CLI output and the
`fn memory-backup --create` automation arms. `--list` keeps every existing
listing line and appends a three-part memory health readout: (1) each
long-term memory file's working size against the 32 KiB budget and its
distance to the 48 KiB write ceiling (files past the ceiling are marked
UNWRITABLE for appends), (2) one line per retention set - managed snapshots
AND unmanaged memory copies - with entry count and bytes, and (3) the
volume's free bytes against the retained total. The block prints on the
empty path too (`No memory backups found.` still prints first), because an
empty managed set with an unmanaged copy on disk is exactly the case the
readout exists to catch; when the measurement itself fails the block
degrades to `Memory health: unavailable (...)` and the listing is
unaffected.

The same class of fix (FN-7740) also covers `fn settings import`, `fn agent export`, `fn git *` (`status`/`fetch`/`pull`/`push`), and `fn project *` (`list`/`add`/`remove`/`show`/`set-default`/`detect`):

- `fn git *` and `fn agent export` never write the board, so they are
  **teardown-only** — the resolved project path is now obtained via the
  path-only helper (no cached, never-closed `TaskStore` left behind), and
  `fn agent export` additionally closes the `AgentStore` it opens on every
  exit path (success and the no-agents-to-export guard).
- `fn project list`/`show` compute per-project task counts against an
  uncached `TaskStore` per registered project; that store is now closed
  after every call (so `fn project list` no longer leaks one store per
  registered project), and the count read retries a momentary
  `database is locked` instead of silently reporting zero tasks.
- `fn settings import`'s `importSettings` write retries through a momentary
  `database is locked` — subject to the same `FUSION_CLI_LOCK_RETRY_MS`
  deadline override as `fn task`/`fn branch-group`/`fn pr` — and the resolved
  store is closed BEFORE every `process.exit()` call (a pending `finally` does
  not run after `process.exit()`).

### Execution and status

```bash
fn task move FN-001 in-progress
fn task update FN-001 2 done
fn task log FN-001 "Updated API contract"
fn task retry FN-001
fn task pause FN-001
fn task unpause FN-001
```

`fn task log` proves its own write before announcing it (RUFU-817). After the append, the command
re-checks the task it got back: if the persisted history cannot confirm the entry that was just written,
no success line is printed — the command prints `Error: Task <id> task log entry did not land: …`
and exits non-zero, and the operator should re-run it. The command never retries on its own, because a
refused append is not provably absent from the card and an automatic retry could duplicate the note.
A successful write also prints the resulting `History: <n> entries` count, so "it worked" is checkable
at a glance; note that the count plateaus at the 1 000-entry retention cap, so a steady count there is
not automatically a lost write.

**A committed write owns the exit code; a post-write History read is a second fact, never a verdict
(RUFU-1005).** Every command that reads the card's History *after* it wrote something (`fn task move`,
`fn task log`, `fn task retry`, `fn task comment`/`fn task steer`, `fn task deps`, the GitLab import lane)
prints two separate facts when the board write saved but the History read then failed: the saved fact
with its destination (for `fn task move`, the `✓ Moved <id> → <column>` line, including the column the
card now sits in) and one degradation line naming the read's failure class
(`class=relation-absent` / `class=permission-refused` / `class=connection-unavailable` / `class=unknown`,
plus `table=task_log_entries` and the SQLSTATE when Postgres supplied one — never error prose, never any
part of a connection string). The command then exits `0`, and the degradation line says the write is
saved and must not be repeated: re-running a saved write is a second write, not a harmless retry.
A non-zero exit from these commands therefore means the board did **not** change — a refused move,
a failed write, or an unclassified error — and repeating it is safe and expected. A read that *succeeds*
and disproves an append still fails the command loudly (the RUFU-817 proof above keeps its full meaning);
only a read that *failed* degrades, because a failed read proves nothing either way. The reads that ARE
the command's purpose (`fn task show`, `fn task list`) keep failing loudly when the History read throws —
there is no mutation behind them whose result must be protected.

`fn task retry` accepts the card in its current lane and never restarts a stage it should not. Besides a
card-level failure and a stranded required pre-merge gate, it reaches **a planning run that exhausted in
the card's own planning lane**: a card parked `queued`, `needs-replan`, `failed`, or `stuck-killed` whose
row carries the spec run's terminal evidence (the `Specification failed after …` incident sentence, a
legacy `PLANNING_FAILED_EXHAUSTED:` park, or the `escalated-reseed` disposition) re-arms to `needs-replan`
in place. That disposition names the lane that authored it: the executor's own exhausted-retry reseed writes
`escalated-execution-reseed` instead, and such a card — even once the scheduler queues it for a slot — is
refused here, because its implementation already ran and re-planning it would trade finished work. The card keeps its lane, its specification, its steps and its worktree — and it keeps whichever
of those the timeout actually left behind, so a card whose `PROMPT.md` is still the bootstrap seed, or is
missing entirely, is retried exactly like one with a full plan: the command never reads the spec to decide,
and never writes or deletes it. A `queued` card with no such evidence (a capacity or overlap throttle) is
still refused, naming the real status, and `status: "planning"` is refused because that is the live planner
claim. The same decision answers the dashboard's **Retry**, the extension's `fn_task_retry`, and the chat
tool's `fn_task_retry`.

**Retry can also refuse, and that refusal names the waiver instead of itself.** When a card's remaining
blocker is a gate no reporter can ever answer — a required gate whose carrier is `skipped` with no verdict, or
a required post-merge gate that never ran, on a card whose work is already approved (and, for the post-merge
shape, already landed) — replaying it would discard the approving review row while leaving the same blocker
standing. `fn task retry` then exits non-zero with a sentence naming the gate and saying the remedy is the
operator waiver, and it writes nothing: no column move, no status clear, no loss of the worktree or branch a
later waiver merges from. The dashboard's **Retry**, the extension's `fn_task_retry` and the chat tool's
`fn_task_retry` refuse identically because all four ask one classifier, and the refusal appears as exactly one
History line on the card (`Retry refused (<surface>): …`), deduplicated per card and gate. Retry stays Retry
where a replay is the real remedy: a plain failed card, a merge-active card, a card whose gate has since
reported an approval, or an engine park whose own remedy sentence names Retry.

**A card parked for operator closure is refused by `retry` and by `unpause`, and both name the door that
actually clears it.** A card an agent declared already-delivered or withdrawn (`operator-closure`, code
`OPERATOR_CLOSE_REQUIRED`) is terminal until a human acts, so `fn task retry` and `fn task unpause` print a
refusal naming the code and stay exactly where they are: no pause lift, no re-admission, no column change,
no lost worktree. The clearing levers are the dashboard's **Retry on the Blocked panel** — which clears the
park and publishes the card's resume continuation in one action — or a human lane move. The store enforces
this beneath every surface, so the extension's `fn_task_unpause`, the chat tool, the approval auto-unpause
and the bulk agent unpauses are refused the same way rather than each carrying its own copy of the rule.
Nothing in the CLI is required to park a card: an agent declares it with the `fn_task_park_for_operator`
tool, or from `fn_task_done` with `operatorClose: true`. See `docs/run-audit.md` → Operator closure park.

`fn task move` is a transport for a board action, not a separate authority — it calls the same move seam as
the dashboard. Two consequences are visible from the terminal:

- **Moving a card into a terminal column (`done`) can be refused.** When the card's required workflow gates
  carry no approving evidence — no row at all, `pending`, a `failed`/`REVISE` row, or a `skipped` row with no
  audited waiver — the command exits non-zero with a sentence naming every silent gate
  (`code-review (pre-merge) has no result recorded`) and the remediation. The fix is to run the missing gate,
  not to re-issue the move: there is no `--force` that skips a required gate, because that flag does not exist
  on `fn task move`. The waiver is the existing audited one — the operator-only `fn_task_bypass_review` tool
  (or the task-detail Actions menu, which posts `/api/tasks/<id>/bypass-review`), always with a reason.
- **The CLI names who is moving.** A shell carrying Pi session markers is attributed `agent-cli` and the
  refusal audit records its session id; a plain terminal is `operator-cli`. Attribution never turns a refusal
  on or off — it only makes a human-attributed move distinguishable from an agent-driven one after the fact.

#### Waiving a gate that never reported

The waiver is operator-only, takes a mandatory reason, and is reached from the card itself: the **task-detail Actions menu** (which posts `POST /api/tasks/<id>/bypass-review`) or the privileged
`fn_task_bypass_review` tool. There is no `fn task` subcommand for it, and none is wanted - the waiver is the
one escape hatch that is deliberately not on the shell surface an agent can reach.

It discharges one gate, chosen by the card's own state, across four shapes: a failed pre-merge gate, a
required pre-merge gate with no result at all, a required post-merge gate that never ran, and a post-merge
gate whose carrier is `skipped` without a verdict. The action names which gate it is about to waive; the
accepted write rewrites that gate's single current row (`skipped` plus the operator actor, timestamp and
reason, and what it replaced) and never appends a second row, so a gate cannot accumulate waiver-shaped
approvals. Like every other audited waiver it records no reviewer verdict, and it stays visible afterwards as
the **Waived by <actor>** row on the card's Workflow Results tab. See
[Workflow Steps](./workflow-steps.md) — *A waiver is offered for exactly the gates it can discharge*.

### Node routing controls

```bash
fn task set-node FN-001 edge-runner
fn task clear-node FN-001
```

Notes:
- `set-node` resolves either node name or node ID.
- `set-node` and `clear-node` are blocked while the task is in progress.
- Use `fn node list` / `fn node show <name>` to discover node IDs and status.

### Collaboration and guidance

```bash
fn task comment FN-001 "Needs stricter validation"
fn task comment FN-001 "Reviewed with QA" --author "alex"
fn task comment FN-001 --body-file notes/repro.md
fn task comment FN-001 "Step 3 is wrong, please re-plan it" --replan
fn task comments FN-001
fn task steer FN-001 "Reuse existing auth middleware"
fn task steer FN-001 "Reuse existing auth middleware" --author agent-bfca6568
fn task steer FN-001 "The acceptance criteria changed" --replan
```

Both `comment` and `steer` report what happened to the body, not just that a row was written: the output names
the agent the note was delivered to, or says plainly that no agent was available to receive it (the comment is
still saved, and the miss is recorded on the card and in run-audit). The CLI process has no heartbeat monitor, so
it never wakes anyone — the delivered inbox record is read on the recipient's next heartbeat tick. An agent that
needs the text can read it back with `fn_task_show` `commentIds`.

**Author identity and planner inclusion (RUFU-1105).** The default author of `fn task comment` and `fn task steer`
is the canonical operator identity — such comments enter the planner's mandatory `## User Comments` section, the
one the spec prompt must address ("Address every comment"). An explicit `--author <name>` records third-party
attribution (a teammate, a QA pass): the row is stored with that author, labeled `attribution` by
`fn task comments`, and does NOT enter the mandatory section. Inbox delivery and planner inclusion are two
different facts and each command states both in its own sentence; the inclusion line is derived from the shared
strict predicate on the stored author, never from the delivery result. From an agent-class shell the write is
refused without an agent `--author` (`COMMENT_AUTHOR_UNPROVEN`, RUFU-920) — agents post with `--author agent-<id>`.

**Spec-change intent (`--replan`, RUFU-816).** `--replan` is the operator's explicit declaration that the
text asks for the SPEC to change — it is never inferred from the words. Under it, the body routes to the
planning side of the card's workflow even when an executor owns the card, and when the delivery lands the card
is durably re-queued for replanning (`status: needs-replan` in place, no column move); the output then states
the re-queue or the fixed refusal token that withheld it. Absent the flag, `comment` and `steer` are byte for
byte the pre-RUFU-816 behavior.

**Author identity (RUFU-920).** A note written from an agent session is never stored under the operator's
identity. The CLI classifies its shell from environment markers (`PI_SESSION_ID`, `PI_SESSION_FILE`,
`FUSION_AGENT_SESSION`; the engine stamps the last one on every agent-injected runtime): in an agent-class
shell, `comment` and `steer` accept `--author` only when it names an agent (`agent`, `agent-<id>`, or
`system`) — otherwise the write is refused with `COMMENT_AUTHOR_UNPROVEN` on stderr, a deduped History line on
the card, exit 1, and no comment row. An operator terminal (no marker) authors as the canonical operator
identity by default (RUFU-1105 — the former `$USER`/`LOGNAME` fallback is gone, because a shell username can
never satisfy the planner's operator predicate); an explicit `--author` is still honored verbatim as
attribution. The same refusal fires when an agent passes an operator-shaped `--author` (`"user"`, a human
login): a recognized agent id is the only author an agent shell may claim. The origin stored on the row
follows the same shell predicate, but FAILS CLOSED since the RUFU-1269 code-review remediation:
`agent-shell` in an agent-class shell, `operator-terminal` only with a positive interactive-terminal
proof (a real TTY on both standard streams, no agent marker), and `unknown` for anything else —
including a shell that stripped the session-marker env vars without a terminal, because stripped
markers alone prove nothing about who holds the keyboard. A residual limit is stated in the code: a
shell that strips the markers AND allocates a pseudo-terminal reads as `operator-terminal`; the origin
stays visible on the record, the audit row, and the card, and the board (`board-http`) remains the
authenticated surface. The legacy `--via` flag is accepted but inert: the origin is a transport fact,
never a request value.

**Outside-workflow closure needs a proven operator note (RUFU-1269).** `fn task close-outside` and the
store's `closeTaskOutsideWorkflow` accept an operator's comment, approval request, or operator chat message
as authorization. Since RUFU-1269 a comment authorizes only when its stored `origin` is `operator-terminal`
or `board-http`: a comment minted by an agent shell/session, or a legacy row with no origin at all, refuses
with `authorization-origin-unauthenticated` and the card stays parked. The accepted provenance is printed
on success and recorded on the closure record, the run-audit row, and the card's History line. The CLI's
own transport refusal fails closed the same way: a live `close-outside` runs only from a positive
interactive terminal — an agent-class shell is refused with `principal-not-authorized`, and a shell whose
principal cannot be proven (no agent marker and no terminal) is refused with a sentence naming the
door a human can actually open (an operator terminal or the board). `--dry-run` writes nothing and stays
open to every transport.

### Completion, maintenance, and history

```bash
fn task attach FN-001 ./trace.log
fn task merge FN-001
fn task reconcile FN-001
fn task reconcile FN-001 --reopen
fn task close-outside FN-001 --reason "shipped by hand" --comment <operatorCommentId>
fn task workspace-restore FN-001
fn task duplicate FN-001
fn task refine FN-001 --feedback "Add rollback handling"
fn task archive FN-001
fn task archive FN-001 --force
fn task unarchive FN-001
fn task delete FN-001 --force
fn task delete FN-001 --clear-lineage-references
fn task delete FN-001 --clear-dependency-references
```

Delete flags:

- `fn task delete <id>` soft-deletes a card (recoverable). When the card is still referenced as a lineage parent or as a dependency prerequisite by other live cards, the store refuses and the CLI names the holders. With no flag beyond `--force`, the CLI asks one yes/N per refused class before clearing it, naming the holders and the consequence; a declined prompt exits 1 and clears nothing.
- `--force` skips the yes/N prompt and authorizes both reference-clearing classes — but it clears only the class the store actually refused, so a card held by dependents alone never has its lineage pointers touched.
- `--clear-lineage-references` / `--clear-dependency-references` authorize exactly that one class for scripts, without `--force`. Unlinking a lineage parent sets the children's parent pointer to NULL — the children stay live in their own lanes with unchanged lane, status, content, and dependencies — but it also clears each child's stored plan-approval evidence (`approvedPlanFingerprint` / `awaitingApprovalReason`) and runs its spec-drift reconciliation. Removing dependency references replans the dependent: its status becomes `needs-replan`, stale `blockedBy` state is cleared, plan-review evidence is superseded, and unclaimed continuations are cancelled.
- `--allow-resurrection` is a separate authority (tombstone-ID reuse) and never clears references; combine it with the reference flags only when both are intended.

Notes:

- `fn task close-outside <id> --reason <text> (--comment <operatorCommentId> | --approval <approvalRequestId> | --chat-carry) [--dry-run] [--delivery-probe <spec> ...]` closes a card whose work was delivered outside the Fusion workflow into the `complete` column its OWN workflow declares, on a durable human authorization — the operator's comment id on the card, an approval request they already approved for it, or the operator's own chat message naming the card. A free-text reason is never authorization, and the store re-runs the whole closure ladder: every surface (CLI verb, both `fn_task_close_external` tool registrations) prints the same deterministic refusal sentence and a refusal writes nothing but the bounded audit row. Since RUFU-1279 the ladder also requires a three-tier DELIVERY PROOF, because branch-tip containment is true by construction for a branch that was cut from the trunk and never received a commit: (1) `own-commit-contained` — the card's recorded branch carries its own commit above the RECORDED creation base, is contained in the resolved trunk, its reflog answers with a `commit` selector, and its tip is not another card's branch tip; (2) `attributed-trunk-commit` — a commit in the bounded trunk window is structurally attributed to the card id (a configured attribution trailer on its own body line, or a task-id subject prefix with an ID boundary) and is not simultaneously the tip of another card's branch — one commit cannot discharge two cards; (3) `content-probe` — name the deliverable with `--delivery-probe <spec>` (repeatable; specs `path:<p>`, `literal:<text>`, `doc:<key>`): the path must exist in the trunk tree, the literal must be found by `git grep -l -F`, or the card document key must return content. A probe nobody named proves nothing. When only containment or "0 commits ahead" was true, the attempt refuses with `delivery-proof-branch-tautology` and the card stays parked. `--dry-run` answers the ladder's verdict — the refusal sentence, or the lane it would land in with the leg proof and the delivery tier — and writes nothing; the live close prints the proved tier in the same wording the card's History line carries (`delivery proof: <tier> <evidence>`). The agent-transport refusal protects the WRITE only: a dry run from an agent shell still answers the ladder's verdict.
- `fn task reconcile <id>` closes an in-review card only when its base branch carries ownership-anchored landed content. The recorded branch may already be cleaned up or may remain present, but a present branch is accepted only when it has no unlanded task-owned commits. It refuses paused, leased, live, raced, foreign-owned, or unproven cards and never bypasses review approval; use `fn task merge` for normal live merge work.
- In a workspace project, `fn task reconcile <id>` can also close a card that owed no commit — one whose plan declares **No commits expected**. That needs proof, not the declaration: every repository the card is answerable for must either discharge on its own integration branch or be shown by a ref read to hold no artifact of the card, the required review gates must carry approving results, and nothing may remain uncommitted where the card's work could sit. Any unproven obligation is refused and the refusal says which condition failed (no approving gate result, work the card never declared, or a row that still records modified files) — the exact reason is written to the card's History. It is a delivery door, not a review bypass: a card that did owe tracked changes still has to land them.
- A refusal that names a required gate now says **which gate and what that gate actually answered** (RUFU-1097). `workflow-approval-blocked` used to be the one refusal an operator could not act on from the terminal: it named a gate but not the row the door had selected, so `plan-review` carrying `passed` + `CLOSE_NO_OP` read exactly like `plan-review` that nobody had reviewed — two opposite remedies (close the card vs. get it reviewed) behind one word. The refusal now prints the gate id, its state, and the selected row's `status` and `verdict`, and when the answer was `passed` while the state is `not-approved` it says that out loud instead of leaving the contradiction to be inferred. It also states what `reconcile` will not do — fabricate a verdict, re-run a gate — and names both remedies, an approved correction or the operator-recorded audited bypass with its reason (`fn_task_bypass_review`, or the task-detail Actions menu / `POST /tasks/<id>/bypass-review`), so the operator is not sent back to the same command. (An earlier revision named a `bypass-review` subcommand under the `fn task` command group that the binary never registered — a dead-door remedy, since retired in favor of the reachable operator pair.) The same gate and carrier reach the card's History line and the `task:reconcile-absent-branch-unproven` row. A refusal that names no gate (a required gate with no result row at all, a stale-content mismatch, unprovable review input) is unchanged, byte for byte.
- `fn task reconcile <id> [--reopen]` first asks the landed-truth question for a card sitting in a terminal lane: is the commit the card's own record names actually reachable from the project's default branch? A card whose delivery cannot be proved prints that refusal and exits 1 instead of being reported complete — `reconcile` would otherwise answer "already complete", which is the sentence a falsely-landed card wore before this door existed. Absent `--reopen`, reconcile otherwise only reconciles: a refusal is printed, nothing moves, and an unreadable repository is not a refusal at all.
- `fn task reconcile <id>` announces its target before any store read: a `Project:` routing line plus the resolved backend mode (`embedded` or `external`, password-redacted) on stderr, on every outcome. If the project context cannot be resolved, the failure names the primary cause (and, when the unregistered-cwd fallback also fails, both causes) and exits 1 — a database failure never ends as a silent no-op.
- `--reopen` is the operator's hand on that measurement and acts on exactly the one named card: it moves a card the repository positively refuses out of its terminal lane and back into its planning lane, records the reopen as an operator decision (run-audit `task:landing-unproven-reopened`, plus a History line naming the branch, sha, and default branch, because the reopen also clears the false delivery record), and leaves the task branch ref in place as the recovery source. A card whose work IS proven, a card that cannot be measured, and a card in any other lane are all left where they are; the flag never sweeps a lane and never re-runs the reconcile fence. Reopening does not auto-approve anything — the card re-enters the ordinary release → execute → review → merge route, which is how its work actually gets onto the default branch.
- **The card this exists for.** RUFU-294 was finalized `done` on a commit that reached the sibling task branch `fusion/rufu-293` and never reached `main`, and it still sits in the terminal lane, because the census that finds such cards is report-only and a backward move out of a terminal lane is legal only with human attribution. The remediation is one command, run by an operator, and it is deliberately not automated: `fn task reconcile RUFU-294 --reopen`. Nothing in the engine will run it for you, and no automatic path may.
- Interrupting `fn task merge` aborts its merge and clears its transient merge status: Ctrl-C (`SIGINT`) exits 130, `SIGTERM` exits 143, and a closed terminal (`SIGHUP`) exits 129. Unlike `fn serve`, `fn dashboard`, and the daemon, this one-shot foreground command deliberately does not survive terminal disconnects.
- `fn task archive <id>` moves a live-board card into the project's archive lane and records the column it came from, so a later restore returns to that lane instead of always assuming Done. It refuses a card sitting in a WIP lane or in the active merge pipeline, because that card's worktrees belong to a process still running; a human operator may pass `--force` to override that destructive guard. `--force` is scoped to this command's own process lifetime — it widens the baseline worktree disposer for the duration of this archive and nothing else, so every other CLI archive stays protective by default.
- `fn task unarchive <id>` restores the card to its saved pre-archive column, falling back to `done` for archives written before that was recorded.
- Both commands exist only for a project whose workflow declares an archive lane. On a board with no column carrying the `archived` role there is nothing to move the card into, and Archive is not offered.
- `fn task retry <id>` releases an engine-authored park, not just a failed status. Besides zeroing the retry counters (stuck-kill, recovery, requeue-loop, and siblings) it lifts the pause for the reasons the engine itself wrote: the review-lane stall deadlock, the two branch-conflict exhaustion reasons, and `STUCK_LOOP_EXHAUSTED` — a planning card the stuck watchdog killed 6/6 times while it was only throttled. That last one previously reset the kill budget and reported success while the card stayed paused, and a paused card is never admitted for planning, so the retry looked like a no-op. An explicit operator pause (`userPaused`) is never lifted by retry; use `fn task unpause`.
- `fn task workspace-restore <id>` restores the member checkouts of a workspace card whose recorded worktree directories were reclaimed (for example by the orphan-worktree sweep), which is the recovery the merge door's `workspace-member-worktree-missing:<member>` refusal used to have none. It prints one verdict line per member — `restored` with the path the branch was attached at, `skipped` for a member whose checkout is still live, or `refused (<fixed code>)` — and exits 1 when any member was refused, the final sentence naming the remedy for `member-branch-absent` (the branch is gone and nothing recreates it). It attaches the card's existing `fusion/<id>` branch: it never creates a fresh branch, never re-derives a base, and never moves the card. The automatic recovery pass (`reconcileWorkspaceMemberWorktreeRestorations`) calls the same fence, so the verb and the sweep cannot disagree.

### Branch conflict handling

When executor branch allocation fails because `fusion/<task-id>` is already checked out, Fusion marks the task failed/investigable and logs conflict details (existing worktree path, tip SHA, stranded commits). Operators should inspect and resolve conflicting local branches/worktrees with standard git tooling, then retry the task.

### GitHub integration

Create a pull request for a task with `fn pr create <task-id>`.

Maintenance: `fn pr automerge-cleanup` performs a dry run of legacy auto-merge stamps left by older `in-review` task behavior and prints affected task IDs/columns. Add `--apply` to clear those stamps after reviewing the list, and `--json` for machine-readable output.

Flags:
- `--title <title>`: Set the PR title.
- `--base <branch>`: Target base branch (default from repo/CLI settings).
- `--body <body>`: Set the PR body.
- `--draft`: Create the PR as a draft.
- `--no-ai`: Disable AI-generated PR title/body fallback.
- `--reviewer <login>`: Request a reviewer by GitHub login (repeatable for multiple reviewers).

Default behavior: PR title/body are AI-generated unless both `--title` and `--body` are provided. Use `--no-ai` to suppress AI generation.

`fn task import` creates Fusion tasks from GitHub issues. If project or global GitHub tracking defaults are enabled, imported issue tasks are marked as tracked and the tracking hook links the source issue itself instead of opening a duplicate Fusion tracking issue.

`fn task import-gitlab` creates Fusion tasks from GitLab project issues, group issues, or project merge requests using the configured GitLab instance/API URL and access token (`read_api` or `api` scope for import; `api` for later comments/close actions). It uses the GitLab HTTP API only (no `glab` dependency), supports GitLab.com and self-managed instances, stores `gitlab_import` provenance plus `gitlabTracking` task metadata for dashboard badges/details, and skips duplicates by source URL/provenance. Imported GitLab tasks can post lifecycle comments and close/reopen source or tracking targets when project settings enable those side effects; group issues require backing project identity, and Fusion never merges GitLab merge requests.

```bash
fn pr create FN-001
fn pr create FN-001 --draft --reviewer octocat --reviewer hubot --base main
fn pr create FN-001 --title "Fix login race" --body "Prevents duplicate session refresh." --base main
fn pr automerge-cleanup --json
fn pr automerge-cleanup --apply
fn task import owner/repo --labels bug --limit 10
fn task import owner/repo --interactive
fn task import-gitlab group/project --resource project-issues --labels bug --limit 10
fn task import-gitlab group/subgroup --resource group-issues --limit 20
fn task import-gitlab 12345 --resource merge-requests --limit 5
fn task import-gitlab platform/team/app --resource project-issues --project self-managed
fn pr mergeability --repo acme/widgets --prs 3619,3628 --merge-tree
```

#### Mergeability classification

`fn pr mergeability` answers "can these PRs merge right now?" for a human or a scheduled workflow step without opening a board store. GitHub is the only conflict authority: a PR is reported as conflicting only when its `mergeable` field says `CONFLICTING`, never because of a status string or a local heuristic.

```bash
fn pr mergeability                                        # every OPEN PR in the current repo
fn pr mergeability --repo acme/widgets --prs 3619,3628
fn pr mergeability --merge-tree --json
```

Flags:
- `--repo <owner/repo>`: Target repository (defaults to the current directory's GitHub remote).
- `--prs <n,n>`: Classify exactly these PR numbers instead of discovering the open set.
- `--merge-tree`: Corroborate each verdict with an offline `git merge-tree` probe. A conflict is a finding, not a failed run.
- `--json`: Emit the structured report instead of the text receipt.

Output discipline — what a reader may rely on:

- One `MERGEABILITY repo=<repo> classified=<n> conflicts=<n>` header, then one `CONFLICT #<n> …` line per conflicting PR. A failed run prints `GitHub error: …` and no header at all, so the presence of a `MERGEABILITY` line always means the classifier ran.
- Exit code 0 means "the classifier completed", not "everything merges". Exit 1 is reserved for a failed run.
- `mergeStateStatus` (`BLOCKED`, `BEHIND`, `UNKNOWN`, …) is printed as evidence only and never produces a `CONFLICT` line, so a PR blocked by reviews or behind the base branch is not reported as conflicting.
- With `--merge-tree`, the conflict line reports `merge-tree=CONFLICTING|CLEAN|UNAVAILABLE` and `conflicted_files=<count>`; without it the line says `merge-tree=not-probed` rather than implying a clean probe.
- When GitHub and the probe disagree, a separate `DISAGREE: #<n> …` line prints both answers and chooses neither.
- No line ever names a cause (`[our-main]` or `[upstream]`) — the classifier cannot prove which side carries the conflict.

---

## `fn project`

Manage registered projects in multi-project mode.

```bash
fn project list --json
fn project add my-app /path/to/app --isolation child-process
fn project show my-app
fn project info my-app
fn project set-default my-app
fn project clear-default
fn project detect
fn project rename-workspace /new/root/path --project my-app --dry-run
fn project remove my-app --force
```

Subcommands: `list|ls`, `add`, `remove|rm`, `show`, `info`, `set-default|default`, `clear-default|clear`, `set-node`, `rename-workspace`, `detect`.

`fn project rename-workspace <new-path>` is the governed root rename (RUFU-590). It prints the dry-run preview counts (cards to re-point, engine pointers and path mappings to rebase, worktree entries to repair), requires explicit confirmation unless `--yes`, and then performs the move through the core service: exactly one of completing every re-point together or refusing with a typed code and changing nothing. A cross-device destination refuses (`cross-device`) — move the tree with your own tooling and re-run with `--reconcile-existing-root`, which adopts an already-moved tree by re-pointing every pointer and repairing the git links without moving anything. A live engine for the project, board cards with running agent tasks, an occupied or inside-the-source destination, a missing or mismatched identity marker, and a registry collision are all refusals. See [docs/multi-project.md](./multi-project.md) → Governed workspace rename.

`fn project clear-default` (alias `clear`) removes the stored `defaultProjectId` from the global settings file. It names the project it removed (or the raw id when that project is no longer registered), is idempotent - clearing with no default set is a success that prints `No default project set` - and afterwards `--project @default` has no target until a new default is set. Plain `fn …` commands are unaffected either way: they always target the folder you are standing in.

`fn project list` and `fn project show/info` report `In-Flight Agents` from live task state: in-progress executors plus triage planners whose task is in `triage` with `status === "planning"` and is not paused. The readout intentionally ignores stale persisted `projectHealth.inFlightAgentCount` bookkeeping.

<!-- FNXC:EngineStartFailureSurfacing 2026-12-18-03:06 (RUFU-1268): the `fn project info` health block prints the durable engine-start failure line; documented here because this file already documents the block's other readouts. -->
When a project's engine failed to start, `fn project show/info` prints one `Engine start failure` line in the health block naming the failure age, the awaited stage, the timed-out flag, the consecutive-failure count, and the bounded message - read from the durable `central.project_engine_start_failure` record that the process which attempted the start wrote. When no record exists (a healthy, idle, or intentionally-stopped project) the line is absent and the output is unchanged.

`fn project add` registers an existing directory with Fusion. Registration first establishes the shared Git-readiness contract: non-Git and unborn repositories receive a baseline `HEAD`, managed Fusion-local paths are ignored, and committed repositories are preserved. For a single repository, its output also reports the reconciled local integration branch and action. If Git, ignore reconciliation, or baseline creation fails, the project is not registered or activated.

<!--
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
`--isolation` used to be validated into a local variable and then dropped before the registration call, so the
value was never stored and the very next line printed `Isolation: in-process` back at the operator — the flag
was worse than ignored, it reported the value it had thrown away. The mode is now passed through to
`ensureProjectForPath` and the printed line reports what was actually persisted.
-->

`fn project add --isolation <in-process|child-process>` (default `in-process`) persists the requested mode, and the `Isolation:` line in its output reports the stored value.

<!--
FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328):
The CLI gained `fn project set-node` so an operator (or script) can bind a project to a
mesh node without the database. It writes RegisteredProject.nodeId, the same field the
dashboard Projects settings surface writes. A remote target is refused without --force
because the consequence is whole-project: project-manager selects RemoteNodeRuntime for
the ENTIRE project on next start, and its getTaskStore()/getScheduler() throw by design.
-->

`fn project add` also checks the task prefix it is about to store against the ids that directory already stores (RUFU-582). The interactive `Task prefix [X]:` prompt defaults to the prefix its own cards actually use when the name-derived suggestion contradicts them, and says so on the `✓ Task prefix set to "…"` line. An answer that the project's own cards contradict is refused with a `Task prefix <X> contradicts the cards this project already stores …` error naming the real prefixes and their card counts, and nothing is persisted; an answer that is not a prefix at all (1-5 letters) is reported as such rather than repaired into one. When the stored cards are split across several prefixes none is guessed: the command prints `! Task prefix left unset …` and leaves the choice to the operator. The same rule guards project registration in the dashboard, which answers `400` with `task_prefix_conflicts_with_project_corpus`. Correcting an already-registered project stays possible through its settings — that path is deliberately not refused. See [Settings Reference](./settings-reference.md) (`taskPrefix`).


`child-process` needs a host that runs `HybridExecutor`; on a local-only single-node install the executor gate refuses it with `single-node-local-only` and the project runs `in-process`. Because the daemon re-derives that gate from its own environment at start, the CLI does not claim a verdict it cannot observe: when the two inputs it can read — the registered remote-node count and its own `FUSION_HYBRID_EXECUTOR` value — both say no child runtime will run, it prints a warning naming the requirement and those inputs, and points at where the verdict is actually stated (the engine's start log and its `project:isolation-mode-refused` audit row, emitted once per project start). Set `FUSION_HYBRID_EXECUTOR=1` on the daemon, or register a remote node, to make the mode achievable.

### `fn project set-node`

Set or clear a project's runtime node assignment (`RegisteredProject.nodeId`) — the same field the dashboard's Projects settings surface writes.

```bash
fn project set-node my-app edge-runner          # assign by node name or id
fn project set-node my-app node_abc123          # assign by node id
fn project set-node my-app --clear              # revert the assignment (back to unassigned)
fn project set-node my-app edge-runner --force  # accept the remote-target consequence
fn project set-node my-app edge-runner --json   # stable JSON object instead of prose
```

The node is resolved by id first, then by name. After the write, the command reads the project back and prints the stored assignment, so the operator confirms the write without a database query. `--json` emits `{ ok, cleared, projectId, projectName, nodeId, nodeName, nodeType }` (`nodeId`/`nodeName`/`nodeType` are `null` on `--clear`).

**Remote-target refusal.** Assigning a node whose `type` is `remote` is refused without `--force`, because the consequence is whole-project, not per-task: on next start `project-manager` selects `RemoteNodeRuntime` for the ENTIRE project, and its `getTaskStore()`/`getScheduler()` throw by design. Per-task dispatch routing goes through `resolveEffectiveNode` and is NOT what this command changes. Re-run with `--force` to accept both consequences.

This is distinct from `fn task set-node <id> <node>`, which sets a PER-TASK node override on one card; `fn project set-node` sets the project-level default assignment.

---

## `fn node`

Manage external execution nodes.

```bash
fn node list --json
fn node connect edge-runner --url https://node.example.com --api-key $NODE_API_KEY --max-concurrent 4
fn node disconnect edge-runner --force
fn node show edge-runner
fn node health edge-runner
```

Subcommands: `list|ls`, `connect`, `disconnect`, `show|info`, `health`.

---

## `fn mesh`

Mesh network status.

```bash
fn mesh status [--json]
```

Subcommands: `status`.

---

## `fn cloud`

Link a local Fusion engine to a cloud control plane. Set `FUSION_CLOUD_HTTP_URL` to the HTTPS control-plane base URL, or pass `--http <url>` to `pair-start` or `pair-complete`. Plain HTTP is accepted only for loopback development endpoints.

```bash
fn cloud pair-start --http https://cloud.example.com [--name <engine-name>]
fn cloud pair-complete [--http https://cloud.example.com] [--code <pairing-code>]
fn cloud heartbeat [--url <engine-origin>] [--port <port>] [--no-tunnel]
fn cloud status [--json]
fn cloud unlink
```

Subcommands: `pair-start`, `pair-complete`, `heartbeat`, `status`, `unlink`.

- `pair-start` requests a pairing code and stores its pending pairing data in `~/.fusion/cloud-link-pending.json`.
- `pair-complete` promotes a claimed pairing to `~/.fusion/cloud-link.json`. It refuses `--pending-secret` in both `--flag value` and `--flag=value` forms so a pairing password is never exposed in a process listing or shell history. It reads the password from the mode-`0600` pending file by default, or from `FUSION_CLOUD_PENDING_SECRET` when an override is necessary.
- `heartbeat --url <engine-origin>` and `heartbeat --no-tunnel` each send one reachability update. A bare `heartbeat` starts a Cloudflare Quick Tunnel and publishes presence every 20 seconds until you press Ctrl+C. `fn serve` and `fn dashboard` use the same tunnel-and-publish behavior for their process lifetime when the engine is linked.
- `status --json` prints `{ linked, engineId, name, httpBaseUrl, linkedAt }`; when unlinked it prints `{ "linked": false }`.
- `unlink` removes both the linked credential file and the pending pairing file.

The linked device credential and pending pairing files are written with mode `0600`, limiting access to the owning operating-system user. They are local credentials in the same threat class as `~/.fusion/auth.json`; they are not encrypted at rest because cloud pairing must work before Fusion's PostgreSQL-backed SecretsStore is available, and any same-user process that can read the file can also read a local wrapping key.

---

## `fn mission`

Mission hierarchy operations.

```bash
fn mission create "Platform hardening" "Security and reliability initiative" --base-branch develop --goal G-001 --goal G-002
fn mission list
fn mission show mission_123
fn mission goals mission_123
fn mission link-goal mission_123 G-001
fn mission unlink-goal mission_123 G-001
fn mission delete mission_123 --force
fn mission activate-slice slice_456
```

Subcommands: `create`, `list|ls`, `show|info`, `goals`, `link-goal`, `unlink-goal`, `delete`, `activate-slice`.

`fn mission create` supports `--base-branch <branch>` to set a mission-level default integration branch used by mission feature/slice triage when no explicit branch override is provided. It also supports repeatable `--goal <goal-id>` flags to link active goals during creation.

Mission ↔ goal linkage commands operate on the persisted `mission_goals` relation:

- `fn mission goals <mission-id>` lists the linked goals for a mission.
- `fn mission link-goal <mission-id> <goal-id>` idempotently adds a goal link; archived goals reject with `GOAL_ARCHIVED` and missing goals still fail with `404`/not found.
- `fn mission unlink-goal <mission-id> <goal-id>` idempotently removes a goal link, including archived goals.

---

## `fn goals`

Goal management operations, including Slice 2 citation-audit queries.

```bash
fn goals list [--status active|archived|all]
fn goals create "Improve reliability" "Reduce flaky tests and retries"
fn goals archive G-001
fn goals citations [--goal <id>] [--agent <id>] [--surface <agent_log|task_document>] [--since <iso>] [--until <iso>] [--limit <n>] [--json]
```

Subcommands: `list|ls`, `create`, `archive`, `citations`.

Notes:
- `fn goals list` defaults to `active` goals.
- Active goals have a hard cap of 5. Create operations fail cleanly once the cap is reached.
- `fn goals citations` lists recorded goal-ID citations across `agent_log` and `task_document` and supports machine-readable output with `--json`.

---

## `fn agent`

Agent runtime operations.

```bash
fn agent list
fn agent show AGENT-001
fn agent stop AGENT-001
fn agent start AGENT-001
fn agent mailbox AGENT-001
fn agent import <source> [--dry-run] [--skip-existing]
fn agent export ./output-dir --company-name "My Company" --company-slug my-company
```

Subcommands: `list`, `show`, `stop`, `start`, `mailbox`, `import`, `export`.

### `fn agent list`

List the project's agents with the stall facts that explain why a lane is not moving cards.

**Options:**
| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | List agents of a specific registered project. |
| `--json` | Emit a machine-parseable projection instead of one line per agent. |
| `--all` | Include ephemeral/runtime agents (excluded by default). |

**Behavior notes:**
- Usage: `fn agent list [--json] [--all]`.
- Each row carries: id, name, roles, state, the lane verdict line (`Lane: up`, or `Lane: down - <pause-reason label> (<code>)` from the one shared classifier), the stall code with its plain-language label, pending approvals, open assigned cards, and a truncated last error.
- A stall code is printed only for a lane that actually stalled (`paused` or `error`). A `paused` agent whose `pauseReason` was never recorded prints as `unknown — no pause reason recorded (inspect agent logs/runlog)`, never as a blank — a silent owner agent is the failure this verb exists to catch. The `Lane:` verdict line prints for every row, healthy ones included, so the roster and the single-agent read can never disagree about one identity.
- A finished footer names the project and counts how many agents are stopped: `N agent(s) in project "<name>"; M stopped.`
- Pending approval counts read the approval store once for the whole roster and report `0` when no store layer is reachable; the count never blocks the read.

**Examples:**
```bash
fn agent list
fn agent list --project my-project
fn agent list --json | jq '.agents[] | select(.stallCode != null)'
```

### `fn agent show`

Show one agent's stall state, the project that owns it, and the cards it is holding.

**Options:**
| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | Search a specific registered project. |
| `--json` | Emit the same projection as structured JSON. |

**Behavior notes:**
- Usage: `fn agent show <id> [--json]`.
- Prints identity (id, roles, state, reports-to), ownership (`Project: <name> (<id>)`), the bound card with its lane, then the stall block: the lane verdict line (`Lane: up` / `Lane: down - <label> (<code>)`), `Last Error`, `Pause Reason`, `Error Recovery`, `Pending approvals`, and `Assigned cards` (id + column + title, with operator/engine parked counts). The verdict comes from the same classifier every other agent read surface uses, so `fn agent show`, `fn agent list`, and the Pi tools cannot drift apart on one identity.
- The three honest stall cases read differently because they need different actions: `error-unrecoverable` is operator-actionable (credentials/OAuth/model access/billing), `error-retry-exhausted` means the automatic retry budget ran out, and a stop with no recorded reason prints as `unknown`. Words come from one shared vocabulary, so the dashboard board chips, the Pi tools, and the CLI cannot drift apart.
- A miss names the project actually searched — `Agent <id> not found in project "<name>" (<id>).` plus a note that the lookup covered one project — so a cross-project id does not read as a deleted agent. Exits `1`.
- Nothing here pauses, resumes, or restarts an agent; it is a read. Use `fn agent start <id>` to resume.
- Like the other `fn agent` verbs it closes both store connections and exits promptly on every path (success, not-found, invalid state).

**Examples:**
```bash
fn agent show AGENT-001
fn agent show AGENT-001 --project my-project
fn agent show AGENT-001 --json | jq '.assigned.totalOpen'
```

### `fn agent stop`

Pause a running/active agent by transitioning its state to `paused`.

**Options:**
| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | Target a specific registered project before resolving the agent. |

**Behavior notes:**
- Usage: `fn agent stop <id>`.
- If the agent does not exist, the command exits with `Agent <id> not found`.
- If the agent is already paused, this is a no-op and prints `Agent <id> is already paused`.
- Invalid state transitions are rejected with `Cannot stop agent <id> — current state '<state>' cannot transition to 'paused'`.
- On success, prints `✓ Agent <id> stopped`.
- The command always closes its store connections and exits promptly on every path (success, already-paused, not-found, invalid-transition) — it never hangs. The underlying state-store write is bounded by a fast-fail deadline (default 10s, override via `FUSION_AGENT_CMD_TIMEOUT_MS`); if it cannot complete in time, the command prints a clear error naming the agent and operation and exits non-zero instead of hanging. Safe to drive from an automated recovery watcher.

**Examples:**
```bash
fn agent stop AGENT-001
fn agent stop AGENT-001 --project my-project
FUSION_AGENT_CMD_TIMEOUT_MS=5000 fn agent stop AGENT-001  # tighter fast-fail deadline
```

### `fn agent start`

Resume a paused agent by transitioning its state to `active`.

**Options:**
| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | Target a specific registered project before resolving the agent. |

**Behavior notes:**
- Usage: `fn agent start <id>`.
- If the agent does not exist, the command exits with `Agent <id> not found`.
- If the agent is already `active` or `running`, this is a no-op and prints `Agent <id> is already running (<state>)`.
- Invalid state transitions are rejected with `Cannot start agent <id> — current state '<state>' cannot transition to 'active'`.
- On success, prints `✓ Agent <id> started`.
- Same deterministic-exit and fast-fail-timeout behavior as `fn agent stop` (see above) — the command always closes its store connections and exits promptly, and the state-store write is bounded by `FUSION_AGENT_CMD_TIMEOUT_MS` (default 10s).

**Examples:**
```bash
fn agent start AGENT-001
fn agent start AGENT-001 --project my-project
```

### `fn agent mailbox`

Inspect an agent-owned inbox (different from `fn message inbox`, which shows the CLI user's inbox).

**Options:**
| Option | Description |
|---|---|
| `--project <name>`, `-P <name>` | Target a specific registered project before reading mailbox data. |

**Behavior notes:**
- Usage: `fn agent mailbox <id>`.
- Header format: `🤖 Agent Mailbox: <id> (<unreadCount> unread)`.
- Displays up to 20 most recent inbox messages for the agent.
- Unread messages are prefixed with `●`; read messages are unprefixed.
- Message previews are truncated to 80 characters with a trailing ellipsis (`…`).
- If no messages are present, prints `No messages`.

**Examples:**
```bash
fn agent mailbox AGENT-001
fn agent mailbox AGENT-001 --project my-project
```

### `fn agent export`

Export Fusion agents to an Agent Companies package directory.

**Options:**
| Option | Description |
|---|---|
| `--company-name <name>` | Override the exported company display name. |
| `--company-slug <slug>` | Override the exported company slug used in package metadata/paths. |
| `--project <name>`, `-P <name>` | Target a specific registered project before collecting agents. |

**Behavior notes:**
- Usage: `fn agent export <dir> [--company-name <name>] [--company-slug <slug>]`.
- If no agents exist in the selected project, the command exits with `No agents found to export`.
- Exported `AGENTS.md` manifests include inline `memory` for each agent so memory round-trips across package export/import.
- Successful runs print a summary including output directory, agents exported, skills exported, files written, and per-agent errors (if any).
- Output directory paths are resolved to absolute paths before export.

**Examples:**
```bash
fn agent export ./output-dir
fn agent export ./output-dir --company-name "My Company" --company-slug my-company
fn agent export ./output-dir --project my-project
```

### `fn agent import`

Import agents from [companies.sh](https://companies.sh) packages. Supports single manifest files, team packages, and archives.

**Source formats:**
- Single `AGENTS.md` manifest file
- Companies.sh package directory with `COMPANY.md`, `TEAM.md`, and `AGENTS.md`
- Archive files (`.tar.gz`, `.tgz`, `.zip`)

**Options:**
| Option | Description |
|---|---|
| `--dry-run` | Preview import without creating agents or skill files |
| `--skip-existing` | Skip agents with names that already exist in Fusion |

**Team hierarchy:**
When importing a companies.sh package with team structure, the importer preserves manager/report relationships for both fresh and partial imports. Manifest-style manager references such as `ceo`, `../ceo/AGENTS.md`, and already-valid Fusion agent IDs are resolved to actual Fusion `reportsTo` agent IDs before agents are created, and `--skip-existing` reuses matching existing managers when available instead of flattening the org tree.

**Memory import/export parity:**
Manifest-provided inline `memory` is preserved during `fn agent import` (including `--dry-run` previews) and restored onto created agents, matching export behavior so operator-authored memory is not dropped.

**Skill imports:**
When importing from a package directory or archive, the importer also imports any package skill manifests (`skills/*/SKILL.md`). Skills are written to `{project}/skills/imported/{company-slug}/{skill-slug}/SKILL.md`. Existing skill files at the target path are skipped (not overwritten). Single `AGENTS.md` file imports do not include package skills.

The import summary reports:
- Skills imported (new skills written)
- Skills skipped (already exist at target path)
- Skill errors (invalid manifests or write failures)

**Examples:**
```bash
# Import a single agent manifest
fn agent import ./ceo/AGENTS.md

# Import a full companies.sh package (includes agents and skills)
fn agent import ./my-company/

# Import from archive
fn agent import ./package.tar.gz

# Preview without creating
fn agent import ./package/ --dry-run

# Skip existing agents
fn agent import ./package/ --skip-existing
```

---

## `fn message`

User mailbox operations for sending and managing direct messages with agents.

```bash
fn message inbox
fn message inbox --user dashboard
fn message outbox
fn message send AGENT-001 "Please prioritize FN-222"
fn message read MSG-123
fn message delete MSG-123
```

| Subcommand | Description |
|---|---|
| `fn message inbox [--user <cli\|dashboard>]` | List the selected user mailbox (newest first, up to 20); defaults to the CLI mailbox. |
| `fn message outbox` | List messages you sent (newest first, up to 20). |
| `fn message send <agent-id> <content>` | Send a user→agent message and print the created message ID. |
| `fn message read <id>` | Show one full message by ID and auto-mark it as read if unread. |
| `fn message delete <id>` | Permanently delete one message by ID. |

### Mailbox behavior

- `inbox` defaults to the separate CLI user mailbox (`cli`). Use `fn message inbox --user dashboard` to automate reads of the dashboard operator mailbox (`dashboard`) shown by the UI; the two identities are intentionally not unified.
- `inbox` header shows unread totals as `Inbox (<count> unread)` or `Dashboard Inbox (<count> unread)`.
- Unread inbox rows are prefixed with `●`; read rows have no dot.
- Inbox sender labels use `Agent <id>` for agent senders and raw user IDs for user senders.
- Outbox recipient labels use `Agent <id>` for agent recipients.
- Inbox/outbox previews are truncated to 80 characters with a trailing ellipsis (`…`).
- `send` success output includes `✓ Message sent: <message-id>` plus the destination agent.
- `read` prints full metadata (`Message`, `Type`, `From`, `To`, `Time`) and the complete message body.
- `read` exits with code `1` when the message ID is not found.
- `delete` removes the message immediately and prints `✓ Message <id> deleted`.

### Options

| Option | Description |
|---|---|
| `--project <name>` | Route mailbox operations to a specific registered project (resolved via project context). Supported by all `fn message` subcommands. |
| `--user <cli\|dashboard>` | Select the mailbox for `fn message inbox`; defaults to `cli`. |

### Related command

`fn agent mailbox <agent-id>` is separate from `fn message`: it inspects an **agent-owned mailbox** (agent inbox view), while `fn message ...` manages the CLI or dashboard operator user mailbox.

---

## `fn chat`

Interactive CLI conversation loop with a specific agent.

```bash
fn chat <agent-id> [message…] [--once] [--non-interactive] [--poll-ms <n>] [--reply-timeout-ms <n>] [--conversation-id <id>]
```

### Behavior

- `fn chat <agent-id>` starts an interactive mailbox-conversation REPL.
- `fn chat <agent-id> <message…>` sends one message and waits for a reply (`--once` implied).
- Messages are sent as `user-to-agent` records from CLI user `cli` with `metadata.wakeRecipient=true`, `metadata.kind="cli-chat"`, and a durable `metadata.conversationId`.
- A running engine reconciles this durable mailbox record and promptly requests an on-demand wake, even though the short-lived CLI writer cannot invoke the engine process's local MessageStore hook. The forced wake may override `on-heartbeat` mode only because it is user-originated.
- This is MessageStore mail plus polling, not token-streaming SSE. Replies are printed only when they carry the active conversation ID or reply to a known thread message. If no engine is running, or a recipient is paused, in error, or otherwise ineligible, the CLI can time out while the message remains unread; correlate its ID with `[wake-trigger-diagnostics]` in engine logs when diagnosing delivery.
- Agents replying through `fn_send_message` should pass `reply_to_message_id`; replies default to the original sender only when that parent message was addressed to the replying agent.
- One-shot chat has a reply deadline independent of the polling interval. Interactive chat tracks each outbound message independently: it prints a timeout for an unanswered request, clears that request, and continues the REPL for later messages.
- CLI-agent-backed chat sessions (claude/pi PTY chat in the dashboard terminal) participate in per-turn memory recall when the cli-agent executor is enabled: each turn receives a bounded, deduped recall cue through the CLI's native channel (never as typed terminal text), silently skipped when nothing is recalled.

### Options

| Option | Description |
|---|---|
| `--once` | Send one message and exit after first reply (or timeout). |
| `--non-interactive` | Read full stdin to EOF as message body (useful for pipes/scripts). |
| `--poll-ms <n>` | Poll interval in milliseconds (default `1000`, or `FUSION_CHAT_POLL_MS`). Poll sleeps are capped at the nearest reply deadline. |
| `--reply-timeout-ms <n>` | Per-reply deadline in milliseconds (default `60000`, or `FUSION_CHAT_REPLY_TIMEOUT_MS`), independent of `--poll-ms`. |
| `--conversation-id <id>` | Override the default named mailbox conversation ID. |

### Examples

```bash
# Interactive session
fn chat agent-abc123

# One-shot message (positional message implies --once)
fn chat agent-abc123 "status update?"

# Scripted one-shot from stdin
printf "deploy report" | fn chat agent-abc123 --once --non-interactive
```

> Agent replies require a running engine for the same project (for example `fn dashboard` or `fn serve`).
>
> See [Agents: Interactive CLI Chat](./agents.md#interactive-cli-chat) for agent-oriented details.

---

## `fn settings`

Show and manage settings.

```bash
fn settings
fn settings set maxConcurrent 4
fn settings set defaultNodeId node_abc123
fn settings set defaultWorkflowId builtin:stepwise-coding --project my-project
fn settings set defaultWorkflowId none --project my-project
fn settings set unavailableNodePolicy fallback-local
fn settings set worktrunk.enabled true
fn settings export [--scope global|project|both] [--output <file>]
fn settings import <file> [--scope global|project|both] [--merge] [--yes]
```

| Option | Description |
|---|---|
| `--scope` | Scope selector for `settings export` and `settings import`: `global`, `project`, or `both` (default: `both`). |
| `--output` | Custom output file path for `settings export`. |
| `--merge` | Merge imported values with existing settings (used by `settings import`). |
| `--yes` | Skip confirmation prompt during `settings import`. |

`defaultWorkflowId` is the workflow new cards inherit (project-only, so `--project` or a project directory is required). `none`, `null`, and an empty string clear it. Any other value is validated before it is written — an unknown id, a deprecated or project-disabled built-in, a built-in whose plugin is not installed, or a fragment is refused with the store's own sentence and a non-zero exit rather than persisted. See [Settings Reference → Project default workflow](./settings-reference.md#project-default-workflow-project-scope).

---

## `fn mcp`

Manage Fusion MCP server definitions for stdio, SSE, and streamable HTTP transports. See [MCP](./mcp.md) for the full configuration and usage guide, including dashboard flows and secret-reference behavior.

```bash
fn mcp list [--project <name>] [--json]
fn mcp add <name> --scope global|project --transport stdio --command <cmd> [--arg <arg> ...]
fn mcp add <name> --scope global|project --transport sse|http --url <url>
fn mcp edit <name> [--scope global|project] [--transport stdio|sse|http] [--command <cmd>|--url <url>]
fn mcp remove <name> [--scope global|project]
fn mcp enable <name> [--scope global|project]
fn mcp disable <name> [--scope global|project]
fn mcp import <claude-desktop.json> [--scope global|project] [--yes]
fn mcp export [--scope global|project|effective] [--output <file>] [--json]
fn mcp validate [--scope global|project|effective] [--json]
```

Scope semantics:
- `--scope global` writes shared MCP declarations in global settings.
- `--scope project` writes the selected project's declarations. Project servers override same-named global servers; a project server with `enabled:false` disables the inherited global server without deleting it.
- `list`, `export`, and `validate` can show the `effective` resolution, which is global plus project overrides after disabled entries are removed.

Secret handling:
- Fusion never persists raw MCP env/header/token-like values in settings. Sensitive fields are stored only as Fusion secret references (`{ secretRef, scope }`).
- Use `--env KEY=SECRET_REF` or `--header NAME=SECRET_REF` to attach existing secrets. Add `--secret-scope global|project` when the referenced secret lives outside the command's default scope.
- Use `--create-secret-env KEY=VALUE` or `--create-secret-header NAME=VALUE` when you want the CLI to create a Fusion secret and persist only the resulting reference.
- `--env-raw` and `--header-raw` are rejected by design; they exist only to produce an explicit no-plaintext error for scripts that try to pass inline sensitive values.
- `fn mcp import` accepts Claude Desktop-style `{ "mcpServers": { ... } }` JSON, creates Fusion secrets for imported plaintext env/header values, and writes only secret references.
- `list`, `export`, and `validate` print descriptors/summaries, never decrypted secret values.

| Option | Description |
|---|---|
| `--scope` | `global` or `project` for writes; `global`, `project`, or `effective` for read/export/validate commands. |
| `--transport` | Server transport for add/edit: `stdio`, `sse`, `http`, or `streamable-http`. |
| `--command` | Command path/name for `stdio` servers. |
| `--arg <arg>` / `--args <args>` | Arguments for `stdio` servers. Repeat `--arg`; `--args` accepts a space-separated string. |
| `--url` | URL for `sse`, `http`, or `streamable-http` servers. |
| `--env KEY=SECRET_REF` | Attach an env var to an existing secret reference. |
| `--header NAME=SECRET_REF` | Attach an HTTP/SSE header to an existing secret reference. |
| `--secret-scope` | Scope used when resolving `--env`, `--header`, or `--secret-ref` (default: command scope). |
| `--secret-ref` | Existing secret reference for token-like single-secret flows. |
| `--create-secret-env KEY=VALUE` | Create a Fusion secret for an env var and store only the reference. |
| `--create-secret-header NAME=VALUE` | Create a Fusion secret for a header and store only the reference. |
| `--output <file>` | Write `fn mcp export` output to a file instead of stdout. |
| `--json` | Print machine-readable output for list/export/validate where supported. |
| `--yes` | Skip confirmation during import. |

---

## `fn git`

Project git operations.

```bash
fn git status
fn git fetch
fn git fetch upstream
fn git pull --yes
fn git push --yes
```

---

## `fn backup`

PostgreSQL backup lifecycle.

```bash
fn backup --create
fn backup --list
fn backup --restore .fusion/backups/fusion-pg-20260831-120000.dump
fn backup --restore .fusion/backups/fusion-central-pg-20260831-120000.dump
fn backup --cleanup
```

`--create` writes a same-stem `fusion-pg-<timestamp>.dump` containing the
`project` and `archive` schemas, a `fusion-central-pg-<timestamp>.dump`
containing the `central` schema, and a `fusion-migrations-pg-<timestamp>.dump`
containing `public.fusion_schema_migrations`. Dumps are written through private in-progress
artifacts and atomically published, so `--list` never offers an in-progress
artifact; it shows complete pairs and either kind of orphan without treating
legacy `.db` files as PostgreSQL backups. `--cleanup` also removes abandoned
in-progress artifacts from a crashed backup, but never a live backup claim.

Restoring a project/archive dump validates all available source archives, retains a
new current-state `fusion-pre-restore-pg-*` + `fusion-central-pre-restore-pg-*` +
`fusion-migrations-pre-restore-pg-*` stem, then restores project/archive, central,
and migration bookkeeping in that order. Migration bookkeeping restoration is refused
before mutation if a caller disables the pre-restore capture, because that capture is
the rollback source. If bookkeeping restore fails, Fusion rolls every committed group
back from the retained stem. Selecting a `fusion-central-pg-*` dump is the explicit
central-only operation and leaves bookkeeping untouched. Legacy two-member stems remain
restorable and report bookkeeping as unavailable; Fusion then rewinds
`public.fusion_schema_migrations` from the earliest missing CREATE-TABLE sentinel
and replays pending migrations so an older dump cannot skip later schema upgrades.

Native backup commands do not provide cross-process locking or cluster-wide
quiescence. Before list, create, cleanup, or especially restore, quiesce other
Fusion writers and prevent competing native backup commands. Preserve every
pre-restore dump after failure until recovery is reviewed.

---

## `fn db`

Database maintenance, including the read-only schema-drift report.

```bash
fn db vacuum
fn db migrate --dry-run
fn db migrate
fn db schema
fn db schema --json
fn db neutralize-run-ids --yes
```

`vacuum` runs `VACUUM`/`ANALYZE` against PostgreSQL (and `VACUUM` against a
retained legacy SQLite file). `migrate` carries legacy SQLite data into
PostgreSQL behind a pre-migration backup; `--dry-run` reports the plan without
writing anything.

### `fn db schema` — what version am I, and what version is my data

`fn db schema` answers the one question that has no other surface: the
installed build's schema ceiling versus the marker its database actually
carries. It is **read-only** — it boots no board, applies no migration, starts
no embedded cluster, and executes nothing it prints — so it keeps working in
exactly the situation where starting Fusion is what fails.

```bash
$ fn db schema
backend:        embedded (cluster discovered from postmaster.pid)
this build:     0098
 database:      0099
drift:          the database is newer than this build by 1 migration slot
                   markers this build has never seen: 0099
install method: homebrew

Repair — replace the installed program with a build whose schema ceiling is at
the database's marker. This command never runs it for you:
  brew upgrade fusion

Never a repair: editing, inserting, or deleting rows in
fusion_schema_migrations; hand-written patch SQL; any down-migration.

Restart Fusion after the repair so the running process is the upgraded artifact.
```

The direction matters, and only one of the two is a problem:

| State | Meaning | What happens |
| --- | --- | --- |
| aligned | Build ceiling equals the database marker | Nothing to do. |
| `database-behind` | The build is newer than the data | **Self-heals.** The next store boot applies the pending migrations. Forward-only, automatic. |
| `database-ahead` | The data carries a marker this build never saw | **Never self-heals.** No build can invent a migration it does not contain. Fusion keeps running warn-only, feature-reduced (unknown tables/columns are ignored rather than written to), and the repair is to upgrade the program. |

The repair command is chosen from the install method Fusion detects — npm
global, Homebrew, a source checkout, or a deployment that owns its own releases
(`FUSION_UPDATES_EXTERNALLY_MANAGED`) — because the right command is not the
same for each. A deployment-managed install gets no package command at all and
escalates to whoever owns that process instead.

Every state carries the same prohibitions, because the tempting shortcut is the
 destructive action: never edit, insert, or delete rows in
`fusion_schema_migrations`, and never hand-write patch SQL or a down-migration.
Migration history is forward-only, and a rewritten marker makes a later,
legitimate upgrade skip the schema it was waiting for.

**Exit codes** are a verdict, so an agent can relay them:

| Code | Meaning |
| --- | --- |
| `0` | Aligned, or the database is behind (self-heals on next boot) |
| `2` | The database is ahead of this build — an upgrade is required |
| `1` | Cannot read: no reachable database, no credentials, or a failed read |

`--json` emits the same report as a machine-readable object (including
`binaryVersion`, `databaseVersion`, `drift`, `installMethod`, `repairCommand`,
`repairSteps`, and `prohibitions`) and bypasses `--quiet`, so it can be piped.
Connection failures are reported with credentials redacted; a password never
reaches the output or a log.

See [Schema drift repair runbook](./solutions/database-issues/schema-drift-repair-runbook.md)
for the operator procedure per install method — that document, not this
command, is the channel that reaches a build too old to contain `fn db schema`.

### `fn db neutralize-run-ids` — reclaim over-cap `run_audit_events.run_id` text

`fn db neutralize-run-ids` is the operator door for the historical backfill of
the run-id length cap (RUFU-881): it shortens stored `run_audit_events.run_id`
values longer than the 1,024-character cap back to the cap, project-scoped, one
bounded pass per invocation (at most 5,000 rows unless `--max-rows` says
otherwise). The pass is finite and re-runnable — run it repeatedly until it
reports the population drained. It never runs on a schedule: no scheduler or
startup path invokes it, because write normalisation makes a new over-long row
impossible.

```bash
$ fn db neutralize-run-ids
fn db neutralize-run-ids: this rewrites run_audit_events.run_id values longer than 1024 chars,
project-scoped, one bounded pass per invocation (at most 5000 rows unless --max-rows says otherwise).
Re-run with --yes to confirm.
$ echo $?
2
$ fn db neutralize-run-ids --yes --json
{"neutralizedCount":17833,"windowMs":null,"hitRowBudget":false}
```

Flags:

- `--yes` — required confirmation. Without it the command refuses, writes
  nothing, and exits 2.
- `--json` — machine face: exactly one JSON object with `neutralizedCount`,
  `windowMs` (always `null` for this open-window pass), and `hitRowBudget`.
- `--max-rows=<positive integer>` — override the per-pass row budget.

Output is counts-only: no run_id value, row payload, or candidate id is ever
printed. The human face has three states — rewrote N values with the row budget
reached (another pass is owed, and the re-invocation is named), rewrote N
values with no further pass owed, and the population already drained.

| Code | Meaning |
| --- | --- |
| `0` | A pass ran (including a drained zero) |
| `1` | The pass could not run |
| `2` | Refused without `--yes`, or a bad `--max-rows` |

The rewrite leaves dead tuples — the table does not shrink until `VACUUM`,
which this command never runs; physical shrink stays the operator's separate
decision. Note that `fn db schema`'s exit `2` means "database ahead" — a
different contract that is deliberately not unified with this command's exit 2.

---

## `fn plugin`

Plugin lifecycle management.

```bash
fn plugin list
fn plugin install <path> [--ai-scan]
fn plugin rescan <id>
fn plugin trust <id>
fn plugin untrust <id>
fn plugin verify <id>
fn plugin uninstall <id> --force
fn plugin enable <id>
fn plugin disable <id>
fn plugin create <name>
fn plugin new <name> [--output <dir>] [--scope <scope>]
fn plugin dev <path> [--once] [--ai-scan]
fn plugin publish <path> [--dry-run] [--previous-version <semver>]
```

Subcommands: `list|ls`, `install`, `rescan`, `trust`, `untrust`, `verify`, `uninstall`, `enable`, `disable`, `create`, `new`, `dev`, `publish`.

Scope semantics:
- `fn plugin install <path>` accepts a built plugin directory or installed package name, not a packed `.tgz` tarball; extract tarballs before installing.
- `fn plugin install` / `fn plugin uninstall` are **global** operations
- `fn plugin enable` / `fn plugin disable` are **project-scoped** operations (`--project` selects the project context)
- `fn plugin list` shows globally installed plugins plus enabled/disabled state for the current project context

`fn plugin install --ai-scan` enables AI security scanning on plugin load. `fn plugin rescan <id>` runs a fresh scan/reload cycle and prints plugin name, verdict, summary, and finding count. It exits non-zero for `blocked`, `error`, or `unavailable` verdicts.

`fn plugin publish --dry-run <path>` runs an offline, non-mutating publish preflight for external authors. It validates `manifest.json`, the compiled JavaScript entrypoint, declared lifecycle hooks, and the optional version bump (`--previous-version <semver>`), then prints manual `pnpm build` → `pnpm pack` → `npm publish --access public` next steps without installing, uploading, or tagging anything.

---

## `fn skills`

Browse and install agent skills from [skills.sh](https://skills.sh).

```bash
fn skills search <query> [--limit <n>]
fn skills install <owner/repo> [--skill <name>]
fn skills get <skill-name>
```

`fn skills get computer-use` prints Fusion's in-process, version-matched computer-use guide. Unknown or missing names exit non-zero and list known built-in skills.


Subcommands: `search`, `install`, `get`.

| Option | Description |
|---|---|
| `--limit` | Max search results (default: 10, max: 50). Used by `search`. |
| `--skill` | Install a specific skill by name. Used by `install`. |

---

## `fn board health`

Answer "is the board moving?" with one verdict and every number that verdict rests on.
The read exists because its predecessor printed a single word — `OK` — for a board that
had completed nothing in the window, and grew *less* severe as movement fell: severity
must not fall when movement falls.

```bash
fn board health [--window-minutes <n>] [--json]
```

**Verdicts** (a closed vocabulary; none of them is `OK`):

| Verdict | Meaning |
| --- | --- |
| `ACTION DUE` | At least one floor is breached — the strongest signal, and the verdict a board that completed nothing while holding live work receives. |
| `BOARD MOVING` | The only verdict that claims health: every floor was measured, none is breached, and cards actually moved inside the window. |
| `BOARD QUIET` | No floor could breach because the non-terminal board holds no cards. Not a claim of health. |
| `BOARD UNKNOWN` | At least one floor could not be measured. Suppresses the good verdict and names what was not checked. |

**Floors** are printed one per line, each with the lane or window it names:

| Floor | Authority it reads | Default threshold |
| --- | --- | --- |
| `moves/30m` | Project activity log, `task:moved` rows inside the window | 0 moves on a board holding live cards is a breach |
| `review_depth` | Cards in this project's review lanes | 10 |
| `red_in_review` | `getTaskMergeBlocker` — review cards the merge door refuses | any refusal |
| `stall_parked` | Review cards carrying a stall reason (`Task["stallReason"]`) | any |
| `live_exec` | Cards in this project's execution lanes | context only — never claims health by itself |

A floor that could not be measured prints as `unmeasured` with a named reason —
`read-failed`, `read-truncated`, `authority-unavailable`, `lane-vocabulary-degraded` —
and never as `0`. A `0` is a measurement; `unmeasured` is the absence of one, and it
suppresses `BOARD MOVING`. Lane floors are computed over *this project's* resolved
lanes, never a hardcoded column id list; if the lane vocabulary silently degraded to
legacy ids alone, the lane floors are reported as unmeasured instead of reading a board
whose cards all sit in unrecognised columns as healthy.

**A breached floor names its cards.** Per-card floors (`red_in_review`, `stall_parked`)
print up to `BOARD_HEALTH_SUBJECT_CAP` (5) of the card ids that make up the breach inside
the floor's own line, plus an explicit `+N more` remainder when more cards exist — e.g.
`stall_parked=189 BREACH [RUFU-1005, RUFU-1016, RUFU-1023, RUFU-1035, RUFU-1048 +184 more]`.
An unmeasured floor, a non-breached floor, and the count-only floors (`moves/30m`,
`review_depth`) never print ids: naming cards a read could not measure is the
plausible-number lie this contract forbids. The ids ride `assessment.floors`, so both
`--json` (as `subjectIds` / `subjectsOmitted` per floor) and the agent-facing
`fn_board_health` `details.floors` inherit them without their own wording.

**Exit codes** are a verdict, so a scheduled check cannot stay green through a board that
completed nothing:

| Code | Verdict |
| --- | --- |
| `0` | `BOARD MOVING` — and nothing else |
| `1` | `ACTION DUE` |
| `2` | `BOARD UNKNOWN` |
| `3` | `BOARD QUIET` |

`--window-minutes` re-keys the movement floor (`moves/120m`); it is the one floor that is
a policy choice, so widening it must name the window it measured. `--json` emits
`{ verdict, windowMs, floors[], breachedFloors[], notChecked[], notes[], exitCode }` and
exits with the same code. A store that cannot be read answers `BOARD UNKNOWN` with a
non-zero exit — an unreadable board is never a healthy board.

The same read is available to agent sessions as the `fn_board_health` tool
(`window_minutes` optional), which returns the same receipt text.

A scheduled check should gate on the exit code rather than re-reading the wording, and
should treat exit `2` (`BOARD UNKNOWN`) as needing attention: it means a floor of the
measurement was unavailable, not that the board was found healthy. Any stored automation
prompt that pre-dates this command asks a model to write a verdict down; pointing it at
`fn board health` replaces that prose with the deterministic read above — the automation
row itself is operator-owned data and is not rewritten by this release.

---

## Useful option flags by context

| Option | Used by |
|---|---|
| `--project`, `-P` | Most project-scoped commands (for example: `fn task ...`, `fn message ...`, `fn agent mailbox`, `fn settings`, `fn mission`, `fn node`, `fn plugin`, `fn skills`) |
| `--port`, `-p` | `fn dashboard`, `fn serve`, `fn daemon` |
| `--host` | `fn serve`, `fn daemon` |
| `--interactive` | `fn dashboard`, `fn serve`, `fn daemon`, `fn desktop`, `fn task import`, `fn project add` |
| `--paused` | `fn dashboard`, `fn serve`, `fn daemon`, `fn desktop` |
| `--dev` | `fn dashboard`, `fn desktop` |
| `--no-auth` | `fn dashboard`, `fn desktop`, `fn chat` |
| `--no-engine` | `fn dashboard` |
| `--allow-multiple-engines` | `fn dashboard`, `fn serve`, `fn daemon` |
| `--attach` | `fn task create` |
| `--depends` | `fn task create` |
| `--node` | `fn task create` |
| `--title` | `fn task create` (explicit one-line card label; the positional description stays the description) |
| `--github` / `--no-github` | `fn task create` (per-task GitHub issue tracking override; default comes from project/global settings) |
| `--github-repo` | `fn task create` (`owner/repo` override for the tracking issue) |
| `--feedback` | `fn task refine` |
| `--body-file` | `fn task comment`, `steer`, `log`, `create`, `plan`, `refine` — the one way a multi-line body reaches a card without passing through a shell (RUFU-780) |
| `--body-stdin` | same commands as `--body-file`; refused on an interactive terminal, and `--body-file -` is not an alias for it |
| `--replan` | `fn task comment`, `fn task steer` — the explicit spec-change intent (RUFU-816): routes the body to the planning side and re-queues the card for replanning when the delivery lands |
| `--yes` | confirmation-skipping flows (`task plan`, `settings import`, git pull/push, etc.); card project routing has no prompt to skip since RUFU-572 |
| `--limit`, `-l` | `fn task import`, `fn task import-gitlab` (default: 30, max: 100), `fn skills search` (default: 10, max: 50) |
| `--labels`, `-L` | `fn task import`, `fn task import-gitlab` |
| `--resource`, `-r` | `fn task import-gitlab` (`project-issues`, `group-issues`, or `merge-requests`) |
| `--skill` | `fn skills install` |
| `--dry-run` | `fn agent import` |
| `--skip-existing` | `fn agent import` |
| `--company-name` | `fn agent export` |
| `--company-slug` | `fn agent export` |
| `--once` | `fn chat` |
| `--non-interactive` | `fn chat` |
| `--poll-ms` | `fn chat` |
| `--reply-timeout-ms` | `fn chat` |

For configuration details used by these commands, see [Settings Reference](./settings-reference.md).

### Organization portability

- `fn org-export <file> [--project <name>]` writes a single secret-scrubbed bundle of
  the selected project's agents, raw skill files, routines, automations, and settings
  plus global settings.
- `fn org-import <file> [--project <name>] [--dry-run] [--collision-mode skip|suffix]`
  materializes a bundle. `--dry-run` reports the plan without modifying stores or files;
  collision mode defaults to `skip` and `suffix` creates deterministically named copies.

Agent create/update payloads accept `roles` (a non-empty role-tag array) and optional `runtimeConfig.maxWorkflowSessions`. The legacy singular `role` input remains accepted for migration compatibility.

## MCP memory transport

`fn mcp serve-memory --project-root <path>` is an internal stdio transport command used by Fusion's built-in `fusion-memory` MCP server. It is not intended for direct interactive use. The built-in name is reserved; configure it through MCP enable/disable controls rather than add, edit, or remove commands. Disabling writes an `enabled: false` tombstone; normal re-enable deletes that tombstone, while a project enable may write a marker only to cancel a global tombstone.

## Knowledge graph

`fn knowledge-graph build [--force] [--dir <path>] [--json]` refreshes the deterministic, committable structure graph. `--force` bypasses incremental reuse (both the committed content fingerprints and the size-and-mtime stat cache); `--dir` overrides the project `knowledgeGraphDir`; `--json` prints the build statistics as one JSON object instead of a line.

Without `--json` the command reports what the pass actually did, so a proportional incremental pass can be told apart from one that re-read the repository:

```text
Knowledge graph: 2023 nodes, 4307 edges; parsed 3, reused 428, pruned 0; read 3/431 (stat-only 428); synthesized imports 0, derived modules 30; changed=true
```

`read N/M` is file bodies read against files discovered; `reused` counts files whose work was skipped and `stat-only` the ones reused on a size-and-mtime check alone. An unchanged tree reads nothing, so `read 0/431 (stat-only 431)` is the healthy steady state. When the discovery ceiling truncates the walk the line ends with `; capped N` and the graph is incomplete. The command builds in its own short-lived process, so the board never waits on it; the dashboard's own rebuild button and the Memory Keeper pass run in a forked build child instead. See [Knowledge graph](./knowledge-graph.md).

## `verify-build-output` — repository artifact guard

<!--
FNXC:BuildArtifactTrust 2026-11-24-12:50 (RUFU-1174):
`scripts/verify-build-output.mjs` shipped in RUFU-565 documented only inside `docs/testing.md`, in prose
about a different command, and it had no non-test caller - so nobody could look up its flags or its exit
codes, and two of its contract defects (a selection over artifact-less packages, an exit code that
contradicted its own `--help`) reached `main` unnoticed. This section is the lookup surface: an operator or
deploy script using the command reads this, not the incident write-up.
-->

`node scripts/verify-build-output.mjs` (pnpm alias: `pnpm verify:build-output`) is a **repository
maintenance command, not an `fn` subcommand**. It is not part of the published CLI, has no `fn` verb, no
board surface, and no agent tool; it runs from a checkout of this repository and reads that checkout.

It answers one question and **never rebuilds anything**: *is the `dist` on disk the artifact the build
claims to have written?* `BUILD_EXIT=0` is the build's opinion about its own evidence, never a statement
about the bytes; this command is the check on the bytes.

```bash
pnpm verify:build-output --package @runfusion/fusion --marker TOKEN_ONLY_IN_NEW_CODE   # deploy gate shape
pnpm verify:build-output --scope 'packages/*' --json                                   # whole-workspace sweep
pnpm verify:build-output --scope 'packages/*' --strict                                # refuse what it cannot account for
```

### The three check classes

Each class is reported independently, because each can be green while another is blind.

- **`artifact-truth`** — the package's declared build outputs exist and are regular files (not
  directories), the artifact tree is not empty, and a recorded source hash is not the provably degenerate
  zero-file digest.
- **`marker`** — each `--marker` string occurs somewhere in that package's artifact files. Deliberately
  *not* nested inside freshness: scoping it to "packages a run rebuilt" verifies nothing in the shape it
  exists to catch, because the incident's own build verdict for the shipped packages was `unchanged`.
- **`freshness`** — the emitted outputs are not older than the package's own baseline. It refuses only
  where staleness is *proven* (an explicit `--since`, or two independent records contradicting the file)
  and reports `unverified` otherwise, because an incremental compiler that legitimately rewrote zero files
  and a swapped-in old `dist` otherwise look identical.

### Flags

| Flag | Meaning |
| --- | --- |
| `--package <name>` | Verify this package. Repeatable. Exact name: it also reaches a package the root build deliberately never builds (it reports on the artifact that is not there rather than pretend it was out of scope). A name no workspace package holds is a usage error. |
| `--scope <glob>` | Verify every workspace package whose directory matches the glob, **as written, with no `packages/` prefix** — it is a workspace glob as `pnpm-workspace.yaml` writes it. One glob per run: a second `--scope` replaces the first rather than adding to it, so verify several exact packages with repeated `--package`. |
| `--marker <token>` | Require this string in the artifact. Repeatable. |
| `--since <epoch-or-ISO>` | Freshness baseline. A number under 1e12 is seconds, above it milliseconds; anything else is parsed as a timestamp. Applies to the named packages, or to the whole selection when no `--package` was given (which it then says out loud, so a wide relaxation is visible). Relaxes the `freshness` class only, never `marker` or `artifact-truth`. |
| `--strict` | Turn every `unverified` into a refusal. Without it, `unverified` counts are printed and the run still exits 0. |
| `--json` | One JSON document on stdout: the full structured result including `selectedPackages`. |
| `--root <path>` | Verify another checkout. The report always names the inspected tree as a `root:` line, so a healthy checkout can never vouch for a broken sibling worktree. |
| `--help`, `-h` | Usage, flags, and the exit-code contract. |

### Selection, and what counts as a package the guard should sweep

A **selection** is built from `--package` and `--scope` when either is given, and from every workspace
package when neither is (the default is *all* manifests, not only those with a build script).

A `--scope` glob, and the default sweep, then keep only the packages that can own a root-build artifact:
one with a `build` script that the root build does not exclude (`@fusion/desktop` and `@fusion/mobile` are
in that exclusion set by decision, not by accident). This is the set `pnpm build` takes responsibility for -
it may still skip a member as cache-fresh, but that member is still one whose artifact the build owes -
decided by the same predicate (`isBuildResponsiblePackage` in `scripts/build-workspace.mjs`) rather than a
second opinion, so `--scope 'packages/*'` can never report failures for packages that will never have an
artifact.
`--package` is the operator naming a package, so it bypasses that filter and is answered truthfully: an
artifact that does not exist is reported as an `artifact-truth` violation.

When a glob matched packages and the filter removed them all, the refusal says both numbers
(`matched N … filtered M`) rather than the ambiguous "no package selected". `--json` carries the chosen set
as `selectedPackages`, and the human report prints it as its own `selected (N): …` line: which set the
checks actually ran over is the first fact a refusal has to make readable.

### Exit codes

- **`0`** — every check that ran was satisfied. `unverified` counts are allowed; a package nobody ever
  built has no freshness baseline and that is not a violation. An incomplete marker scan is one of those
  allowed states, and plain mode says so rather than flattering itself: the verdict line names the packages
  whose coverage fell short (`marker coverage INCOMPLETE for <pkg> - not a proven-clean scan`) instead of
  printing a bare `ok`. Pass `--strict` to turn that same record into a refusal.
- **`1`** — a violation was found, or under `--strict` something could not be verified. This says
  *"rebuild these bytes"*.
- **`2`** — the invocation itself is unusable: a flag error, a `--package` name no workspace package holds,
  or **a selection that resolved to ZERO packages** (a glob that matched nothing, or one whose every match
  owns no root-build artifact). This says *"you asked me to check nothing"*. It is an error on purpose: a
  deploy that verified nothing must not exit 0, and it must not be confused with a stale artifact.

The empty-selection case is part of the contract, not an implementation detail: `--help`, this page,
`AGENTS.md`, and `docs/testing.md` all state `2`, and `scripts/__tests__/build-artifact-guard.test.mjs`
asserts the real subprocess returns exactly that.

### Who calls it

`pnpm verify:fast` runs it as the `build-output` step, after every build step and before `boot-smoke`, over
exactly the packages that plan built (without `--strict`: those per-package builds write no build record,
so a strict run would refuse a healthy tree over an absent record). That step is the command's only
non-test caller.

Two other lanes apply the same guard **through the library, not this command**, so they are not callers of
`verify:build-output` and share only its check classes: `pnpm build --verify-marker <token>` runs the check
inside a build over just what that build planned (in `propagation` mode - a build may only demand of an
artifact what the package's own sources already contain), and `pnpm dev` / `pnpm start` / `pnpm local` /
`pnpm smoke:boot` refuse to boot a recorded artifact that is not on disk
(`FUSION_SKIP_BUILD_ARTIFACT_CHECK=1` downgrades that refusal to a warning,
`FUSION_BUILD_VERIFY_REBUILD=1` repairs once instead).

**CI and the local production redeploy script do not call it, and that is an operator decision, not an
oversight.** Two reasons, both measured on this checkout. First, the `freshness` class compares artifact
file mtimes against the build record, and a CI runner restores `dist` from `actions/cache`: the archive's
transport stamps the file times, not the source, so the comparison scores the cache service. That is the
same defect RUFU-565 opted the build itself out of with `FUSION_BUILD_SKIP_MTIME_CHECK: "1"` in
`.github/workflows/pr-checks.yml` and `full-suite.yml`, and this command has no equivalent opt-out - a CI
step would be reading the cache, not the artifact. Second, the merge gate stays thin (Lint, Typecheck,
Build, Gate) and the guard reads every artifact file in scope, so putting it in the blocking gate is a
wall-time decision a human owns. A deploy path that wants the guarantee calls the command directly on a
tree whose bytes it just built - which is precisely the caller that was missing when RUFU-565 landed, and
the reason three of its defects survived to `main`.

## Bounded shutdown (all launch shapes)

Every process-launching command (`fn dashboard`, `fn serve`, `fn daemon`) shuts down under a single
global ceiling, and its supervisors escalate a hung child from SIGTERM to SIGKILL. Two environment
knobs decide how long "how long" is:

| Variable | Default | Meaning |
| --- | --- | --- |
| `FUSION_SHUTDOWN_BUDGET_MS` | `10000` | The child's global ceiling on the graceful teardown. When it is reached the process records what is still pending and exits at the code the caller supplied, rather than waiting for a step that will not finish. |
| `FUSION_SHUTDOWN_KILL_GRACE_MS` | `15000` | How long a supervisor waits past forwarding SIGTERM before escalating to SIGKILL. |

Clamping rules (`resolveShutdownBudget`, `packages/core/src/process/shutdown-budget.ts`):

- Values are accepted only as integers between `25` and `600000` ms. Non-numeric, fractional, non-positive, or out-of-range input falls back to the **default** rather than being clamped, because a clamped typo grants the unbounded shutdown this exists to remove.
- The per-step bound is **derived**, not a third knob: `min(2000, budgetMs)`, each step further clamped to what the ceiling has left.
- The kill grace is raised by construction to strictly greater than the budget (`budgetMs + 2000` when the configured value does not clear it), so the supervisor can never kill a child that was still inside its own stated budget. A longer grace is always honoured as written.

When the ceiling is hit, the pending-step census is written unconditionally (no debug flag) to
`<rootDir>/.fusion/logs/shutdown-journal.jsonl`, and a best-effort `runtime:shutdown-ceiling-engaged`
run-audit row mirrors it. Both supervisors print the last recorded step on their own stdout before
escalating. Full detail: `docs/diagnostics.md` → Bounded shutdown and the shutdown journal.
