---
"@runfusion/fusion": patch
---

summary: `fn task retry` now releases a card whose planner died before it finished planning.
category: fix
dev: A planner killed by its stream watchdog or compaction rescue records its death on the workflow
 continuation row (`project.workflow_work_items.last_error =
 'planning-session-ended-before-completion'`, `state: 'failed'`, both lease columns null) and leaves the
 task row `status NULL` + `error NULL` in its planning lane, so all four Retry surfaces answered "is not
 in a retryable state (status: none)" and no sweep had a claimant (measured: 41 cards in one project, 129
 board-wide, oldest 2026-09-29). `classifyPlanningStrandedRetry` now takes an optional `planContinuations`
 feed and admits that card as a CONJUNCTION of a null status and a dead unleased `plan` row
 (`via: "dead-plan-continuation"`); `statusIsStrandedPlanningStatus` is NOT widened to null, the planning
 node ids come from the shared `PLANNING_NODE_IDS` set rather than a name prefix, an absent feed stays
 "not measured" (old callers keep their verdict byte-for-byte), and a measured negative answers with the
 new `no-dead-plan-continuation-evidence` refusal instead of hiding inside
 `no-planning-exhaustion-evidence`. The re-arm is the same non-destructive patch - the pg test asserts the
 card's `PROMPT.md` bytes survive and that one fewer card answers the shape query afterwards. No wedge
 descriptor or stall code was added: `planning-spec-exhausted` still means an exhausted spec attempt and
 its remedy sentence is unchanged, because an alert is a claim about an owning pass and nothing owns this
 shape yet. Drive-by repair: the core barrel-parity guard this change extended went red on `main`, because
 `index.ts` exported RUFU-1315's `occupiesTaskContinuationSlot` / `defendsTaskContinuationSlot` while
 `index.gate.ts` did not (engine gate-lane imports of both bound to `undefined` under the engine-core
 alias) and the scanner read export-list comments as exported names; both are fixed.
