# Agents

[← Docs index](./README.md)

Fusion uses multiple agent roles for planning, execution, review, and merge workflows.

<!--
FNXC:WorkflowRouting 2026-06-22-12:00:
Agent-facing docs must preserve the workflow movement boundary: agents can assign workflows when the user explicitly asked or when creating a task, while executors cannot reroute the task under execution on their own initiative.

FNXC:WorkflowRouting 2026-06-30-09:20:
Permanent agents and the published extension now have governed workflow authoring, settings, trait-inspection, and selection tools; docs must describe the broad tool surface while preserving the narrow routing permission boundary.

FNXC:WorkflowAuthoringTools 2026-07-12-00:00:
Workflow validation is a read-only authoring support tool: agents can run the create/update validator and inspect typed failures, but the tool must not persist workflow rows or count as a mutation gate.
-->

## CLI session actions

The dashboard's CLI session banner uses authenticated `POST /api/cli-sessions/:id/*` routes for task-bound CLI sessions. `POST /api/cli-sessions/:id/relaunch` is project-scoped, rejects sessions that do not have a `taskId`, records a relaunch intent, and lets the engine listener clear resume linkage before moving the owning task back to `todo` for a fresh executor launch. This route backs the `resume-exhausted` banner's **Relaunch fresh** action; when a session summary has no `cliSessionId`, the client does not call the route.

## Interactive CLI Chat

Use `fn chat` to message an agent from your terminal.

### Synopsis

```bash
fn chat <agent-id> [message…] [--once] [--non-interactive] [--poll-ms <n>] [--reply-timeout-ms <n>] [--conversation-id <id>]
```

### Behavior

