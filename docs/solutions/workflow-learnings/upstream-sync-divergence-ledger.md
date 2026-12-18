---
category: workflow-learnings
module: upstream-sync
tags: [upstream-sync, divergence-ledger, cherry-pick, merge-recovery, post-merge-evidence]
problem_type: sync-decision-drift
applies_when: reconciling this fork's main with Runfusion/Fusion:main, or re-deriving a pick/skip decision recorded here
---

# Upstream-sync divergence ledger

Created by RUFU-458 (2026-12) as the durable record of every pick, skip, and resolution decision for the
October 2026 upstream-sync residual set (upstream `dc530243c0 -> e6ef9a8abf`, +2). Before this file existed,
those decisions lived only in conversation, and the planning-time characterizations had already disagreed
with two earlier tree readings. The rule this file encodes: **a filename marker (a changeset file, an
FNXC block citing a PR) proves bookkeeping, not semantics — every entry below names the semantic marker
that was actually searched.**

Re-derived on the execution-time tree (`5df953d7ce`, 2026-12 generation) rather than trusting the
planning-time table (verified on `9e4ef6a467` on 2026-10-01). Headline finding: **every residual pick and
every skipped divergence from the planning-time table has since landed on main through later origin/main
syncs** (merge `19814793f4`, drift fix `5b30c5a3a5`, fork divergence record `9e4ef6a467`, and the
MigrationRestack of 2026-10-12). No new pick is opened by this card; the structural work RUFU-458 owns
(the required post-merge evidence contract) is recorded in the last section.

## Applied and proven — do NOT re-pick

| PR | Decision at planning | Execution-time evidence on main |
|---|---|---|
| FN-9402 | Applied (operator-verified 2026-10-01T10:39Z) | `e6ef9a8abf` / `837cc43395` both ancestors of main; changeset `f44d1a0828`; semantic marker `TaskAtomicPersistFence` present in `packages/core/src/store.ts` (re-verified) |
| FN-9442 | Applied; collision RESOLVED (see below) | changeset `fn-9442-confirmed-merge-recovery.md` present; semantic marker `resumeMissingPostMergeGate` in `packages/engine/src/merge/post-merge-gate-reseed.ts` with the fork extensions layered on; FN-9502 follow-up also adopted (module header, 2026-10-05) |
| FN-9430 | Applied; conflict was only the durable-write inventory fixture — OUR regenerated copy kept | `d9cc9a501b` / `dc530243c0` on main; `packages/core/src/merge/review-bypass-target.ts` present |
| FN-9433 / FN-9424 / FN-9445 / FN-9432 | Applied (operator-verified 2026-10-01T09:55Z) | `56029b2272` / `9d894ace53` / `b741d6ea23` / `d631c0e8d1` all on main; their changesets present in `.changeset/` |
| FN-9440 | Applied | `61f71c4586` / `93457b7e25` on main |
| FN-9447 | Applied (planning-time verification `6b60f32f5`) | The planning-time SHA is NOT resolvable on the current tree (object not in the store; later squash/rebase history). The applied-set verdict is operator-binding and not re-opened here; recorded as un-re-derivable rather than re-verified. |
| FN-9446 | Applied; two divergences recorded below | `56ddbb97f3` on main plus the fork record `9e4ef6a467` ("keep our planning-retry-hold assertions; upstream's strengthened copy asserts behavior this fork does not have") |

## Residual picks — re-derived at execution time: ALL ALREADY LANDED

The planning-time table (2026-10-01) listed these as still unapplied. On the execution-time tree each one
is an ancestor of main. Treat the operator-reported characterizations as leads that were already wrong in
two cases; the commits below are what `git show --stat` shows.

