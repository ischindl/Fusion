<required_reading>
- references/extension-tools.md — Full tool parameters and return values
- references/best-practices.md — Tips for writing good task descriptions
</required_reading>

<objective>
Guide the agent through creating, viewing, and managing tasks on the Fusion board using extension tools.

Use only the public `fn_*` extension tools in this workflow. Do not substitute internal engine runtime tools like `task_create`, `task_update`, `task_log`, or `task_done`.
</objective>

<process>

**Creating a task:**

1. Use `fn_task_create` with a clear, descriptive message
   - Include the problem AND the desired outcome
   - Be specific — the AI triage agent uses your description to write the specification
   - Optionally add dependencies with the `depends` parameter
   - Optionally set urgency with `priority` (`low`, `normal`, `high`, `urgent`)

2. The task enters **triage** where the AI auto-generates a PROMPT.md with:
   - Steps, file scope, acceptance criteria
   - Review level assessment
   - Size estimate (S/M/L)

3. After specification, the task moves to **todo** and waits for the scheduler

Example:
```
fn_task_create({
  description: "The login form doesn't validate email format before submission. Add client-side email validation that shows an inline error message when the email is invalid. Use the existing form validation pattern from the signup form.",
  depends: ["FN-042"],
  priority: "high"
})
```

**AI-guided planning for complex tasks:**

Use `fn_task_plan` when the idea is vague or complex. The AI will:
1. Ask clarifying questions about scope, constraints, and approach
2. Help break down the work into actionable pieces
3. Create the task with a refined description

**Listing tasks:**

Use `fn_task_list` to see the board:
- No params → all tasks grouped by column
- `column: "in-progress"` → filter to specific column
- `limit: 5` → limit tasks shown per column

**Viewing task details:**

Use `fn_task_show` with the task ID:
- Shows steps with progress indicators (✓ done, ▸ in-progress, – skipped)
- Shows prompt preview (truncated to 500 chars)
- Shows recent log entries (last 5)
- Shows an `Owner:` line answering "who owns this card right now" (RUFU-1096)

**Answering "is this card owned?" before routing:**

Every task read now carries one derived ownership answer from a single shared source — `fn_task_show`'s
`Owner:` line, the `fn_task_list` row token, and the `task.json` mirror's `ownership` object all agree.
The closed five-state vocabulary:

- `agent-assigned` — a durable agent holds the card; the `Owner:` line names that agent id
- `checkout-lease` — a checkout lease is held; the line names the lease holder
- `lane-held` — a live execution lane holds the card (a live workflow work item or an execution stamp)
- `unassigned` — nobody owns it; this is a measured fact, not an absent field
- `unknown` — the read could not answer; never treat `unknown` as `unassigned`. The reason is carried in
  `unknownReason`: `partial-projection`, `enrichment-unavailable`, `lane-read-unavailable` (a row-fields-only
  surface such as a list row cannot consult the live lane in a non-planner lane, so a live hold cannot be
  ruled out — it answers `owner:unknown`, never `owner:none`), or `terminal-lane` (a finished/archived card
  claims no live owner and is not a routing invitation).

Two rules when routing work:

1. **Never route from an absent or unreadable key.** `agentId` is not a mirror key and an absent
   `assignedAgentId` means "cleared or never assigned", not "unowned". Read the derived owner answer instead.
2. **Never treat a planner's branch/worktree as someone holding the card.** A `branch`/`worktree` with no
   execution stamp (`firstExecutionAt`/`executionStartedAt`) is the planner's leftover checkout — most
   `todo` cards carry one. Only a live lane work item or an execution stamp outside a planner lane and
   outside a finished lane counts as lane evidence.

Before assigning or delegating, read the card's owner answer first. `fn_task_assign`,
`fn_task_update(agentId=...)`, and the duplicate-canonical routing of `fn_delegate_task` /
`fn_task_create(agentId=...)` refuse to re-bind a card another agent or lane holds — the refusal names the
holder — unless you pass `takeOwnership: true` to say you intend to take over. An `unknown` owner answer is
refused the same way: an unreadable read is never an invitation to overwrite a live holder.

**Managing task state:**

| Action | Tool | Notes |
|--------|------|-------|
| Pause automation | `fn_task_pause` | Stops scheduler and executor from touching the task; use only when the user explicitly requests manual control, not for failure/blocker handling |
| Resume automation | `fn_task_unpause` | Re-enables automated processing |
| Retry failed task | `fn_task_retry` | Clears error, moves back to todo |
| Duplicate task | `fn_task_duplicate` | Creates fresh copy in triage |
| Refine completed task | `fn_task_refine` | Creates follow-up task with dependency on original |
| Delete task | `fn_task_delete` | Soft delete — hides from active views and keeps the ID reserved |

**Attaching files:**

Use `fn_task_attach` with the task ID and file path:
- Supports images: png, jpg, gif, webp
- Supports text: txt, log, json, yaml, csv, xml
- Files are copied to `.fusion/tasks/{ID}/attachments/`

**Importing from GitHub:**

1. Browse issues first: `fn_task_browse_github_issues({ owner: "org", repo: "repo" })`
   - Shows issue numbers, titles, labels
   - Marks already-imported issues with ✓
2. Import specific issue: `fn_task_import_github_issue({ owner: "org", repo: "repo", issueNumber: 42 })`
3. Bulk import: `fn_task_import_github({ ownerRepo: "org/repo", limit: 20 })`

</process>

<success_criteria>
- Task created with clear description that enables good AI specification
- Dependencies declared correctly (task IDs exist and are valid)
- Task state managed appropriately (pause for manual intervention, retry for failures)
- GitHub issues imported without duplicates
</success_criteria>