- `fn chat <agent-id>` opens an interactive mailbox-conversation REPL.
- Each message is stored as a `user-to-agent` MessageStore message from `cli` with `metadata.wakeRecipient=true`, `metadata.kind="cli-chat"`, and a durable `metadata.conversationId`.
- CLI chat is MessageStore mail plus polling, not a token-streaming SSE session. Replies are printed only when they carry the active conversation ID or reply to a known thread message.
- On a direct-message reply, agents must pass `reply_to_message_id` and either set `to_id` to the exact `[from: type:id]` value reported by `fn_read_messages` (including `cli`) or omit it to use the safe parent-sender default. Parent-derived routing is allowed only when the parent was addressed to the replying agent; an explicit `to_id` remains available for intentional forwarding.
- Mail that needs **no** reply is retired with `fn_ack_messages` rather than left unread: a heartbeat re-advertises every unread row on every tick, so handled-but-unacknowledged mail keeps waking the lane (see [Message Consumption Lifecycle](#message-consumption-lifecycle-the-read-flag)).
- The default conversation ID is `cli-chat:cli:<agent-id>`; use `--conversation-id <id>` to name or share a different mailbox thread.
- One-shot replies have a deadline independent of `--poll-ms`; polling sleeps are capped at the remaining deadline. The interactive REPL maintains one pending deadline per outbound message, reports and clears an unanswered request, then continues to receive later replies.
- Enabling a skill in project settings makes it automatically available to **all** agent sessions, including default agents with no `metadata.skills`; project `+`/`-` patterns remain the sole enablement authority. Enabled plugin skills and their body directories follow the same contract.
- `metadata.skills` is an additive forced-reading list, not an allow-list: resolved forced skills are required reading before work begins while every other enabled skill remains available on demand. A forced skill that is disabled by `-` settings or cannot be discovered is diagnosed rather than silently re-enabled or named in the prompt. Heartbeats receive their waking agent's forced skills and all enabled project/plugin skills, but have no `fusion` role fallback.
- In dashboard model-loop chat (main chat, QuickChat, and room responders), typing `/skill:{name}` ensures that skill is present for the current AI session and strips the slash token from the prompt. Slash and catalog-style names resolve to the matching discovered skill token and remain subject to project enable/disable settings; CLI-agent-backed PTY chat keeps raw terminal input semantics.
- Dashboard chat and planning sessions with a scoped task store expose `fn_task_document_write`, `fn_task_document_read`, and `fn_task_logs_read`; because neither lane has an ambient task, each tool requires an explicit `task_id`. Task-bound lanes accept the same `task_id` as an **optional** target for `fn_task_document_write` and `fn_task_document_read` (RUFU-281), so a session can publish or re-read a named sibling card; omitting it keeps the bound-card default. Document writers may pass `expected_revision` and/or `expected_content_hash` after a read for safe cross-task CAS publication; stale writes return typed conflict state and are never auto-retried. `fn_task_logs_read` previews tool detail per row by default; pass `detail: "full"` to lift that row preview while its whole response remains bounded. In full mode the bound gives up whole rows first and says how many, so a returned row is never a fragment of a payload; only a single payload longer than the entire response budget arrives partial, and its notice names the missing character count. Tool detail that exceeded the storage row bound is kept out-of-line and is therefore recoverable at all (see [storage](storage.md)).
- The task-bound `fn_task_logs_read` (executor, heartbeat, and workflow-step sessions) honors an optional `task_id` — or its `id` alias, the pi/CLI spelling — to read **another** card's log; omitting both keeps the bound-card default, so a fleet heartbeat can poll a sibling's log and actually get that sibling's rows, total, and freshness. Present-but-different spellings are refused with a typed error naming both values and the bound card (never silently guessed), an id that is not a single safe path segment is refused with `invalid task id` before any directory join, and a well-formed but unknown id returns the honest empty answer rather than fabricated rows. Every payload header names the served card (`Agent log (FN-123): N/M entries …`), and log reads never append to the polled card's log, so log freshness is safe for liveness/stall judgment (see `docs/storage.md`). The pi/CLI registration honors its `id` parameter the same way. An optional `exclude_lane` (`executor | triage | reviewer | merger | heartbeat | validation`) removes one session lane from the page, the reported total, and the freshness stamp together (RUFU-215); it is an exclusion that defaults to omitting nothing, and every returned row is labeled with its own lane, so contamination stays visible unless a caller asks for the card's own session activity. See [storage](storage.md) for what `lane` means on a stored row.
- Chat and planning lanes are **target-forced** by design (RUFU-281), which is why they carry no write-target seam: an ambient-card default is what makes a silent cross-card redirect possible, and neither lane has one. The verification pair requires `task_id` outright; the `fn_task_planner_*` tools declare no task parameter at all with `additionalProperties: false`, so their server-fixed task cannot be overridden by a supplied argument; planning's own publications (the size update, the plan / original-description / GitHub documents, and the import log entry) are keyed by the `task.id` the same server-side transaction just created, so no agent-supplied target exists to disambiguate. The chat tools that DO take an optional target (`fn_artifact_register`, workflow authoring) reuse the engine factories where RUFU-281 pins the resolution. Do not add a session-card default to a chat- or planning-lane write tool without routing it through `resolveWriteTarget` (`packages/engine/src/task-write-target.ts`) in the same change.
- Direct dashboard model-loop chat additionally exposes the read-only `fn_chat_conversation_read` and `fn_chat_conversation_search` tools. Both require an explicit `conversation_id` and refuse unknown or cross-project sessions with the same non-disclosing error. Reads return at most 100 messages, truncate each message at 1,500 characters, and cap the response at 12,000 characters; searches return at most 25 matches with 200-character excerpts from a scan of the latest 400 messages. These tools are not registered for Rooms, explicitly mentioned-agent responders, planning, or CLI-agent-backed chat.
- Task-detail Chat alone exposes `fn_task_planner_get_pr_status`, a server-bound, read-only reader for its linked pull request. It refreshes the selected task's check rollup, named checks, review decision, mergeability, blockers, and checked head SHA from the Pull Request integration; it explicitly reports no linked PR, rate-limit/refresh failure, and stale cached metadata instead of inferring PR health from local Git. It never accepts a task, project, repository, or provider parameter and does not expose credentials, check logs, review bodies, or ambient cross-task forge data.
- Dashboard chat and room responders share a safe coordination/productivity toolset across pi and Grok CLI runtimes: board reads, task creation, delegation, agent listing/configuration, web fetch, and goal/memory/research retrieval. Destructive agent-lifecycle tools and memory append remain excluded because chat has no action-gate context.
- Agent workflow-routing tools follow an intent boundary: agents may select or change a task workflow only when the user explicitly requested that workflow or when the agent created the task. Executors must not call `fn_workflow_select` to reroute the task they are executing unless the task instructions or a user steering comment explicitly asks for the workflow change. Lanes without an ambient task, including dashboard chat/planning and published/pi extension calls outside a task, must pass an explicit `task_id`; task-bound executor paths may default to the current task.
- Executor, heartbeat, and dashboard chat sessions expose artifact registry tools so agents can publish and inspect multi-type deliverables without relying on the dashboard gallery. Planning sessions intentionally exclude artifact tools until they can thread the existing `MessageStore` dependency.
- Permanent/custom heartbeat agents and the published/pi extension receive the broad coordination and work-discovery tool surface instead of a narrowly curated subset: read-only task discovery (`fn_task_list`, `fn_task_show`, `fn_task_search`) for work discovery and duplicate avoidance, workflow discovery and authoring (`fn_workflow_list`, `fn_workflow_get`, `fn_workflow_validate`, `fn_workflow_create`, `fn_workflow_update`, `fn_workflow_delete`, `fn_workflow_settings`, `fn_trait_list`), governed research (`fn_research_run`, `fn_research_list`, `fn_research_get`, `fn_research_cancel`), structured clarification (`fn_ask_question`), artifact, memory, messaging, goal, evaluation, identity, and delegation tools. Task-scoped heartbeat sessions also expose current-task workflow selection and promotion (`fn_workflow_select`, `fn_task_promote`); no-task heartbeats omit those because they have no ambient task, while no-task extension/chat/planning lanes expose `fn_workflow_select` but require explicit `task_id`. Workflow creation, updates, settings writes, deletion, and selection remain permission-gated task/agent mutations even when the tools are exposed in the lane. Prompt-injectable lanes strip workflow approval-bypass flags during `fn_workflow_create`/`fn_workflow_update`; executor-owner paths are the only authoring path that may preserve those flags. Executor-only worktree and verification tools such as `fn_run_verification` remain out of the ambient heartbeat lane until that lane owns the required task context. The task read tools are store-backed, text-only, and action-gate-recognized as read-only; dangerous actions are controlled at invocation time by each agent's `AgentPermissionPolicy` through the action gate (allow / require approval / block), not by withholding governed tools from the session.
- `agent.taskId` is an active-execution linkage, not durable ownership. It may legitimately point at a `todo`/`triage` task only while the agent has live run or executor-active proof; task-move sync and self-healing clear stale parked, terminal, or unresolved links otherwise. `fn_list_agents` and `fn_agent_show` therefore include column context in the human-readable `Current Task` line, such as `(triage)`, `(in-progress)`, `(not active — done)`, or `(unresolved)`, so coordinators can distinguish transient planning ownership from drift.
- Agent stall state is one vocabulary across every read surface. Every surface prints the shared lane verdict first — `Lane: up`, or `Lane: down - <pause-reason label> (<code>)` — produced by one classifier (`classifyAgentLaneState` in `packages/core/src/agents/agent-lane-state.ts`), so `fn_list_agents` and `fn_get_agent_config` state the same verdict for one identity instead of one reading `state` alone. `fn_agent_show` prints `Last Error`, `Pause Reason` (code plus plain-language label), `Error Recovery` counter details, `Pending Approvals`, and the cards the agent holds (`id (column) — title`, plus a parked count); `fn_list_agents` prints the same stall lines only for agents currently in `error` or `paused`, keeping healthy rows compact, and adds the batched approval count. A stopped agent whose `pauseReason` was never recorded prints as `unknown` with a pointer to the agent logs, never as a blank line - a silent `paused` owner idles every card assigned to it, which is the event this surfacing exists to catch. The three cases the words distinguish are the three different operator actions: `error-unrecoverable` needs credential/model/billing repair, `error-retry-exhausted` means the automatic retry budget ran out (manual Retry re-arms it), and `unknown` means nothing recorded a cause. The CLI mirrors both tools: `fn agent show <id> [--json]` and `fn agent list [--json] [--all]` render the same facts and, on a miss, name the project that was actually searched instead of a bare "not found". See [CLI reference](cli-reference.md#fn-agent-show).

### Tool output budget

Every engine-injected tool result has a **16,000-character** budget across the concatenated `text` values of all of its text content blocks. This is a per-result total, not a per-block limit; non-text blocks, `details`, and error status remain intact.

When a result overflows, Fusion reserves the canonical marker (`[Tool output truncated to fit the context budget; narrow your query or use limit/offset for more.]`) inside that budget. Text is allocated deterministically in document order: complete earlier text blocks are retained while room remains, the first block that no longer fits receives the retained prefix and marker, and later text blocks become empty strings. Results already ending in that exact marker are not marked again, making the clamp idempotent; pre-existing markers from other tool-specific clamps remain ordinary counted text.

Operators configure this shared budget with the global or project `agentToolOutputMaxChars` setting. An unset, `null`, or invalid value uses the 16,000-character default; a positive integer sets a custom cap; and the explicit `0` sentinel means **no limit**, so Fusion skips this shared clamp entirely. No limit can let one tool result consume the agent context window; it does not disable existing tool-local clamps such as task-list text, web-fetch bytes, or workflow-script output.

`TOOL_OUTPUT_BUDGET_OVERRIDES` may set a named tool to a different **finite positive integer** budget, either larger or smaller, and still wins over a custom shared cap. The unlimited option exists only at the operator-setting level: overrides cannot use a sentinel, `Infinity`, zero, or negative budget. A missing override uses the resolved shared budget, and invalid overrides throw in development/test or fall back to that budget in production. Pi applies the clamp as its outermost tool wrapper, while non-pi plugin runtimes apply it once in their custom-tool wrapper.

### Artifact registry tools

Artifact tools operate on the shared artifact registry, so artifacts are visible across agents and tasks when the caller has the artifact ID or can discover it through filters.

- `fn_artifact_register` registers a `document`, `image`, `video`, `audio`, or `other` artifact with `title`, optional `description`, optional `mimeType`, and exactly one payload source: inline text `content`, a local file `path` (preferred for media the agent saved to disk — screenshots, wireframes, mockups, screen recordings, PDF exports; the file is copied into managed artifact storage with MIME inference and image/video/PDF signature validation), base64 `dataBase64` image bytes, or a `uri` reference for media stored elsewhere. HTML mockups register as `type="document"` + `mimeType="text/html"` (inline `content` or `path`) and render as live sandboxed previews in the Artifacts view; PDFs (`mimeType="application/pdf"`, `path`) open in an embedded viewer; videos stream with range-request seeking. Executor sessions resolve relative `path` values against the task worktree and default `taskId` to the executing task; task-scoped heartbeat sessions resolve relative `path` values against the acquired heartbeat worktree and default `taskId` to the assigned task; dashboard chat uses the `dashboard-chat` author and requires `task_id` because chat has no ambient task. `path` values are containment-checked before any file read: the realpath-canonicalized file must stay inside the session's workspace directory (`baseDir`) or the OS temp directory (where browser/screenshot tooling writes captures); relative paths are rejected outright in lanes without a workspace directory (dashboard chat, no-task heartbeats), which are bounded to tmpdir-only absolute paths.
- `fn_artifact_list` lists artifacts across agents and tasks with optional `type`, `authorId`, `taskId`, `search`, `limit`, and `offset` filters. Dashboard chat's scoped variant requires `task_id` and otherwise supports `type`, `authorId`, `search`, `limit`, and `offset` for that task. Retracted artifacts are **excluded by default**; pass `includeRetracted: true` to see them, and each one announces itself on its own line as `[VOID] <id> [<type>] <title> - retracted by <author> at <time>; reason: <reason>`, never as a bare title - "VOID" without the reason tells an agent nothing it can act on. This is deliberate: a withdrawn artifact must not be findable by an ordinary browse of the registry.
- `fn_artifact_view` fetches one artifact by `id`, returning registry metadata plus inline `content` when present or the stored `uri`/path reference for media artifacts. On a retracted artifact it returns a VOID header (id, title, type, author, retraction time) plus the recorded reason, and **no** `content`, `uri`, or media path: opening an old link must not silently read back text the author withdrew. `description` is deliberately omitted from that answer too - for a review artifact the description is claim text, the same class of text that got it retracted.
- `fn_artifact_retract` withdraws one artifact by `id` with a **mandatory** non-empty `reason`. It is non-destructive: the row becomes a tombstone (`retractedAt`, `retractedBy`, `retractReason`) and nothing is deleted from disk. It is **author-bound** - only the agent that registered the artifact may retract it, and a foreign attempt is refused loudly, naming the real author rather than failing quietly. Retracting an already-retracted artifact is idempotent and says so, answering with the existing retraction's author, time, and reason instead of writing anything again. A retract is not a lifecycle event: it never moves a card, never changes a gate verdict, and never clears a pause. The reason is written to the registry row and to the History of the card the artifact was attached to, and the run-audit row carries ids/counts only - never the reason text. There is intentionally **no agent-facing restore**: an agent that could undo its own retraction could launder a claim back after its stated reason had been read. Restoring is an operator action (see [storage.md](storage.md)).
- Successful registration emits a best-effort `system` → `user` inbox notification to `DASHBOARD_USER_ID` with `artifactId`, `artifactType`, `title`, `authorId`, and optional `taskId` metadata. Notification delivery failures are logged and must never fail or roll back the artifact registration.
- On first startup under Fusion `0.59.x`, the engine also sends one best-effort `system` → `user` inbox notice per project about the upcoming embedded-Postgres storage migration, keyed by `metadata.kind = "postgres-migration-notice"` so restarts do not duplicate it.

For the user-facing gallery and notification UX, see [Artifacts View](./dashboard-guide.md#artifacts-view) and [Mailbox View](./dashboard-guide.md#mailbox-view). For storage layout and hydration semantics, see [Artifact registry](./storage.md#artifact-registry-fn-6777).

### Agent-authored text character set

A model can substitute a look-alike glyph from another alphabet into the middle of a word and leave the rest of the word intact, and the operator then reads a half-replaced word on the card. Measured on 2026-09-22..24, seven cards and one shared-memory line carried Han or Cyrillic code points inside Slovak words, across two lanes and two agents, and because project memory is loaded into every agent prompt, the damage re-entered later sessions. Fusion therefore validates agent-authored text before it can be stored or delivered (`packages/core/src/agent-text-charset.ts`).

The allowed set is an **inclusion test over Unicode script properties**, deliberately the same three-clause rule the repository's tracked-text gate (`scripts/check-nonlatin-tracked-text.mjs`, the enforcement of the AGENTS.md rule "Tracked Text Carries No Letter Outside The Latin Script") uses, so the two character gates can never disagree about which code points are legitimate (RUFU-1020): text is allowed when

- it is printable ASCII (`U+0020`-`U+007E`) or the newline pair (`U+000A`, `U+000D`) — LF and CRLF both pass
- the character is a Latin-script letter with any diacritic (`Script_Extensions=Latin`) — the Slovak diacritic letters `áäčďéíĺľňóôŕšťúýž` / `ÁÄČĎÉÍĹĽŇÓÔŔŠŤÚÝŽ` remain a guaranteed subset, and non-Slovak Latin letters such as Czech `U+011B` or Polish `U+0105` are accepted (AGENTS.md classifies them as legitimate, and a Latin letter cannot be the mid-word code-switch the guard was built for)
- the character is `Script=Common` and not a control character — script-less dashes, arrows, typographic quotes, ellipses, math symbols, check marks, and emoji

Everything else is refused by contract: every true letter whose script is neither Latin nor Common (Han, Hiragana, Katakana, Hangul, Cyrillic, Greek, Hebrew, Arabic, Thai, Devanagari, …), plus Tab (`U+0009`) and every other control character except newline — a deliberate local hygiene extra with no cross-gate counterpart, because operator-visible prose is single-run text and a stray tab is a paste artifact. Prose that must survive a non-ASCII letter writes it as `U+XXXX` notation instead.

**Guarded surfaces** (agent tool parameters only, checked before the first store or file write):

- `fn_task_create` / `fn_delegate_task` / triage planning creates — `title` when present, and `description` (the engine enforces this once in its shared creation chokepoint, so every lane that routes through it inherits it; the CLI delegation route writes through the store directly and guards its own description)
- both implementations of `fn_task_update` (the executor's own copy and the chat copy) — `title` when non-blank plus the step `summary`; a blank title keeps its existing "clear the title" meaning
- `fn_task_done` — the final `summary`
- `fn_task_log` (both factories) — `message` **and** `outcome`; the optional `outcome` renders in the same History line as `message`, so guarding only the first field of one write left the second unguarded (RUFU-1095). An omitted or empty `outcome` is not a violation and reaches the store unchanged
- `fn_send_message` (`content`, `report.title`, `report.sections[].heading`, `report.sections[].body`), `fn_post_room_message`, `fn_memory_append` (both `project` and `agent` scope), `fn_artifact_register` (`title`, optional `description`, optional inline `content`)
- `fn_task_create` / `fn_task_update` in the `fn` CLI extension, which return the same refusal as `ERROR:` tool text with `isError`

**Rejection contract.** A refusing surface answers a tool result, never an exception, so the agent's session survives and can rewrite and retry. The sentence names each offender as `U+XXXX` with its index — never the raw glyph, which would put the contamination back in front of the operator who has to read the refusal — enumerates at most 12 distinct code points, and always reports the total count:

```text
ERROR: Agent text rejected: field "description" contains 2 disallowed code point(s): U+521B (index 11), U+5EFA (index 12). Allowed: printable ASCII, the newline pair, any Latin-script letter with any diacritic, and script-less characters such as dashes, arrows, typographic quotes, ellipses, math symbols, and emoji (Tab and other control characters except newline stay rejected). Rewrite with allowed characters and retry. Nothing was persisted.
```

**The plan lane saves instead of refusing.** `fn_task_prompt_write` persists the content, appends a `WARNING` naming the code points to its success text, and records one bounded `task:agent-text-charset-warned` run-audit row whose metadata is code points and counts only (`source`, `field`, `disallowedCodePointCount`, `disallowedCodePoints` capped at 20, `persisted`). Refusing a `PROMPT.md` write would dead-lock a card whose stored description already contains a rejected character, because the plan contract requires `## Original Description` to be copied verbatim — a guard that breaks the card lifecycle is the worse defect.

**Acceptance contract.** A guarded tool refuses non-Latin script in agent-authored text but never refuses legitimate Slovak diacritics or plain ASCII: every guarded tool entry point is driven with both a plain unaccented payload and a full-diacritics payload, and each case asserts that the write landed with the caller's wording byte-equal, so acceptance is proven charset-independent rather than assumed. The matrix lives in `packages/engine/src/__tests__/agent-tools-agent-text-charset.test.ts` (engine, executor, and planner lanes) and `packages/cli/src/__tests__/extension-agent-text-charset.test.ts` (the published `fn` extension, which also pins that the core namespace members the guard dereferences really resolve).

### Stored card text: the guard, the census, and the boundaries (RUFU-1098)

The tracked-file gate and the agent-tool guard above both answer "which code points are legal" from the SAME rule file: `packages/core/src/text-integrity/non-latin-rule.json` (violation-class regex + script-name table, data only). Three consumers read it and cannot drift: the repository gate (`scripts/check-nonlatin-tracked-text.mjs` via `scripts/lib/nonlatin-detection.mjs`), the runtime stored-text guard (`packages/core/src/text-integrity/stored-text-charset.ts`), and the report-only census (`stored-text-census.ts` + `scripts/stored-text-nonlatin-census.mjs` + the engine sweep `report-stored-text-nonlatin-census`). The static member `scripts/check-nonlatin-stored-text-policy.mjs` (in `test:gate:static` only) keeps the policy table total, the census write-free, and every supported locale legal.

**One rule, three boundaries.** The three surfaces are deliberately different questions and stay three named things: the tracked-file sentinel asks "is this a COMMITTED file?"; the agent-tool guard (`agent-text-charset.ts`, RUFU-307) asks "is this permitted at an agent tool boundary?" (a strictly narrower glyph allowlist); the stored-text guard asks "is this a true letter outside the Latin script in text an operator reads?". Do not route one through another.

**What refuses and what reports.** The Guard Policy Table (`STORED_TEXT_CHARSET_POLICY`) enumerates every stored-text surface with one authored mode and reason:

- **REFUSE** (nothing is stored, the write is rejected with a sentence naming each offender as `U+XXXX`, index and script — never the raw character): new authored comment text (`addCommentImpl`, the single store seam under `addTaskComment` and `addSteeringComment`), comment rewrites (`updateTaskCommentImpl` — a rewrite is still new authored text), and newly produced memory content at the append boundary in `memory-dreams.ts` (the promotion is skipped, the daily file and the agent's source notes stay intact).
- **REPORT** (stored byte-identical, finding announced): task `title`/`description` at create/update, external-import text (GitHub review imports), engine-lifecycle text (engine-automation callers are marked, never refused), and whole-file memory rewrites.
- **CENSUS ONLY**: review verdict notes and findings, and task History lines — enumerated, reported, never runtime-refused.

`fn_memory_append` still refuses through RUFU-307 exactly once and no second check stacks on it; `fn_task_prompt_write` still saves `PROMPT.md` with a warning. Both are unchanged by this boundary.

**The edit/delete asymmetry is an intent decision, not a capability gap.** Task comments DO have edit and delete below the CLI (`store.updateTaskComment` / `store.deleteTaskComment`, reachable from the dashboard PATCH/DELETE routes and the UI); the CLI only knows `add`. No path in Fusion rewrites or deletes an already-stored comment, steering note, description, or memory record: task text is evidence, and remediation of the already-stored contaminated backlog is the operator's decision (the RUFU-294 shape: an appended corrective comment). The census is report-only by contract — it moves no column, changes no status, and writes nothing.

**Announcement surfaces.** A refusal or census finding reaches the operator where they already read: one deduped History line per affected card (`logEntryOnce`) and one idempotent mailbox notice per window (`sendMessageOnce`, `system:stored-text-charset:*` / `system:stored-text-nonlatin:*`), plus bounded run-audit rows (`task:stored-text-charset-refused`, `task:stored-text-charset-observed`, `task:stored-text-nonlatin-census`) whose metadata is ids, counts and fixed enums only — scanned prose, comment bodies and memory text never enter a row. CLI refusals print the sentence on stderr, exit non-zero and print neither success line; dashboard routes answer 400 via the bad-request helper, never 500, and a refused write produces no comment-delivery row.

Legitimate foreign-language content stays legal: every Latin letter (Slovak, Czech, French diacritics) and every script-less Common glyph (arrow, check mark, ellipsis, fraction) remains allowed, no script is ever banned outright, and the i18n locale set is pinned legal by the policy gate.

<!--
FNXC:StoredTextCharset 2026-12-18-14:37 (RUFU-1215):
This paragraph used to claim "human, dashboard, and HTTP/API writes" are deliberately unguarded.
That contradicted the shipped code: the single comment funnel (`addCommentImpl`) refuses
authored-origin comment text regardless of author kind, and the CLI and dashboard catchers turn
the refusal into an operator-visible 400/stderr sentence. Corrected to match the code, and the
open RUFU-1215 DECISION 1 question (human-authored comment population) is recorded without
pre-answering it.
-->

**Deliberately unguarded:** `fn_task_attach` and any file or binary payload; engine-internal log lines; and the character content of `fn_task_document_write`. The character guard is also independent of the task-title **shape** guard (a heading or multi-line paste is refused by `describeTaskTitleRejection`): a title can be shape-valid and character-invalid, and both must hold. Finally, nothing already stored is rewritten — repairing contaminated text that predates this guard is an operator decision.

**Authored comment text refuses regardless of author kind.** The comment/steering/update funnel (`addCommentImpl` and its delegate `addSteeringCommentImpl`, plus the rewrite seam `updateTaskCommentImpl`) refuses authored-origin text no matter who typed it: `fn task comment`, `fn task steer`, and dashboard-authored comments are all covered, and the routes answer 400 via the bad-request helper, never 500. Whether human-authored comments should be exempt is the open question RUFU-1215 flagged for the operator (the card's DECISION 1 said human-typed comments are never refused; the later directive made the refusal author-kind-independent); that decision is pending and belongs to a separate operator-ratified card, not to this boundary description.

**Comment provenance is a transport fact, never an author assertion (RUFU-1269).** Every comment and steering note carries an `origin` written ONLY by the writing surface at the store seam: the CLI derives it from its own shell environment and FAILS CLOSED — a pi or engine agent shell is `agent-shell`, `operator-terminal` requires a positive interactive-terminal proof (a real TTY on both standard streams, no agent marker), and anything else, including a shell that stripped the session-marker env vars without a terminal, is `unknown` (stripped markers alone prove nothing about who holds the keyboard; a shell that strips them AND allocates a pseudo-terminal still reads as `operator-terminal`, and the origin stays visible on the record, the audit row, and the card) — and the dashboard board routes stamp `board-http`. A request-body or `--author` value can never choose the origin, and the CLI's legacy `--via` flag stays inert. An agent shell cannot mint a human-authored note: `resolveCommentAuthor` already refuses an agent shell claiming a human or reserved author, so the origin and the author can never disagree. Out-of-workflow closure authorization reads this provenance instead of the author display: only `operator-terminal` and `board-http` comments pass, while a legacy comment row (which has no origin at all), an agent-shell/agent-session note, or an `unknown` origin refuses with `authorization-origin-unauthenticated` — a machine shell's note can never authorize a closure, and a card needing this closure must be asked for by an operator's own note on an authenticated surface. The CLI's `close-outside` transport refusal fails closed the same way: a live close runs only from a positive interactive terminal. Residual risk, stated honestly: `board-http` proves a holder of the board's shared bearer token, not a human — the dashboard has no login — so the origin is recorded on the closure record, the run-audit row, and the card's History line rather than trusted. The closed enum, its policy table, and the extension-schema ratchets live in `packages/core/src/types/task/task-log.ts`.

### Flags

- `--once` send one message and exit after first reply (or timeout)
- `--non-interactive` read full stdin to EOF as message body
- `--poll-ms <n>` override poll interval in milliseconds (default `1000`, or `FUSION_CHAT_POLL_MS`); sleeps never extend past the nearest reply deadline
- `--reply-timeout-ms <n>` set the per-reply deadline in milliseconds (default `60000`, or `FUSION_CHAT_REPLY_TIMEOUT_MS`)
- `--conversation-id <id>` override the default named mailbox conversation ID

### Examples

```bash
# Interactive chat session
fn chat agent-abc123

# One-shot message (positional content implies --once)
fn chat agent-abc123 "status update?"

# Scripted one-shot from stdin
printf "deploy report" | fn chat agent-abc123 --once --non-interactive
```

> Replies require a running engine for the same project (for example `fn` dashboard or `fn serve`).

## Mission lineage and task creation

`fn_task_create` and `fn_delegate_task` are available only in eligible non-execution sessions. A session executing a board task, including the durable Workflow Executor, implementation/retry, both workflow-step lanes, verification-fix, and spawned-child sessions, cannot create or delegate tasks. It records optional out-of-scope findings as `fn_task_done` completion recommendations, implements in-scope needs directly, and uses the honest blocked exit only for real external blockers. In autonomous no-task heartbeats and interactive/user-supervised non-execution sessions alike, `mission_lineage` is optional; `task_agent_mutation` category rules and exact-tool overrides decide whether creation is allowed, requires approval, or is blocked. Any supplied lineage must resolve to an approved mission, slice, and feature before persistence.

A valid active lineage can bootstrap the first task for a hand-authored `defined` feature. The feature is linked to that exact task and promoted to `triaged`; later autonomous scheduler work still requires a `triaged` or `in-progress` feature.

## Durable-agent identity lookup

Agent IDs are authoritative and are resolved directly within the current project before display-name matching. `fn_agent_show`, configuration tools, and `GET /api/agents/:id` therefore continue to address the requested record even when legacy durable agents share a display name.

Name-capable tools normalize display names by lowercasing and replacing non-alphanumeric runs with hyphens. A single durable match resolves normally; no match remains `not_found`. Multiple durable matches return `outcome: "ambiguous"` with the original query, normalized name, and lexically sorted `candidateAgentIds`. The dashboard shortname route returns the equivalent HTTP 409 payload with `code: "AMBIGUOUS_AGENT_NAME"`. Retry with one of the returned IDs rather than renaming, deleting, or guessing between records. Ephemeral/runtime rows do not make a durable display name ambiguous.

Startup reconciliation may encounter multiple rows carrying the same built-in workflow-role provenance. It deterministically keeps the oldest valid `createdAt` owner (then the lexical ID as a tie-breaker) and removes only the duplicate row's built-in provenance markers. It does not delete or rename either agent or transfer task links, hierarchy, runtime settings, permissions, instructions, or other operator configuration, so the records can remain intentionally ambiguous by display name and independently usable by ID.

## Agent configuration updates from agents

The `fn_agent_update` extension tool lets chat/extension callers update existing non-ephemeral agents in place instead of deleting and recreating them. It accepts `agent_id` plus any editable subset of:

- Identity fields: `name`, `role` (`triage`, `executor`, `reviewer`, `merger`, `engineer`, `custom`), `title`, `icon`, and `soul`.
- Instruction fields: `instructions_text`, `instructions_path`, and `heartbeat_procedure_path`.
- Hierarchy field: `reportsTo` as a manager agent ID/name; privileged CLI/user calls may pass `reportsTo: ""` to clear the manager.
- Heartbeat/runtime fields: `heartbeat_interval_ms`, `heartbeat_timeout_ms`, `max_concurrent_runs`, and `message_response_mode` (`immediate` or `on-heartbeat`). Runtime updates merge into the existing `runtimeConfig` and preserve unrelated keys. The idle-backoff fields `heartbeatIdleStreak` and `heartbeatLastNoWorkAt` (RUFU-268) are engine-owned bookkeeping for that agent's own ladder and are never an editable field here — setting an interval changes the base the ladder multiplies, it does not reset who is idling.

At least one update field must be provided. The tool rejects missing targets, ephemeral/runtime agents, self-targeting, string/number limit violations (`soul` 10,000 chars, `instructions_text` 50,000 chars, path fields 500 chars, heartbeat interval ≥1000ms, heartbeat timeout ≥5000ms, max concurrent runs ≥1), missing managers, self-manager assignments, and hierarchy cycles before mutating storage. Successful calls persist through one `AgentStore.updateAgent` call, so normal config revision history records the full edit.

Authorization is scoped to the org hierarchy. When the caller is an agent (`ctx.agentId` is present), the target must already be one of that caller's direct or indirect reports; self-targeting, peer/unrelated targets, and ancestors are rejected. Reparenting must stay inside the caller's subtree: the new manager may be the caller or one of the caller's direct/indirect reports, but not an unrelated agent or ancestor. Direct CLI/user calls that do not carry `ctx.agentId` are treated as privileged operator actions and may update any non-ephemeral agent, including clearing `reportsTo`.

The legacy `fn_agent_set_instructions` extension tool remains available for backward compatibility and narrower instruction-only edits. It accepts:

- `agent_id` — target agent ID or resolvable agent name.
- `instructions_text` — optional inline instructions; pass an explicit empty string to clear `instructionsText`.
- `instructions_path` — optional markdown file path; pass an explicit empty string to clear `instructionsPath`.

At least one instruction field must be provided. The legacy tool uses the same direct/indirect-report authorization model for agent callers and persists changes through `AgentStore.updateAgent`, so instruction edits are captured as normal agent config revisions.

### Agent config revision attribution (RUFU-1116)

Every `AgentStore.updateAgent` mutation records **who** changed the agent and **which knob** moved, in the immutable revision row (`project.agent_config_revisions`, jsonb `data`):

- `actor.surface` — a closed enum naming the calling seam the server derived: `dashboard`, `agent-tool`, `engine-heartbeat`, `engine-recovery`, `cli`, `seed`, `core-internal`, or `unknown` (the fail-closed default for a writer that names no actor). The surface is always derived from the receiving seam and never trusted from a request body, query parameter, or tool argument.
- `actor.agentId` — the acting agent id where one exists (a manager editing a report records the manager, not the subject).
- `actor.sessionId` — a run session id where one is already in scope (engine heartbeat touches carry their run id).
- `source` — derived from the surface, never hardcoded: `dashboard` maps to `user`; `agent-tool` to `agent`; `cli` to `agent` when an acting agent id is present and `user` for an agent-less operator call; `engine-heartbeat`/`engine-recovery` to `engine`; `seed`, `core-internal`, and `unknown` to `system`. A revision can only read `user` when a dashboard save or an agent-less CLI call authored it — an engine idle touch can never be labelled human. Rollback rows keep `source: "rollback"` and still record their actor.

`diffs` is recorded at the granularity of the key that actually changed inside object-valued columns: a heartbeat-interval edit is one entry naming `runtimeConfig.heartbeatIntervalMs` with two scalars, untouched sibling keys are absent, and a stale write that clobbers a sibling key shows that sibling as its own named entry. Rows written before this contract keep `source: "user"` and a whole-object `runtimeConfig` diff entry forever; readers must tolerate both shapes and never rewrite history. Actor material is identifiers only — never names, prompt text, or credentials.

### Manager evaluation tools

`fn_agent_read_evaluations` lets a manager read a named direct or indirect report's rating summary, commented ratings, reflection history, latest reflection, and performance summary. `fn_agent_evaluation_followup` records a 1–5 coaching rating for that same scoped report; the report reads the rating through its existing self-improvement loop. Agent callers may not target themselves, peers, ancestors, or unrelated agents. CLI/user calls without `ctx.agentId` are privileged operator calls and may read or record a follow-up for any durable agent. The follow-up remains subject to the normal agent action policy gate.

These tools complement, but do not replace, the existing self-only `fn_read_evaluations`: an agent's self-improvement cycle still reads only its own data. Use `fn_task_create` or `fn_delegate_task` to route implementation work discovered from feedback.

### Reading what an idle heartbeat costs

An admissible idle tick costs the agent one tool-less question rather than a briefing (RUFU-268), and that
question now records its own weight (RUFU-737). `HeartbeatMonitor`'s compact pre-flight turn persists the
exact bytes it sent — the constant `IDLE_PREFLIGHT_SYSTEM_PROMPT` head plus the candidate-id request — onto
its own run row's `systemPrompt` / `executionPrompt` fields, under the same 100,000-character truncation
the full heartbeat path uses, and writes the same `prompt-size` log line (`template: "idle-preflight"`).

Why that matters: `GET /api/agents/:id/prompt-sizes` derives every number it returns from
`length(data->>'systemPrompt') + length(data->>'executionPrompt')`. While the idle branch wrote neither
field, the wake type that had become cheap was the one row the surface reported as free — `0` chars — so
its cost was not merely invisible, it dragged down the mean drawn beside every real briefing. A `WORK`
or unavailable tick still persists exactly one prompt pair: the full briefing's, never the pre-flight's.

Two numbers, both readable without leaving the board:

1. **How many characters an idle wake ships.** The Agent detail view's prompt-size sparkline reads
   `GET /api/agents/:id/prompt-sizes`, and an idle row is now a small honest number instead of `0`. For
   the median over the idle population only, filter the rows by the reason the completion writes:

   ```sql
   SELECT percentile_cont(0.5) WITHIN GROUP (
            ORDER BY length(data->>'systemPrompt') + length(data->>'executionPrompt')
          ) AS median_idle_chars
   FROM project.agent_runs
   WHERE project_id = '<project-id>'
     AND data->>'agentId' = '<agent-id>'
     AND data->'resultJson'->>'reason' = 'idle_preflight_noop';
   ```

   The bound is a median under 5,000 characters. Measured against persisted rows in
   `packages/engine/src/__tests__/heartbeat-idle-preflight.test.ts`: `[682, 690, 714, 779, 995]` for 1/2/5/13/40
   offered candidate ids — median 714, worst case 995 (the head is 535 of it). If the query returns `NULL`,
   the agent has no idle rows, which is not the same finding as a large one.

2. **What share of the hour's prompt tokens the heartbeat lane spent.** One reader answers this, on the
   same page the operator already uses for cost: `GET /api/command-center/llm-telemetry?window=1h` returns
   `heartbeatPromptTokenShare`, and Command Center → Tokens renders it in the LLM hour grid. It sums the
   `usage_events` rows whose telemetry lane is `heartbeat` over the total prompt tokens in the window. The
   bound is under 10 %; read the panel rather than hand-rolling a second aggregation, because two
   definitions of a lane's spend is how two surfaces start disagreeing.

No packet capture is part of accepting either number: no DGX access, no `tcpdump`, no inference-host
inspection. Both are answers the running board gives itself.

## Agent Field Parity Matrix

Every first-class editable agent field has a defined create/edit/import/template behavior. This ensures consistent round-tripping across all surfaces.

### Agent Model Fields

| Field | Create | Edit | Import | Notes |
|-------|--------|------|--------|-------|
| `name` | ✓ | ✓ | ✓ (from manifest) | Unique identifier |
| `role` | ✓ | ✓ | ✓ (mapped from manifest) | Agent capability |
| `metadata` | ✓ | ✓ | ✓ | Arbitrary key-value data |
| `title` | ✓ | ✓ | ✓ (from manifest) | Job title/description |
| `icon` | ✓ | ✓ | ✓ (from manifest) | Emoji or icon identifier |
| `imageUrl` | ✗ (set by avatar upload endpoint) | ✓ | ✗ | Uploaded avatar image URL (`/api/agents/:id/avatar`) |
| `reportsTo` | ✓ | ✓ | ✓ (from manifest) | Parent agent ID |
| `runtimeConfig` | ✓ | ✓ | ✗ | Heartbeat/budget config |
| `permissions` | ✓ | ✓ | ✗ | Capability flags |
| `permissionPolicy` | ✓ | ✓ | ✗ | Runtime action-gating policy for permanent and ephemeral agents (project default/fallback: `unrestricted`) |
| `instructionsPath` | ✓ | ✓ | ✗ | File-backed instructions path |
| `instructionsText` | ✓ | ✓ | ✓ (from manifest `instructionBody`) | Inline instructions |
| `soul` | ✓ | ✓ | ✗ | Personality/identity description |
| `memory` | ✓ | ✓ | ✓ (from manifest) | Per-agent accumulated knowledge |
| `bundleConfig` | ✓ | ✓ | ✗ | Structured instruction bundle |

### Agent Companies Manifest Fields

| Manifest Field | First-Class Agent Field | Fallback |
|---------------|------------------------|----------|
| `name` | `name` | — (required) |
| `title` | `title` | — |
| `icon` | `icon` | — |
| `role` | `role` (mapped to AgentCapability) | `custom` |
| `reportsTo` | `reportsTo` | — |
| `instructionBody` | `instructionsText` | — |
| `memory` | `memory` | — |
| `skills` | `metadata.skills` | — (additive forced skills; cannot re-enable a project `-`-disabled skill) |

## Permission Policy Presets (Permanent and Ephemeral Agents)

`permissionPolicy` is a first-class persisted policy contract for **runtime action gating**, separate from role/capability authorization and separate from dashboard persona presets.

Built-in preset catalog:

- `unrestricted` (default) — all v1 runtime action categories are `allow`
- `approval-required` — all v1 runtime action categories are `require-approval`
- `locked-down` — all v1 runtime action categories are `block`

V1 runtime action categories:

- `git_write`
- `file_write_delete`
- `command_execution`
- `network_api`
- `task_agent_mutation`
- `review_gate_bypass` (FN-7728; governs the `fn_task_bypass_review` merge-gate override — the `unrestricted`/grant-all preset overrides it to `require-approval` instead of `allow`, stricter than the uniform preset disposition)
- `file_scope` (FN-7737; governs the `fn_task_file_scope_add` File Scope additional-approval action — stays on the UNIFORM per-preset disposition, so `unrestricted`/grant-all resolves it to `allow` like every other plain category)
- `none` (classifier-only read-only result; never stored as a policy rule key)

`permissionPolicy` uses the sensitive categories above (everything except `none`) plus optional exact `toolRules`, with the FN-3545 disposition contract:

- `allow`
- `block`
- `require-approval`

Exact tool overrides are stored as `toolRules: { [toolName]: disposition }` on either a per-agent `permissionPolicy` or the project `defaultAgentPermissionPolicy`. They apply before category rules, so a policy can block one governed tool such as `fn_task_create` while leaving the broader `task_agent_mutation` category set to `allow` for `fn_task_update` or workflow tools.

### Runtime gate v1 mapping (per tool invocation, all agent lifetimes)

The engine classifies tool calls by behavior (not namespace alone):

- `file_write_delete`: built-in `write` / `edit`, plus direct filesystem attach helpers like `fn_task_attach`; low-risk coordination/registration writes such as `fn_task_document_write` and `fn_artifact_register` are handled by the coordination-exempt/read-only allow-lists below rather than this category. `fn_artifact_retract` is on both allow-lists too, and it is NOT low-risk - it is there because it is a tombstone write that mutates no card and because `classifyPermanentAgentToolCall` recognizes only the read-only set or an `fn_(list|show|get|read|browse)_` prefix, so an unclassified `fn_*` artifact-mutation tool would fail safe to `require-approval` and an agent mid-incident could not withdraw its own false evidence
- `command_execution`: built-in `bash` when not classified as mutating git, plus fn tools that run bounded subprocess flows such as `fn_run_verification`
- `git_write`: mutating git shell commands run via `bash`
- `network_api`: external/network-facing tools (for example `fn_research_run`, `fn_research_cancel`, `fn_web_fetch`, `worktrunk_install`; `fn_research_retry` is permanent-agent network-classified and remains action-gate read-only/exception behavior)
- `task_agent_mutation`: task/agent/workflow mutation tools (for example `fn_update_agent_config`, `fn_task_pause`, `fn_spawn_agent`, `fn_task_create`, `fn_task_update`, `fn_task_promote`, `fn_task_refine`, and workflow mutators such as `fn_workflow_create`, `fn_workflow_update`, `fn_workflow_delete`, `fn_workflow_settings`, `fn_workflow_select`; action-gate-only task coordination tools like `fn_delegate_task`, `fn_task_import_github`, and `fn_task_import_github_issue` use this category in action-gate evaluation)
- `review_gate_bypass` (FN-7728): the operator-only `fn_task_bypass_review` merge-gate override, classified via the shared `REVIEW_GATE_BYPASS_FN_TOOLS` set in `gating-classifications.ts` so both gate paths agree; never falls back to `task_agent_mutation` or the unrecognized-tool exempt fallback.
- `file_scope` (FN-7737): `fn_task_file_scope_add`, the tool an executing agent uses to extend its task's declared `## File Scope` beyond the initial spec at runtime, classified via the shared `FILE_SCOPE_FN_TOOLS` set in `gating-classifications.ts` so both gate paths agree; distinct from `task_agent_mutation`/`file_write_delete` and never falls back to the unrecognized-tool exempt fallback.
- Dashboard permission editors now show per-category example tools sourced from `AGENT_PERMISSION_POLICY_CATEGORY_TOOL_EXAMPLES` in `@fusion/core`, exact-tool override controls, plus a read-only exempt-tools panel for coordination/messaging bypass tools.
- `none`: positively recognized read-only tools (`read`, `grep`, `find`, `ls`, list/show/get-style `fn_*` tools, plus permanent-agent coordination helpers like `fn_delegate_task`, `fn_task_import_github`, and `fn_task_import_github_issue`). Artifact tools mirror `fn_task_document_write` in the shipped allow-lists: `fn_artifact_register`, `fn_artifact_list`, `fn_artifact_view`, and `fn_artifact_retract` are present in `READONLY_FN_TOOLS` and `COORDINATION_EXEMPT_TOOLS`, so registration is treated as coordination/registry publication instead of a broad mutation approval. `fn_artifact_retract` is the one member of that four that is NOT low-risk; it is listed because `classifyPermanentAgentToolCall` recognizes only this set or an `fn_(list|show|get|read|browse)_` prefix, so an unclassified artifact-mutation tool fails safe to `require-approval` and an agent mid-incident could not withdraw its own false evidence (see the `file_write_delete` bullet above).

`bash` git-write heuristic in v1:

- Mutating git operations include: `git add`, `commit`, `merge`, `rebase`, `cherry-pick`, `am`, `apply`, `stash`, `tag`, `push`, `reset`, `rm`, `mv`, `clean`, `worktree add/remove`, `checkout -b`, `switch -c`, `pull --rebase`, `restore --staged`, and branch/remote mutation forms.
- Read-only git operations include: `git status`, `diff`, `log`, `show`, `rev-parse`, `branch --show-current`, `branch` listing, and `remote -v`.

Unknown/unclassified tool fallback:

- In permanent-agent sessions, unknown tools default to `require-approval` (fail-safe).
- Category `none` only yields `allow` when the tool is positively recognized as read-only.
- Internal Fusion runtime coordination tools (heartbeat completion, logs, documents, messaging, structured user questions via `fn_ask_question`, evaluations, identity reflection, memory bookkeeping, and read-only discovery) are exempt by design and always allowed so permanent-agent heartbeats can complete. Exact `toolRules` do not make these heartbeat-critical tools configurable. `fn_task_create` is governed as `task_agent_mutation` in both action-gate and permanent-agent evaluation because it creates task rows; delegation/import tools remain governed in action-gate evaluation while the permanent-agent classifier still treats them as positively recognized `none` coordination primitives. Task field/status mutation via `fn_task_update` is also governed as `task_agent_mutation`.
- Operators can reload the in-memory exempt-tool registry at runtime via `POST /api/action-gate/reload` (optional body `{ "tools": string[] }`) to apply exemption-list updates without restarting the engine process.
- Canonical tool classification/exemption sets live in `packages/engine/src/gating-classifications.ts` and are shared by both action-gate paths.

Approval pause/resume lifecycle (FN-3548):

- Permanent-agent gating short-circuits `block` and `require-approval` actions before tool execution and returns structured non-success tool results.
- For `require-approval`, the engine creates/reuses a durable approval request and pauses execution with canonical `pauseReason: "awaiting-approval"`.
- If task-backed, the owning task is paused (`Task.paused=true`, `pausedByAgentId=<requester>`); the requesting agent is paused (`state="paused"`, `pauseReason="awaiting-approval"`). The task-detail **Paused by agent** indicator is context only: operators may still manually pause or unpause an agent-assigned task, and unpause clears the task pause latch.
- FN-7608: for `TaskExecutor`-backed sessions, a `wait-for-approval` gate outcome does more than mark the task/agent paused in the store — it actually suspends the in-flight executor session. `TaskExecutor.buildActionGateContext()`'s `pauseForApproval` fires `awaitAbortInFlightTaskWork(taskId, "awaiting-approval:...")` (fire-and-forget, not awaited inline, to avoid a self-deadlock against the tool call that triggered it) so the running LLM turn is aborted rather than continuing to probe for ungated workarounds. `wrapToolsWithActionGate()` invokes `pauseForApproval` on both the newly-created-request path and the reused-pending path (a repeated identical gated call reuses the pending request via `approvalDedupeKey` and still triggers the pause/suspend). Both canonical executor prompts (engine `EXECUTOR_SYSTEM_PROMPT`, core `EXECUTOR_PROMPT_TEXT`) carry a byte-identical carve-out stating that waiting on a pending approval is a legitimate turn end and that re-issuing the gated call, probing read-only equivalents, or routing around the block via other tools is forbidden. Heartbeat-driven sessions have no persistent in-flight session object to abort (each tick is a short bounded cycle), so pausing the task/agent there is already sufficient.
- Dedupe semantics by `approvalDedupeKey`: `pending` reuses the same request, `approved` allows exactly one execution and then marks request `completed`, `denied` stays blocked, `completed` requires a fresh request.
- HTTP decision endpoint resumes best-effort: `POST /api/approvals/:id/decision` with `{ decision: "approve" | "deny", comment? }` unpauses matching task/agent when they are paused for `awaiting-approval`.
- Approval API surface: `GET /api/approvals` (supports status/limit/offset and returns `{ requests, total, pendingCount }`), `GET /api/approvals/:id` (includes request context + audit/history), `POST /api/approvals/:id/decision`.
- Dashboard mailbox is the primary v1 resolution surface: approvals appear in the mailbox **Approvals** tab with pending/history views and inline approve/deny controls for pending requests.
- Dashboard mailbox entry points (Header/Mobile nav) display pending-approval indicators so waiting approvals are visible before opening Mailbox.
- Agents list/board cards and Agent Detail summary display per-agent `pendingApprovalCount` badges to show which agents are blocked by waiting approvals.

Agent provisioning approvals (`agent_provisioning` category):

- `fn_agent_create` / `fn_agent_delete` can return `pending_approval` under `projectSettings.agentProvisioning` policy (`approvalMode`, trusted roles/IDs, `alwaysApproveDelete`). `fn_agent_update` is an in-place configuration edit for existing agents, so it uses org-hierarchy authorization and `AgentStore.updateAgent` revision auditing rather than the create/delete provisioning approval policy.
- Dashboard surface: Project Settings → Agent Permissions → **Agent Provisioning Approvals** editor (project-scoped only).
- Approval request is persisted with provisioning context (`tool` + `params`) and visible in mailbox/API approval queues.
- Dashboard/API decision route `POST /api/approvals/:id/decision` executes deferred provisioning on `approve` via engine dispatcher (`executeApprovedAgentProvisioning`) and never executes on `deny`.
- Decision handling emits run-audit mutations: `agent:create:{requested,approved,denied}` and `agent:delete:{requested,approved,denied}` using original request task/run/requester linkage.
- Malformed provisioning context or failed execution returns 500 from the decision route (no silent approval).

Resolver decision table (`resolveAgentProvisioningPolicy`):

| matchedRule | decision | Notes |
| --- | --- | --- |
| `missing-caller` | `deny` | Caller context missing. |
| `privileged-caller` | `allow` | Bypasses trust checks and `alwaysApproveDelete`. |
| `approval-mode-never` | `allow` | Global short-circuit, including deletes. |
| `delete-always-approve` | `require-approval` | Default delete behavior when not short-circuited. |
| `trusted-agent-id` | `allow` | Exact caller ID allowlist match. |
| `trusted-role` | `allow` | Case-insensitive role allowlist match. |
| `approval-mode-trusted-only` | `require-approval` | Untrusted fallback in default mode. |
| `approval-mode-always` | `require-approval` | Approval always required unless privileged/never mode. |

FN-3973 follow-through: `spawn_agent` evaluation is complete; governance remains in action-gate `task_agent_mutation` (ephemeral runtime lifecycle), not durable `agentProvisioning`.

Default and legacy fallback behavior:

- New **non-ephemeral/permanent** agents persist a normalized `permissionPolicy` using preset `unrestricted` when not explicitly provided.
- New and existing ephemeral/runtime task-worker agents may store an explicit `permissionPolicy` and canonical `permissions` grants.
- Legacy permanent-agent rows missing `permissionPolicy` resolve to the same effective `unrestricted` policy at read time (no eager migration required).
- Legacy ephemeral/runtime task-worker rows missing `permissionPolicy` are not backfilled on disk; runtime sessions inherit the project `defaultAgentPermissionPolicy` (or `unrestricted` when no project default is configured).
- Fallback `executor-FN-*` task workers without a stored agent row use a stable synthetic actor and the same project-default policy, so exact `toolRules` such as `fn_task_create: block` apply consistently.

Separation of concerns:

- `permissions` capability flags (plus role defaults) determine what an agent is conceptually authorized to do (for example, `tasks:assign`, `agents:create`).
- `permissionPolicy` determines how sensitive runtime actions are gated (`allow`, `block`, `require-approval`) once the capability path is in play. `require-approval` creates an approval request with the permanent or ephemeral actor identity, pauses the associated task safely, and resumes through the existing approval lifecycle.
- Dashboard persona presets (`packages/dashboard/app/components/agent-presets/`) are UI templates for identity/behavior and are **not** the source of truth for permission-policy enforcement.

### Task wedge operator notifications

When a task is terminally blocked (for example, by a merge gate, exhausted execution retries, or a completion blocker), Fusion posts a system message to the dashboard mailbox and sends a `task-wedged` notification through configured providers. Self-healing declines alert only when their proof shows no live session, no recent activity, and no intentional pause or auto-merge-off hold. Before delivery, Fusion revalidates the live row: progressing (including `reviewing`), paused, auto-merge-off, deleted, archived, and complete-lane rows do not alert. The message identifies the task, bounded reason/gate when known, and a recovery action. The active/resolved episode is persisted with the task, so it is sent once per active reason across service restarts; retrying or otherwise restoring progress clears the episode, so a later recurrence is visible again.

For an unclassified generic `terminal-failed` park, Fusion first uses a small durable automatic-recovery budget rather than immediately paging an operator. While retries are owed, all failure-alert channels are withheld. Budget exhaustion produces one confirmed terminal-failure escalation; turning automatic recovery off emits a reason-tagged drain alert without discarding remaining retries, so turning it back on resumes recovery. An operator Retry starts a fresh budget; success, archive, and deletion clear it automatically. Agent-initiated retry intentionally does not mint a fresh budget. A spent budget can also expire after its age bound only when a later foreign row write proves the episode moved on.

### Retry refusal contract for in-review merge-retry stalls (RUFU-1102)

The chat `fn_task_retry` tool refuses a card that stalled as an in-review merge retry (in-review lane, owned `status` null, every step done or skipped) with a named cause, never a bare failure. The refusal answers from core's closed `MergeRetryAdmissionRefusalCode` set: `merge-queued-or-active`, `merge-ownership-unavailable`, `review-state-changed`, `review-recovery-unavailable`, `reset-provider-unwired`, `reroute-provider-unwired`, `not-an-in-review-merge-retry`, and `auto-merge-disabled`. Two rules govern the whole contract:

- **A refusal is observable, never silent.** Every refusal arm writes one window-deduplicated History line on the card and one bounded `task:merge-retry-admission-refused` run-audit row (FN-9175), so an operator can always read why a retry did not advance the card. The row carries `taskId`, `reasonCode`, `source`, `column`, and the two provider-wired booleans `resetProviderWired` / `noVerdictProviderWired`; the refusal sentence, findings, and error text stay on the card, never in the row. A refusal never writes `Task["stallReason"]`, never calls `updateTask` / `updateTaskAtomic` / `moveTask`, performs no release work, and adds no dependency edge.
- **A wiring gap is never dressed as merge authority.** The motivating defect was a chat host that failed to forward the engine-owned merge-recovery callback, so the card was told merge ownership was unavailable when the real cause was a missing callback. The missing-callback arms are now the named host-wiring classes `reset-provider-unwired` and `reroute-provider-unwired`, and every dashboard chat host builds the toolset through `deriveMergeRecoveryProviders(engine)` and spreads the result, so a host that forgets a provider fails `pnpm typecheck` instead of shipping the false verdict. The board restart route narrates its unwired no-verdict fence skip on the card for the same reason.

The full event contract, the code set, and the pinning tests are documented in [docs/run-audit.md](run-audit.md) under "The in-review Retry refusal that blamed merge authority (RUFU-1102)"; this event is deliberately outside the curated delivery-pipeline catalogue.

### CLI agent permission prompts and notifications

CLI-agent adapters keep their own autonomy posture and tool-permission handling separate from permanent-agent `permissionPolicy`. When an adapter reports a permission/input prompt (`PermissionRequest`, `Notification`, or a conservative approval-prompt heuristic), the CLI session moves to `waitingOnInput`; the dashboard shows the session banner, and Fusion dispatches the `cli-agent-awaiting-input` notification event through enabled ntfy/webhook providers. Repeated waiting events for the same CLI session are de-duplicated before provider delivery, while the in-app banner continues to reflect the live session state.

### System-Managed Fields (Not User-Editable)

These fields are managed by the engine and cannot be directly edited:

- `id` — Auto-generated unique identifier
- `state` — Agent lifecycle state (managed by engine). Non-ephemeral agents default to `active` on creation; ephemeral/task-worker agents default to `idle`.
- `taskId` — Current working task (managed by scheduler)
- `totalInputTokens` / `totalOutputTokens` — Token usage totals (managed by engine)
- `createdAt` / `updatedAt` / `lastHeartbeatAt` — Timestamps (managed by system)
- `lastError` — Last error message (managed by engine; cleared after successful recovery runs)
- `pauseReason` — Reason for paused state (managed by engine)

### Stale Task Link Sanitization

The `taskId` field is suppressed in API responses when the linked task reaches its workflow's Complete column or is soft-deleted. This prevents stale "working on" UI indicators for agents whose assignment is no longer active.

**Terminal task state:**
- Any column carrying the workflow `complete` trait (`done` in the built-in fallback)

**Affected API endpoints:**
- `GET /api/agents` — `taskId` is omitted from agents with terminal linked tasks
- `GET /api/agents/:id` — `taskId` is omitted when the linked task is terminal
- `GET /api/agents/stats` — `assignedTaskCount` excludes agents with terminal linked tasks

**Non-terminal task statuses (taskId is preserved):**
- `planning`
- `todo`
- `in-progress`
- `in-review`

**Graceful degradation:**
- If task lookup fails (e.g., task deleted), `taskId` is preserved in the response to avoid false negatives
- The underlying `taskId` is NOT modified in storage — only the API response is sanitized

**Performance notes:**
- Task-link sanitization now uses `TaskStore.getTaskColumns(ids)` for one batched status lookup instead of per-task `getTask()` hydration.
- `GET /api/agents/stats` now uses `AgentStore.getRunStatusCounts()` to aggregate completed/failed run totals in one grouped query (no per-agent `getRecentRuns()` loop).

### Update-Only Fields

These fields can only be set during update (not on create):

- `pauseReason` — Why the agent is paused
- `lastError` — Last error message (cleared when the agent successfully recovers)
- `totalInputTokens` — Accumulated input token count
- `totalOutputTokens` — Accumulated output token count

## Execution Ownership for Assigned Agents

When a task sets `assignedAgentId` to a **durable (non-ephemeral)** agent, that same agent is used as the active execution owner during runtime execution.

Behavior:
- Fusion links the durable agent's `taskId` to the running task for execution visibility
- No synthetic `executor-FN-*` task-worker agent is created for that run
- On completion/error, the durable agent's execution task link is cleared (the durable record is preserved)

Fallback behavior remains unchanged:
- Unassigned tasks still use runtime-managed `executor-FN-*` task-worker agents
- Missing assigned agents, or assigned agents that are ephemeral/runtime-managed, fall back to task-worker execution ownership

Execution-ownership sync intentionally avoids assignment-trigger side effects (`agent:assigned` wakeups) that are intended for control-plane delegation.

### Ownership transfer is atomic with the live execution session (RUFU-260)

Re-assigning or un-assigning a card that already has a live execution session used to leave three surfaces inconsistent at once: the card kept running with no accountable owner, the previous owner's session kept writing to the card's worktree, and the previous owner's heartbeat kept waking with the OLD card as its goal and the OLD card's worktree as its cwd. Ownership transfer is now event-driven and teardown-gated.

**The event.** `TaskStore.updateTask` is the sole emitter of the typed `task:assignee-changed` event (`{ taskId, previousOwnerId?, newOwnerId? }`, ids only). It fires after the row write, only when `assignedAgentId` actually changed, so a same-value write and a creation-time assignment stay silent. Every durable transfer surface — dashboard assign/reassign/unassign routes, `assign_agent`/`update_task` agent tools, `fusion task assign`, and `claimTask` — funnels through that one write path; surfaces must not add a second write path or re-emit the event. Listener dispatch is isolated at the emit site, so a throwing subscriber can never undo a committed write.

**What the engine aborts.** The executor's lifecycle wiring (`packages/engine/src/executor/wire-executor-lifecycle.ts`) subscribes to the event and, when the card had a previous owner, disposes that owner's live surfaces through the single existing abort seam: every child process is terminated and the in-flight session work is aborted via `awaitAbortInFlightTaskWork(taskId, "assignee-transfer")`. Provenance stays `engine-abort` with `abortSource = abort-in-flight:assignee-transfer`; `userCanceled` is deliberately NOT set, because hard-cancel provenance belongs to the operator Move-Task contract. The one deferral: when the live session is staffed by a column-agent principal that IS the previous owner (`activeSessions[taskId].lastEffectiveColumnAgentId`), the column binding — not the stale assignee field — governs that session, so the abort is deferred to the column-agent watcher instead of killing bound work.

**The blast-radius limit.** An ownership change is not a card-level stop, so the teardown must not kill work the previous owner never owned. When the card sits in a **review lane** and a prompt-lane (workflow-step) session is live, that session is left standing: not aborted, not disposed, not unregistered. Review gates are staffed by the reviewer lane — a different principal from the assignee — and a card cannot leave the review lane on its own, so a transfer arriving mid-review is business as usual rather than a rare race. Killing that session would silently destroy a required pre-merge gate: an interrupted review emits no structured verdict, the gate lands in "failed before producing a verdict" state, and only an operator bypass can clear it. The lane question is answered from workflow **traits** (`resolveReviewColumns`, so a renamed `in-review` still counts), never a column id, and an unresolvable lane preserves the session rather than gambling on the gate. In a WIP lane the live prompt session belongs to the previous owner's own implementation turn, so it is aborted like any other surface. `awaitAbortInFlightTaskWork` reports what it killed and what it preserved (`abortedSurfaces` / `preservedSurfaces`), and the audit row records `reviewLaneSessionPreserved`.

**The ordering guarantee.** The teardown is published into `trackTaskDisposal`, which mirrors it into the per-task **disposal barrier** (`packages/engine/src/executor/task-disposal-barrier.ts`, one writer, many readers). The heartbeat wake awaits `awaitTaskDisposalBarrier(taskId)` immediately before its single `acquireTaskWorktree` call, so a wake — including the NEW owner's — cannot acquire the card's worktree until that card's tracked teardown has resolved. A barrier that grows while a wake is parked extends the wait (no lost wake-up), a rejected teardown still releases it, and there is deliberately no timeout escape hatch, sleep, or poll loop: waiting is the only behavior. Because the barrier is published from `trackTaskDisposal`, every existing and future disposal call site is barrier-visible by construction, and the heartbeat lane keeps no parallel record of in-flight teardowns.

**What the previous owner's wake does.** A wake carrying an explicit task and `source === "assignment"` re-reads the card after the barrier clears. If the card is gone, or its `assignedAgentId` is no longer this agent, the wake completes with reason `assignee-changed-before-acquisition` and never acquires a worktree, never adopts that card's cwd, and never sets the agent's goal — the agent's own current task stays the goal. The heartbeat trigger scheduler likewise drops a pending assignment for a card whose ownership moved since it was enqueued, and per-(agent, goal) dedup means a goal that already has an in-flight run gets that run's identity back instead of a second concurrent session. Review-dispatch wakes (a non-assignee reviewer) are untouched: ownership drop is keyed on the assignment source, never on a blanket explicit-task guard.

**No new lifecycle authority.** Heartbeat and agent lanes gained none of the move/pause/re-claim power this fix observes. There is no `moveTask` call site in the transfer path, no re-claim, no pause, and no change to `autoMerge` or user-pause semantics — the lane only declines to start work it no longer owns, and the durable column remains owned by the executor/merge lanes. Each teardown records one bounded run-audit row (`task:assignee-transfer-abort`, ids/outcomes only — see `docs/run-audit.md`), so "why did this agent's session die mid-card?" is answerable from the audit feed without any prose in metadata.

**Lane-capability revalidation at wake (RUFU-272).** A heartbeat wake that arrives carrying an explicitly assigned card re-runs the *same* bind verdict that the binding primitive applies (`evaluateImplementationTaskBind`, evaluated against the card's **workflow-resolved implementation lanes**, so renamed/custom boards are first-class). If the lane is capability-ineligible for the card — e.g. an audit-only reviewer (`assignmentPolicy: "none"`) that was bound before its policy was set — the wake **declines this dispatch**: it logs the named reason, records one bounded `task:lane-capability-declined` audit row (10-minute cooldown per lane/card/policy), and falls through to inbox/auto-claim exactly as an unbound lane would. Decline is never an unbind: the wake path mutates no binding, and it absolutely skips cards that are paused/user-paused, carried by a live session or another live heartbeat run, or unreadable (the gate fails open to pre-existing behavior).

**A terminal-until-human park is refused the wake itself (RUFU-648).** The two mechanisms above are different and must not be merged in reading: the skip-list is a list of *suppressions*, so a card matching it is not declined — it falls back to the pre-existing wake and still runs. A card carrying `externalBlock.origin: "operator-closure"` is therefore handled strictly *before* that list, by dropping the resolved `taskId` so the wake neither runs the card nor declines the lane, then falls through to inbox/auto-claim like an unbound wake. It runs no decline ceremony at all: `task:lane-capability-declined` asserts that the **lane** is unable, which is false here (the lane is fine, the card is finished), and its implementation branch ends by trying to release the card into Workflow Executor admission — a second door into admission around a disposition whose whole content is that only a human opens it. It also writes nothing per wake (no History line, no audit row, no move, no unbind), so the refusal cannot itself become per-heartbeat churn; the binding stays put for `reconcile-lane-capability-misbind`, the only mutation owner. A fresh operator comment on a parked card earns no session either, which is the point: the operator's two doors — Retry on the Blocked panel, or closing the card — both clear or retire the fence first. See **Operator closure park** in `docs/run-audit.md`. The mutation owner is the self-healing sweep `reconcile-lane-capability-misbind` (registered after the agent-link mirror sweeps): it re-binds stranded cards via the `TaskStore.updateTask(..., { assignedAgentId })` assignment seam only — branch, worktree, and step progress preserved, no lifecycle column move — choosing among lanes that are auto-eligible for the card (deterministic order: idle first, then id), and when no eligible lane exists it freezes the card **once** with the named `lane-capability-mismatch` external-block decline (resumable through the ordinary external-block resume surface) instead of looping silently. See `docs/solutions/reliability/implementation-card-bound-to-audit-only-lane.md`.

<!--
FNXC:ReviewerWakeCandidacy 2026-12-19-15:41 (RUFU-1138):
The exclusion bullet below mirrors `isReviewWakeCandidate`: five implemented exclusions plus fail-open unknowns.
A reviewer-run row is written by the dispatch sweep and settled by a decline, never required for admission.
-->
**Reviewer candidacy is the second question at that one seam (RUFU-369).** Capability answers whether a lane may ever
touch a card of this kind; it cannot answer whether *this card owes this lane work now*, and conflating the two is what
burned whole reviewer sessions on cards that could not carry an open `code-review` gate (RUFU-350: `done`, landed, gate
already approved; RUFU-365/RUFU-366: `todo`, every step `pending`, `No commits expected: true`). Wake-time bind
revalidation is therefore the single wake-admission owner for reviewer lanes too, through `evaluateWakeTaskBind`
(`packages/engine/src/agents/wake-bind.ts`), and it runs on **every** provenance that resolves `agent.taskId` —
`assignment`/`on_demand` carries, `timer` wakes that read the stored bind, and `automation`/`routine` sweep wakes — so a
mis-bound reviewer cannot be re-woken every tick on a bind the seam already refused. The rule set is deliberately narrow:

- Only a **reviewer-only** lane is put through candidacy. A lane that can also execute (`reviewer` + `executor` or
  `engineer`) is never candidacy-declined and pays no extra store read, because refusing those lanes is the RUFU-682 /
  SANE-484 over-refusal shape that silences legitimate review dispatch.
- Exclusions, each resolved before any session opens: the card's column is not a review-class lane of its own workflow
  (a terminal lane and a plan-only fast lane waiting on human plan approval are instances of this conjunct),
  `isCodeReviewExcluded(task)` (review level 0 or an explicit `enabledWorkflowSteps` list omitting the code-review
  group), `noCommitsExpected: true`, a recorded `code-review` verdict (a verdict is an exclusion, never a wake reason;
  the merge-authority-accepted stale-callback waiver is described in `docs/architecture.md`), or the
  `nothing-to-review` delivery census (RUFU-1263; see `docs/architecture.md` for its mechanism). An unreadable workflow
  yields `{ known: false }`, and an unanswerable census pushes no fact; both fail open. Admission is the absence of all
  five exclusions. The review-class column is resolved from the card's own workflow, so renamed boards are first-class.
  The reviewer-run ledger is opened by the dispatch sweep and settled by a decline, never required for admission.
- A wake carrying genuinely new comment evidence, and any `automation` wake, is never candidacy-declined — comment
  delivery stays delivered and the review-dispatch sweep's own dispatch is never swallowed by the seam that guards it.
- A withheld wake reuses the RUFU-272 decline mechanics with `code: "review-candidacy-mismatch"` and mutates nothing: no
  `moveTask`, no `status: "failed"`, no strike, no durable unbind. Shared verdict/exclusion predicates live in
  `packages/core/src/workflows/review-verdict-state.ts`, which the review dispatch sweep consumes too, so the two cannot
  disagree about what a verdict means.

**The wake delta states only what this wake verified.** The previous run's stored context snapshot is labelled
`Carried comment context` and is never re-advertised as new; a carried comment-id list is dropped from the persisted run
snapshot so the next wake cannot read yesterday's comments back as fresh. A heading that says "N new comments" is now
produced only from ids re-derived this wake, and no wake sentence asserts an open review gate — the seam either verified
candidacy or never opened a session.

**A review-lane refusal settles the attempt it refused (RUFU-682).** A review-lane card is implementation-class at wake time (a review
is a workflow-node run, so the implementation-lane verdict applies), which means a reviewer-only lane — the shape every reviewer agent
on a default board has — refuses every review dispatch its own sweep opens. Left at that, the ledger row stayed `running` with no session,
reconciliation closed it as `engine-lost:`, that prefix was exempt from the attempt budget, and the sweep re-dispatched forever: measured
2026-10-15: four cards sat in `in-review` accumulating declines (`VLLM-089` at attempt 387 with 336 dispatch lines by 17:39 UTC, `VLLM-104`,
`RUFU-343`, `SANE-484`), and not one of them ever produced a reviewer session. The decline now closes that attempt as
`lane-capability-declined:<assignmentPolicy>/[<roles,…>]` (measured live: `auto/[reviewer]`), the sweep reads that witness as a recorded refusal,
classifies the card `capability-declined`, names it once per card per policy episode on the card's History, and routes no further dispatch to that
binding — no park, no error, no lifecycle move, and a distinct count from `reviewer-busy`, because "the only lane I can route to refuses this
class" is a different operator problem than "the reviewer is occupied". Editing the lane's **roles** or its `runtimeConfig.assignmentPolicy`
changes the recorded signature, which retires the refusal and re-arms dispatch on the next tick; the binding is not in the signature, so
changing it alone does not re-arm. Confirmed in production the evening it shipped: `[heartbeat] Agent <lane> refused the review attempt on
RUFU-343; the review lane will not re-dispatch this binding until its lane capability changes`, then
`[ReviewDispatchSweep] capability-declined: RUFU-343 (attempts=74) — no reviewer work dispatched`, with the attempt count frozen at that value.
Pinned by `packages/engine/src/__tests__/review-lane-capability-refusal.test.ts` and its `.pg` counterpart.

### Running-state invariant for assigned durable agents (FN-4249)

Invariant: a durable agent must not remain `state="running"` while its linked task is outside `in-progress` (especially `todo` + `status="queued"`).

Layered enforcement:
- **Scheduler rollback (`packages/engine/src/scheduler.ts`)**: when overlap gating requeues a todo task to `status="queued"`, scheduler immediately rolls back any running agent linked through `executionTaskId` to `state="active"` and clears the execution-task link.
- **Heartbeat reconciliation (`packages/engine/src/agent-heartbeat.ts`)**: `reconcileOrphanedRunningAgents()` repairs persisted `state="running"` drift when no active run exists, or when a persisted active run is untracked and older than `heartbeatTimeoutMs × 3` (work-budget grace; see inline FN-4278/FN-4255 comment near that check).
- **Heartbeat scheduler stale-run reap (`packages/engine/src/agent-heartbeat.ts`)**: `HeartbeatTriggerScheduler.maybeReapStaleActiveRun()` repairs stale persisted `status="active"` heartbeat runs using `heartbeatTimeoutMs × heartbeatRepairStaleMultiplier` (default multiplier `2`).
- **Self-healing reconciler (`packages/engine/src/self-healing.ts`)**: `recoverAgentsRunningOnInactiveTasks()` and `recoverStaleHeartbeatRuns()` use task-column mismatch checks plus PID/young-run/age guards (including the 6h stale active-run max age) rather than a simple timeout multiplier.
- **Cross-process CLI stop/start notification (FN-7723, follow-up from FN-7718):** `fn agent stop`/`start` mutate the agent row from a separate short-lived CLI process. The long-lived engine `AgentStore` now opts into a bounded `fs.watch`+poll change-detection fast-path (`startWatching()`/`checkForChanges()`, modeled on `TaskStore`'s own watcher — see `docs/architecture.md`'s FN-7723 note) that re-emits the existing `agent:updated`/`agent:stateChanged` events, so `HeartbeatTriggerScheduler` typically observes a CLI-driven stop/start within one poll interval (~2s) instead of waiting on the 60s `auditTimerRegistrations` sweep, which remains the durable backstop.
- **Heartbeat completion and cancellation:** `fn_heartbeat_done` is terminal for its heartbeat run. Fusion records activity reported while a successfully created session is being attached, then latches the first completion summary, ends the current Pi turn even for mixed tool batches, and rejects every later output/tool event. Pausing or stopping an agent cancels any session owned by its project runtime before the terminal run boundary is written; an offline CLI or extension stop persists the paused intent, which the owning runtime consumes through its change watcher. Heartbeats also stop with a visible `heartbeat_progress_budget_exhausted` result after 100 tool calls without reaching a terminal completion.

Manual recovery for pre-fix stuck rows:
1. Open the agent in Dashboard → Agent Detail.
2. Set state back to `active`.
3. Clear execution task link (set task link to none).

Programmatic equivalent:
- `AgentStore.updateAgentState(agentId, "active")`
- `AgentStore.syncExecutionTaskLink(agentId, undefined)`

### Assigned-agent runtime model precedence for task execution

When a task is executed by an assigned durable agent, executor session model selection prefers fresh task and settings values before the agent's stored runtime model.

Executor precedence for task runs:
1. Task `modelProvider` + `modelId`
2. Project/global execution lane fallbacks (same resolution as unassigned runs)
3. Assigned agent `runtimeConfig` model pair (combined `runtimeConfig.model = "provider/modelId"` or separate `runtimeConfig.modelProvider` + `runtimeConfig.modelId`) only when both provider and model ID are present and no task/settings pair is configured

If the assigned agent runtime model is missing or incomplete, Fusion continues to automatic provider/model resolution without mixing partial runtime fields into the selected pair.

### Permanent role-agent identity, chat, and heartbeat model inheritance

For permanent role agents, the Agents page, Agent Detail, Chat session creation, direct chat, room responders, and model-less heartbeats share one identity resolution chain. Explicit session or room thinking wins, then an agent's explicit thinking, then its role lane, project default override, and global default. A complete per-agent runtime model (`runtimeConfig.model` or `modelProvider` + `modelId`) wins for agent-bound interactive sessions and heartbeats; incomplete pairs are ignored.

Built-in workflow roles select their own lanes: Planner uses planning, Reviewer uses validator, Merger uses merger, and Executor/other permanent agents use execution. Thus an unset role lane inherits `defaultProviderOverride`/`defaultModelIdOverride` before global defaults. The Agent Detail picker labels an empty stored model as **Inherit project/role default**; saving inherit leaves the agent row empty rather than materialising the selected project model.

Model-less durable-agent heartbeats use the same role-lane chain. Calling the low-level heartbeat resolver without role context deliberately retains its historical execution-lane behavior for compatibility. Task execution remains settings-first as described above and is not changed by identity inheritance.

Task-scoped heartbeat runs for durable agents execute inside the task's git worktree (same as ephemeral task execution), while no-task heartbeat runs continue to execute from the project root.
Heartbeat and executor runs share the same active-goal context injector (`buildGoalContextSection`), so both lanes receive the same goal text when active goals exist. Goal rows change as work lands, so that text is runtime-mutable: it rides the end of each request (see **Serialized Prompt Byte-Stability**) rather than the system prompt, which would otherwise diverge between two runs of the same role.

If a heartbeat cannot create/run a session due to unavailable provider credentials or missing provider registration, Fusion records `resultJson.reason = "heartbeat_model_unavailable"` with actionable diagnostics in `resultJson.detail`/`stderrExcerpt`.

### Durable-agent transient error auto-recovery

Durable-agent error recovery is coordinated between the heartbeat timer path and the self-healing sweep. Either entry path may auto-recover **durable (non-ephemeral)** agents stuck in `state="error"` only when all eligibility checks pass:

- agent is non-ephemeral (`isEphemeralAgent(...) === false`)
- heartbeat runtime is enabled (`runtimeConfig.enabled !== false`)
- no active heartbeat execution is already running for the agent
- `lastError` classifies as transient network/infrastructure failure
- `lastError` is **not** operator-actionable (credentials/model/billing-style failures)
- stale worktree/module-resolution failures remain suppressed instead of auto-restarted

Both paths use the same persisted retry budget, `agent.metadata.heartbeatErrorRecovery.consecutiveAttempts`, with the default cap of `5` attempts (settings-overridable through `heartbeatErrorRecoveryAttempts`). The timer path provides fast recovery on the agent's own interval; the self-healing sweep is the backstop for stale `error` agents whose timer was lost, delayed, or did not re-tick. Engine startup adds a clean-slate reset before the steady-state sweep: eligible `state="error"` agents and durable agents parked with `pauseReason="error-retry-exhausted"` have `heartbeatErrorRecovery` and legacy `durableErrorRecovery` reset, `lastError`/exhaustion pause state cleared, and their heartbeat re-armed immediately. That restart-triggered reset intentionally bypasses the sweep's staleness, cooldown, and exhausted-budget gates because restarting the engine is treated like an operator Retry click. Self-healing still persists `agent.metadata.durableErrorRecovery` for sweep-specific cooldown and stale-path details:

- exponential cooldown (`30s` base, capped at `15m`)
- persisted `attempts`, `lastAttemptAt`, `nextRetryAt`, `exhausted`, `lastReason`, and stale missing-module path counters

On restart attempts, the runtime triggers the normal heartbeat pipeline with `source: "automation"` and a structured `contextSnapshot.selfHealing` payload so operators can audit recovery runs in heartbeat history. The sweep flips `error → active` before calling `executeHeartbeat`, so the heartbeat run does not re-enter run-entry error recovery or double-count the same recovery.

Self-healing intentionally refuses to auto-restart agents when blockers are operator-actionable or non-transient. Runtime-enabled durable agents in that terminal bucket are parked `paused` with `pauseReason="error-unrecoverable"` so operators see that credential/model/configuration repair is required; transient retry-budget exhaustion still parks with `pauseReason="error-retry-exhausted"`. Stale worktree/module-resolution suppression, active execution, runtime-disabled agents, ephemeral agents, user-paused agents, and `error-unrecoverable` parks remain excluded from both the steady-state retry path and the startup clean-slate reset; cooldown windows and exhausted-budget gates are bypassed only by the startup reset for otherwise recoverable agents.

<!--
FNXC:ProviderThrottleIsTransient 2026-10-01-03:08 (RUFU-286):
Documented the throttle/durable split, the backoff bounds, and the exhaustion-park semantics here because
docs/agents.md is where the durable-agent recovery contract lives: an operator reading "error-unrecoverable
means human repair" must also learn which class LOOKS like that and is not.
-->

**A provider throttle is a wait, not an operator park (RUFU-286).** A time-boxed provider rate-limit — a `429` body carrying `rate_limit_error` / `rate_limit_exceeded`, AWS/Bedrock `Throttling` / `ThrottlingException` / `RequestLimitExceeded` / `TooManyRequestsException` / `rateLimitExceeded`, Azure `TooManyRequests`, or the SDK class `RateLimitError` — is excluded from the operator-actionable bucket by the shared throttle predicate (`isProviderThrottleEnvelopeError`), which every consumer of "is this recoverable?" consults: the heartbeat failure branch, the run-entry recovery gate, the self-healing sweep, and the startup reset. Hard usage caps are a different class and are evaluated first — `insufficient_quota`, `quota exceeded`, `billing`, plan-access, `budget has been exhausted` — because Anthropic wraps a hard 402 in a `429 rate_limit_error` envelope, and that precedence is what keeps a billing park a billing park (durable classes still park `error-unrecoverable` immediately with no re-probe, unchanged). `RESOURCE_EXHAUSTED` (Google/Vertex) is deliberately **not** classified: that one code covers both the per-minute request rate and daily/per-project quota exhaustion with nothing in the body separating them, so it falls through to the ordinary bounded budget rather than silently backing off against a dead account.

While a throttle is being waited out, the agent stays in `state="error"` — never `paused` — and `metadata.heartbeatErrorRecovery` carries the episode: `throttleStreak` (which backoff rung) and `cooldownUntilAt` (the instant the re-probe is due). The heartbeat timer is the sole re-probe owner: run entry defers (a skipped run with `reason: "throttle-cooldown"`, which burns **no** budget unit), the re-probe at the horizon consumes one shared-budget attempt, and each consecutive throttle widens the wait on the existing shared `throttleBackoffMs` ladder — `min(60s × 2^(streak−1), 900s)`, so 60 → 120 → 240 → 480 → 900 s, floor and cap as code constants rather than settings. RUFU-286 adds a **wait**, not a second retry pool: the attempt budget remains `heartbeatErrorRecoveryAttempts` (default `5`), only a *failed* re-probe spends it, and the self-healing sweep stands down while a cooldown is live so no second lane races the timer.

Exhaustion therefore parks `pauseReason="error-retry-exhausted"` — the ordinary recoverable park that an engine restart and `fn_agent_start` both clear — and **never** `error-unrecoverable`, precisely because that park is excluded from the FN-7884 startup reset and would re-park after every reboot while the provider window had long since cleared. The exhaustion park keeps `throttleStreak` (it is the only durable record of *what* consumed the budget) and drops `cooldownUntilAt` (a paused card promises no re-probe). An engine restart resets the budget and clears the `error` card through the same clean-slate path, so a manual start inside an armed horizon is waited out to the horizon — at most 15 minutes, costing no attempt — rather than re-probing early into the same 429. Cards mis-parked `error-unrecoverable` by a pre-fix build on a throttle envelope are a narrow startup-recovery candidate: on the next boot the reset re-runs the classifier, sees the throttle class, and recovers the card (`agent:auto-recover-error-state`, `source: "startup"`), while a genuine credential/billing park still survives restart untouched.

**Manager presence does not gate this sweep (FN-7672/FN-7844):** eligibility for durable `state="error"` recovery does *not* depend on whether the agent's `reportsTo` manager is present/active. The timer path is now the fast path for heartbeat-managed error agents, while this recovery sweep remains the maintenance backstop for durable agents that are still stale in `error`; a present manager does not make the agent any less stuck. (A separate, unrelated `managerMissing` check still gates recovery of orphaned `state="running"` agents — a different failure mode where a live process's manager row was deleted.) FN-7672 root-caused a correlated 4-agent error cluster reporting to one active manager (a transient upstream auth/session blip) that could never have self-healed under the old manager-missing-only gate, even once the underlying cause resolved.

- **Timer trigger:** run completes and the durable agent returns to `state="active"` (recoverable soft-fail).
- **Assignment / on-demand trigger:** run completes with `resultJson.actionRequired = true`, then the durable agent is paused with `pauseReason="heartbeat-model-unavailable"` and `lastError` set to actionable credential guidance (including the missing provider name when detectable).

False-positive `heartbeat-model-unavailable` parks (session/registry/credential-probe blips that a manual Retry would clear without config changes) are admitted to the same bounded `heartbeatErrorRecovery` budget as error-state recovery. The heartbeat timer re-arms while budget remains, the run-entry path clears the park and retries, and the self-healing sweep plus engine-startup reset are backstops. Genuine missing credentials re-park after each failed attempt and stay parked once the budget is exhausted (keeping `pauseReason="heartbeat-model-unavailable"` for operator guidance). Manual resume still works at any time.

### Prompt section-source invariant (RUFU-597)

A named prompt section (`## Agent Memory`, `## Active Goals`, `## Identity`, …) is composed of exactly **one declared source**. Whatever reads a flattened prompt — the model, or `compactPromptMemory` in `pi.ts`, whose span runs from the section heading to the next `#`/`##` heading **or end-of-string** — treats a block without its own heading as part of the section it follows. On a context-overflow retry that is worse than misreading: the compactor re-emits the captured span under the memory heading and its keep-bullets filter preserves foreign bullet lines while stripping real memory prose, so foreign text is actively re-labelled as agent memory.

The invariant is enforced at the single composition seam, `buildRequestVolatileContext` in `packages/engine/src/execution/prompt-layers.ts`: every request-tail slot block — and every config-time dynamic slot of `buildPromptLayers` — is normalized so it opens with its own `#`/`##` heading. A headingless producer block gets that slot's declared fallback heading (`REQUEST_VOLATILE_SECTION_HEADINGS`) prepended; bytes are never deleted, reordered, or moved, so compliant producers keep identical bytes. Lanes must not hand-assemble a tail around this rule (the idle pre-flight formerly did and now routes through the seam). The renderer `formatMemorySection` in `agent-instructions.ts` is the declared source of `## Agent Memory`: the agent's inline `memory` field and the long-term memory file render there verbatim, so text written *into* those sources presents as memory — that write side is a separate concern from composition and is covered by memory consolidation/backup paths, not this seam.

Sentinel regression coverage lives in `packages/engine/src/__tests__/prompt-section-source-invariant.test.ts` (composition seam, heartbeat/executor/step-session tail shapes, compaction relabel, declared-source renderer, index/off modes) plus a real-harness wake test in `heartbeat-executor.test.ts`.

### Assigned-agent identity + planning model precedence for task triage

When a triage/specification run targets a task with `assignedAgentId` and that agent is durable, planning now inherits the assigned agent context instead of only generic triage-role defaults.

Triage inheritance behavior:
1. Planning inherits the assigned agent: its config-time instructions/soul reach the triage system prompt, while the per-card identity line, the agent's memory bodies, and the rating-aware performance-feedback block ride the planning request tail (RUFU-267, **Serialized Prompt Byte-Stability**)
2. Triage memory tools are created with assigned-agent memory context (`createMemoryTools(..., { agentMemory })`), so `fn_memory_search` / `fn_memory_get` can access `.fusion/agent-memory/{agentId}/...` during planning
3. Planning model resolution prefers a complete assigned-agent runtime model pair first, then task planning overrides, then normal planning/project/global fallbacks

As with execution, incomplete assigned-agent model configuration falls through cleanly to the existing planning hierarchy.

### Task Detail Raw Logs model provenance

The Task Detail Activity → Raw Logs model header prefers runtime provenance markers written during execution/review:

- `Executor using model: <provider>/<modelId>`
- `Reviewer using model: <provider>/<modelId>`
- `Planning using model: <provider>/<modelId>` (legacy `Triage using model: <provider>/<modelId>` rows remain parseable)

When the lane resolves a thinking level, the same row appends ` (thinking effort: <level>)`, for example `Executor using model: openai/gpt-4o (thinking effort: high)`. Dashboard parsers ignore parenthesized diagnostics for provider icons/effective-model headers while Raw Logs and Activity rows keep the full text visible.

This makes the header reflect the model that actually ran. For active runs with no runtime marker yet, the UI can use the currently assigned agent runtime model as a temporary fallback before falling back to task/settings resolution.

### Ephemeral agent terminal cleanup

Runtime-created ephemeral agents are removed immediately after terminal cleanup paths run:

- Task-worker agents created by `InProcessRuntime` are deleted as soon as they reach paused cleanup paths after completion, error, or `agent:stateChanged` fallback cleanup.
- Spawned child agents created by `TaskExecutor` are deleted immediately inside `terminateChildAgent()` after terminal cleanup state update.
- User-managed non-ephemeral agents are never auto-deleted by these pathways.

Because deletion is immediate, runtime helper agents should not remain visible in the dashboard or `AgentStore` after cleanup completes once paused-state cleanup (or run-level termination) finishes.

## Agents View (Dashboard)

The agents surface provides:

- Agent-first list and board collections use the desktop split-pane layout (primary collection + detail pane)
- Org Chart is a full-view mode that takes over the full Agents content area; selecting a node opens detail in that same full-width region with back navigation to the chart
- Org chart nodes intentionally stay compact (role/state/health hierarchy signal only) and do not enumerate per-agent skill badges; detailed skills remain in list/board/detail surfaces
- A cross-pane **Overview** strip above the split layout with summary metrics and a disclosure to expand active/running live cards
- A compact **Controls** popup for secondary actions (state filter, Show system agents toggle, project-scoped bulk pause/resume, Import, and global Heartbeat Speed)
- Agent import can also be launched from the selected **Agent Detail** header; this entry opens the import modal directly in the companies.sh browse flow so operators can discover and import packages without leaving the detail context
- Detail/config panels
- Agent Detail includes a **Mail** tab for inspecting that agent’s inbox/outbox; selecting a message opens full details, and selecting an unread inbox message marks it read
- Agent Detail header utility actions now include a project-scoped **Bulk agent actions** menu for pause/resume lifecycle transitions; see [Agent Detail bulk lifecycle actions](#agent-detail-bulk-lifecycle-actions)
- Split-view synchronization: successful saves plus single-agent and bulk lifecycle actions from the right-side Agent Detail pane immediately refresh the left-side list/selection state (no wait for background polling)
- A per-agent **Token Usage** panel that summarizes cumulative token consumption for the currently displayed agents
- Run history
- Task assignment context

### Running Control Opens Live Run Details

When an agent card shows the **Running** control, that control is actionable:

- Clicking **Running** opens Agent Detail directly on the **Runs** tab
- If the agent has an active run ID, that run is automatically expanded
- The run detail payload and log stream are loaded immediately so operators can inspect live execution without manually switching tabs

Other entry points (for example, **View Details** or clicking the agent identity area) continue to open the default Agent Detail Dashboard tab.

### Token Usage Panel

The **Token Usage** panel in Agents view is derived from each agent's persisted cumulative counters:

- `totalInputTokens`
- `totalOutputTokens`

### Cache-hit observability

Fusion exposes cache-hit metrics across logs, API, and CLI:

- **Structured logs:** `token-cache-metrics` channel emits per-persist records with `taskId`, `agentId`, `role`, `inputTokens`, `cachedTokens`, `cacheWriteTokens`, and computed `hitRatio`. Emission is `debug`-gated (`FUSION_DEBUG=token-cache-metrics` or `FUSION_DEBUG=1`); it is off in the default TUI log pane.
- **Agent API:** `GET /api/agents/:id/token-usage` returns `last24h`, `last7d`, and `allTime` window summaries for permanent agents.
- **CLI rollup:** run `pnpm fn:cache-stats` (or `pnpm fn:cache-stats --json`) for project-wide role totals plus per-permanent-agent cache-hit summaries.

For the current filtered/visible agent set, the panel shows:

- Aggregate input token total
- Aggregate output token total
- Aggregate combined total (`input + output`)
- Per-agent rows sorted by descending combined token usage

If either token field is missing for an agent, the dashboard treats it as `0` so the panel stays stable and never crashes on partial/migrating data.

<!-- FNXC:MergerLaneCensus 2026-11-04-02:43 (RUFU-463): the lane-facing census inventory. -->

### Census and inventory scripts for lanes and automation

Board-wide questions — which lane holds what, which cache fields are live, which merge authority a card
actually carries — belong in tracked `scripts/*.mjs` files, not in shell snippets a lane re-derives every
wake. Every census here runs the same way:

```bash
node scripts/merge-census.mjs --repo .          # merge-lane authority census (see docs/workflow-steps.md)
node scripts/lifecycle-column-census.mjs        # lifecycle-column conversion census
node scripts/pg-loaded-failure-census.mjs       # pg-load failure inventory
node scripts/cache-stats.mjs                    # cache-field coverage inventory
```

Their contract-test seam is `pnpm test:scripts -- <path>` (`scripts/run-script-tests.mjs` → `node --test`);
a contract test in `scripts/__tests__/` is a first-class deliverable of a census tool.

Two placement rules, both learned the expensive way:

- **Never author a census tool under `.fusion/`.** `.fusion/` is gitignored repo-wide, so the tool is
  invisible to the next session, untracked, and un-testable in CI. A merge-lane census written to
  `.fusion/scripts/` was confirmed absent from disk on the next session at its own recorded path, while a
  different one survived — a tool that no later session or CI can find is not an asset, it is a lead.
  Lane census tools go in `scripts/` next to the siblings above.
- **Never let a tick's census dump into a lane's long-term `MEMORY.md`.** The file has a code-owned
  budget (`MEMORY_LONG_TERM_BYTE_BUDGET`, the working-set bound enforced by the append tool and the
  consolidation sweep — `packages/engine/src/memory/memory-budget.ts`) precisely because it is injected
  into agent context, and a code-owned write ceiling (`MEMORY_LONG_TERM_WRITE_CEILING_BYTES`, same module)
  because a bound that only reports is one a writer outgrows on the day it appends. A tick that pastes its
  full scan into that file evicts the lane's own durable notes: one merger tick produced a 54 762-byte
  entry, larger than the whole budget, whose tail was the census output itself and whose merge-decision
  reasoning was truncated away. That entry is refused at the seam rather than absorbed: past the ceiling, or
  for one section bigger than the hot target, `fn_memory_append` leaves the budgeted file byte-identical and
  writes the markdown verbatim into the previous calendar day's daily file of the same scope (RUFU-965).
  Lane tools therefore print
  a compact authority-only default by default and make the verbose mode opt-in, and lane instructions
  say plainly that the output is not to be pasted into long-term memory. The size bound is asserted
  against the constant in `packages/core/src/__tests__/workflow-role-agent-defaults-merger.test.ts`.
  Breaching the budget is no longer a one-way eviction: the sweep now retires the oldest whole sections
  into `ARCHIVE-YYYY-MM-DD.md` beside the file, where they stay searchable through `fn_memory_search`
  and `fn_memory_get` but stop occupying context (RUFU-665). That makes the budget a working-set bound
  rather than a deletion deadline, and it is still not a licence to paste a census in.

Reading discipline: **print only fields whose path was just verified against a real mirror.** When two
readers disagreed about whether one field was an array or an object, the census printed neither and
reported which reader was wrong rather than silently coercing the shape. See the merge-census contract
tests (`scripts/__tests__/merge-census-contract.test.mjs`) for the field paths that hold today.

### Agent Detail bulk lifecycle actions

The **Agent Detail** header includes a kebab-menu button in the utility actions cluster (`Bulk agent actions`), beside refresh/close controls. This menu runs **project-scoped** lifecycle changes from the detail view: it fetches agents for the current project and then calls the same per-agent lifecycle API (`POST /api/agents/:id/state`) used by the single-agent header buttons.

Current bulk transitions are intentionally limited to the two shipped actions:

- **Pause All Agents** — targets only **non-ephemeral** agents currently in `active` or `running` state
- **Resume All Agents** — targets only **non-ephemeral** agents currently in `paused` state

Eligibility and UI behavior:

- Ephemeral/system agents are excluded entirely from bulk lifecycle actions
- Agents already outside the target lifecycle state are skipped rather than force-transitioned
- Each menu item shows a live eligibility hint after opening the menu, such as `Pause 2 active/running agents` or `Resume 1 paused agent`
- If no agents are currently eligible, the corresponding menu item is disabled and its hint changes to `No active agents eligible` or `No paused agents eligible`
- While eligibility is loading, the hint reads `Loading eligible agents...`

Operator flow and outcomes:

1. Open **Bulk agent actions** from any Agent Detail header
2. Review the eligibility hint for the desired action
3. Confirm the project-wide action in the confirmation dialog (`Pause/Resume N agents in this project?`)
4. Expect toast feedback after execution plus an Agent Detail refresh/split-view sync

Toast/reporting behavior mirrors the shipped implementation:

- Full success reports a success toast such as `Paused 2 agents; skipped 1`
- Partial failure reports an error toast summarizing successes, skipped agents, and failed agents (including up to three per-agent failure details)
- If no agents are eligible at execution time, the dashboard reports `No agents eligible to pause` or `No agents eligible to resume`

### Agent Deletion Controls

Agent deletion is available from both the detail header lifecycle controls and the **Settings** tab's danger zone.

- The Settings-tab delete button reuses the same delete flow as the header action.
- Deletion still requires confirmation before calling `DELETE /api/agents/:id`.
- On successful deletion, the dashboard shows a success toast and closes the detail view.
- Deletion availability is intentionally restricted to agents in `idle` or `paused` state.

![Agents view](./screenshots/agents-view.png)

## Agent Working Directory

<!--
FNXC:AgentWorkingDirectoryPolicy 2026-10-18-14:39 (RUFU-334):
The rule that keeps a production deployment from being everybody's fallback cwd. Before RUFU-334 every lane
that omitted a working directory silently inherited the server process's own directory, which is how two
`claude --add-dir <deployment checkout>` processes ended up with write access to the live deployment. The
invariant below is enforced structurally by `packages/engine/src/__tests__/agent-cwd-ratchet.test.ts`; a new
lane that reads the process directory fails that gate rather than reaching review.
-->

A session inherits its working directory for real: the model's shell tool starts there, so a lane that never chose a directory is choosing whatever directory the server happened to be started in. **Every lane that launches an agent-capable session passes an explicit working directory, and a missing one is a named refusal rather than a default.** A heartbeat research root or heartbeat preflight session root is the project root the monitor was configured with, never the process directory; its absence is the named refusal `HEARTBEAT_ROOT_MISSING` (RUFU-731).

- **Core policy:** `assertAgentCwdAllowed(cwd, { env, lane })` in `@fusion/core` (`packages/core/src/agent-cwd-policy.ts`) returns the resolved `realpath` or throws — `TypeError` for a candidate that is not a usable directory (non-string, empty, `.`, or unresolvable), `ProtectedCheckoutError` when the resolved directory is or lives inside a `FUSION_PROTECTED_CHECKOUTS` entry. It never redirects a path. Semantics of the variable are in `docs/settings-reference.md`.
- **Engine choke point:** `resolveSessionBoundaryRoot` in `packages/engine/src/pi.ts` applies that policy to every session the engine starts through that seam, so a lane that forgets to check is still covered — including the dashboard helper lanes that reach `createFnAgent` without a declared boundary.
- **Named refusals.** A lane that cannot name its root says so, with a code an operator can grep:
  | Code | Raised by | Meaning |
  |---|---|---|
  | `MissingAgentCwdError` | `packages/pi-claude-cli/src/cwd-contract.ts` (both the CLI and ACP transports, plus ACP session/prompt) | the caller supplied no cwd; no child is spawned |
  | `CLI_MISSING_WORKTREE` | `packages/engine/src/cli-agent/session-manager.ts` | a CLI agent session was requested with no acquired worktree |
  | `CLI_CHAT_WORKING_DIRECTORY_MISSING` | `packages/dashboard/src/cli-chat.ts` | a Chat CLI session was requested with no explicit project root |
  | `AUTOMATION_MISSING_WORKING_DIRECTORY` | `packages/dashboard/src/routes/automation-step-execution.ts` | a manual automation command or AI-prompt step has no store root |
  | `SCHEDULED_EVAL_MISSING_WORKING_DIRECTORY` | `packages/engine/src/scheduling/cron-runner.ts` | the scheduled evaluator was never given a project root |
  | `SANDBOX_WRITABLE_ROOT_MISSING` | `packages/engine/src/sandbox/sandbox-exec-policy.ts` | a sandboxed run has no explicit writable root to build its profile from |
  | `ProtectedCheckoutError` | `@fusion/core` agent cwd policy | the resolved root is a declared protected checkout |
  | `pi_settings_root_unavailable` | `packages/dashboard/src/routes/register-config-mcp-pi-settings-routes.ts` (`PiSettingsRootUnavailableError`, HTTP 503) | a pi settings or pi package request has no resolvable project root, so nothing is read or written |
  | `HEARTBEAT_ROOT_MISSING` | `packages/engine/src/agent-heartbeat.ts` (the heartbeat monitor's root guard) | the heartbeat research tools or the heartbeat idle-preflight session have no configured project root and may not inherit the process working directory |

<!--
FNXC:AgentWorkingDirectoryPolicy 2026-11-24-07:46 (RUFU-733):
The last row is a NON-agent surface: the dashboard pi settings/package-manager routes are not agent lanes and
`assertAgentCwdAllowed` is deliberately not called there. It is listed beside the lane codes because the
refusal shape is the same contract — a surface that cannot name its root refuses instead of defaulting —
and because the operator grep that finds one code must find the other. Before RUFU-733 those routes fell
back to the process directory and appeared in the ratchet allow-list as a waiver; that waiver is gone.
-->
- **`@fusion/pi-claude-cli` never reads the process directory at all.** The package is a standalone pi extension with zero `@fusion/*` imports, so it carries its own contract (`resolveRequiredCwd`), and it returns the declared cwd verbatim — no `resolve`/`normalize` — because ACP warm-session reuse compares cwd by identity. Its ratchet rule is zero `process.cwd()` call sites across the whole package, including the root `index.ts`.
- **No server path in a spawn argument.** A probe or session must not grant itself access to the tree it was launched from (`--add-dir <serve root>` was the incident's write vector).

Exemptions live in the ratchet test, not in new code: `packages/engine/src/__tests__/agent-cwd-ratchet.test.ts` scans `packages/engine/src`, `packages/dashboard/src`, and the whole `packages/pi-claude-cli` package (test files excluded), and every allow-listed `process.cwd()` site carries the evidence and reason it is exempt — read-only watchdog discovery. The heartbeat research root used to be an exempt site; RUFU-731 fixed it (the heartbeat lane now refuses a missing root with `HEARTBEAT_ROOT_MISSING` instead of inheriting the serve directory) and moved `packages/engine/src/agent-heartbeat.ts` onto the ratchet's `FIXED_PATHS` list, so neither the research default nor the idle-preflight default can return. Adding a new launch path that inherits its directory fails that test; adding a genuinely legitimate read means adding an entry with a reason.

<!--
FNXC:AgentWorkingDirectoryPolicy 2026-11-24-07:46 (RUFU-733):
The exemption list above used to end with "and operator-owned pi configuration": six allow-list rows waived the
dashboard pi settings / package-manager routes for building `SettingsManager` and `DefaultPackageManager` on the
serve directory. RUFU-733 rooted those routes at the scoped project root and made an unknown root the named 503
above, so the rows and the phrase are gone. Keeping the phrase would have described a waiver the ratchet no
longer grants, which is how a missing admission arm reads as a design decision.
-->

### Worktree Boundary Refusals Name Their Target And Their Alternative

<!--
FNXC:BoundaryRefusalTeaching 2026-11-23-05:28 (RUFU-914):
Measured on one card: 29 of its 81 tool-error rows were the worktree boundary refusing the same target in
three different lanes, every row carrying a bare prohibition that named neither the rejected path nor an
alternative, so each lane paid a full tool round to guess again and the safe shape stayed in one agent's
private memory. The contract below is what makes a refusal pay for itself.
-->

`wrapToolsWithBoundary()` in `packages/engine/src/pi.ts` fences `read`, `write`, `edit`, `glob`, `grep`, `find`, `ls`, `bash`, and `fn_run_verification` for every engine lane. A refusal from that fence is a **teaching refusal**, built by the pure exported `buildWorktreeBoundaryRefusal({ shape, toolName, target })`, and it holds to four rules:

- **It names the rejected target.** The path-argument, working-directory, and command-text shapes each echo the exact token the agent sent (`Command targets a path outside the worktree boundary: "/repo"`), so the answer to "which leg of my command was illegal" is in the row rather than in a bisect.
- **It names one supported alternative, ahead of the prohibition.** A shell refusal points at reading committed content by ref from inside the lane (`git show <ref>:<path>`, `git log <ref> -- <path>`) and at `fn_task_document_read` / `fn_task_logs_read` for another task's artifacts; a read-only tool's path refusal points at the by-ref read, and a `write`/`edit` refusal carries the exception list alone, because a read alternative is not actionable for a writer.
- **It is bounded.** The echoed target is sanitized (control characters become spaces, whitespace collapses, 160-character cap), so the whole sentence stays inside the 600-character per-row read preview of `fn_task_logs_read` (`AGENT_LOG_READ_DETAIL_PREVIEW_MAX`) and the alternative is never the part a reader loses. Ordering is the substance of this rule: an alternative appended after a long path is truncated away.
- **It remains a hard refusal.** The predicate, the allowlist, and the read-only extra roots are unchanged; nothing became permitted. A refusal still returns `isError: true`, `ok: false`, no `details` key, and never reaches the wrapped tool.

Only the `.fusion` write allowlist refusal genuinely carried its remedy before this contract was written: its message enumerates the two paths a planning or review session may write. The read-only workspace boundary of a planning session did **not** — until RUFU-792 both of its arms returned one flat sentence (`This session has a read-only workspace boundary and cannot run shell or verification commands.`) that named neither a tool nor an alternative, which is the pattern this section exists to end. Coverage lives in `packages/engine/src/__tests__/worktree-boundary-refusal-teaching.test.ts`, which asserts the ordering, the 160-character echo bound, and that every by-ref command the message recommends is itself runnable inside the lane.

<!--
FNXC:BoundaryRefusalTeaching 2026-11-24-23:50 (RUFU-792):
The correction above is measured, not stylistic. RUFU-790 spent 14 refused `bash` calls over two and a half
hours and RUFU-791 eight, and the fourteenth refusal on the first card — two hours and seventeen minutes after
the first — still described the boundary without naming a tool. The refusal and the prompt declaration below
are the two halves: the declaration is prevention, the refusal is recovery, and the marker line is what lets
Plan Review tell an environment limit from an unfinished plan.
-->

#### The Planning Read-Only Boundary Refuses Twice And Teaches Once

A planning or Plan Review session runs under `readOnlyBoundary`, which refuses `bash` and `fn_run_verification` outright (FN-158: a planner and a Plan Reviewer must not reach into the operator's checkout). That boundary is deliberate and **stays closed**; only its self-evidence changed.

- **The first refusal of an arm teaches.** It names the five readers the lane does allow — `read`, `grep`, `find`, `ls`, `glob` — before it states the prohibition, and it states the consequence: a specification that cannot measure its verification baseline must carry the literal line `Verification baseline: unverified (planning lane, read-only boundary)`.
- **Guidance is session-scoped and keyed per tool name** in a set held inside one `wrapToolsWithBoundary()` call. A repeat of the same arm gets a strictly shorter reminder that still says `read-only`; a session built afresh after a restart or escalation is taught from scratch, because a process that lost its context loses the advice with it. The worst case a session pays is therefore one teaching turn per arm, not one per call.
- **The message stays under 600 characters** (`AGENT_LOG_READ_DETAIL_PREVIEW_MAX`), because the agent-log read surface clips a tool-error row there and the offer is the first thing a reader loses when the ordering is inverted. The teaching message measures 294 characters and its repeat 99.
- **No `details` key is attached.** That absence is the published property separating a boundary refusal from an action-gate refusal (above), and the log surface reads `error`, so a payload would falsify a contract while teaching nothing.
- **The prompt declares the boundary up front.** `buildSpecificationPrompt()` in `packages/engine/src/triage.ts` interpolates `formatPlanningWorkspaceBoundarySection()` ahead of the `## Project Commands` block, so the planner reads the limit before it is handed the test and build commands the lane will refuse. It sits in the request and not in the byte-stable system prompt (`prompt-layers.ts`, RUFU-267) and must survive a user workflow that overrides the default planner prompt.

The marker, the boundary contract it derives from, and that prompt section have exactly one declaration site: `PLANNING_READ_ONLY_BOUNDARY_CONTRACT`, `UNVERIFIED_VERIFICATION_BASELINE_MARKER`, and `formatPlanningWorkspaceBoundarySection()` in `packages/core/src/agents/planning-review-policy.ts`, exported from both `index.ts` and `index.gate.ts`. Planning and Plan Review read the same constant, so the promise and the judgment of the promise cannot drift. Coverage is `packages/core/src/__tests__/planning-boundary-honesty.test.ts`, `packages/engine/src/__tests__/planning-session-boundary-writes.test.ts`, and `packages/engine/src/__tests__/planning-boundary-prompt-declaration.test.ts`.

## Declared Tool Surface in the CLI Bridges

The `claude-cli` and `droid-cli` lanes run a real vendor CLI against a pi-owned tool registry, so two
lists have to agree: what the model is told it may call, and what the session can actually execute.
When they disagree the model gets a failure it cannot read and improvises, which is how an `fn_*`
coordination call came back as `File not found: /fusion/fn_task_show` from the built-in `read` tool
(RUFU-520).

- **One derivation, one source of truth.** `reconcileToolSurface()` in `packages/pi-claude-cli/src/tool-surface.ts`
  (and its rename-diff clone `plugins/fusion-plugin-droid-runtime/src/tool-surface.ts`) computes the
  surface from `pi.getAllTools()` intersected with `pi.getActiveTools()`, minus pi built-ins and minus
  the exposures pi cannot declare (`codemode`, `deferred`, `hidden`). The prompt context, the MCP
  config file, and the bridge's request guard all read that one result, so they cannot disagree.
- **Transcript replay is text, not permission.** `getCurrentTools(context.messages)` carries the
  declaration bodies the session published earlier, which the prompt needs for cache stability. It is
  never the authority for availability: a tool revoked mid-session leaves the declared surface, and a
  tool that is active but was never named by an earlier system message is appended.
- **An unprovable surface declares nothing.** If `pi.getAllTools()` yields no array, the turn runs
  with pi's own tools and warns with the `TOOL_NOT_AVAILABLE` marker. No branch of `ensureMcpConfig()`
  may return a previously written config path; a stale declaration is the defect, not a fallback.
- **A refusal is visible.** `resolveToolRequestDisposition()` classifies each requested name as
  `execute`, `guard`, or `skip`. A guarded request emits no tool call at all and streams an assistant
  line carrying `TOOL_NOT_AVAILABLE` that says explicitly it is not an empty result, so no other
  handler can be mistaken for the answer. The schema-only MCP server refuses `tools/call` with a
  JSON-RPC error carrying the same marker rather than the `null` it used to return, which would hang
  the vendor CLI.
- **Every transport carries the guard.** `streamViaCli` (provider), the ACP warm-session transport
  (`streamViaAcp`), and the droid provider all build their bridge with `declaredToolNames`, so no lane
  keeps the historic passthrough. A test asserts this over call sites rather than over two named
  files, so a new transport that forgets the surface fails rather than shipping unguarded.
- **pi's own dispatch is already name-faithful.** `prepareToolCall` in the pinned
  `@earendil-works/pi-coding-agent` bundle resolves the handler with `tools.find(t => t.name ===
  toolCall.name)` and returns `Tool <name> not found` otherwise, so there is deliberately no
  engine-side wrapper guard; the ratchet against positional or last-used dispatch lives in the bridge
  guard and its tests.
- **Both lanes stay equal.** `packages/pi-claude-cli/src/__tests__/bridge-clone-parity.test.ts` holds
  the tool-surface module, the schema server, and their tests to an exact rename-diff and asserts
  neither bridge entry can return a cached config from a failure branch. A fix applied to one lane
  only fails that test.

See `docs/solutions/reliability/declared-tool-surface-vs-executable-surface-rufu-520.md` for the
forensics, including the two premises of the original report that the source disproved.

## Agent Memory Layers in Runtime Tools

When engine sessions include per-agent memory context, the memory tools operate over the full agent-memory workspace under `.fusion/agent-memory/{agentId}/`, not only the inline `agent.memory` field.

Runtime behavior:

- `fn_memory_append` supports dual scope writes:
  - `scope="agent"` for private per-agent operating context (personal playbooks/checklists, self-management notes)
  - `scope="project"` for shared repo-wide durable knowledge (architecture constraints, conventions, pitfalls)
- **The agent-scope write target is the session's own memory identity** (RUFU-1178). One resolver,
  `resolveSessionMemoryIdentity` (`packages/engine/src/agents/session-memory-identity.ts`), names the
  durable agent whose `MEMORY.md` the session's prompt inlined, and BOTH the inlined memory section and
  the append target consume that single value. A lane with no durable principal (ephemeral or
  unassigned) gets no agent memory in its prompt and no agent-scope write seam at all. When the
  declared prompt identity is absent, or differs from the append target, the append is refused before
  any byte lands: an `isError` tool result naming both agent ids and both
  `.fusion/agent-memory/<id>/MEMORY.md` paths, so no silent cross-agent write stays reachable. The
  append confirmation names the resolved target file as a trailing `Target:` clause.
- `fn_memory_search` can surface snippets from:
  - `.fusion/agent-memory/{agentId}/MEMORY.md` (long-term)
  - `.fusion/agent-memory/{agentId}/DREAMS.md` (synthesized patterns)
  - `.fusion/agent-memory/{agentId}/YYYY-MM-DD.md` (daily notes)
  - `.fusion/agent-memory/{agentId}/ARCHIVE-YYYY-MM-DD.md` (the cold tier budget maintenance retires
    oldest verbatim sections into — still searchable, never injected into the prompt)
- `fn_memory_get` is intentionally bounded to those same files only.
- `fn_memory_get` serves a bounded line window: an omitted `lineCount` reads the published default
  (120 lines), and a request above the published maximum (400 lines) is capped. When the cap binds, the
  answer says so out loud with a `[window clamped to N lines]` line naming both the ask and the served
  count - a truncated read is never indistinguishable from a complete one. Files shorter than the
  window and windows past end-of-file serve what exists silently, because there the limit did not bind.
- The cold tier is **read-only through every memory tool**: `fn_memory_append` takes a `scope`, never a
  path, and each scope's write resolver refuses the archive filename outright, so an agent — or an AI
  compaction — can read the retired record but cannot rewrite it. Budget maintenance is the only writer.
- Agent memory resolution order is:
  1. Inline `agent.memory` (highest priority)
  2. `.fusion/agent-memory/{agentId}/MEMORY.md` (fallback when inline is empty, and supplemental long-term section when inline is present)
  3. Additional `.fusion/agent-memory/{agentId}/DREAMS.md` and daily files surfaced via `fn_memory_search`/`fn_memory_get`
  - `{agentId}` above is the session's single durable memory identity: for the executor lane it is the
    card's principal agent (`routedPrincipalAgent ?? columnAgentSeam?.agent ?? assignedAgent`), never a
    role-pool pick, and it is the same id the agent-scope append seam writes under (RUFU-1178). A
    durable principal's memory halves come only from that principal; a pool agent different from the
    identity is logged as a warning, never inlined.
- Empty inline `agent.memory` does **not** disable search/read of existing workspace files once the agent-memory workspace exists.

This layered behavior is shared by heartbeat agents and task-scoped sessions that inherit agent identity.

### Read identity equals write identity (RUFU-1178)

The agent whose memory is inlined into a session prompt is the same agent `fn_memory_append(scope="agent")`
writes to. Every lane that builds memory tools declares its prompt identity
(`declaredPromptAgentId`, produced by `resolveSessionMemoryIdentity` over the lane's durable principal), and
the append seam validates the declaration **before any byte is written**:

- A missing or differing declaration refuses with `code: "MEMORY_IDENTITY_MISMATCH"`, naming both agent ids
  and both `.fusion/agent-memory/<id>/MEMORY.md` paths, plus the sentence "No bytes were written". The
  charset refusal (`agentTextRefusal`) stays ahead of the identity check so the two messages remain
  distinguishable.
- Executor lane: the identity is `routedPrincipalAgent ?? columnAgent ?? assignedAgent` - the same agent the
  instruction-parts read resolves against (a pool divergence logs one `executorLog.warn` but never feeds a
  stranger's memory bodies into the write target).
- Workflow step sessions pass no `agentMemory` seam at all, so their agent-scope appends keep answering the
  standing "agent memory is not available in this session" sentence - a step session has no durable write
  target, and that stays the truth.
- Heartbeat declares the waking agent; triage declares the assigned planning agent; dashboard chat filters
  `fn_memory_append` out of its tool set entirely.
- The accepted agent-scope append confirmation ends with a ` Target: <display path>` clause so the author
  sees where bytes landed.

Motivating incident (RUFU-705): an executor session's prompt inlined the Workflow Executor's memory while
its `fn_memory_append(scope="agent")` wrote the Audit Executor's file, because the role resolver returned
the first pool agent's bodies and the write seam never asked who the session was. The invariant is pinned by
`packages/engine/src/__tests__/agent-memory-identity-invariant.test.ts` and the call-site ratchet
`agent-memory-identity-callsites.test.ts`.

### Memory retrieval: one word rule, non-overlapping windows, three empty answers

`fn_memory_search` scores deterministic file lanes (agent memory and `.fusion/memory/`) through one
shared helper in `@fusion/core` (`memory-query-terms.ts`), so the same definition of a word applies on
both sides of every comparison:

- **A word is a Unicode word.** Tokens split on anything outside letters, digits, underscore and
  hyphen (code-point class), after NFC normalisation. An operator writing Slovak gets
  `pamäte`, `operatívna`, `zlucovanie` as terms — not the ASCII fragments `pam`/`te`/`operat`/`vna`
  that the previous ASCII-only split produced.
- **A match is a whole word.** Relevance counts distinct query terms present as whole tokens in a
  snippet; `syst` never scores against "system" and `te` never scores against "route", "delete" or
  "template". One accidental substring used to be worth a point, and one point was enough to rank a
  wholly unrelated block at the top.
- **Windows tile, they do not overlap.** The walk advances by the window width (12 lines), so a result
  set cannot spend two of the agent's limited slots on the same text. Producers whose geometry is not
  ours to choose — the `qmd` search lanes, where an external binary authors the ranges — drop
  line-overlapping hits before the limit is applied instead.
- **An empty answer says which state it is.** `NONE` alone reported one fact for three situations.
  `details.emptyReason` is `no-query-terms` (the query holds no usable word), `no-memory-content`
  (nothing was written) or `no-token-match` (the words matched nothing), with `details.termCount`
  beside it; the visible text keeps its literal `NONE` prefix and names the same code. An unreadable
  memory inventory answers "content may exist", so the tool never reports an empty store it could not
  read. Lane P (`deriveRecallKeywords`, the proactive per-turn recall cue) splits on the same boundary;
  its ranking, stopwords and caps are its own and unchanged.

Hyphen-joined compounds keep their meaning through all of this: `post-merge`, `file-scope` and
`pg-gated` stay one term, and a `test` term no longer matches inside `latest`.

See [`docs/solutions/reliability/memory-retrieval-unicode-tokenizer-and-window-geometry.md`](solutions/reliability/memory-retrieval-unicode-tokenizer-and-window-geometry.md)
for the measured before/after and the RUFU-665 boundary.

## Research Tools in Planning/Execution Sessions

Triage and executor runtime sessions include a bounded research tool surface only when `experimentalFeatures.researchView` is enabled for the project. Permanent/custom heartbeat sessions always register the governed research discovery/run/cancel tools (`fn_research_run`, `fn_research_list`, `fn_research_get`, `fn_research_cancel`) so permission policy and runtime setup responses govern use; `fn_research_run` and `fn_research_cancel` remain `network_api`-gated by `AgentPermissionPolicy`, and disabled or misconfigured research returns an actionable setup result instead of removing the tool.

- `fn_research_run` — create/start a bounded research run for a focused query
- `fn_research_list` — list recent runs and statuses
- `fn_research_get` — fetch one run's structured findings payload
- `fn_research_cancel` — cancel an active run

These tools return structured metadata (`runId`, `status`, `summary`, `findings`, `citations`, `error`, `setup`) in addition to concise text so downstream model steps can consume results deterministically.

Expected behavior and boundaries:

- Agents should use research only when repository/local context is insufficient
- Queries should stay narrow and task-scoped; avoid open-ended exploration
- When `experimentalFeatures.researchView` is disabled, triage/executor sessions do not register `fn_research_*` tools and prompts do not advertise research capabilities; heartbeat sessions keep the safe research tools registered but return setup guidance at execution time
- If the research surface is enabled but an explicitly selected external provider is misconfigured (or web search is explicitly disabled), tools return actionable `setup` responses instead of crashing
- Durable conclusions should be persisted with `fn_task_document_write` (for example, `key="research"`)
- Research runs require the project engine to be running for processing; `fn_research_run` creates the run but does not block for completion unless `wait_for_completion` is set

For the full research workflow, builtin-default behavior, optional external provider setup, CLI commands, and API reference, see the [Research guide](./research.md). For the agent/chat capability audit and phased route from research through roadmap, execution, and verification, see [Full-loop agent tool-surface audit](./agent-tool-surface-full-loop.md).

## Runtime Self-Awareness Preamble

**FN-7675:** every standard-toolset conversational base prompt — chat/CEO persona, both heartbeat personas (task-bound and no-task), and the executor — is prefixed with a single canonical, cacheable preamble: `FUSION_RUNTIME_SELF_AWARENESS`, exported from `packages/core/src/agent-prompts.ts` (re-exported from `@fusion/core`). The preamble encodes:

- The agent executes as a **hosted process inside** the running Fusion daemon; its own execution ends the moment that process ends. There is no "wait for Fusion to close, then keep going" capability.
- **Shutdown-crossing workflows** (updates, installs, patches, migrations, in-place binary swaps) must be handed off as a **standalone artifact the user runs themselves** — never orchestrated live across the shutdown boundary. This closes a real failure mode: an agent planned a live "close Fusion → back up → swap build → verify → relaunch" sequence, which is impossible because step 1 kills the process running steps 2–5.
- A short, current description of the platform (task board + engine + desktop/CLI/web surfaces).
- A pointer to the maintained docs (`docs/` and `CONCEPTS.md`) so the agent answers "how do I do X in Fusion" from real documentation instead of improvising.

The preamble is prepended to the **stable** (cacheable) prompt layer — `basePrompt` in `buildPromptLayers()` — at each surface, so it is byte-identical across sessions and does not break prompt-cache discounts:

- Chat: `CHAT_SYSTEM_PROMPT` in `packages/dashboard/src/chat.ts`.
- Heartbeat: `HEARTBEAT_SYSTEM_PROMPT` and `HEARTBEAT_NO_TASK_SYSTEM_PROMPT` in `packages/engine/src/agent-heartbeat.ts`.
- Executor: `EXECUTOR_SYSTEM_PROMPT` in `packages/engine/src/executor.ts` (mirrored via `EXECUTOR_PROMPT_TEXT` in `packages/core/src/agent-prompts.ts`).

It is intentionally **not** wired into merger, reviewer, triage, cron-runner, PR-response, mission-validation, or reflection prompts — those are internal single-purpose lanes, not standard-toolset agents reasoning about the shutdown boundary.

## Built-In Agent Prompt Templates

Fusion includes built-in templates for role prompts:

- `default-executor`
- `default-planning`
- `default-reviewer`
- `default-merger`
- `senior-engineer`
- `strict-reviewer`
- `concise-planning`

These can be assigned per role using `agentPrompts.roleAssignments`.

## Per-Agent Configuration

Agents can be configured with:

- Custom instructions
- Heartbeat interval/timeout limits
- Max concurrent heartbeat runs
- Budget governance settings
- Model overrides for heartbeat sessions

In Agent Detail → **Settings**, configuration fields auto-save after edits (debounced) when validation passes. The inline status indicator shows saving/saved/error state, and no separate **Save Settings** click is required for settings persistence.

### Runtime Configuration Fields

The `runtimeConfig` field on agents supports the following options:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | `boolean` | `true` | Whether heartbeat triggers are enabled for this agent |
| `heartbeatIntervalMs` | `number` | — | How often the agent should wake up for heartbeat checks (ms) |
| `autoClaimRelevantTasks` | `boolean` | `true` | During no-task heartbeats, opportunistically claim unowned relevant todo tasks that align with the agent's role/soul |
| `engineerBacklogAutoClaim` | `boolean` | inherits project (`false`) | Opt this engineer-role agent into no-task backlog auto-claim for implementation tasks. Executor-role agents remain eligible by default; explicit routing/delegation is unchanged. |
| `assignmentPolicy` | `"auto" \| "explicit-only" \| "none"` | `"auto"` | Per-agent task-routing eligibility (issue #2015). `auto` keeps default behavior. `explicit-only` removes the agent from the scheduler auto-assign pool and backlog auto-claim but still accepts direct assignment/delegation. `none` guarantees the agent can never be bound to an implementation task by ANY path — scheduler, auto-claim, delegation, checkout, or `override=true` — use it for liaison/observer agents whose mandate excludes product work. Enforced at every binding primitive (`claimTaskForAgent`, `checkoutTask`, `assignTask`, inbox selection, `fn_delegate_task`, dashboard assign/checkout routes). |
| `auditOnly` | `boolean` | inherits (`false`) | **Audit-only charter (RUFU-353).** `true` marks an advise/investigation lane that must never become the *automatic* owner of implementation work. Read strictly — only the boolean `true` enables it, so `"true"`, `1`, or any malformed value reads `false`. Removes the agent from every owner choice that nobody decided: creation-time intake executor-pool selection, the workflow role pool for `step-execute`, backlog auto-claim, and rehome-candidate selection. **Explicit routing is untouched** — direct assignment, `fn_delegate_task`, `fn_task_assign`, `override: true`, the dashboard owner picker, a column/assignee binding, and `claimTaskForAgent` all still bind it, and a card a human already gave it keeps dispatching. Orthogonal to `assignmentPolicy`: charter + `"explicit-only"` and charter + `"auto"` are both meaningful, while charter + `"none"` still refuses on the policy floor. Set it in **Agents → Agent Detail → Settings → "Advise/audit only — never auto-assign implementation work"**; the key is written only when ON, so an agent nobody touched keeps a byte-identical `runtimeConfig`. See [Implementation card bound to an audit-only lane](./solutions/reliability/implementation-card-bound-to-audit-only-lane.md) for the sibling RUFU-272 wake-side mechanism. |
| `autoClaimCandidatesInPrompt` | `number` | `5` | Per-agent override for no-task candidate lines rendered in prompts. Integer `0-10`; `0` suppresses candidate injection. |
| `heartbeatTimeoutMs` | `number` | — | Time without heartbeat before agent is considered unresponsive (ms) |
| `maxConcurrentRuns` | `number` | `1` | Enforced per-agent live-dispatch ceiling (RUFU-941): a heartbeat wake arriving while the agent's session is live is refused at the `executeHeartbeat` choke point and the live run's identity is handed back, up to this ceiling. Values below 1 clamp to 1; absent means 1. A ceiling above 1 admits the overlap but records it as a contention episode (`agent:heartbeat-dispatch-contention`), never silently |
| `runMissedHeartbeatOnStartup` | `boolean` | `false` | When enabled, if the server was down across this agent's scheduled heartbeat tick, fire one catch-up heartbeat at startup (only when `lastHeartbeatAt` is older than the resolved interval) |
| `allowParallelExecution` | `boolean` | `true` (when unset) | Permanent agents only. When `false`, heartbeat and executor paths serialize symmetrically: a heartbeat will not start while the agent's bound task has an active executor session, and an executor session will not start while the agent has an active heartbeat run |
| `skipHeartbeatWhenIdle` | `boolean` | `false` | When `true`, scheduled timer heartbeats are skipped while the agent has no assigned task. Assignment-triggered and on-demand runs still fire |
| `messageResponseMode` | `"immediate" \| "on-heartbeat"` | `"immediate"` | Whether agent wakes immediately on message (immediate) or processes during heartbeat (on-heartbeat). See [Heartbeat Run Mailbox Checking](#heartbeat-run-mailbox-checking) |
| `heartbeatScopeDiscipline` | `"strict" \| "lite" \| "off"` | inherits project (`"strict"`) | Per-agent heartbeat procedure template mode. Unset inherits project setting; `strict` is coordination-focused, `lite` is pre-2026-05-11 behavior, `off` is minimal. |
| `heartbeatPromptTemplate` | `"default" \| "compact"` | role default (`executor`→`default`, others→`compact`) | Per-agent heartbeat execution-prompt template override. Unset inherits project `heartbeatPromptTemplate` (`default`). |
| `selfImproveEnabled` | `boolean` | `true` | Enable periodic self-improvement reflection prompts during heartbeat runs |
| `selfImproveIntervalMs` | `number` | `14400000` (4h) | Minimum delay between self-improvement cycles (minimum enforced: 3600000 ms) |
| `lastSelfImproveAt` | `string` (ISO timestamp) | — | Last recorded self-improvement checkpoint timestamp |
| `modelProvider` | `string` | — | AI provider override for heartbeat session |
| `modelId` | `string` | — | AI model ID override for heartbeat session |
| `budgetConfig` | `AgentBudgetConfig` | — | Token budget governance settings |

Assignment-triggered heartbeats are completion-resilient: if an `agent:assigned` wake is skipped only because the durable agent already has an active heartbeat run, Fusion records the latest assigned task as a pending assignment and re-fires that assignment wake once the active run completes. This prevents assigned work from being stranded by long heartbeat intervals or `skipHeartbeatWhenIdle`; disabled agents (`enabled === false`) and budget-exhausted agents still do not defer assignment wakes.

#### The assignment-wake delivery contract (RUFU-411)

Completion-resilience is bounded by a delivery contract, because the same retention that rescues a stranded wake also sustained a runaway loop. **The policy is one delivered wake per `(agent, goal, observable delta)` per window.** An arriving wake whose delta is identical to the one already delivered inside the window is withheld; any change to that delta wakes immediately, in the same dispatch cycle, with no window to wait out.

- **What the delta is built from:** the agent id, the goal (the task id the wake is for), the observable agent state, the agent's currently bound task id, and the resolved triggering comment ids — the same set of values the wake prompt actually receives. Comment ids are de-duplicated and sorted, so a store that lists them in another order, or repeats one, is the same delta; an absent list and an empty list are the same "no comments" delta. The comment *class* contributes only when comment ids exist, because the lanes share one id namespace and the ids alone decide.
- **What counts as changed:** a new or different comment id, a different comment class alongside ids, a different goal, a different agent, an agent state transition, or an agent re-bound to another card. Each of these is a real fact the agent has not been told yet, and all of them are asserted to wake in `packages/engine/src/__tests__/agent-heartbeat-assignment-dedup.test.ts`.
- **Window policy:** one named constant — `ASSIGNMENT_WAKE_SUPPRESSION_WINDOW_MS` in `packages/engine/src/scheduling/assignment-wake-signature.ts`, currently 5 minutes — deliberately set above the observed inter-fire gap (8–17 s) so it cuts a loop after its first repetition while staying short enough that a card genuinely parked for longer is woken again on the next arrival. A test can inject its own window. The predicate is pure and I/O-free: no clock, no store, no logging, because three call sites and a table of unit tests must agree on one decision.
- **Failing open:** a cold engine start, a missing or unusable timestamp, or a non-positive window delivers the wake. Withholding on an unread clock is what would make an agent permanently deaf, which is the worse failure.
- **Where it is enforced:** at both delivery arms of `HeartbeatTriggerScheduler`, immediately before each callback — the immediate `agent:assigned` arrival and the deferred arrival re-evaluated at the run-completion edge. On the deferred arm the pending entry is consumed on both outcomes, which is the load-bearing half of the fix: a delivered wake ends as a run whose completion *is* the next drain edge, so an entry retained across a delivery re-arms the lane forever.
- **What it never touches:** every guard ahead of it behaves as before. `!isTickableState`, a global/engine pause, and a newly active run still **preserve** the pending wake (a defer that will be honoured later); budget exhaustion and a missing agent still **clear** it (terminal ineligibility). Those are eligibility verdicts about a wake still owed; this is a verdict about a wake already paid for, and a wake that was skipped, preserved, or withheld records no delivery — the window always stays anchored to a wake that actually ran. A card transferred away and back always wakes: the transfer clears the delivery record for both owners named by the event.
- **Distinction from the RUFU-260 in-flight wake dedupe:** that dedupe is keyed by the in-flight run for the same `(agent, goal)` and answers "a session for this goal is running right now"; it is orthogonal by contract and records `task:heartbeat-wake-deduped`. This contract answers the opposite question — "a session for this exact delta already ran and finished, and nothing has changed since" — and records `agent:assignment-wake-suppressed`. Neither is a new key or value on the other, so each stays countable on its own.

**Emit semantics upstream of the contract (`agent:assigned` means the binding changed).** `AgentStore.assignTask` emits `agent:assigned` only when the task it is binding differs from the task already bound to that agent. Before this, every call emitted, so one card touching an agent repeatedly re-waked it through the assignment lane — the event's own contract said "Assignment changed", and `agent:updated` already covers "this agent was touched". This aligns the store with the discipline `updateTask` has always used for `task:assignee-changed`, which computes `assignmentChanged` and emits only on a change; the two ends of the same signal no longer disagree about what counts as one. Nothing gained a new event: clearing a bind never emitted `agent:assigned` and still does not. A caller that re-asserts an existing binding still writes the agent row, still appends the agent activity entry, still writes the task History line, and still emits `agent:updated` — only the wake-producing event is deduped, at the one place that decides whether the binding changed. Pin: `packages/core/src/__tests__/agent-store-assign-task-idempotence.test.ts`.

Self-healing also covers abnormal run/session loss for assigned `in-progress` work. If the task remains assigned but the durable agent has no active heartbeat run and no active executor session after the orphan grace window, `reattach-orphaned-assigned-executions` re-dispatches the task forward via `executor.resumeTaskForAgent(agentId)` without pausing, failing, or moving the task backward.

Agent runtime sessions receive the project/global effective MCP server set when the selected runtime supports MCP (pi/Claude/ACP-compatible runtimes). Mock and unsupported runtimes skip MCP forwarding with content-free structured logs. MCP secret references are materialized only at session creation and are never stored on the agent or written to logs.

Heartbeat values are validated and minimum-clamped to 5 minutes (300,000 ms).
Project setting `heartbeatMultiplier` (default `1`) scales resolved heartbeat timing globally: both the heartbeat interval (`pollIntervalMs`) and unresponsive timeout base (`heartbeatTimeoutMs`) are multiplied. Per-agent `heartbeatIntervalMs`/`heartbeatTimeoutMs` remain base values before multiplier scaling. This setting is configured from the **Agents** screen's **Controls** popup under "Heartbeat Speed".

Project setting `heartbeatScopeDiscipline` defaults to `strict`; set per-agent `runtimeConfig.heartbeatScopeDiscipline` to `strict`, `lite`, or `off` in **Agent Detail → Settings → Heartbeat Settings** to override.
Project setting `heartbeatPromptTemplate` defaults to `default`; per-agent `runtimeConfig.heartbeatPromptTemplate` overrides it. Role defaults are `executor` → `default`, and coordination roles (`triage`, `reviewer`, `merger`) → `compact`.

`runMissedHeartbeatOnStartup` defaults to `false` and is configured in **Agent Detail → Settings → Heartbeat Settings → Run Missed Heartbeat On Startup**.

`allowParallelExecution` defaults to `true` when unset; setting it to `false` is serialized explicitly so operators can enforce non-parallel heartbeat/executor behavior for that permanent agent. Configure it in **Agent Detail → Settings → Heartbeat Settings → Allow Parallel Execution**.

### Auto-claim candidate snapshot (FN-4401)

No-task heartbeats now consume a project-wide in-memory `AutoClaimSnapshotManager` cache (TTL 30s) instead of each agent scanning the board independently. Rebuilds occur on TTL expiry and scheduler invalidations (`task:created`, `task:moved` when todo edge touched, and `task:updated`).

Prompt candidate rendering uses:
- project setting `autoClaimCandidatesInPrompt` (default `5`, range `0-10`)
- optional per-agent runtime override `runtimeConfig.autoClaimCandidatesInPrompt`

`0` suppresses candidate injection in no-task prompts (wake summary shows `disabled (prompt-suppressed)`). The Agent Detail heartbeat section also includes a **Coordination-only agent** preset that disables auto-claim and sets candidate injection to `0` for routing/CEO-style agents.

`skipHeartbeatWhenIdle` defaults to `false`; when enabled, only scheduled timer ticks are skipped while the agent has no assigned task. Assignment-triggered wakeups and manual/on-demand runs still execute. Configure it in **Agent Detail → Settings → Heartbeat Settings → Skip heartbeat when idle**.

### Idle timer suppression after an acknowledged heartbeat

<!-- FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300): steady-state timer cadence and the store-truthful pending-messages number. The probe is packages/engine/src/heartbeat-wake-signals.ts; the gate is the last check in HeartbeatTriggerScheduler.onTimerTick. -->

A scheduled timer tick does not dispatch merely because the interval elapsed. When the agent's most recent heartbeat run **completed with `fn_heartbeat_done` accepted**, that run's row persists a wake cursor (`heartbeatDoneAccepted` + `wakeCursor`: the message ids the store confirmed read, the room-entry ids and steering-comment ids the run surfaced, and the board it saw as assigned `id:column` rows, the bound card's column, and the auto-claim candidate ids). The next timer tick re-reads those same sources through the same probe the Wake Delta renders from (`packages/engine/src/heartbeat-wake-signals.ts`) and dispatches only when a source holds something **newer** than that cursor — any unread inbox row, a room entry or steering comment the run never surfaced, a changed assigned-row or auto-claim set, or a changed bound-card column. When nothing is newer the tick is answered with no run record and no session, plus one scheduler line: `timer-heartbeat-suppressed agentId=… reason=no-fresher-signal`. Comparisons are monotonic “is anything newer” checks against the persisted cursor; the per-run render window is never compared to a stored value, and the timer liveness stamp is written before the gate so a suppressed-but-live timer is never re-armed as a zombie by the timer audit.

Never suppressed: a first tick with no completed predecessor; a predecessor that failed or completed without `fn_heartbeat_done`; any non-timer source (assignment, message, manual/ping, on-demand, automation/routine); budget-observability ticks, which keep producing their explicit `budget_exhausted` / budget-threshold run records; and any tick whose probe could not be read — that tick dispatches with a loud warn instead of sleeping on an unproven silence. `userPaused` and `runtimeConfig.skipHeartbeatWhenIdle` keep their own authority; suppression is the honest default for agents that leave that flag `false`.

The same probe is the only source for the Wake Delta's `pending messages` number, which is the mailbox's unread **total** for that recipient — the value `fn_read_messages` queries — and not the length of the capped 10-row preview; the line is omitted with a loud warn when no authoritative message store is wired. A completed heartbeat retires as read exactly the messages it surfaced (`MessageStore.markInboxAsRead`), so mail an agent was never shown can no longer disappear from the count.

### A suppressed delivery is not an unresponsive agent

<!-- FNXC:ReportsHealth 2026-11-18-15:23 (RUFU-716): the durable record that makes "the timer rang, the engine withheld the delivery" readable by every health surface. -->

Everything above means a suppressed tick leaves **no heartbeat run and no delivery**, so `lastHeartbeatAt` — which records the last *delivery* — stops advancing while the lane stays perfectly healthy. Every health surface read that one timestamp, so the lane eventually looked indistinguishable from a lost trigger. Production said it in one breath: `timer-heartbeat-suppressed agentId=agent-3ac88b82 reason=no-fresher-signal`, and `**stale**` for the same agent in every manager's Reports Health table, above the instruction "create a follow-up task to investigate", forever (`heartbeatAgeMs` 8 h 13 m against a 90-minute window, and the fleet strip counting the lane as a missing heartbeat).

The fix follows the shape RUFU-286 established for the neighbouring false alarm — write the transient fact durably **once**, read it through **one** browser-safe leaf, hand each surface the **derived** value, and add a **non-actionable** bucket:

- **Written once, at the source.** `HeartbeatTriggerScheduler.onTimerTick` records `agent.metadata.heartbeatTimerLiveness` (`firedAt`, `reason`, `intervalMs`) on the three paths where the interval rang and the engine declined to deliver: the wake-discipline gate above (`wake-suppressed`, including an idle-ladder deferral), `skipHeartbeatWhenIdle` with no task (`idle-skip`), and `allowParallelExecution` with a live bound session (`parallel-execution`). `firedAt` carries the instant the callback physically ran — the same instant the scheduler stamps its in-process liveness map — never the instant the write happened to compose, because a slow store read would otherwise make the record age slower than the fires that produced it. A failed write is invisible to dispatch, and so is the `agent:updated` event it emits: the scheduler's own write never force-re-arms the lane's own timer.
- **Never written where relief would hide a fault.** A pause, an engine/global pause, an existing active run, an ineligible state, and a delivered dispatch all write nothing. A lane nobody is scheduling has no liveness to prove, and a lane stuck inside a live run is the `stuck` story.
- **Read through one leaf.** `packages/core/src/agents/heartbeat-timer-liveness.ts` (`@fusion/core/heartbeat-timer-liveness`) owns the key, the reason vocabulary, the age, and `describeHeartbeatDeliverySkip`. It imports nothing, so the dashboard reaches it as a value in the browser bundle. No surface parses `metadata` itself, and no classifier receives raw `metadata`.
- **Bounded by each surface's own window.** `describeHeartbeatDeliverySkip` takes the threshold as a parameter, and every caller passes the value it already computed — the reports-health row's `staleThresholdMs` (interval or ladder step × 1.5, 10-minute floor), the pill's `getStalenessThresholdMs` (interval × 4 grace, ladder aware). **No staleness threshold anywhere was raised**, relief can never outlive the window that would have raised the alarm, and a lane whose last recorded fire is itself older than that window is stale again. Because the refresh bound is **half an effective interval** and not a whole one, a lane that keeps firing on cadence always refreshes the record before any of those windows can lapse — at most one write per interval, and never zero while the timer keeps ringing.
- **Non-actionable, so the table stays honest about everything else.** The reports-health cell reads `delivery skipped — nothing newer to report, timer fired 49m ago`: no occurrence of the word `stale`, no instruction, no entry into the action set, and therefore no "create a follow-up task to investigate" line for that lane. The pill returns `Healthy` with a tooltip naming the withheld cause and the fire age, which also moves it out of the fleet strip's `noHeartbeat` bucket — by label membership, with no new label introduced. The row stays visible in the table; only the false instruction disappears.

A genuinely lost trigger keeps every old signal unchanged: with no fire evidence the classifier still prints `**stale**`, still logs `[reports-health] stale report …`, the pill still says `Unresponsive`, and the instruction to investigate is still emitted.

### No-task auto-claim behavior

When an identity-bearing, non-ephemeral agent wakes with no assigned task and `runtimeConfig.autoClaimRelevantTasks !== false`, the heartbeat monitor scans open todo tasks and may claim one before constructing the prompt run.

Guardrails:
- Only unpaused, unassigned, unchecked-out todo tasks with satisfied dependencies are considered. "Unpaused" means **neither** park flag is set: a legacy engine park (`paused: true`) and an operator hard-cancel (`userPaused: true` with `paused` unset, e.g. a Move-Task cancel) are both excluded from the candidate list and the claim path (RUFU-264; see *Manual cancel park* in `docs/task-management.md`)
- Claims are rejected for terminal/paused/owned/conflicting tasks; an operator-parked card is refused by the claim primitive with `reason: "user_paused"`
- Implementation-task backlog pickup is executor-only by default. Engineer-role agents may opt in through **Settings → Scheduling & Capacity → "Let engineer agents auto-claim backlog tasks"** (`settings.engineerBacklogAutoClaim`) or **Agents → Agent Detail → Settings → Heartbeat Settings → "Engineer Backlog Auto-Claim"** (`runtimeConfig.engineerBacklogAutoClaim`); the per-agent value overrides the project default in both directions. If a no-task engineer wake shows compatible backlog while this is disabled, delegate the work or create a coordination follow-up instead of treating the board as empty.
- Explicit task routing/delegation is not affected by the backlog auto-claim opt-in gate.
- Checkout safety is preserved (`checkout_conflict` paths are non-fatal skips)
- On successful claim, the same heartbeat run switches into task-scoped execution (no nested run re-entry)

Operators can disable this per agent in **Agent Detail → Settings → Heartbeat Settings → Auto-Claim Relevant Tasks**.

### Self-improvement cycle

When `selfImproveEnabled !== false`, heartbeat runs periodically enter a self-improvement phase once `selfImproveIntervalMs` has elapsed since `lastSelfImproveAt` (or first run with available ratings). During that phase the agent is prompted to:

1. Call the self-only `fn_read_evaluations` to inspect its own ratings/reflections (managers use `fn_agent_read_evaluations` for scoped report visibility and `fn_agent_evaluation_followup` for coaching)
2. Identify recurring quality issues and trends
3. Call `fn_update_identity` to adjust its own `soul`, `instructionsText`, or `memory`
4. Record concise improvement decisions

After a successful run, the monitor records `lastSelfImproveAt` in `runtimeConfig`.

## Agent Instructions (Dashboard)

The Agent Detail view includes a dedicated **Instructions** tab for editing agent custom instructions. This replaces the previous embedded instructions editor in the Settings tab, providing a more discoverable and user-friendly experience.

### Inline vs File-Backed Instructions

There are two ways to provide custom instructions:

1. **Inline Instructions**: Direct text entry in the dashboard textarea. Good for simple, short instructions.

2. **File-Backed Instructions**: A path to a `.md` file in the project that contains the instructions. Good for:
   - Longer, more complex instructions
   - Version control of instruction changes
   - Sharing instruction files across teams

### Using the Instructions Tab

1. Open an agent from the Agents view
2. Click the **Instructions** tab
3. Enter inline instructions in the **Inline Instructions** textarea
4. Or set a path in **Instructions File Path** (e.g., `.fusion/agents/my-agent.md`)
5. When a path is set, a **File Content** editor appears for direct file editing
6. Save instructions using the **Save Instructions** button
7. Save file content separately using the **Save File** button

### File Editor Behavior

- File content loads automatically when an instructions path is set
- Missing files (ENOENT) are treated as new files with empty content
- Non-ENOENT errors (e.g., permission denied) show an error toast
- The editor has an **Unsaved changes** indicator when file content is modified
- File saves are independent from instruction metadata saves

## Heartbeat Procedure File Access (Agent Detail Modal)

The **Settings** tab in the Agent Detail modal includes a **Heartbeat Procedure** section with an in-modal markdown file viewer/editor.

### How it works

1. The section shows the current `heartbeatProcedurePath`.
2. When a path exists, use **View Heartbeat Markdown** to load and inspect that file without leaving the modal.
3. The editor supports both **Edit** and **Preview** modes, with an unsaved-changes indicator and dedicated save action.
4. Reads/writes are scoped through the workspace file APIs with `projectId` awareness in multi-project mode.

### Relation to upgrade flow

- Canonical per-agent asset directories now use **display name + immutable id suffix** (example: `ceo-agent2736`).
  - Canonical heartbeat path example: `.fusion/agents/ceo-agent2736/HEARTBEAT.md`
  - Canonical managed bundle directory example: `.fusion/agents/ceo-agent2736-instructions/`
- Legacy id-only paths (for example `.fusion/agents/{agent.id}/HEARTBEAT.md`) and previously created display-name-based paths remain supported.
- Upgrade/create flows preserve existing compatible files and directories in place; Fusion does **not** auto-rename or delete old paths.
- If the selected default file does not exist yet, the backend seeds it from the built-in template.
- After upgrade completes and the agent refreshes, operators can immediately open the seeded per-agent `HEARTBEAT.md` from the same modal section.

## New Agent Presets (Dashboard UI)

The New Agent dialog keeps the existing 3-step flow, and step 0 is split into two tabs:

- **Preset personas** (default) — quick-start persona cards that prefill the same fields and immediately advance to step 1 when selected
- **Custom agent** — manual setup for identity, configuration, and the Generate with AI entry point

### Onboarding fields (step 0 custom tab)

The custom tab exposes separate fields for:

- **Title** (`title`) — optional role title/description
- **Soul** (`soul`) — optional personality and communication style guidance
- **Heartbeat Procedure Path** (`heartbeatProcedurePath`) — optional path to the agent heartbeat markdown file, typically `.fusion/agents/<display-name>-<agent-id>/HEARTBEAT.md` (legacy id-only paths remain valid)
- **Instructions Path** (`instructionsPath`) — optional file-backed instructions path
- **Inline Instructions** (`instructionsText`) — optional inline behavior instructions

For long-form prompt authoring, **Soul**, **Agent Memory**, and **Inline Instructions** now use the same rich editing affordances as other prompt editors in the dashboard:

- Larger default editing surfaces for easier drafting
- Plain/edit mode and Markdown preview mode
- Fullscreen expand/collapse editing for long content (safe-area-aware on mobile)

In Agent Detail → **Agent Memory** → **Memory Files**, selected file content now also supports the same **Edit/Preview** markdown toggle. Preview renders the current in-memory draft (including unsaved edits), while save/edit controls remain gated by agent read-only state.

These controls are also available on the editable review step, so prompt content can be reviewed and refined with the same markdown and fullscreen behavior before submit.

### Final review edits (step 2)

Before clicking **Create**, the final review step remains editable for identity/instruction fields so operators can make last-minute corrections without navigating backward. The review step includes edit-in-place controls for:

- Title
- Soul
- Heartbeat Procedure Path
- Instructions Path
- Inline Instructions

The final `createAgent(...)` call always uses the latest values from these step-2 controls.

### First-run setup first agent

After first-project registration, first-run setup asks whether to create a first persistent agent before entering the dashboard. The CEO preset is selected by default because this first agent is framed as an optional coordinator that can help create tasks and keep direction across sessions.

Users can choose a preset, create the project agent, or skip it and create agents later from the Agents view. Agents are optional for task work: Fusion still starts temporary agents to plan, code, review, and merge tasks.

When `experimentalFeatures.agentOnboarding` is enabled, first-run setup also offers the same draft-first **AI Interview** path used by the New Agent dialog. Applying the interview draft updates the setup preview, but persistence remains explicit through **Create Agent**.

### Experimental planning-style onboarding

The **New Agent** dialog is the canonical launch point for agent creation.

When **Settings → Experimental Features → Planning-style Agent Onboarding** (`experimentalFeatures.agentOnboarding`) is enabled:

- Step 0 of the **New Agent** dialog includes an **AI Interview** entry point for create mode.
- **Agent detail → Settings** includes an **AI Interview** action for edit mode on existing agents.
- The interview flow asks clarifying questions using repo-aware context (existing agents + preset/template options for create mode, plus current agent configuration for edit mode).
- It generates a **draft** configuration summary for review, including identity fields, `soul`, starter `instructionsText`, starter `memory`, heartbeat guidance (`heartbeatProcedurePath`, `heartbeatIntervalMs`, `heartbeatEnabled`), and draft-only runtime/model suggestions (`runtimeHint`, `modelHint`).
- In create mode, confirming the summary (**Apply draft to agent form**) applies the generated draft into `NewAgentDialog`'s existing editable form fields (step 1 / custom flow) for manual review and edits before save.
- In edit mode, **Apply draft to settings form** updates local editable fields in the settings UI.
- The interview flow does **not** auto-create or auto-save agents directly; final persistence still happens only through the standard manual Create/Save action.

When `experimentalFeatures.agentOnboarding` is disabled, the New Agent dialog still opens normally but the **AI Interview** entry point is hidden.

The dashboard provides quick-start presets for common agent roles. Each preset includes:

- **Name, icon, and avatar** - Display identification (`imageUrl` takes priority over `icon` in UI rendering)
- **Professional title** - Descriptive role title
- **Soul** - Personality and operating principles defining how the agent thinks and communicates
- **Instructions** - Actionable behavioral guidelines

### Preset Library Location

Preset definitions live in `packages/dashboard/app/components/agent-presets/`:

```
agent-presets/
├── index.ts              # Exports AGENT_PRESETS and helper functions
├── ceo/soul.md          # Chief Executive Officer soul
├── cto/soul.md          # Chief Technology Officer soul
├── cmo/soul.md          # Chief Marketing Officer soul
├── cfo/soul.md          # Chief Financial Officer soul
├── engineer/soul.md     # Software Engineer soul
├── backend-engineer/soul.md
├── frontend-engineer/soul.md
├── fullstack-engineer/soul.md
├── qa-engineer/soul.md
├── devops-engineer/soul.md
├── ci-engineer/soul.md
├── security-engineer/soul.md
├── data-engineer/soul.md
├── ml-engineer/soul.md
├── product-manager/soul.md
├── designer/soul.md
├── marketing-manager/soul.md
├── technical-writer/soul.md
├── planning/soul.md
└── reviewer/soul.md
```

### Soul File Format

Each `soul.md` file is a Markdown document containing:

```markdown
# Soul: [Role Name]

[First-person identity statement]

## Operating Principles

[Bullet points describing key behaviors]

## Communication Style

[How the agent communicates]
```

Soul content should be:

- **First-person** - Written from the agent's perspective ("I am...")
- **Role-specific** - Defines the unique character of this role
- **Actionable** - Describes concrete behaviors, not abstract qualities
- **Paperclip-inspired** - Clear ownership, decision discipline, communication standards

### Adding or Modifying Presets

1. Create or edit the `soul.md` file in the appropriate directory
2. Update `index.ts` if adding a new preset (export the imported soul and add to `AGENT_PRESETS` array)
3. Run tests to verify: `pnpm --filter @fusion/dashboard exec vitest run app/components/__tests__/agent-presets.test.ts`

### Preset vs Engine Templates

**Dashboard presets** are a UI-only concept that populates the New Agent dialog fields (name, icon, role, soul, instructionsText). They don't map to engine types.

**Engine role prompts** (in `agentPrompts` settings) define the actual agent behavior when executing tasks. These are separate from dashboard presets and live in project settings.

This separation means:
- Presets provide starting point personality and instructions for new agents
- Engine templates control actual task execution behavior
- An agent created from a preset can have its engine role prompt customized independently

## Configurable Agent Prompts (`agentPrompts`)

`agentPrompts` project setting supports:

- `templates[]`: custom prompt templates by role
- `roleAssignments`: map role → template ID

When no assignment is configured, Fusion falls back to built-in defaults.

## Fine-Grained Prompt Overrides (`promptOverrides`)

The **Prompts** section in the Settings modal provides a user-friendly interface for customizing specific segments of agent prompts. Unlike `agentPrompts` which replaces entire role templates, `promptOverrides` allows surgical customization of individual prompt sections.

### Supported Override Keys

| Key | Agent Role | Description |
|-----|-----------|-------------|
| `executor-welcome` | executor | Introductory section for the executor agent |
| `executor-guardrails` | executor | Behavioral guardrails and constraints |
| `executor-spawning` | executor | Instructions for spawning child agents |
| `executor-completion` | executor | Completion criteria and signaling |
| `triage-welcome` | planning | Introductory section for the planning agent |
| `triage-context` | planning | Context-gathering instructions |
| `reviewer-verdict` | reviewer | Verdict criteria and format |
| `merger-conflicts` | merger | Merge conflict resolution instructions |
| `agent-generation-system` | — | System prompt for AI-assisted agent plan generation |
| `workflow-step-refine` | — | System prompt for refining workflow step descriptions |

### How It Works

1. Navigate to **Settings → Prompts** in the dashboard
2. Each prompt shows its name, key, description, and current value
3. Edit the textarea to create a custom override
4. Click **Reset** to restore the built-in default

### Clearing Overrides

To clear a specific override, click the **Reset** button in the UI. This sends `null` for that prompt key, deleting the override from settings and reverting to the built-in default.

### Relationship with `agentPrompts`

- `agentPrompts` replaces entire role templates
- `promptOverrides` customizes individual segments within any template
- Both can be used together — `promptOverrides` applies to the segment even within a custom role template

## Inter-Agent Messaging

Messaging is available in dashboard mailbox UI and CLI. In dashboard Mailbox → Agents, operators can choose **All agents** to browse a single combined agent-to-agent stream, or choose a specific agent to keep using per-agent inbox/outbox views.

Agent-backed dashboard chat sessions (including plugin-runtime agents such as Hermes/OpenClaw/Paperclip) also expose mailbox tools (`fn_send_message`, `fn_read_messages`, `fn_ack_messages`) when a `MessageStore` is wired for that project. Model-only chats without an attached agent do not expose these tools.

Mail has an optional structural metadata contract: `mailKind` distinguishes ordinary messages, reports, and approvals; reports carry a small serializable title/section writeup, while `approvalRequestId` is a reference to live approval state rather than a copied snapshot. `fn_send_message` can send reports with `mail_kind: "report"` and `report`; use Chat for quick back-and-forth. Approval items are engine-emitted only.

### Dashboard Chat workspace tools

Dashboard Chat, Chat Room responders, and task-aware task-detail Chat run at the interactive project checkout with coding workspace tools: `read`, `write`, `edit`, `bash`, `grep`, `find`, and `ls`. Use them for user-directed file changes and shell investigation. When a durable agent is bound, its permanent-agent permission policy still governs file writes/deletes and command execution; unbound model Chat has no durable-principal policy gate. Chat must keep the checkout branch sticky: inspect Git freely, but do not use `git checkout` or `git switch` unless the operator explicitly requests it.

Task-detail Chat is included because it is a `task-planner:<taskId>` ChatManager session, not because it is the workflow planner lane. The session keeps the server-built task definition, dependencies, activity, metrics, steering, and refinement context and retains the existing task-scoped tool and SSE task-identity contract. Its model target follows the project Direct Chat default, and the Chat UI exposes model/thinking selectors while keeping targeting model-only; it never impersonates a configured durable Direct Chat agent. This does not change the readonly planning/mission interview lanes or WhatsApp plugin chat. Chat verification remains limited to its existing allowlisted profiles rather than accepting arbitrary shell commands.

### Planning dependency-install tool

Planning and re-planning sessions may receive `fn_install_worktree_dependencies` when a task worktree has unresolved or unrecognised dependency evidence. Its `install` action asks Fusion to execute the supplied command in the selected task worktree; only an engine-observed exit code `0` is recorded as installed. Its `none` action requires a reason and records that a detected unknown evidence file has no install step. The tool is planning-session-only: it is command-execution governed, absent from readonly sessions, and never registered for executor, reviewer, or merger sessions. Plan Review verifies the durable record rather than trusting planner prose or a shell invocation outside the tool.

### Worktree session file boundary

Pi sessions started in an isolated task worktree reject filesystem paths outside that worktree. The established project-memory and task-attachment exceptions remain unchanged. The standard user Agent Skills root at `~/.agents/skills` is readable from worktree sessions. Separately, when Fusion advertises skill bodies through `AgentOptions.additionalSkillPaths` (including enabled plugin skill roots), it allows only `read`, `glob`, and `grep` to access those exact normalized roots. `write`, `edit`, and Bash working directories remain worktree-bound for skill roots; these are not general `~/.agents` or `~/.fusion/plugins` exceptions.

```bash
fn message inbox
fn message outbox
fn message send AGENT-001 "Please prioritize FN-420"
fn message read MSG-123
fn message delete MSG-123
fn agent mailbox AGENT-001
```

## Permanent agent playbooks

Worked manager/IC/message/blocked/no-task scenarios live in [Permanent Agent Heartbeat Playbooks](./agents-playbooks.md). Prefer those examples over re-deriving tick behavior from engine source.

## Built-in workflow owner identities

At startup, Fusion provisions one provenance-marked durable owner for each built-in workflow role: **Workflow Planner** (`triage`), **Workflow Executor**, **Workflow Reviewer**, and **Workflow Merger**. Each receives role-specific inline `instructionsText` and `soul` values. Those persisted fields are the runtime authority used when the engine builds an agent prompt.

Fusion also creates a managed setup mirror under each owner’s agent directory: `AGENTS.md` mirrors the default instruction text and `soul.md` mirrors the default soul. The files are intentionally not assigned to `instructionsPath`, so the same default identity is not composed twice at runtime. They are safe operator editing starting points, not an additional runtime source.

Provisioning is idempotent and non-destructive. A trimmed non-empty inline instruction, `instructionsPath`, external bundle, non-canonical managed bundle, non-empty soul, or non-empty managed mirror is operator-owned and is preserved. Sparse canonical owners receive only missing default fields/files; an incomplete default bundle is repaired without overwriting non-empty files. Files are materialized after the database transaction commits, so a filesystem failure is retryable on the next startup without duplicating owners.

If legacy data contains several provenance-marked owners for a supported role, Fusion retains the earliest valid `createdAt` row (then lexicographically smallest ID as a tie-breaker). It removes only the built-in provenance keys from the other rows, preserving them as ordinary durable agents with their names, roles, identity, policies, settings, metadata, and files intact. Agents with missing or unsupported provenance roles, and same-role agents without built-in provenance, are never adopted or changed by this repair.

## Heartbeat Prompt Composition and Autonomous Run Behavior

Heartbeat runs are composed from multiple prompt layers so each wake has full identity and operating context:

1. **System prompt**
   - Task-scoped runs use the task heartbeat system prompt.
   - No-task runs use the ambient/no-task heartbeat system prompt (tool-aligned: no task-scoped tools).
2. **Workspace tool mode**
   - Heartbeat sessions are created with coding-capable workspace tools (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) inside worktree boundary guards.
   - Heartbeat behavior still stays lightweight: one concrete action per run, then `fn_heartbeat_done`, which terminates the run.
   - Engine-owned heartbeat tools are layered on top for both task-scoped and no-task runs. Permanent/custom agents get the safe coordination/work-discovery surface (task creation/delegation, agent config/provisioning, artifacts, memory, messaging, goals/evaluations/identity/reflection, workflow discovery, bounded research, and `fn_ask_question`), while task-only tools such as `fn_task_log`, `fn_task_logs_read`, and task documents stay limited to task-scoped runs (`fn_task_logs_read` is task-scoped to *register* — a no-task heartbeat gets no log reader — but once registered it may *read* a named card's log via `task_id`/`id`).
   - **Cross-card write authorization (RUFU-281).** Every coordinator **write** tool either *honours* an explicit target or *refuses* one it cannot honour; a supplied target is never silently ignored. `fn_task_log`, `fn_task_document_write`, and `fn_task_document_read` take `task_id` (and `id`, mirroring `fn_task_logs_read`) and write/read the named card, defaulting to the session's own card when omitted. Tools whose write is bound to the session's execution — `fn_task_update`, `fn_task_done`, `fn_task_prompt_write`, `fn_task_file_scope_add`, `fn_review_dispute`, `fn_install_worktree_dependencies`, `fn_run_verification`, and `fn_report_build_failure` — accept **no** target field and answer one naming another card with an `isError` result carrying a named refusal code (`cross-card-target`, `conflicting-targets`, or `unsafe-target-id`) and **zero bytes written**; the refusal is a tool-result contract, never a fake success. `fn_task_add_dep`'s `task_id` is the dependency being added, not a write target, and target-forced tools (`fn_task_assign`, `fn_task_delete`, `fn_task_retry`, `fn_task_duplicate`, `fn_task_merge`) name their card in a required parameter. Refusing and honouring are both safe; a silent ignore misfiles evidence on a card that never received it. Four lanes already resolved a declared target correctly before this change and were left alone rather than given a second seam: `fn_task_logs_read`, `fn_artifact_register`, `fn_workflow_select`, and `fn_task_promote` each let a supplied `task_id`/`taskId` win over the session-bound card, and each keeps the bound-card default when no target is named. An **omitted** `task_id` (or the documented empty-string sentinel) names the bound card, while a `task_id` made only of whitespace is a *supplied* target that cannot name a card: it is refused with `unsafe-target-id` and zero bytes written in **every** disposition, honouring lanes included (RUFU-663). <!-- FNXC:CrossCardWriteAuth 2026-09-24-01:25: the census of COMPLIANT lanes, so a reader does not mistake their absence from the honours/refuses lists for an oversight. --> <!-- FNXC:CrossCardWriteAuth 2026-11-23-10:02 (RUFU-663): that census was true of a declared id only. `readTargetParam` trimmed the supplied value and read any result of length 0 as "no target named", and the three non-seam lanes collapsed a blank the same way (`params.task_id?.trim() || currentTaskId`, and `params.taskId ?? options?.defaultTaskId`, where `??` only short-circuits on null/undefined), so a whitespace target silently re-homed the write onto the session's own card and reported success - the same silent miss RUFU-281 exists to remove, one card closer. Blank-vs-absent is now one ruling asked once: `resolveWriteTarget` refuses a present-but-whitespace `task_id`/`id` after its type check and before conflict detection (so a blank in one spelling is never laundered by a valid id in the other), and `fn_workflow_select`/`fn_task_promote` route through it. `fn_artifact_register` keeps its own call to the exported `isBlankSuppliedTargetId` predicate rather than the full resolver, because it names its field `taskId` and has a third legitimate outcome the seam has no word for: a genuinely unassociated artifact on the agent-bound lane with no `defaultTaskId`. -->
2. **Agent identity and instructions bundle**
   - Inline instructions (`instructionsText`)
   - File-backed instructions (`instructionsPath`)
   - Soul/personality (`soul`)
   - Agent memory resolved from inline `agent.memory` first, then `.fusion/agent-memory/{agentId}/MEMORY.md` as fallback/supplement
   - Optional project memory guidance (when memory is enabled)
3. **Execution prompt framing**
   - `Identity Snapshot` block (agent ID/role + per-object size lines; `memory: loaded` when either inline memory or workspace `MEMORY.md` is present). Each clamp subject reports its own line — `instructionsText`, `instructionsFile`, `performanceFeedback`, and `soul` — with that object's measured length and the ceiling that applies to it; there is no merged `instructions` size (the old combined number counted memory and rating feedback under the instructions label, which made a large memory section read as a truncated directive). When an object really was trimmed, the same line discloses rendered, source, and overflow, so the trim is visible without reading engine logs; an unset, empty, absent, rejected, or unreadable object renders that state and never a character count.
   - `Wake Delta` block (source, trigger detail, wake reason, assignment/comments/messages)
   - `Wake Delta` carries an authoritative clock line as its second entry: `- execution time (authoritative, UTC): YYYY-MM-DD HH:mm:ss UTC — this line, not any other stamp in this prompt or your runtime chrome, is the current time`. It is emitted by **both** builders (the no-task builder and the task-assigned builder), so an agent that receives a Wake Delta block always receives exactly one authoritative time. The stamp is rendered from UTC components, so it is the identical string on a `UTC` host and a `Europe/Bratislava` host.
   - Optional multi-assign inventory under Wake Delta (`your assigned tasks (coordination inventory…)`) ranked from `assignedAgentId` rows (cap 8); not an implement-from-heartbeat queue
   - Heartbeat procedure block (task-scoped or no-task variant, plus optional per-agent procedure override file)
   - System prompts always include **Critical Rules** (one action, no implement-from-heartbeat, checkout no-retry, blocked dedup, board/card-state pointer) so custom `HEARTBEAT.md` cannot erase them

This structure ensures every run re-anchors on identity, wake reason, and current context before taking action.

#### Clock of record in heartbeat prompts

<!--
FNXC:AgentTimestampUTC 2026-11-10-15:20 (RUFU-345):
Documents the invariant the fix established: the authoritative execution-time line is the only clock an agent
is told to trust, and every agent-facing stamp is UTC-rendered. Kept with the heartbeat prompt structure
because that is where a reader looks for what a wake prompt contains.
-->

An agent has no trustworthy clock of its own. Its runtime chrome can show any timezone, `TZ` is not injected into an agent's shell environment, and a stamp rendered with host-locale formatting shows the HOST's wall clock while reading as a time in UTC. RUFU-345 measured exactly that: a header rendered `So 26. september 2026, 00:04 AM UTC` while `date -u` read `22:04:17 UTC`, a two-hour gap that was charged to the platform because the label said `UTC`.

The contract now enforced by tests:

- **One authoritative line.** `- execution time (authoritative, UTC): <stamp>` in `## Wake Delta` is the current time. The Critical Rules block tells the agent to use it and nothing else, and to derive elapsed time from it or from `date -u`, never from assuming a displayed time is UTC.
- **Both builders or none.** The no-task builder and the task-assigned builder must both carry it; a prompt with no authoritative stamp is the shape that produced the original defect.
- **Every other agent-facing stamp is UTC-rendered** through `formatAgentTimestamp` in `@fusion/core` (`YYYY-MM-DD HH:mm:ss UTC`): pending-message and steering-comment lines, `fn_read_messages` rows, the executor's `## Steering Comments` render, and the CLI agent-log/comment/message surfaces.
- **A ratchet keeps it that way.** `packages/engine/src/__tests__/agent-prompt-timestamp-ratchet.test.ts` refuses host-locale date formatting and hand-rolled `UTC` suffixes in the agent-facing prompt sources, and the CLI suite scans its own three surfaces.

What is deliberately NOT changed: the runtime header written by the model runtime's own prompt-assembly chrome (not this repository's source) and the dashboard's operator-facing relative timestamps.

**Heartbeat skill policy:** heartbeat sessions automatically receive every project-enabled and enabled-plugin skill. The waking agent’s `metadata.skills` are additive forced-reading requests: only skills that resolve and remain enabled are instructed before work starts; disabled or missing requests are reported. There is **no** role fallback to the published `fusion` operator skill on the heartbeat lane.

**Default HEARTBEAT.md seed:** `ensureDefaultHeartbeatProcedureFile` is create-if-missing only. Operator edits to an existing per-agent procedure file are preserved; upgrade without force does not overwrite content.

#### Board and Card State Come From the Tool Seam, Not From Disk

<!--
FNXC:HeartbeatInstructionBudget 2026-11-23-02:07 (RUFU-705):
Requirement in source: a heartbeat pulse that carried no new inbox message must never be told to read, ls, find,
or grep the project's gitignored task-state folder for its own bound card or for board state. Such a read is
empty by construction: the folder is gitignored, so an isolated task or heartbeat worktree has no such directory
at all. The board is PostgreSQL and `TaskStore` is the authority, and the on-disk mirror omits keys for
default-valued fields, so a "field is null" predicate over mirrors measures KEY ABSENCE rather than task state
(RUFU-318). Measured incident: the prompt floor grew from about 14.6k to 66,056 tokens across repeated pulses
and the run died on model-fallback exhaustion after several zero-information tool calls ahead of its first
decision. The mandate was never code-owned; it sat in agent instruction text and append-only durable agent
memory, which is why the durable fix here is a code-owned constant plus a ratchet test.
-->

`HEARTBEAT_BOARD_STATE_RULE` (`packages/engine/src/agents/agent-heartbeat-prompts.ts`, re-exported from
`packages/engine/src/agent-heartbeat.ts`) is the one sentence every heartbeat lane receives. `HEARTBEAT_CRITICAL_RULES`
carries it, and all six built-in procedure constants interpolate it, so task-scoped, no-task, strict, lite, off,
and the patrol-off rendered variants all say the same thing:

> Board and card state come from `fn_task_list` (once per pulse) and `fn_task_show`; never read, ls, find, or grep
> under the gitignored task directory for the card you are bound to or for board state — this prompt already carries
> its description, `PROMPT.md`, comments and pending messages.

The sentence deliberately names the folder in prose and never spells the path: a rule that quotes the thing it
forbids re-teaches it on every pulse, and the ratchet below would fail on its own prohibition.

Why the disk route was never a shortcut:

- **The folder does not exist where the pulse runs.** `.fusion` is gitignored, so an isolated task or heartbeat worktree has no task directory to walk. The calls cost a round trip and return nothing.
- **The mirror is a half-true source.** `.fusion/tasks/<id>/task.json` lives only in the primary checkout, is a mirror rather than an authority, and omits keys for default-valued fields.
- **The bound card is already in the prompt.** A task-scoped heartbeat inlines its description, `PROMPT.md`, triggering comments, and pending messages, so reading the bound card from disk is informationally empty before the first call is made.

**Legitimate exception, a different task ID.** Forensic and reconciliation guidance aimed at *another* card, and the executor's attachment and sibling-task-spec exceptions, read that folder on purpose and are unchanged. `packages/engine/src/__tests__/heartbeat-task-dir-instruction.test.ts` carries them as an architectural keep-list (the same class as `legacy-tombstones.test.ts`) so the ratchet cannot later eat them.

**Known projection gap, partially closed (RUFU-1096).** `fn_task_show`'s text projection renders `column` and `status` but not `userPaused`, `pausedReason`, or `error`, although all three are declared on the `Task` model. The pi-extension result carries the whole row in `details.task`, but an agent turn is fed `content`. Deleting a disk-read workaround that relied on those fields would have removed a real if imprecise capability, so the remaining gap is tracked as its own follow-up rather than absorbed silently here. The ownership-adjacent field (`assignedAgentId`) IS now covered — see the ownership read below.

<!-- FNXC:GateEvidenceRead 2026-12-01-21:26 (RUFU-606): the gate/merge half of this gap class is closed; the
     three pause/error fields above are not. -->

The gate-and-merge half of that same gap class **is** closed: `workflowStepResults`, `enabledWorkflowSteps`,
and `mergeDetails` were invisible to every agent-reachable read while being exactly what decides retry,
handoff, bypass, or leave-alone, so a lane that could not see them asked another agent and wrote the answer
onto the card as a fact. `fn_task_show` and `fn task show` now carry one always-on bounded
`Gate & merge evidence` block on every card of any size — gate statuses, verdicts, an operator waiver, a
remediation archive, a retired planning episode marked as not current, an enabled gate with zero result rows
versus unrecorded enablement, and `mergedAt` / `mergeConfirmed` / `commitSha`. Read the vocabulary in
[`docs/workflow-steps.md`](workflow-steps.md) → *Where an agent reads gate results*. The three pause- and
error-adjacent fields above remain open and this paragraph stays accurate about them.

**The ownership read (RUFU-1096).** Every agent-facing task read now answers "who owns this card right now"
from ONE shared derivation (`deriveTaskOwnership` in `@fusion/core`), so no surface can disagree:

- `fn_task_list` / `fn_task_search` rows carry a compact owner token (for example `owner:none`,
  `owner:agent-<id>`, `owner:lane(executor)`, `owner:unknown`, `owner:lease(agent-<id>)`). Row-fields-only
  surfaces never query the live lane per row (RUFU-803), so in a non-planner lane without stamps or durable
  holders they answer `owner:unknown` (`lane-read-unavailable`) — never `owner:none` (code-review B3 gap
  rule).
- `fn_task_show`, `fn task show`, and the pi `fn_task_show` carry a human-readable `Owner:` line embedding
  the same token plus the holder detail. All three take the same single-card enrichment read, so a live lane
  hold answers `owner:lane(...)` on every show surface (code-review B3).
- The `.fusion/tasks/<id>/task.json` mirror carries the same derived answer in an `ownership` object,
  recomputed on every write.

The closed five-state vocabulary:

- `agent-assigned` — a durable agent holds the card (`assignedAgentId` valued); `holder` names that agent.
- `checkout-lease` — a checkout lease is held; `holder` names the lease holder.
- `lane-held` — a live execution lane holds the card, proven by a live workflow work item (`running`/`held`)
  or by execution stamps (`firstExecutionAt` / `executionStartedAt`) on a card outside a planner lane, outside
  a finished (terminal) lane, with a non-planning status. The ephemeral executor lane never takes a checkout
  lease, so this rung is what makes a live-held card readable at all.
- `unassigned` — nobody owns it; this is a MEASURED fact, not an absent field. A surface answers it only
  where a live hold is POSITIVELY ruled out: a planner lane, a `planning`/`needs-replan` status, or an
  enrichment read that found no live work item.
- `unknown` — the read could not answer. `unknown` is NEVER collapsed into `unassigned`: a read that could
  not answer must not read as an invitation to re-bind live work. The `unknownReason` field names why:
  `partial-projection` (no ownership source keys present), `enrichment-unavailable` (the live-lane read
  failed), `lane-read-unavailable` (a row-fields-only surface — list/search rows, the mirror, the CLI show
  renderer — cannot consult the live lane in a non-planner lane, so a live hold cannot be ruled out; this is
  the code-review B3 gap rule), or `terminal-lane` (the card sits in a finished/archived lane, so no live
  owner is claimed and the card is NOT a routing invitation — code-review B5).

Three rules for routing decisions, all enforced by tests:

1. **`agentId` is not a mirror key.** It has never existed in `task.json`. The real raw column is
   `assignedAgentId`, and it is mirrored only while valued — `releaseTaskFromAgent` clears it on every
   executor handoff, so an ABSENT `assignedAgentId` key means "cleared or never assigned" and is NOT an
   ownership answer. Read the derived `ownership` answer instead.
2. **A `branch`/`worktree` with no execution stamp is the planner's leftover checkout, not a holder.** The
   task worktree and its `fusion/<id>` branch are acquired at PLANNING time and survive as planner scratch
   (the self-healing pre-execution sweep treats exactly that shape as a removal candidate). Most of a live
   `todo` backlog carries them; presence-as-holder would invent holders and refuse the coordinator's own
   binds.
3. **Never route from an absent or unreadable key.** Before assigning or delegating, read the card's owner
   answer (`fn_task_show` → `Owner:` line, or the list row token). `fn_task_assign`, the pi
   `fn_task_update(agentId)` path, and the duplicate-canonical routing of `fn_delegate_task` / the pi
   `fn_task_create(agentId)` all refuse a re-bind of a held card with the holder named unless you pass
   `takeOwnership: true` — and they ALSO refuse an `unknown` answer without it, because an unreadable
   ownership read is never an invitation to overwrite a live holder (code-review B1). The guard evaluates
   BOTH durable sources independently: a request from the checkout-lease holder still refuses when a
   DIFFERENT durable assignee exists (code-review B2), and the refusal sentence names every holder plus the
   evidence field names.

**Propagation limit.** Riding Critical Rules is what makes the pointer survive an agent's own `HEARTBEAT.md`, which otherwise fully replaces the built-in procedure. The converse is the limit: instruction text and durable agent long-term memory that still command those reads live outside this constant, `POST /api/agents/:id/upgrade-heartbeat-procedure` is the only route that re-seeds an already-written per-agent procedure file and it overwrites operator edits, and the memory seam is append-only, so a superseding rule is published beside the stale one instead of replacing it.

#### Wake reason values (message wakes)

Heartbeat prompts derive wake reason from trigger context plus current inbox snapshot:

- `message_received` — non-forced wake-on-message trigger with unread inbox content still present.
- `message_received_urgent` — forced/user-urgent wake-on-message trigger with unread inbox content still present.
- `message_received_already_consumed` — wake-on-message trigger fired, but unread inbox/room/comment snapshot is empty at prompt assembly time (already consumed by an earlier serialized run or in-run mailbox read).
- `message_received_urgent_already_consumed` — forced wake equivalent of the already-consumed condition.

The Wake Delta block now includes an inbox snapshot line (`- inbox snapshot: <N> message(s)` or `- inbox snapshot: empty (already consumed)`) so agents can distinguish a true message payload from a stale wake trigger.

For `wake-on-message` / `wake-on-message-forced` runs, Wake Delta also adds:

- `- wake trigger source: message <messageId> from <fromType>:<fromId> (forced when applicable), <still unread|already consumed at snapshot>`

And engine logs emit a structured correlation line keyed by `[wake-trigger-diagnostics]` with the triggering message metadata plus snapshot counters (`inboxUnreadCount`, `wakeMessageStillUnread`, `pendingRoomMessages`).

For delayed delivery diagnosis, correlate the mailbox message ID with that line. A durable reconciliation may identify a newly visible CLI message; no eligible recipient means response mode, sender, or state gating declined it; and an active serialized run defers the coalesced wake until it can start. A run-start failure is logged separately. The engine must be running for reconciliation and CLI replies.

**Debugging empty-inbox wake noise**

1. `grep "\[wake-trigger-diagnostics\]" <engine-log>`
2. Find lines where `triggerDetail=wake-on-message` (or forced variant) and `inboxUnreadCount=0 wakeMessageStillUnread=false`.
3. Correlate `messageId`, `from=`, and `run=` with the run's Wake Delta block; this indicates a false-positive wake where the trigger message had already been consumed by snapshot time.

### Operator Comments Are Delivered, Not Counted

<!-- FNXC:CommentDelivery 2026-09-27-20:18: RUFU-259 — the wake counted comments while no agent could read them. -->

A comment or steering note is only worth what its recipient can read. Every operator-facing write path — the
task-detail comment box and Activity composer, review-address, PR address-feedback, Planner Chat steering, and
`fn task comment` / `fn task steer` — writes the body into one resolved agent's inbox before it answers.

- **Recipient resolution** is one agent, in this order: task assignee → the agent bound to the card's current
  workflow column → an agent bound to the card's selected workflow → an idle triage-class agent (planning lane)
  → an idle executor-class agent (work lane). Ambiguity never fans out: two candidates at one rung stop the walk
  rather than pick arbitrarily or deliver twice.
- **Idempotent per comment.** The inbox row is keyed `task-comment:<taskId>:<commentId>`, so a re-posted comment
  or a retried request cannot queue the same instruction twice.
- **Wake policy is unchanged by delivery.** Only a user-authored comment stamps `metadata.wakeRecipient`, which
  is the existing convention for overriding an agent's `messageResponseMode`. Comments authored by agents are
  delivered but never force a run. An `on-heartbeat` agent receives the body and reads it on its next tick; an
  `immediate` agent is also woken now, in-process, when a heartbeat monitor is reachable.
- **A comment that reaches nobody is a reported fact**, never a silent one: it is recorded in run-audit
  (`task:comment-delivery-unowned`), mailed to the operator's inbox, and logged on the card.
- **A spec-change comment routes to the planning side and re-queues the card (RUFU-816).** `--replan` on
  `fn task comment` / `fn task steer`, the dashboard comment/steer routes' `replan` field, and the Comments-tab
  composer's labelled checkbox declare the intent explicitly — it is never sniffed from the body. Under the
  intent the work-side rungs walk past non-planning agents (recording the fixed skip tokens), the planning
  lane set widens with the columns the card's own workflow plans in, and when the delivery lands the card is
  durably re-queued for replanning (`status: needs-replan` in place, no column move) with the request episode
  under `sourceMetadata.specChangeReplanRequest`. The bounded self-healing sweep
  `reconcile-spec-change-replan-requests` is the recovery owner when that write does not stick; a plain note
  keeps the pre-RUFU-816 path byte for byte. Audit rows are ids/counts/fixed enums only
  (`task:spec-change-reentry`, `task:spec-change-reentry-no-action`); see `docs/run-audit.md`.
- **Text answers state the outcome.** `fn task comment`, `fn task steer`, and Planner Chat steering print the
  agent the body reached, or plainly say nobody was told. "Comment added" is not a delivery claim.
- **Inbox routing and planner inclusion are two different facts (RUFU-1105).** The delivery line above reports
  who was told; it is never a claim that the note reached the planner. The planner's mandatory `## User Comments`
  section (the one carrying "Address every comment") is built by one shared strict predicate —
  `isOperatorCommentAuthor` from `packages/core/src/tasks/comment-author.ts` — on the author actually stored:
  only the canonical operator identity qualifies, so agent comments can never steer a spec by talking to
  themselves. Both CLI commands state planner inclusion as their own sentence ("Planner context: yes/no …"),
  derived from that predicate, never from the routing result. `fn task comments` labels every row's class
  (`operator` / `agent` / `attribution`). An explicit `--author` (a teammate, a QA pass) records third-party
  attribution: the row is stored verbatim but stays out of the mandatory section. Agents post with
  `--author agent-<id>`; authoring the operator constant is only a deliberate on-behalf-of override.

<!--
FNXC:CliTextIntake 2026-12-05-04:03 (RUFU-780):
The bullet above is about a body that reached its recipient. This one is about a body that was never the
sender's: an agent or operator who typed a typoed switch used to have it become the comment text, and the
command then truthfully reported delivering it. For a lane that reads its own inbox back with
`fn_task_show commentIds`, a mistranscribed instruction is worse than a failed one, because it looks
legitimate.
-->
- **A body is what was typed, or nothing is.** `fn task comment`, `steer`, `log`, `rename`, `create`, `plan`
  and `refine` validate their argv before opening a store, so an unknown or misplaced `--switch` exits
  non-zero naming the flag and ends with `Nothing was written.` — no row, no inbox record, no woken agent.
  A multi-line body goes through `--body-file <path>` or `--body-stdin`, which hand over the bytes verbatim;
  passing one through the shell is how backticks and quotes were lost (RUFU-259). See
  [CLI reference: text from a file or stdin](cli-reference.md#text-from-a-file-or-stdin).
- **An author is who wrote it, or the write is refused.** A comment or steering note written from an agent
  session is never stored under the operator's identity (RUFU-920). The CLI classifies its shell from the
  session markers (`PI_SESSION_ID`, `PI_SESSION_FILE`, `FUSION_AGENT_SESSION` — the engine stamps the last one
  on every agent-injected runtime); in an agent-class shell `fn task comment` / `fn task steer` accept
  `--author` only when it names an agent (`agent`, `agent-<id>`, `system`), otherwise the write is refused
  with `COMMENT_AUTHOR_UNPROVEN`, a deduped History line on the card, exit 1, and no row. An operator-shaped
  `--author` (`"user"`, a human login) is refused in an agent shell the same way. An operator terminal keeps
  the classification behavior: its default author is the canonical operator identity (RUFU-1105 — the former
  `$USER` default is gone, because a shell username can never satisfy the planner's operator predicate).
  The dashboard routes are unchanged — the dashboard UI authors through its own resolved caller.

What the woken agent can read back:

- The Wake Delta header `- triggering comments: 2 of 3 readable on this card` separates the count the agent can
  act on from the count that was advertised. Every advertised id then gets its own line — the body with its
  author when the card holds it, or `- [unknown] (commentId: …): body is NOT on this card — do not guess its
  content` — and the block ends with the exact `fn_task_show(id: "<taskId>", commentIds: […])` call to re-read them.
- `fn_task_show` takes `commentIds` (up to 20) and returns matching task comments **and** steering comments with
  author and timestamp, labelling an advertised id it cannot find rather than silently omitting it.
- When prompt trimming elides comment blocks, the marker keeps the pointer alive: `… (older comments hidden;
  read them with fn_task_show commentIds=["…"])`. Trimming never removes the only copy of an id.

Delivery is a body hand-off and a wake only. It grants no lifecycle authority: reading comments stays read-only,
the comment-to-replan release path is untouched, and await-input answers and `[planner-oversight]` nudges keep
their existing channels rather than becoming comments.

### Default Procedure: Bound-Task Scope Discipline

The shipped default `HEARTBEAT_PROCEDURE` (in `packages/engine/src/agent-heartbeat.ts`) now requires bound-task classification on each tick: `executor-class`, `blocked`, or `coordination-class`.

- `executor-class` = implementation work (code/tests/docs prose/build-lint-typecheck)
- `blocked` = blockedBy/dependency/peer/external wait state
- `coordination-class` = planning/triage/routing/decision/review work

When the bound task is `executor-class` or `blocked`, the default procedure directs the run to pivot toward coordination levers (in-progress risk scan, stale in-review queue, idle direct reports, strategic memory themes) rather than trying to advance implementation from heartbeat. When the task is `coordination-class`, the heartbeat can engage directly with the bound task.

For an `executor-class` card the release lever is `fn_task_handoff_to_workflow_executor`: a task-row compare-and-set on the heartbeat's own ownership, not a status write. It answers with a reason, and the reason decides the next action — `already_released` and `assigned_to_other` mean the lane no longer owns the card, so normal Workflow Executor admission owns its next step and calling the tool again cannot change that (RUFU-626). A host that constructed its `AgentStore` without the constructor-only `taskStore` mount is an environment configuration defect, not a card verdict: it surfaces as a structured tool error (`isError`, outcome `infrastructure_unavailable`) naming the mount, never as an unbounded `tool_error`, and the heartbeat tick still completes. Auto-claim names the same class in its own warning so "this host has no TaskStore mount" is distinguishable from a candidate-filter result.

The manager-facing reports health block in that prompt is populated from `AgentStore.getAgentsByReportsTo(agent.id)`. Engine code must call that store method with its `AgentStore` instance binding intact because some implementations resolve direct reports through `this.listAgents()`. If the section disappears unexpectedly, look for logs like `Failed to load reports ... Cannot read properties of undefined (reading 'listAgents')`, which indicate an unbound method call regressed.

Direct-report staleness in this reports-health block uses each report's effective heartbeat interval (after `heartbeatMultiplier` is applied once), with threshold `max(effectiveHeartbeatIntervalMs × 1.5, 10 minutes)`. This matches the CEO manual health-check rule and avoids false positives for long-cadence reports. A `running` report is separately marked **stuck** after `2 × heartbeatTimeoutMs` only when something proves work is still open: the run registry holds an `active` run for that agent whose `fn_heartbeat_done` the engine never acknowledged, or this process holds a heartbeat session for it (RUFU-783). Age alone is what excuses a lane from judgement, never what condemns one: an aged `running` row with no such proof renders `no live run behind the running badge`, or `done accepted, engine reclaim pending` when the acknowledgement is on the row. That bucket is non-actionable — no bold, neither the word `stuck` nor `stale`, and no line in "Actions for Unresponsive Reports" — because the badge is a bookkeeping desync the lifecycle reclaims, not a lane a manager should investigate. No staleness threshold moved; the reap thresholds are untouched too.

When Reports Health says **stuck**, preserve useful work first: check task-log and step freshness, the active heartbeat run, and worktree/session liveness. Do not stop or reassign an agent with live progress; ask for status if needed. Reassign only after confirming both no live session and no forward progress. The monitor, scheduler, and self-healing reattach/reconciliation paths continue to repair genuine orphaned runs.

The **Assignment review** step of the lite procedure reads the live row, not the disk: it names `fn_task_show` for the card's current state and `fn_task_document_read` for its documents, on the basis that the card's description, triggering comments, and `PROMPT.md` are already in this prompt. The step heading itself is load-bearing and asserted in both directions by `packages/engine/src/__tests__/heartbeat-executor.test.ts` — present on a lite task-scoped run, absent on a strict run — so reword the body and keep the heading byte-stable (RUFU-705).

This behavior is inherited by new non-ephemeral agents because agent creation seeds a per-agent `HEARTBEAT.md` file from the built-in default. If an agent sets `heartbeatProcedurePath`, that markdown file fully replaces the built-in default at runtime for task-scoped heartbeats. No-task heartbeats always fall back to the ambient built-in procedure so the prompt never references task-only tools.

For pre-existing agents, use `POST /api/agents/:id/upgrade-heartbeat-procedure` (also exposed as **Upgrade to Default Heartbeat Procedure** in the agent detail Config tab) to re-seed from the current built-in constant. When the built-in default changes, running this upgrade propagates the new default to existing agents; direct operator edits to an agent’s existing procedure file are preserved unless this upgrade is run (the upgrade overwrites the per-agent file).

### Manual / On-Demand Runs Are Autonomous Heartbeats

`POST /api/agents/:id/runs` with `source: "on_demand"` executes the same autonomous heartbeat flow as timer/assignment triggers. It is **not** a mailbox-only poll.

Expected behavior for both manual and automatic triggers:
- Re-check identity/instructions context for this tick
- Process wake delta first (including message/comment wakes)
- Re-evaluate assignment state
- Take exactly one concrete next action
- Finish with `fn_heartbeat_done` (terminal for that wake — see Heartbeat Completion Is Terminal)

Messages remain an important input signal, but they do not replace the heartbeat procedure.

### Heartbeat Completion Is Terminal

`fn_heartbeat_done` ends the wake. Its result carries the runtime's batch-termination hint, so once the model calls it the session stops requesting further turns instead of continuing the loop, and one wake yields exactly one completed heartbeat run. The first call records the wake's disposition (`heartbeatSummary`, tool-call count, session stats, token accumulation, message read-state) and answers `Heartbeat complete.` — with `Summary: …` appended when a summary was given.

A second call inside the same wake is a terminal **no-op**: it records nothing, answers `Heartbeat already complete for this run. Nothing further was recorded; this turn is ending.`, and cannot overwrite the disposition the first call wrote. Termination state is per run, so every later wake gets a normal first completion.

Two boundaries matter for anything else wired to this:

- **Batch rule.** The runtime ends the run only when *every* finalized tool result in that batch signals termination. `fn_heartbeat_done` bundled with another tool in one batch therefore does not end that batch — the next, un-bundled call will. That is why the tool description says to call it alone in its batch.
- **No scheduler backoff is involved.** This is in-session termination only; the next-wake math is untouched, so a new message or comment wake still dispatches immediately.

RUFU-354 is the motivating incident: one lane called `fn_heartbeat_done` eight times inside 361 s — twice in a row 2.603 s apart with no tool call between them — because a done result was only text, the model kept going, and the last call's summary overwrote the run's disposition.

### Heartbeat/Executor Separation (Current Behavior)

For permanent agents, heartbeat runs now continue as an ambient coordination loop even when the currently bound task is blocked from normal task progress.

- **Heartbeat path**: coordination, wake processing, mailbox/delegation/memory/task-creation actions, and lightweight ambient follow-through.
- **Executor path**: task-body implementation work from task steps/prompts.

When `allowParallelExecution` is set to `false` on a permanent agent, the two paths serialize symmetrically:
- Heartbeat does not start while the bound task has an active executor session.
- Executor does not start while the agent has an active heartbeat run.

When `allowParallelExecution` is `true` (default), both paths may run concurrently.

## Heartbeat Run Mailbox Checking

When messaging tools are enabled for an agent, heartbeat runs check for unread mailbox messages during execution regardless of the trigger type. This ensures agents can see and respond to incoming messages without needing an explicit wake-on-message trigger.

### Reply Linking Contract

Mailbox replies use `message.metadata.replyTo.messageId` as the stable reply link.

- `fn_read_messages` includes each message ID in its human-readable output so agents can target a specific message.
- When a message has `metadata.replyTo.messageId`, `fn_read_messages` now includes one-level reply-parent context inline (and in structured tool details) so heartbeat/mailbox runs can understand what the message is replying to without expanding full threads.
- `fn_send_message` supports `reply_to_message_id`; when provided, the sent message is stored with `metadata.replyTo.messageId`. If that parent was addressed to the sending agent, the tool safely defaults its recipient to the parent's sender; foreign, missing, or misaddressed parents cannot supply a recipient.
- When that parent was addressed to the replying agent, the reply **also acknowledges it**: the parent is consumed as handled (see [Message Consumption Lifecycle](#message-consumption-lifecycle-the-read-flag)). A reply to a parent addressed to someone else never consumes it.
- Heartbeat prompts explicitly instruct agents to include `reply_to_message_id` and the exact sender ID when replying.

The dashboard mailbox UI also uses the same metadata contract when users click **Reply**, so user and agent replies share one threading model.

### Message Consumption Lifecycle (the `read` flag)

<!-- FNXC:HeartbeatMessageAck 2026-11-10-05:37 (RUFU-348): the lifecycle this section states was measured, not assumed. A heartbeat tick re-advertises every unread row (the pending-message snapshot reads getInbox({ read: false })), and before this change exactly one writer set the flag on an agent lane — the post-run sweep, which is gated on a SUCCESSFUL run. A tick that answered a message and then failed therefore re-woken the agent forever: RUFU-344 measured one answered message read five times across four paid heartbeat sessions. -->

`read` is the platform's single "this message has been consumed" flag. There is no second ack column: a thread reply and an explicit ack are two *writers* of the same fact, so every existing reader (`getInbox`, `unread-count`, mailbox categories, dashboard badges) stays consistent without reconciliation.

The flag is **one shared column per message row**, not a per-participant copy. Writes are recipient-scoped (`markInboxAsRead(ownerId, ownerType, ids)` flips only rows whose `toId`/`toType` name that recipient), but a row an operator also opens in a thread shows the same read state.

Three ways a message stops being pending:

| Writer | Scope | When it fires |
| --- | --- | --- |
| Post-run sweep (`markInboxAsRead`) | Exactly the ids the run surfaced into its prompt | After a **successful** heartbeat run only |
| Threaded reply (`fn_send_message` + `reply_to_message_id`) | The parent message | On send, when the parent was addressed to the replying agent |
| `fn_ack_messages` | The listed ids | Whenever the agent calls it on its own ids |

Rules this lifecycle keeps deliberately:

- **A failed run still re-delivers.** The post-run sweep is skipped when the run fails, and `fn_read_messages` is never allowed to consume what it reads — a read that acks would silently drop mail after a crashed tick. Unanswered mail re-advertises by design (at-least-once delivery).
- **The agent has a way out.** Before `fn_ack_messages` existed, an agent that handled a message without owing a reply had no tool-reachable way to stop the re-wake, because the only writer was coupled to run success. `fn_ack_messages` is recipient-scoped (ids addressed to anyone else are refused), idempotent (a repeat reports `alreadyRead`, not an error), and reports a store failure as a flagged tool error rather than throwing.
- **There is no bulk ack on purpose.** `fn_ack_messages` takes ids only. A blanket `markAllAsRead` consumes mail that arrived while the current run was in flight and was therefore never in its prompt — measured live, a blanket sweep once cleared 162 messages no agent had been shown. Keeping the agent surface id-list-only is what makes consumption provable against what the agent actually read; the engine's own post-run sweep retires only surfaced ids for the same reason.

Measured visibility of an agent ack, because the flag is shared:

- The operator's mailbox badge counts **user-addressed** rows only (`getMailbox(DASHBOARD_USER_ID, "user")` filters `toType = 'user'`), so an agent consuming its own mail does not decrement it.
- The agent-to-agent unread aggregate **does** move: `getUnreadAgentToAgentCount()` counts `type = 'agent-to-agent' AND read = 0` with no recipient filter, so an ack on such a row is reflected there immediately.
- The agent-inbox list route reads the same flag, and every `markAsRead` emits the `message:read` SSE event, so dashboard mailbox surfaces refresh live rather than showing a stale "unread".

### Reply-time acknowledgement and the wake cursor

A thread reply consumes its parent even when the run that sent it later fails, which is the case the post-run sweep cannot cover. The heartbeat suppression cursor is unaffected in kind: it already records the message ids the store confirmed read, so a reply-acknowledged id is simply no longer an unread row for the next tick's "is anything newer" check.

### Dashboard user recipient convention

For dashboard user messaging, agents should target the canonical user recipient ID `dashboard`.

When an agent is sending to the dashboard user through `fn_send_message`, the message must be stored as `agent-to-user` (agent → dashboard user), not as a user/CLI → agent mailbox message.

Runtime safeguards defensively normalize the legacy alias forms below to the same logical dashboard user:
- `dashboard` (canonical)
- `user:dashboard`
- `User: user:dashboard`

If the message type is omitted but the recipient normalizes to the dashboard user alias, routing defaults to the `agent-to-user` direction to preserve correct inbox semantics.

This normalization applies on send and mailbox reads, so replies from agents still land in the dashboard inbox even when older alias-like recipient strings appear.

### How It Works

Heartbeat runs now surface both direct-message inbox traffic and recent room activity for rooms the agent belongs to. Room traffic is lookback-based (bounded to the prior completed heartbeat / `lastHeartbeatAt`, capped at 24 hours) and is only shown when there are unread/recent messages worth surfacing.

1. **Message Prefetch**: When `messageStore` is available, heartbeat runs fetch up to 10 unread inbox messages for the agent.
2. **Room Prefetch**: When `chatStore` is available, heartbeat runs fetch up to 10 recent room messages per active room (30 total max, self-authored room messages excluded).
3. **Prompt Injection**: Pending messages are injected into the execution prompt with message ID, sender, and timestamp information, followed by a **Pending Room Messages** section grouped by room.
4. **Reply Guidance**: System instructions remind agents to reply with `reply_to_message_id` for direct messages and use `fn_post_room_message` only when room content is relevant to the agent’s role/identity. A reply sent that way acknowledges its parent, and mail that needs no reply is retired with `fn_ack_messages`.
5. **Mark as Read**: After successful heartbeat completion, the direct inbox messages the run actually surfaced are marked as read (see [Message Consumption Lifecycle](#message-consumption-lifecycle-the-read-flag)).
6. **Failed Runs**: If the heartbeat execution fails, inbox messages remain unread for retry on the next run — except any the run already answered in-thread or explicitly acknowledged, which are genuinely handled.

### Room Coordination Notices (FN-5425)

Heartbeat prompts may include a **Room Coordination Notices** section after **Room Ambiguity Notices** when both conditions are true:

1. A pending room message contains explicit task-filing intent (for example, "file a task" / "create a task").
2. The room currently has at least two active agent members.

This notice is advisory prompt-layer routing (not server-side serialization), with two branches:

- **claim**: the agent should post a one-line claim via `fn_post_room_message` first, then call `fn_task_create`, then post the resulting task ID back to the room. The ID is echoed with whatever prefix the project's `settings.taskPrefix` mints, so the instruction names "the task id the call returned" rather than a fixed `FN-NNNN` shape (RUFU-352).
- **defer-suggested**: a peer claim or task announcement was already seen in recent room history; the agent should **not** call `fn_task_create`, and should instead acknowledge the prior claim/announcement via `fn_post_room_message`. The prior card is recognized by the canonical task-id grammar (`[A-Z][A-Z0-9]*-<digits>`), defined once in `@fusion/core` at `packages/core/src/tasks/task-id-token.ts` as `TASK_ID_TOKEN_SOURCE` / `TASK_ID_TOKEN_PROSE_SOURCE` and re-exported by the engine, so commit attribution, room coordination, the duplicate-close marker, the self-defeating dependency guard, and title-id drift all speak one grammar (RUFU-352, RUFU-730). An announcement naming a non-`FN` card such as `RUFU-318` still defers; a token embedded in a longer hyphenated word (for example `step-3-build`) is deliberately not treated as a card id, and only a whole canonical id (`taskIdPrefixOf`) is ever treated as one where text gets rewritten.

Deterministic duplicate prevention remains authoritative: FN-4918, FN-4829, FN-5152, and FN-5220 are still the hard intake backstop. The coordination notice reduces upstream duplicate pressure but does not replace those guards.

Each coordination decision emits a run-audit `mutationType` of `room:coordination:branch` with metadata:

- `roomId`
- `agentId`
- `branch` (`"claim" | "defer-suggested"`)
- `memberCount`
- `intentCue`
- `priorClaimMessageId`
- `priorTaskId`

Layering order is intentional: ambiguity guidance renders first, coordination guidance renders second.

### Message Response Modes

The `messageResponseMode` runtime configuration controls when agents are triggered by incoming messages:

| Mode | Behavior |
|------|----------|
| `immediate` | Agent wakes promptly when a message arrives; the running engine uses both its local hook and durable mailbox reconciliation. |
| `on-heartbeat` | Agent processes ordinary messages during normal heartbeat runs only. A valid user forced wake may override this mode. |

In the dashboard **Agent Settings** UI, this is surfaced as **Message Response Mode** with matching help text.

**Important**: Both modes include messages in the execution prompt. The `immediate` mode additionally triggers an on-demand heartbeat. A running engine reconciles unread durable mailbox records so messages written by short-lived CLI or other-process MessageStore instances are not dependent on their process-local hook. `on-heartbeat` relies on the next scheduled heartbeat unless a user-originated `wakeRecipient=true` message supplies a valid forced-wake override.

### One-off send-time immediate wake override

When sending a message to an agent from the dashboard mailbox composer, users can optionally enable **Wake agent immediately** for that send.

- The checkbox is shown only for agent recipients.
- If the target agent already uses `messageResponseMode: "immediate"`, the checkbox is shown as checked/locked to reflect that wake behavior is already always-on.
- The send-time `wakeImmediately` flag is transport-level only; it does **not** change the agent's saved `runtimeConfig.messageResponseMode`.
- On successful send with `wakeImmediately: true`, the API best-effort invokes an on-demand heartbeat (`triggerDetail: "wake-on-message"`) in the correct project scope.

### Message Visibility

- **Timer-triggered runs**: Check mailbox and include pending messages
- **Assignment-triggered runs**: Check mailbox and include pending messages
- **On-demand runs**: Check mailbox and include pending messages
- **Wake-on-message triggers**: Check mailbox and include pending messages (same as other triggers, but triggered immediately)

This ensures inter-agent and user-to-agent communication is visible to agents on each run, avoiding stale coordination, missed instructions, and delayed responses.

## Agent Spawning

Executor sessions can spawn child agents through `spawn_agent`.

Behavior:

- Child agents run in separate worktrees
- Parent/child relationship is tracked
- Limits enforced:
  - `maxSpawnedAgentsPerParent` (default 5)
  - `maxSpawnedAgentsGlobal` (default 20)
- Child sessions terminate when parent task ends

### Approval-governance relationship (FN-3973)

`spawn_agent` is intentionally treated as an **ephemeral runtime mutation**, not durable provisioning:

- `fn_spawn_agent` stays in action-gate `task_agent_mutation` classification.
- Spawned children are created with ephemeral metadata (`metadata.type = "spawned"`) and task-scoped ownership (`reportsTo = parentTaskId`).
- Parent teardown terminates/deletes spawned children; they are not durable hires.
- Therefore `projectSettings.agentProvisioning` (FN-3791 policy for durable `fn_agent_create` / `fn_agent_delete`) does **not** govern `spawn_agent`.

If a deployment config requires approval for `task_agent_mutation`, `spawn_agent` uses the standard action-gate approval pause/resume path (`awaiting-approval` + `/api/approvals/:id/decision`).

## Agent Delegation

Executor and heartbeat agents can coordinate through six built-in tools: `list_agents`, `delegate_task`, `agent_create`, `agent_delete`, `get_agent_config`, and `update_agent_config`.

Delegation is designed for cross-agent handoff (e.g., an executor handing off to a QA agent). For parallel worktree-based parallelization, use `spawn_agent` instead.

### `list_agents`

List all available agents in the system. Shows each agent's name, role, state, personality (`soul`), and current assignment.

| Parameter | Type | Description |
|-----------|------|-------------|
| `role` | `string` (optional) | Filter by agent role/capability (e.g., `"executor"`, `"reviewer"`) |
| `state` | `string` (optional) | Filter by agent state (e.g., `"idle"`, `"active"`, `"running"`) |
| `includeEphemeral` | `boolean` (optional) | Include ephemeral/runtime agents (default: `false`) |

### `delegate_task`

Create a new task and assign it to a specific agent for execution. The task goes to `todo` and will be picked up by the target agent on their next heartbeat cycle.

| Parameter | Type | Description |
|-----------|------|-------------|
| `agent_id` | `string` (required) | The agent ID to delegate work to |
| `description` | `string` (required) | What needs to be done |
| `dependencies` | `string[]` (optional) | Task IDs this new task depends on |
| `override` | `boolean` (optional) | Set true to bypass executor-role assignment policy |

**Error cases:**
- `"ERROR: Agent {agent_id} not found"`
- `"ERROR: Cannot delegate to ephemeral/runtime agent {agent_id}"`
- `"ERROR: Agent {agent_id} has role \"...\"; implementation task <new> requires an \"executor\"-role agent by default, with durable \"engineer\" supported only for explicit routing. Pass override=true to bypass."`
- `"ERROR: Task ID already exists: {id}"` (allocator collision; request fails without mutating the existing task)

### `agent_create`

Create a new non-ephemeral direct-report agent. By default, the created agent reports to the caller; privileged (CEO-level) callers can set `reportsTo` to another manager.

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | `string` (required) | Name for the new agent |
| `role` | `"triage" \| "executor" \| "reviewer" \| "merger" \| "engineer" \| "custom"` (required) | Agent role/capability |
| `soul` | `string` (optional) | Agent personality/identity text |
| `instructions_text` | `string` (optional) | Inline custom instructions |
| `instructions_path` | `string` (optional) | Path to instructions markdown file |
| `reportsTo` | `string` (optional) | Manager agent ID. Defaults to the calling agent |
| `heartbeat_interval_ms` | `number` (optional, min `1000`) | Heartbeat polling interval in milliseconds |
| `heartbeat_timeout_ms` | `number` (optional, min `5000`) | Heartbeat timeout in milliseconds |
| `max_concurrent_runs` | `number` (optional, min `1`) | Maximum concurrent heartbeat runs |
| `message_response_mode` | `"immediate" \| "on-heartbeat"` (optional) | How the agent responds to messages |

**Authorization rule:** Non-privileged callers may only create agents that report to themselves; privileged callers may set any `reportsTo` target.

**Error case:**
- `"ERROR: You can only create agents that report to you"`

### `agent_delete`

Delete a non-ephemeral direct-report agent. Deletion is blocked when the target holds a checkout lease unless `force: true` is provided, and assigned tasks can be reassigned during deletion via `reassign_to`.

| Parameter | Type | Description |
|-----------|------|-------------|
| `agent_id` | `string` (required) | Agent ID to delete |
| `force` | `boolean` (optional) | Force delete even if the agent currently holds a checkout lease |
| `reassign_to` | `string` (optional) | Replacement agent ID for tasks currently assigned to the deleted agent |

**Authorization rule:** Callers can delete agents where `target.reportsTo === caller.id`; privileged callers may delete any non-ephemeral agent.

**Error cases:**
- `"ERROR: Agent {agent_id} not found"`
- `"ERROR: You can only delete agents that report to you"`
- `"ERROR: Cannot delete ephemeral/runtime agent {agent_id}"`
- Underlying store errors (for example, an active checkout lease) are returned as `"ERROR: {message}"`; provide `force: true` to bypass lease-related blocking.

### Engine-session task reassignment

Engine-managed agent sessions (executor, heartbeat, triage, workflow-step, and dashboard chat) expose `fn_task_assign(task_id, agent_id, override?, takeOwnership?)` to retarget an existing task by ID. It uses the same durable-agent and role/assignment-policy checks as `fn_delegate_task`; ephemeral agents and `assignmentPolicy: "none"` cannot be selected, and `override` only bypasses the role check.

**Holder refusal (RUFU-1096).** Before writing, the tool derives who owns the card through the same ownership read every task read renders (`fn_task_show`, `fn_task_list`, `fn task show`, and the `task.json` mirror all carry the same answer). A card whose derived ownership names a CURRENT holder other than the requested agent — another durable agent (`agent-assigned`), a checkout lease (`checkout-lease`), or a live execution lane (`lane-held`) — is **refused with the holder named**, the qualifying evidence field names, and the card id, and performs NO store write. `unassigned` and `unknown` proceed exactly as before: an unreadable card is a failed read, never a claimed holder, and a planner-scratch card (a `branch`/`worktree` with no execution stamp) stays bindable because branch/worktree presence is never holder evidence. Re-assigning the card's CURRENT holder is a no-op, not a takeover. Pass **`takeOwnership: true`** only when you intend to take over a held card; the existing `Agent task link synced: <previous> -> <new>` History line remains the durable record of the re-bind. `override` stays the ROLE bypass it always was — it is independent of `takeOwnership`, the ownership bypass.

`fn_task_update` in engine sessions remains lifecycle-only. In the CLI/pi extension, use the existing `fn_task_update(id, agentId)` reassignment field instead; there is no redundant CLI `fn_task_assign` alias. If engine `fn_delegate_task` finds a deterministic duplicate, it updates the canonical task's requested owner and column before returning and reports the actual owner rather than promising an incorrect heartbeat pickup.

### Role-based assignment policy

Implementation-task routing distinguishes explicit specialist assignment from generic backlog pickup:

- **Explicit assignment/delegation** (`PATCH /api/tasks/:id/assign`, `fn_delegate_task`, `fn_task_create`/`fn_task_update` with `agentId`): `role: "executor"` is always supported, and durable `role: "engineer"` is also supported without override.
- **Backlog pickup/auto-claim** (unassigned implementation work): remains executor-only by default; durable engineer agents do not auto-claim generic unassigned implementation backlog.
- Other non-executor roles (for example `reviewer`, `merger`, `custom`) still require an explicit override path on that surface (`override: true`) when intentional.
- Override delegations are persisted with task source metadata (`executorRoleOverride`) so inbox selection and heartbeat execution can intentionally run that assigned implementation task on the targeted durable non-executor agent.

**Automatic selection also honours the audit-only charter (RUFU-353).** A second, orthogonal field — `runtimeConfig.auditOnly` — removes a lane from every owner choice that *nobody decided*, while leaving every path above it that names a principal intact. `isAgentAutoAssignable` (`packages/core/src/agents/agent-role-policy.ts`) is the single source of truth and refuses a charter lane, so intake pool selection, backlog auto-claim, and rehome-candidate selection all exclude it in one gate; the workflow role pool applies the same predicate at its candidate filter because `hasWorkflowRoleCapability` is deliberately structural capability and is shared with the named-authority branches. A charter lane that is the *only* candidate for a stage takes the pre-existing exhaustion hold (`workflow-role-pool-exhausted:<role>`) or the already-audited `unowned` / `task:intake-owner-unresolved` intake outcome — never an implementation session. Why a distinct field rather than a fourth `assignmentPolicy` value: that enum is already persisted on live agents and consulted across many files (redefining it is a live-migration risk), and `"none"` refuses explicit routing on purpose (#2015), which a charter for an audit lane must not do. The reason the field exists at all is that a charter written only in an agent's `instructionsText`/`soul` is prose — nothing in the routing path reads it, and four implementation cards were bound to an audit-only executor in six days before it was machine-readable. See [Implementation card bound to an audit-only lane](./solutions/reliability/implementation-card-bound-to-audit-only-lane.md).

## Heartbeat Monitoring and Trigger Scheduling

Heartbeat/executor ownership now actively renews persisted task lease metadata while work is running (`checkoutLeaseRenewedAt` plus owner node/run context). Abandonment recovery is fenced by `checkoutLeaseEpoch` and executed only through `MeshLeaseManager.recoverAbandonedLease(...)`, so stale owners cannot reclaim tasks after recovery.

Fusion's `HeartbeatTriggerScheduler` supports five trigger types:

- `timer` — periodic wake based on heartbeat interval
- `assignment` — wake when task is assigned to agent
- `on_demand` — manual run trigger (`POST /api/agents/:id/runs`)
- `automation` — triggered by scheduled automation jobs
- `routine` — triggered by routine execution

All triggers respect per-agent `maxConcurrentRuns` and produce structured wake context metadata.

Pause governance for heartbeat execution:
- `globalPause` is a hard stop: timer, assignment, and on-demand heartbeats are skipped with observable run reasons.
- `enginePaused` is a soft stop for heartbeat timers: timer triggers are skipped, while assignment/on-demand triggers remain allowed for critical responsiveness paths.

### Control-Plane Lane (No Task Concurrency Gating)

Heartbeat runs from the Agents panel run on a **separate control-plane lane** that is independent of task execution concurrency limits. This ensures agent responsiveness is preserved even when task pipelines are saturated.

**Key behaviors:**

- Heartbeat runs (via `POST /api/agents/:id/runs`) execute without gating on `maxConcurrent` or in-progress task count
- The `HeartbeatTriggerScheduler` and `HeartbeatMonitor` components do not receive the task-lane semaphore
- Trigger scheduling remains responsive regardless of how busy the task pipeline is
- Active-run 409 conflict semantics still apply — a new heartbeat run is rejected if the agent already has an active run
- `POST /api/agents/:id/state` applies pause/resume immediately when monitor-bound:
  - Transitioning to `paused` first stops any active run via `HeartbeatMonitor.stopRun(agentId)`
  - Transitioning to `active` immediately calls `HeartbeatMonitor.executeHeartbeat(...)` (source: `on_demand`)

**Architectural boundary:**

| Component | Path | Concurrency |
|-----------|------|------------|
| PlanningProcessor | Task lane | Semaphore-gated |
| TaskExecutor | Task lane | Semaphore-gated |
| Scheduler | Task lane | Semaphore-gated |
| onMerge | Task lane | Semaphore-gated |
| HeartbeatMonitor | Utility/control plane | **NOT** semaphore-gated |
| HeartbeatTriggerScheduler | Utility/control plane | **NOT** semaphore-gated |
| CronRunner | Utility/control plane | **NOT** semaphore-gated |

### Timer Repair Sweep for Missing Registrations (FN-3959)

`HeartbeatTriggerScheduler` now owns a timer-registration repair sweep so durable agents cannot stay unscheduled when in-memory timer entries are lost without a follow-up lifecycle event.

Cadence:
- **Immediate startup audit**: runs once in `start()` after lifecycle watchers are attached
- **Periodic audit**: runs every 60s while the scheduler is active
- **FN-7939 audit watchdog**: an independent watchdog supervises the 60s audit driver and re-arms/runs it when the audit liveness timestamp is stale for a bounded multiple of the cadence
- **Cleanup**: periodic sweep and watchdog intervals are cleared in `stop()`

Repair eligibility:
- Durable (non-ephemeral/task-worker) agent
- `runtimeConfig.enabled !== false`
- Agent state is tickable: `active`, `running`, or `idle`
- Agent is missing from the scheduler's in-memory `timers` map, or has a present timer entry but `lastHeartbeatAt` is stale beyond the repair threshold (zombie timer)

Repair outcomes:
- **Missing timer, not stale**: timer is re-armed and INFO diagnostics are logged (`agentId`, resolved interval, elapsed time since `lastHeartbeatAt`)
- **Missing/present timer, stale**: timer is re-armed, WARN diagnostics are logged, and `agent.metadata.heartbeatTimerRepair` is updated (`repairedAt`, `staleAtRepair`, `staleRepairReason`)
- **Repeated non-advancing zombie repair**: after the bounded scheduler threshold, metadata includes the consecutive count/escalation flag and logs `reason=heartbeat-rearm-nonadvancing-escalated` instead of silently churning forever

Stale threshold:
- Repair staleness defaults to **`2 × effectiveHeartbeatIntervalMs`** (after `heartbeatMultiplier` is applied once)
- This is intentionally separate from dashboard display staleness (`1.5× effectiveHeartbeatIntervalMs` with a 10-minute floor)

Dashboard surfacing path:
- The stale-repair metadata write uses the existing `AgentStore.updateAgent(...)` path
- That emits `agent:updated`, which already flows through SSE (`packages/dashboard/src/sse.ts`)
- `useAgents` already refreshes on `agent:updated`/`agent:stateChanged` (`packages/dashboard/app/hooks/useAgents.ts`)
- No new SSE event is introduced; stale durable agents become dashboard-visible as `Unresponsive` through the existing refresh path

**Orphaned-timer invalidation on stop (FN-7718):** CLI-driven `fn agent stop`/`start` mutate the agent row from a separate process, so the in-process `agent:updated` listener never fires for those transitions — the 60s audit is the only cross-process reconciliation path. The audit now unregisters a lingering timer entry for any agent that fails eligibility (non-tickable state, `runtimeConfig.enabled === false`, or ephemeral/non-heartbeat-managed) instead of skipping past it, so a stopped agent never keeps an orphaned/"zombie" registration. `syncTimerForAgent`'s in-process start seam mirrors this: an eligible agent with a present-but-stale timer entry is force-cleared and re-armed rather than left as a no-op. This means a `stop`/`start` cycle is a durable fix — it no longer relies on the FN-7645 stale-repair path eventually catching the drift minutes later.

### Timer State Lifecycle (FN-2289)

Heartbeat timers are armed for agents in valid working states and remain armed across state transitions:

**States where timers remain armed:**
- `active` — Agent is actively working on a task
- `running` — Agent has an active heartbeat run in progress
- `idle` — Agent is between tasks, waiting for work

**States where timers are cleared:**
- `error` — Agent encountered an unrecoverable error
- `paused` — Agent is paused (e.g., by budget exhaustion, manual stop, or manual pause)

Lifecycle notes:
- Agent lifecycle is `idle | active | running | paused | error` (there is no `terminated` `AgentState`).
- Stop/termination flows land the agent in `paused`; `terminated` is reserved for heartbeat run status only.

**Key behaviors:**
- Timers remain armed when agents transition between `active`, `running`, and `idle` states
- This ensures heartbeat cadence is maintained even when agents complete tasks and await new assignments
- Ephemeral/task-worker agents are never armed with timers (managed directly by TaskExecutor)
- The `runtimeConfig.enabled` flag is respected for disabling heartbeat monitoring entirely

### Unresponsive Recovery (FN-3475)

When a tracked agent misses heartbeat for `2 × heartbeatTimeoutMs`, the monitor now performs recovery (not termination). The base `heartbeatTimeoutMs` is already multiplier-scaled (`heartbeatMultiplier`) before applying this `× 2` window:

1. Close the run's log boundary, then `abort()` **and** dispose the stuck session, and untrack the stale run. The abort is issued because `dispose()` alone proves nothing about an in-flight prompt loop.
2. **Prove the previous execution settled** (RUFU-524) before the verdict is authored. The witness is that execution body's own `finally`, never the run row: the row is closed `completed` at the `fn_heartbeat_done` boundary long before the awaited provider prompt returns. A run this process never ran answers "unknown", which counts as settled.
3. `pauseAgent(agentId, { pauseReason: "heartbeat-unresponsive", stopActiveRun: false })` — the pause is unconditional; an agent whose session just died is not runnable.
4. Only a settled execution is resumed: `resumeAgent(agentId, { triggerDetail: "unresponsive-recovery", triggerSource: "heartbeat-unresponsive", clearPauseReason: true })`. An execution still outstanding inside the settle grace yields a **held** episode instead — no dispatch, one `agent:unresponsive-recovery` row with `outcome: "held-unsettled"`, and a one-shot that clears the pause the moment that execution settles.

**Terminal run-log fence and liveness truth (RUFU-524).** `dispose()` is not a stop: pi exposes no in-repo API
to interrupt an in-flight prompt loop, so the measured production shape was a disposed session still emitting
provider callbacks for hours under a `runId` whose row already read `terminated` — 8,826 empty
`fn_heartbeat_done` cycles across 174 episodes, worst single run-log file 922 rows. Three bounds replace the
trust: the store refuses to append a run-log row for a run whose row is terminal (`appendRunLog` in
`@fusion/core`'s agent store, mirrored one level up by the engine's terminal-run gate inside
`HeartbeatMonitor`'s per-run event fence); `fn_heartbeat_done` is bounded per run by a repeat cap plus a drain
grace, so a session that declares done and then hangs is force-stopped by the completion path instead of being
terminated later as unresponsive work; and liveness is sampled at that same fence — every admitted provider
callback refreshes `lastSeen` — because it was previously refreshed only by tool-result handling, which is how
agents streaming text and tool calls for 40 minutes were declared unresponsive at 2× their timeout (149 such
agents, worst silent 18.7 h).

**The boundary tail (RUFU-524, against RUFU-783).** An accepted `fn_heartbeat_done` closes its own run *from inside
the tool execute*, which means the fence above now arms at the closing boundary of every **healthy** run, not only at
a watchdog termination. A hard close at that instant silently truncates the run's own last words: pi reports the
accepted call's result through `onToolEnd` *after* the execute returns, and a text delta buffered by the agent logger
flushes on its own timer, so both land after the row is already terminal. Each fence therefore grants one small,
code-owned allowance instead of a window of time: `RUN_LOG_TERMINAL_TAIL_ROWS` (6 rows) in `@fusion/core`'s
`appendRunLog`, and `RUN_LOG_TERMINAL_TAIL_CALLBACKS` (1 callback) in the engine's `acceptsRunEvent`. The budget, not
a duration, is the bound - a duration would be a race whose loser is a log row.

Two rules keep the allowance from reopening the leak:

- **Only a finish earns it.** The seed is written on a `completed` transition and nowhere else: a `terminated` or
  `failed` close, a recovery close, and a terminality the writer merely *read* (the stale-run reap, the cadence
  reclaim, a lazily-proven runId) seed zero. First writer wins; no closer re-seeds. The engine's grant goes further
  and names its recipient: it admits that run's own `fn_heartbeat_done` result callback and nothing else, and only
  when this process is the one that accepted the call - so a looping session cannot spend it on its next cycle.
- **One predicate answers "finished."** `hasAcceptedHeartbeatDone` on the run row is the authority, with the
  in-process latch as a fast path in front of it. A call that arrives on a row already carrying the acknowledgement
  answers the bounded repeat refusal, never `Heartbeat complete. Summary: …` - the latter is a false claim that the
  emitting model reads back as licence for another round.

Consequence for readers: a terminal run's log ends with its accepted call *and that call's result*, so the
`tool`/`tool_result` pairing the Activity view and the census both count stays intact, and nothing after it ever
appears. The row counts a zombie used to reach (922 in one file) are now unreachable at both fences independently:
the engine refuses the callback, and a row that reaches the store anyway is refused by the store.

Both fences remember closed `runId`s in bounded FIFO sets (2,048 ids per process, ~60 KB; the engine evicts the
closed-id set and its tail-allowance map together, so the two never disagree about what is closed). At the measured
production rate of ~2.5 heartbeat runs/hour a process would run ~34 days without a restart to evict anything, and
eviction costs at most one extra refused row for a long-dead run - it is a memory cap, never a correctness property.

**Completion-freshness gate (STAS-308).** A silent tick is a symptom, not proof of death - the agent may
have finished every tick since. Both decisions therefore read one bounded page of the agent's run
history first (`store.getRecentRuns`, newest-first) and stand down when a run *past* the stuck one closed
`status: "completed"` with a non-null `endedAt`:

1. At episode start the episode is cancelled: the stuck session is still disposed and untracked, but the
   run is not terminated, the agent is neither paused nor resumed, and no wake is dispatched.
2. At the queued wake's fire time - recovery queues behind the per-agent start lock, so the evidence that
   justified it can be minutes stale by the time the wake runs. A clean completion that landed meanwhile
   cancels the wake before any run row is opened and releases the wake-goal claim it had reserved.

`terminated` and `failed` rows never count as proof of life: recovery writes `terminated` for the run it
kills, so counting them would let an episode certify its own victim as proof that the agent is alive. A
run-history read that throws, or a page that cannot locate the stuck run, proceeds with recovery - losing
recovery is worse than spending one session on it. Every cancellation is durable as
`agent:unresponsive-recovery-cancelled`.

**Recovery backoff (STAS-308).** Each episode an agent takes earns it a cooldown before an identical
episode may start again: twice the recovery window, doubling per consecutive episode, capped at six hours
(`getRecoveryBackoff(agentId)` exposes `attempts` and `backoffUntilMs`). An agent that really does stay
stuck is re-woken on a widening schedule instead of once per window, and a cancellation clears the
doubling streak while still arming one recovery window of quiet so the poll loop cannot re-enter on the
same stale entry.

Effects:
- Agent state transitions `running/active → paused → active`
- Orphan reconcile uses `3 × heartbeatTimeoutMs` where the timeout is likewise multiplier-scaled first
- `pauseReason` is set to `heartbeat-unresponsive` during recovery and cleared on resume — when the episode is held, the pause stands until the settle one-shot clears it
- Every episode emits exactly one `agent:unresponsive-recovery` row recording `outcome: "resumed"` or `"held-unsettled"` (ids/counts/fixed enums only; see [run-audit.md](run-audit.md))
- Assigned tasks are not paused or unpaused by agent sleep/heartbeat recovery; unpaused work stays eligible for scheduler re-dispatch, while tasks already paused by a user retain their existing pause state
- Resume triggers one on-demand heartbeat restart only when `runtimeConfig.enabled !== false`
- `onTerminated` is a run-level callback for terminated heartbeat runs and is not used by unresponsive recovery

### Timer Reconciliation Self-Healing (FN-3958)

`HeartbeatTriggerScheduler` owns a periodic registration audit that reconciles durable-agent truth in `AgentStore` against the in-memory timer map.

- Audit cadence: once immediately on scheduler start, then every 60 seconds while running
- Repair target: durable, heartbeat-enabled agents in tickable states (`active`, `running`, `idle`) that are missing a timer entry
- Safety guards: skip ephemeral/task-worker agents, skip disabled agents, skip non-tickable states, and skip agents with an active heartbeat run
- Existing timer entries are left untouched (no interval reset/jitter churn)
- Repair metadata: each audit re-arm writes `metadata.heartbeatTimerRepair` with `repairedAt` and a stale-at-repair indicator when the agent had already missed its expected cadence
- Stale-at-repair threshold: defaults to `2 × effectiveHeartbeatIntervalMs` after one `heartbeatMultiplier` application; override with project setting `heartbeatRepairStaleMultiplier` (> 0) when you need a different sensitivity
- Stale repairs emit a WARN log entry and still flow through the existing `agent:updated` refresh path for dashboard surfacing

This covers the untracked timer-loss failure mode where no `agent:updated` event fires after a timer entry disappears. Manual stop/start is no longer required to re-arm the timer in that case.

### Stale Active-Run Reaper (FN-4119)

`HeartbeatTriggerScheduler` also reaps **stale persisted `status="active"` heartbeat runs** before they can block future timer progress forever.

When it fires:
- `onTimerTick()` finds an active run row for a durable, tickable agent
- or `auditTimerRegistrations()` finds a missing timer plus an active run row for that same durable agent
- the persisted run has no fresh heartbeat for longer than **`heartbeatTimeoutMs × heartbeatRepairStaleMultiplier`**
- the engine is not globally paused and not timer-paused via `enginePaused`

Threshold semantics:
- The reaper reuses the same `heartbeatRepairStaleMultiplier` setting that timer-audit repair already uses; no extra stale-run knob exists
- The base signal is the agent's `lastHeartbeatAt` / `recordHeartbeat(...)` freshness, not the scheduled timer interval
- Default threshold is therefore **`2 × heartbeatTimeoutMs`** (default timeout `60s` → default reap threshold `120s`)

Layering with the existing recovery paths:
- **`HeartbeatMonitor.reconcileOrphanedRunningAgents()`** handles orphaned persisted `state="running"` rows and uses `heartbeatTimeoutMs × 3` as a run-budget grace threshold when the active run exists but is untracked. RUFU-783: a run whose row carries an accepted `fn_heartbeat_done` closes immediately as `completed` instead of waiting out that budget, through the same closer the scheduler reap uses, with the ownership gate still deciding first.
- **`HeartbeatTriggerScheduler.onTimerTick()`** reaps stale persisted `status="active"` runs at `heartbeatTimeoutMs × heartbeatRepairStaleMultiplier`, logs `reason=tick-proceeded-after-reap`, and proceeds with the scheduled callback in the same tick. RUFU-783 adds two reads before that clock is consulted: a run carrying an accepted done closes at once (`reason=orphaned-run-done-claimed`), and a run this process currently holds a session for is never reaped (`reason=live-in-process-session`) — the reclaim decides from persisted evidence plus a run-identity check, never from its own process's memory of what it started.
- **`HeartbeatTriggerScheduler.auditTimerRegistrations()`** applies the same stale-run threshold, then reaps stale active runs before re-arming missing timers and logs `reason=timer-audit-rearmed`.
- **`SelfHealingManager.recoverAgentsRunningOnInactiveTasks()` / `recoverStaleHeartbeatRuns()`** are the final backstop using task-state mismatch and PID/max-age guards (not the timeout multiplier formulas above).
- Healthy active runs within threshold still keep the old `(active run)` skip behavior.
- Ephemeral/task-worker agents are never reaped by this path.

Separation of responsibilities:
- **HeartbeatMonitor recovery** handles **tracked stale sessions** (stuck in-memory run/session cleanup + pause/resume restart)
- **HeartbeatTriggerScheduler audit** handles **untracked missing-timer registration drift** (re-arm scheduling)
- **HeartbeatTriggerScheduler stale-run reaper** handles **orphaned persisted active runs** that would otherwise cause both tick and audit to skip forever on `(active run)`

## Dashboard Health Status

The dashboard displays agent health status in AgentsView, AgentListModal, and AgentDetailView using a centralized health evaluation utility (`packages/dashboard/app/utils/agentHealth.ts`).

### Health Labels (Priority Order)

| Label | Condition |
|-------|-----------|
| **Error** | Agent state is "error" (uses lastError if available) |
| **Paused** | Agent state is "paused" (uses pauseReason if available) |
| **Running** | Agent state is "running" (task workers with `active` state also display "Running") |
| **Heartbeat Disabled** | `runtimeConfig.enabled === false` |
| **Starting...** | State is "active" with no lastHeartbeatAt |
| **Idle** | Non-active state with no lastHeartbeatAt |
| **Healthy** | Heartbeat is fresh within the resolved interval-based staleness threshold |
| **Unresponsive** | Heartbeat exceeded the resolved interval-based staleness threshold, or timer-repair metadata indicates scheduler-detected stale drift before the next successful heartbeat |

### Timeout Configuration

Health status uses interval-based staleness evaluation:

1. Resolve the effective heartbeat interval from `runtimeConfig.heartbeatIntervalMs` (or the default 1 hour interval)
2. Multiply that interval by the dashboard grace multiplier (`1.5×`)
3. Apply a minimum staleness floor of 5 minutes

### Key Behaviors

- **Monitoring disabled**: Agents with `runtimeConfig.enabled === false` display "Disabled" — they are NOT falsely labeled as "Unresponsive"
- **Interval-sized gaps are normal**: With the default `heartbeatIntervalMs = 3600000` (1 hour), an agent can legitimately go tens of minutes without a new heartbeat. Ages like 16–50 minutes are expected and should not be treated as unhealthy on interval age alone.
- **Consistent across views**: All dashboard surfaces use the same centralized utility, ensuring consistent health labels everywhere
- **Auto-refresh**: Health status is refreshed every 30 seconds while views are open to keep status current
- **State-first evaluation**: Explicit non-idle states (error, paused, running) take priority over timeout-based evaluation
- **Repair-aware surfacing**: If scheduler audit repairs a missing timer and marks the agent stale, dashboard surfaces `Unresponsive` immediately until a newer heartbeat arrives

## Heartbeat Run Lifecycle

Agent runs have a defined lifecycle managed by `AgentStore`:

### Run States

A heartbeat run can be in one of these states:

- `active` — Run is currently executing
- `completed` — Run finished successfully (via `endHeartbeatRun(runId, "completed")`)
- `terminated` — Run was stopped (via `endHeartbeatRun(runId, "terminated")`)
- `failed` — Run encountered an error

### Run Lifecycle API

- `startHeartbeatRun(agentId)` — Creates a new run and persists it to structured storage
- `endHeartbeatRun(runId, status)` — Ends a run with terminal status, updates persisted state
- `getActiveHeartbeatRun(agentId)` — Returns the current active run (or null)
- `getCompletedHeartbeatRuns(agentId)` — Returns all terminal runs (newest first)
- `saveRun(run)` — Persists run to structured storage
- `getRunDetail(agentId, runId)` — Gets a specific run by ID

### Active-Run Conflict Semantics

When an agent already has an active run, attempts to start a new run return **409 Conflict**:

```
POST /api/agents/:id/runs → 409 { error: "Agent already has an active run", details: { runId } }
```

After a run is completed (or terminated at the run level), a new run can be started successfully:

```
POST /api/agents/:id/runs → 201 { id: "run-xxx", status: "active", ... }
```

### Storage Architecture

Run records are stored in structured JSON files at `.fusion/agents/{agentId}-runs/{runId}.json`.

Heartbeat events are also appended to `.fusion/agents/{agentId}-heartbeats.jsonl` for legacy compatibility. The structured storage is the source of truth; heartbeat events provide a fallback for older run data.

### Thinking/Reasoning Log Persistence

`persistAgentThinkingLog` is a `boolean` setting with a default of `false` (legacy alias for the granular persistence keys). It controls whether `thinking`/reasoning agent-log rows are persisted across agent roles (executor, reviewer, merger, triage, and step-session). When disabled (the default), only `thinking` rows are suppressed; normal assistant text output and tool rows are unchanged. See the [settings reference](./settings-reference.md) for full configuration details.

### Stopping Runs

Use `POST /api/agents/:id/runs/stop` to terminate an active run:

```
POST /api/agents/:id/runs/stop → 200 { ok: true, runId: "run-xxx" }
```

If there's no active run, returns `{ ok: true, message: "No active run" }`.

## Budget Governance

Per-agent token budget tracking controls costs and prevents runaway AI spending. Budget configuration is stored in `runtimeConfig.budgetConfig`.

### Budget Configuration Fields

| Field | Type | Description |
|-------|------|-------------|
| `tokenBudget` | `number` | Maximum tokens allowed per budget period |
| `usageThreshold` | `number` (0-1) | Percentage threshold (0.8 = 80%) to trigger warning/warning state |
| `budgetPeriod` | `"daily" \| "weekly" \| "monthly" \| "total"` | Reset interval for budget tracking |
| `resetDay` | `number` (0-6) | Day of week for weekly reset (0=Sunday) |

### Budget Status Fields

| Field | Type | Description |
|-------|------|-------------|
| `isOverBudget` | `boolean` | Budget limit exceeded |
| `isOverThreshold` | `boolean` | Usage exceeded warning threshold |
| `periodStart` | `string` | ISO timestamp when current period started |
| `inputTokens` | `number` | Tokens used in current period |
| `outputTokens` | `number` | Tokens generated in current period |
| `totalTokens` | `number` | Combined input + output tokens |

### Enforcement Behavior

Budget enforcement is centralized in `HeartbeatMonitor.executeHeartbeat()`:

- **Timer triggers**: Budget is enforced in `executeHeartbeat()` which creates explicit run records with `budget_exhausted` or `budget_threshold_exceeded` reasons. This makes timer budget skips observable rather than silent drops — users see explicit "skipped" run records in the dashboard instead of timer ticks that appear to "not run".
- **Assignment and on-demand triggers**: Budget is enforced in `executeHeartbeat()` with the same outcome recording. These triggers are allowed when over threshold (but not over budget) to maintain responsiveness.

When the engine is not paused, the `HeartbeatTriggerScheduler` dispatches timer callbacks regardless of budget status, delegating budget enforcement to the execution layer. This ensures every eligible timer tick produces a heartbeat run record that is visible in the agent's run history.

Agents can be paused by budget exhaustion. Timer-triggered heartbeats skip when over threshold to avoid runaway costs, but assignment-triggered and on-demand runs may still execute for responsiveness.

### Budget API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/agents/:id/budget` | Get current budget status |
| `POST` | `/api/agents/:id/budget/reset` | Reset budget counters for current period |

## Agent Performance Ratings

Agent performance ratings allow users and agents to provide feedback that influences future behavior through prompt injection. Since RUFU-267 the derived rating summary is per-run state, so it is appended to the lane's **request** (`## Session Context (runtime state, refreshed per request)`), not to the serialized system prompt — see **Serialized Prompt Byte-Stability**.

### Rating API Endpoints

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/agents/:id/ratings` | List all ratings for an agent |
| `POST` | `/api/agents/:id/ratings` | Submit a new rating |
| `GET` | `/api/agents/:id/ratings/summary` | Get aggregated rating summary |
| `DELETE` | `/api/agents/:id/ratings/:ratingId` | Delete a specific rating |

### Rating Structure

Ratings use a 1-5 scale:

| Value | Meaning |
|-------|---------|
| 1 | Poor — consistently fails or produces low-quality output |
| 2 | Below average — often needs correction |
| 3 | Average — meets expectations with occasional issues |
| 4 | Good — reliable with minor improvements possible |
| 5 | Excellent — exceeds expectations consistently |

### Rating Summary

The summary endpoint returns aggregated statistics:

```json
{
  "agentId": "AGENT-001",
  "averageRating": 4.2,
  "totalRatings": 15,
  "ratingDistribution": { "1": 0, "2": 1, "3": 2, "4": 8, "5": 4 },
  "trend": "improving"
}
```

The `trend` field indicates rating trajectory: `"improving"`, `"declining"`, or `"stable"`.

### Input Format

To submit a rating:

```
POST /api/agents/:id/ratings
{
  "rating": 4,
  "comment": "Agent completed the task efficiently with minimal corrections needed",
  "taskId": "FN-123"
}
```

## Related Docs

- [Workflow Steps](./workflow-steps.md)
- [Settings Reference](./settings-reference.md)
- [Architecture](./architecture.md)

## Permission Policies

Permanent-agent sensitive actions are gated across these categories:
- `git_write`
- `file_write_delete`
- `command_execution`
- `network_api`
- `task_agent_mutation`
- `review_gate_bypass` (FN-7728; overridden to `require-approval` under `unrestricted`/grant-all)
- `file_scope` (FN-7737; uniform disposition, so `unrestricted`/grant-all resolves it to `allow`)

Each category can be set to one disposition:
- `allow`
- `require-approval`
- `block`

Precedence:
1. Per-agent exact `toolRules` override (Agent Detail → Settings → Permissions)
2. Per-agent category rule
3. Project default exact `toolRules` override (`defaultAgentPermissionPolicy` in Project Settings → Agent Permissions)
4. Project default category rule
5. Built-in fallback preset (`unrestricted` / allow-all)

For example, `toolRules: { "fn_task_create": "block" }` with `rules.task_agent_mutation: "allow"` blocks new task creation while allowing other governed task-agent mutation tools. Per-agent category rows can inherit project defaults category-by-category; per-agent exact-tool rows override project exact-tool rows when present.

## Pi extension scope (`packages/cli/src/extension.ts`)

The pi extension ships as part of `@runfusion/fusion` and provides tools + a `/fn` command for chat agents.

**Update when:**
- CLI commands change (behavior, flags, output)
- Task store / Agent store API changes
- New user-facing features chat agents should be able to use

**Don't add tools for engine-internal operations** (move, step updates, logging, merge) — those are owned by the engine's own agents.

The extension has no skills — tool descriptions give the LLM everything it needs.

**Cross-card write target semantics (RUFU-281).** Every per-card tool registered in this lane (`fn_task_update`, `fn_task_logs_read`, `fn_task_pause`/`unpause`/`retry`/`duplicate`/`refine`/`delete`, `fn_task_attach`, the bypass/resume operator pair, the mission/goal/feature surfaces, the agent start/stop pair) names its card in a **required** `id`/`taskId`. A CLI/extension process has no ambient session card to fall back to, so these tools are target-forced and need no write-target seam: the card named is the card written, and a missing one is a schema error before any code runs. The one optional-target tool here, `fn_workflow_select`, delegates to the engine's workflow-authoring tools where RUFU-281 pins the resolution, and it refuses outright when no card is bound and none is named; the optional `task_id` on `fn_agent_evaluation_followup` annotates the evaluation record it creates and names no write target. Adding an ambient-card default to a tool in this lane would create the silent-redirect shape RUFU-281 removes, and would then require routing that tool through `resolveWriteTarget` (`packages/engine/src/task-write-target.ts`) or a required-target schema in the same change.

<!-- FNXC:SkillCatalogDrift 2026-09-22-15:34: RUFU-265 — the shipped `fusion` operator skill's tool catalog is GENERATED from these registrations, so authors must regenerate after editing them; `packages/cli` no longer has a doc-writing `prebuild`, so a build will not do it for you. -->
**After changing tool registrations, run `pnpm sync:fusion-skill`.** The published package also ships the `fusion` operator skill, whose tool catalog (`packages/cli/skill/fusion/SKILL.md`, `references/extension-tools.md`, and the `references/fusion-capabilities.md` tool table) is generated from these registrations — never hand-edit inside those files' `BEGIN`/`END` marker blocks. Drift is measured by `pnpm sync:fusion-skill:check` and enforced by the blocking `check-fusion-skill-sync` gate validator; `pnpm build` no longer rewrites these tracked docs.

Published SDK surface: `@runfusion/fusion/plugin-sdk` now ships as a public subpath export from the CLI package, exposing `definePlugin`, `validatePluginManifest`, and the plugin type surface for external plugin authors without depending on private `@fusion/*` workspace packages.

### `fn_web_fetch`

Lightweight URL read from agent/chat sessions. HTTP GET, follows redirects, extracts readable text (HTML→text and JSON pretty-print), bounded.

Universal baseline: available by default across executor, step-session, reviewer, merger, triage, and heartbeat (including engineer/custom direct-report paths). Gated under the `network_api` action-gate category (FN-4603).

- Defaults: `timeoutMs=30000`, `maxBytes=512000` (500 KB)
- Blocks private/loopback/link-local hosts (including DNS-resolved) unless explicitly overridden in internal/test contexts
- Read-only (no JS rendering, no auth flows, no POST/cookie workflows)
- Use the `agent-browser` skill when JS rendering or interactive navigation is required

## Goal-citation audit trail (Slice 2 success signal)

Agents now emit a durable goal-citation signal whenever reasoning text includes a goal ID.

- Scanned surfaces: `agent_log` and `task_document`.
- Regex contract: `GOAL_ID_PATTERN = /\bG-[0-9A-Z]+(?:-[0-9A-Z]+)*\b/g` (uppercase `G-...` only).
- Snippets are bounded windows (`GOAL_CITATION_SNIPPET_MAX = 200`) around the first match per goal ID, with whitespace collapsed.
- Query via CLI:
  - `fn goals citations --since <iso> --until <iso>`
  - `fn goals citations --goal G-XXXX --since <iso>`
- Example row:
  - `2026-05-29T08:10:00.000Z  G-1ABC-2-XYZ9  agent-ops  agent_log  agentLog:4821`
  - `    ...anchoring this plan to G-1ABC-2-XYZ9 before execution...`
- Programmatic consumers can query the same signal through `TaskStore.listGoalCitations(...)`.

## Agent coordination tools summary

Seven coordination tools support spawning, provisioning, discovery, delegation, and direct-report config.

- `spawn_agent` — Parent-task-scoped ephemeral child in its own worktree. Limits via `maxSpawnedAgentsPerParent` (default 5) and `maxSpawnedAgentsGlobal` (default 20). Auto-terminated with parent. Gated under generic `task_agent_mutation` (FN-3973 explicitly excludes it from durable `agentProvisioning` policy).
- `agent_create` / `agent_delete` — Non-ephemeral provisioning of direct reports. Policy-gated via `projectSettings.agentProvisioning` (`approvalMode`, `trustedRoles`, `trustedAgentIds`, `alwaysApproveDelete`). Tool responses use `details.outcome`: `created` / `deleted` / `pending_approval` / `denied`. Pending requests resolve via `POST /api/approvals/:id/decision`. Audit events: `agent:{create,delete}:{requested,approved,denied}`.
- `list_agents` — Discovery with `role`/`state`/`includeEphemeral` filters.
- `delegate_task` — Create + assign task to a specific agent. Implementation tasks require executor-role target unless `override: true`. Cannot target ephemeral agents (use `spawn_agent`).
- `get_agent_config` / `update_agent_config` — Read/write soul, instructions, heartbeat interval/timeout, max concurrent runs, message response mode. **Authorization**: caller can only act on agents where `target.reportsTo === caller.id`. Cannot operate on ephemeral agents.

## Coordination queue levers (RUFU-1089)

Two tools give the coordination lanes the queue lever an operator already has, on all three agent surfaces (pi extension, engine heartbeat/chat, dashboard chat):

- `fn_task_boost` (write) — raises one card's dispatch rank in its queue lane so the scheduler tries it sooner. Policy-gated for agent principals like `fn_task_pause` (operators unaffected; the extension fails closed when the store will not boot). **A rank is NOT permission to start**: dispatch order changes, admission still decides when work runs. Authorization (the RUFU-281 rule, enforced once in the shared core service `applyQueueBoostAsAgent`): an operator may boost any eligible card; an agent bound to a card may boost only its own card and is refused `foreign-card` on any other; an unbound coordination session may boost any eligible card. Every attempt — granted or refused — leaves exactly one `task:queue-boost-attempt` run-audit row naming the principal kind and the fixed refusal reason.
- `fn_task_queue_standing` (read) — answers the question nobody could answer before: "is this card boosted, is the boost still effective, and who is holding my lane's slot?" It reports the stored boost with its inertness reason, the dispatch rank from the order the engine admits work in (position, cards ahead/behind, `located: false` when the target is outside the scanned window), the lane's capacity and slot holders with their ages, and the card's stall reason. Read-only, not policy-gated, and honest-absent (`measured: false` with a fixed reason) rather than guessing a rank.

**What to do when the lane slot is held.** There is deliberately no "run this exact card now" tool (CEO decision, 2026-12-07 — see [docs/architecture.md](architecture.md) → "Rank is not permission to start"). When a boosted card is not moving, `fn_task_queue_standing` names who holds the lane's slot: NAME the slot holder and REMOVE THE GATE that holds it — release a stale holder through its owning recovery lane, or escalate to the operator. Never bypass the queue order, and never pause the predecessors to force a head start: that is turning the lane off, the exact 123-pauses-on-one-lane failure this lever exists to replace. The human half of the lever is the CLI transport `fn task boost <id>` (landed separately, commit 20c0e3ccf1).

## Stall and admission fact read (RUFU-1205)

- `fn_task_stall_facts` (read) — answers the agent-side question the board cannot: "why is this card still standing still, and which measurement says so?" It is a **projection-only** read mounted on the shared heartbeat work-tools surface (coordinator lane) and the post-merge evidence lane; it is deliberately not registered on the pi/CLI extension or dashboard-chat surfaces. Parameters: `id` for one card, `board: true` for the board-scoped summary, and `sections` (`admission`, `gates`, `capacity`, `delivery`; default `admission`+`gates`).
  - **admission** renders the three withheld-admission episodes (WIP-admission, hold-release-starvation, planning-admission) through their core readers, the elapsed wait from each episode's own `firstAt` via the exported age helpers (never `updatedAt`, never a read-time reconstruction), the RUFU-1203 liveness verdict, the hydrated stall code, and the vocabulary-gap sentence when a card is held by admission but carries no stall code (the stall vocabulary names merge/planning conditions, so "no stall code" is never a health claim). A gate-named refusal renders its holder set and states that the counts belong to the refusing gate, not to a capacity pool (RUFU-1059).
  - **gates** renders the resolved required pre-merge gate states, the merge blocker verbatim from `getTaskMergeBlocker`, and the operator-closure park. An empty required set is stated as "no identity", never as "no gates".
  - **capacity** (opt-in) samples exactly one pool through `safeComputeDeferralCapacityGateFacts` — the only legal call form, per the call-site ratchet — and renders the gate, used/limit, holders capped at five, and the self-reporting enums. An absent holder list answers "not consulted", never an empty pool (RUFU-372 honest absence).
  - **delivery** (opt-in, needs a project root) refuses without a recorded branch/worktree rather than probing the trunk, renders branch presence as present/absent/unknown, ahead/behind against the task's base branch or the resolved integration branch, and the per-branch delivery proof keeping its tri-state: an unprobed count is `unprobed`, never `0` (RUFU-1170). Paths, ref tips, toplevels, and heads never appear in the output.
  - **Board scope** costs exactly one board read (the `fn_task_list` read), zero git, pool, and lease reads, and is capped at 50 rows with a named remainder. Board rows carry the hydrated stall code and the WIP-admission episode only; the other episodes, gates, capacity, delivery facts, and live-session ownership need a single-card call. The single-card disposition block names live-session ownership as `not consulted` — the engine liveness registry is outside this store-only read's dependency set, so "not consulted" never claims "nobody owns the card" (RUFU-1511).
  - **Bounds and hygiene:** one wall-clock race around the whole body routes a timeout to the mapped store-error shape (never an empty list), oversized output is trimmed with a usable hint, store failures surface through `storeErrorResult` parity, and a payload carrying a non-Latin letter is refused by code point (`AGENT_TEXT_CHARSET`) without echoing the raw character.

The tool never moves, promotes, releases, or reclassifies a card: every field it prints has an owner that computed it, and absence is answered as absence.

## Workspace repository scope tools

Workspace tasks acquire every repository configured in `.fusion/workspace.json` when the task starts. Agents and operators do not select individual repositories or request additional checkouts. Planning proposes the repository scope, and the blocking Plan Review gate confirms a valid `## Repository Scope` plus its dependency assessment before execution proceeds.

For workspace tasks, `fn_task_file_scope_add` must use qualified paths such as `repo-a/src/file.ts`. A relative entry is only unambiguous when the task has one configured repository; never use an unqualified path to imply every workspace repository.

## Checkout leasing

- 409 Conflict = ownership contention. Response: `{ error, currentHolder, taskId }`. **Never auto-retry 409.**
- `HeartbeatMonitor.executeHeartbeat()` validates checkout before work begins; mismatched `checkedOutBy` exits with `reason: "checkout_conflict"`. Heartbeat does not auto-checkout — callers obtain the lease.
- With `CentralClaimStore` wired, the authoritative owner is the central `taskClaims` row; per-project lease fields mirror it. `MeshLeaseManager.recoverAbandonedLease()` releases central first then local. `reconcileLeaseRow(taskId)` converges divergent state on the next tick (emits `task:auto-recover-lease-*`). Without a claim store, behavior remains single-node per-project.

## Agent runtime config

Per-agent overrides via `runtimeConfig`:
- **Heartbeat**: `heartbeatIntervalMs`, `heartbeatTimeoutMs`, `maxConcurrentRuns`. Triggered by timer, task assignment, or on-demand (`POST /api/agents/:id/runs`).
- **Budgets**: per-agent token budget tracking; `HeartbeatMonitor.executeHeartbeat()` skips when `isOverBudget` or `isOverThreshold` (timer triggers). Hard caps pause the agent.
- **Performance ratings**: 1–5 scale with trend analysis, injected into the lane request tail (RUFU-267: not the serialized system prompt, which must stay byte-identical per role).

## Memory Keeper (FN-8932)

Each project provisions a durable **Memory Keeper** custom agent for deterministic memory upkeep. It is heartbeat-disabled by default, so consolidation is opt-in: enable its heartbeat from Agent Detail when you want the hourly schedule to run. Task auto-claim remains disabled, and the one-hour heartbeat interval is preconfigured for that later opt-in, so it cannot claim board work or make product decisions. Provisioning identifies the owner by its provenance marker, not its display name: if an operator already owns `Memory Keeper`, Fusion creates `Memory Keeper (built-in)` instead; if both names are occupied, startup continues without a memory agent rather than renaming/adopting the operator agent or failing initialization. Later startups preserve an operator's explicit heartbeat choice in either direction.

When enabled, a heartbeat refreshes the knowledge graph incrementally, appends deterministic FNXC rationale decisions through recall deduplication, then merges rationale/file node identifiers into each resulting recall record. Cross-references only grow: the per-record PostgreSQL advisory lock reads, unions, and writes in one transaction, and equal unions perform no update. Pruning is intentionally out of scope. A fingerprint-stable graph, duplicate recall results, and equal cross-reference unions yield a no-write tick; an in-process `(agentId, projectId)` guard skips re-entry. The guard is defense-in-depth for manual callers and does not fence another process or CLI graph build.

Graph files are atomically replaced **per file**, not as an atomic three-file set. Concurrent builders can leave a transient mismatched set, but the manifest is written last and strict consistency validation reports `inconsistent-artifact` and triggers a full rebuild on the next load. This accepted residual risk can create temporary committable-tree artifact noise; `graphRecoveryReason` makes repeated recovery visible. The adapter alone imports graph filesystem/configuration APIs; the tick and material transformer may use only graph types and pure ID helpers so they remain fixture-testable. Missing data-layer/project/root-directory or invalid graph-directory environments are successful skips, while runtime failures use the existing shared heartbeat recovery budget.

The workflow-native `memoryConsolidationEnabled` setting defaults to `true` and is resolved from the project default workflow for no-task heartbeats. Disabling it stops the tick without deleting the agent or memory. The tick makes no LLM calls.

## Workflow role principals

Permanent agents carry one or more normalized role tags: `triage`, `executor`, `reviewer`, `merger`, `scheduler`, `engineer`, and `custom`. Upgrades preserve legacy singular roles, and every project receives four distinct heartbeat-disabled built-ins for planning, execution, review, and merge. Heartbeat enablement and `maxConcurrentRuns` are independent from `runtimeConfig.maxWorkflowSessions`.

Workflow routing never changes `assignedAgentId`. An explicit task owner runs classified stages regardless of its tags, except for an exact reviewer-node override. Otherwise a column binding is considered, then an available role-tag pool is selected by fewest active workflow sessions, oldest creation time, and ID. A named unavailable principal holds work rather than falling back.

### Built-in role ownership and safe cleanup

<!-- FNXC:BuiltinAgentOwnership 2026-12-03-05:45 (RUFU-701): added from a measured 80-row duplicate set. -->

<!-- FNXC:BuiltinAgentMetadataCensus 2026-12-18-08:08 (RUFU-1319): the trigger question RUFU-701 left open - what could erase the provenance metadata keys - is answered by a per-surface merge-or-replace census; operators reading this page for erasure forensics should follow the cross-reference below into the census before querying anything. -->

For the erasure-trigger question - what could have stripped these keys, and which write surfaces still replace `agents.metadata` wholesale - see [the metadata-write census](solutions/reliability/builtin-agent-provisioning-duplicate-sets.md#metadata-write-census-rufu-1319-what-could-have-erased-the-keys-and-can-it-happen-again) in the duplicate-set solution article.

Each project has exactly one built-in owner per role, and ownership is a real column — `agents.builtin_role` — enforced by the partial unique index `uq_agents_project_builtin_role`. The role vocabulary is `triage`, `executor`, `reviewer`, `merger`, and `memory-keeper`. `memory-keeper` is an ownership token only: it never enters the workflow-role capability list above, so it cannot be routed to.

The `metadata` keys `builtInWorkflowRole`, `workflowRole`, and `builtInMemoryAgent` still exist, but they are **derived mirrors**. They are what provisioning writes for compatibility and what the dashboard reads; they are never the authority, because provisioning's own demotion step used to delete exactly those keys and every project that lost them wholesale grew a fresh built-in set on the next store start. Do not author them directly — `updateAgent` refuses a change that touches them, and writes them from `builtinRole` instead.

Because the index is partial, an agent that owns no role is unconstrained: naming your own agent `Workflow Reviewer` remains legal, and such an agent is never adopted by provisioning. When provisioning finds a role unowned it repairs rather than creates — it re-adopts an existing row only when that row is provably a demoted built-in (canonical name plus canonical title or managed bundle, no ownership claim, not an ephemeral task worker), and otherwise refuses and records the collision. Every create, re-adoption, demotion, and refusal writes a `agent:builtin-provisioned` or `agent:builtin-ownership-repair` run-audit row plus a matching log line.

**To clean up a duplicate or stale built-in set:**

1. Ask the audit store before touching the dashboard. One create is one row:

   ```sql
   SELECT metadata->>'role', metadata->>'ownershipSource', count(*)
   FROM run_audit_events
   WHERE mutation_type = 'agent:builtin-provisioned'
   GROUP BY 1, 2;
   ```

2. Delete **per agent**, never by a bulk `DELETE FROM agents`. `DELETE /api/agents/:id` measures the row first and answers `409 builtin-role-sole-owner` with an impact payload when it is the project's only owner of a role, naming both what the delete destroys (cascade-owned `agent_runs`, `agent_heartbeats`, `agent_task_sessions`, `agent_api_keys`, `agent_config_revisions`, `agent_blocked_states`) and what survives it pointing at a missing row (`run_audit_events`, `usage_events`, `agent_activity_events`, `goal_citations`, `workflow_work_items.principal_agent_id`, `tasks.assigned_agent_id` — none of these cascade). Repeat with `?force=true` only when the dangling references are acceptable.

3. A row that is safe to delete is one that owns nothing: no role claim, no assigned task, no held checkout, no open or lease-held workflow continuation. That is precisely what the impact payload reports — a duplicate built-in owner (`soleBuiltinOwner: false`) deletes without prompting, because the project keeps its owner.

4. Do not expect a delete to cascade the identity away. Deleting the owner frees the role slot; the next store start heals it by creating one fresh owner, and records that create.

### Memory-first steering and consolidation history

Agent instruction assembly uses the resolved `agentMemoryInclusionMode` across triage, execution, review, heartbeat, and chat lanes. `full` asks agents to query memory before re-reading raw sources, `index` keeps that direction terse, and `off` omits it. Operators can inspect the built-in Memory Keeper's compact consolidation audit history in **Agent Detail → Agent Memory**; it shows only completion outcomes and existing audit counts/reasons, never memory content.

## Managed agent-browser sessions

Fusion executor sessions supply an opaque `AGENT_BROWSER_SESSION` identity and a lease-bound browser profile to the packaged `agent-browser` launcher. Managed sessions always use a finite idle deadline: invalid, zero, or negative values fall back to ten minutes; positive overrides are capped at one hour. Normal executor teardown requests that exact scoped session to close, while an expired lease is the conservative recovery signal for a crashed owner.

The launcher preserves upstream behavior for direct, unmanaged `agent-browser` use. Operators should not kill browsers by port or broad process-name matching: recovery is limited to a Fusion lease-bound profile after its owner deadline expires.