| PR | Planning-time characterization | What main actually carries | Decision |
|---|---|---|---|
| FN-9422 | "Make post-merge gate recovery proof-bearing", touches `auto-merge-finalization.ts`; filename counter-markers only | `e9f770665a` "fix(FN-9422): preserve review recovery evidence" (cherry-pick of `1c7cdbc845`): `no-commits-finalize-guard.ts` + `auto-merge-finalization.ts` hunks, plus both test files | Applied — nothing to pick |
| FN-9435 | Operator lead said `handle-graph-failure.ts`; earlier reading said step-dependency validation | `29d362f9d2` "validate step dependency edges before execution" — the EARLIER reading was right; the operator lead was wrong | Applied — nothing to pick |
| FN-9444 | Operator lead said mobile chrome (`App.tsx` + `useKeyboardFocusPending`); earlier reading said reseed + allow-list module | `af2c79ec8b` "restore mobile chrome after keyboard dismissal" — the operator lead was right; the allow-list module (`merge-retry-allowlist.ts`) is absent and stays absent | Applied — nothing to pick |
| FN-9434 | Worktree reclaim across `manual-retry-reset.ts`, `cli/commands/task.ts`, self-healing | `363281e22e` "fix worktree reclaim classification and recovery" | Applied — nothing to pick |
| FN-9429 | Deferred behind RUFU-475's migration-slot decision (slot 0088+ taken) | `6e4ab56f44` "waive proven stale review callbacks" landed WITH its migration; the slot collision was resolved by the fork's own MigrationRestack (2026-10-12: receipts kept upstream's 0086, the fork ledger moved to 0091; `schema-applier.ts` FNXC:MigrationVersionCollision chain records it) and later slot restacks (0089-0106 bundled) | Applied — the deferral reason is STALE and must not be copied forward |

## Skipped divergences — planning-time decision and current state

The planning-time skip reasons were sound at the time (our copies were strictly richer) but later syncs
landed the upstream entries with explicit drift resolution. Both halves are recorded so nobody re-derives
either decision from memory:

- **FN-9419 / FN-9423 / FN-9425** (agent-activity-writers and skills-get quarantines, flake register):
  skipped at planning because our `scripts/lib/test-quarantine.json` already carried both classes in a
  richer shape (HEAD had both entries; the register counted 12 archived records against upstream's 11,
  including our own entry 19) and merging would have regressed our register. Current state: they landed
  through the sync chain — `d98b205cfd` / `3d051dbfab` (FN-9419), `4a84735231` / `38184b33d4` (FN-9423),
  `f4ce542744` / `3e58b8f531` (FN-9425) — with the drift itself resolved by `5b30c5a3a5` ("resolve the
  quarantine-lockstep and post-merge-flag drift the cherry-picks exposed"). The execution-time tree carries
  5 quarantine rows and a 22-record register: the classes survived in whatever shape the later syncs
  settled on. Lesson: a skip recorded for register-richer-ours reasons is a DATED skip — re-measure before
  honoring it on a tree that has moved.
- **FN-9421** (post-landing worktree cleanup test): skipped at planning because our fix in
  `packages/engine/src/__tests__/post-landing-worktree-cleanup.test.ts` uses the CAS move RUFU-465 added
  and is fuller than their 26-line and 223-line edits — taking theirs would have lost ours. Current state:
  `5b85ee7992` / `7d5e1dccca` "repair stale full-suite test contracts" landed it. The file on main still
  carries the landing-lane CAS-shaped cases (re-verified by grep at execution time).

## Resolved collisions (first-class lessons)

### (a) FN-9442 reseed entry point vs RUFU-306's unreachable-gate variant

Two implementations of one recovery existed after the upstream sync — the fork's `reseedUnrunPostMergeGate`
(RUFU-306) and upstream's `resumeMissingPostMergeGate` (FN-9442). **Resolution: upstream's is the single
mechanism, with the fork's extensions layered on; the resume/resumed vocabulary won.** The module header of
`packages/engine/src/merge/post-merge-gate-reseed.ts` records what survived and what did not:

- KEPT from the fork: the bounded per-(task, gate) attempt budget (`MAX_POST_MERGE_GATE_RESEED_ATTEMPTS = 3`,
  durable-log-counted, RUFU-502), the named refusal REASON on every non-resumable arm (RUFU-370 taxonomy),
  the per-project evidence contract threading (RUFU-430), the workspace-card refusal (SANE-507), and the
  RUFU-391 paused-card exemption.
- ADOPTED from upstream: the single loop that derives the blocker SENTENCE from the decision (so the two
  can never disagree), and the FN-9502 follow-up (rejected-evidence revisit schedule, legacy-park clear).
- NOT re-added: upstream's deleted `exhausted` arm and `hasExhaustedRechecks` helper.

This is the lesson the nonexistent
`docs/solutions/workflow-learnings/upstream-collision-reseed-merge-pattern.md` was cited for in older task
prose: when two implementations of one recovery collide, prefer the one that owns the stronger guards and
layer the fork's extensions on it — do not keep both, and do not re-derive a third.

### (b) FN-9446 assertion divergence — returned, not appeased

Upstream's strengthened assertion in
`packages/engine/src/__tests__/triage-planning-retry-hold.test.ts` expected
`updateTask(id, { status: "awaiting-approval" })` for a deterministic-validation retry over a real plan.
The planning-time ruling (commit `9e4ef6a467`) was to keep the fork's version and name the divergence.
**Execution-time correction (RUFU-458, 2026-12):** later origin-sync merges (`e1c427d107` carrying FN-9514's
`58fa1681ea`) landed the upstream copy anyway, and the suite measured RED on the execution base with both
assertions failing — not because the fork lacks the mechanism, but because the test harness assumed a
back-to-back second `specifyTask`: this fork's live-row admission chokepoint (RUFU-752 family) refuses a
second planning pass while the retry hold's `nextRecoveryAt` backoff is alive, so the expected re-plan never
ran, and the unconsumed `mockImplementationOnce` then leaked into the following test (writing into an
already-deleted `rootDir`) and derailed its missing-draft write path. Measured on the tree: once the
backoff is cleared on the persisted row, the fork DOES write `awaiting-approval` on a valid re-plan. The
repair (`ff76ffe433`) cleared `nextRecoveryAt` in the harness and kept BOTH upstream assertions unchanged —
this is the harness conforming to the fork's documented admission semantics, not an appeasement. The
planning-time claim that the fork expresses this requirement only through the planning-admission episode
was therefore wrong about the mechanism and right about the fix shape: assertions encoding a mechanism
this fork has under different admission rules are REPAIRED against the fork's measured behavior, never
deleted and never adopted against the fork's rules.

### (c) FN-9446 / FN-9430 durable-write inventory fixture conflicts

Both conflicts were in the FN-8923 durable-write inventory fixture
(`packages/engine/src/__tests__/fixtures/merge-orphan-durable-write-inventory.json`). **Resolution both
times: OUR regenerated copy was kept, not theirs.** Theirs was generated from a tree that is not ours;
theirs carried no RUFU-455 / RUFU-384 rows, so taking it would have deleted two records ours carries.
Precedent: a generated fixture pinned to a foreign tree is never a merge winner over the local regeneration.

### (d) FN-9429 migration-slot collision

Upstream FN-9429 claimed slot 0086, which the fork's review-lane ledger already held. Resolved by the
fork's MigrationRestack (2026-10-12): receipts kept upstream's 0086, the fork ledger moved to 0091, and the
ceiling tracks the highest bundled file (now 0106). The `schema-applier.ts` FNXC:MigrationVersionCollision
chain is the durable record; slots are never reused because an applied database carries the slot's FIRST
meaning.

## The structural requirement this fork now owns (RUFU-458)

The contract fact itself: the post-merge evidence contract argument is REQUIRED (contract-or-undefined) on
all three core gate readers — `getPostMergeEvidenceGateStatuses`, `getRequiredPostMergeEvidenceDecision`,
`getRequiredPostMergeEvidenceBlocker` — so an upstream-shaped two-argument call (the shape that treated an
absent contract as the exemption) is a compile error on this fork, not a silent reopen of the RUFU-306
defect. The ONLY exemption is `isPostMergeEvidenceUnreportable` (provider `none`); an unresolved contract
is fail-closed, never exempt, because `resolvePostMergeEvidenceKind` silently re-derives the
`github-actions-full-suite` default for an undefined provider. See `docs/architecture.md` and the
`FNXC:PostMergeEvidenceContractRequired` blocks at each declaration.