---
"@runfusion/fusion": minor
---

summary: Child-process isolation now refuses out loud where it cannot run, and `--isolation` is actually stored.
category: feature
dev: `central.projects.isolation_mode = 'child-process'` was accepted by four surfaces and honored by none on a
  single-node local install — measured with a mode flip plus a restart, which produced no worker process, no log
  line, and no error, while `docs/architecture.md` claimed `ChildProcessRuntime` was "always" used. The gate
  decision (`hybrid-executor-gate.ts`, `single-node-local-only`) is correct and unchanged; the silence around it
  is what was removed. One pure shared sentence, reason code (`host-cannot-honor-child-process`), and predicate
  now live in `packages/core/src/central/isolation-refusal.ts`, quoted by every accepting surface. The host
  verdict is measured, never inferred from the stored row or from one constructor argument: all three surfaces ask
  `shouldUseHybridExecutor()` — the same predicate `fn serve` / `fn daemon` / `fn dashboard` consult before they
  construct a `HybridExecutor` — and stay silent or accept the mode where it answers `enabled`, because refusing
  there would be the same lie pointing the other way. `ProjectEngineManager` logs one refusal per project start
  whose probe answered `enabled: false` and records a `project:isolation-mode-refused`
  run-audit row (ids/enums only, emitted through the bounded seam so telemetry cannot gate a boot; `in-process`,
  absent, and unknown modes emit nothing), `POST /api/projects` answers
  `503 isolation_mode_unsupported_on_host` before any git side effect or row is written, `PATCH /api/projects/:id`
  keeps `503 isolation_transition_unavailable` but no longer promises a restart will apply the mode; both bodies
  carry the gate's own reason token as `gateReason`, so a refusal names the condition that produced it; and
  `fn project add --isolation` passes the mode to `ensureProjectForPath` (it previously validated it and dropped
  it, then printed the default back) and reports the host requirement from the inputs it can actually read —
  registered remote-node count and its own `FUSION_HYBRID_EXECUTOR` value — without claiming the daemon's verdict.
  Full single-runtime child mode on a single-node host is separate work: the dashboard reaches engines through
  in-process `engineManager.getEngine(projectId)` calls and `child-process-worker.ts` boots a degraded engine.
  The new audit event is deliberately outside the curated delivery-pipeline catalogue, so it has no
  `docs/run-audit.md` table row and is documented there as prose instead. See `docs/architecture.md`,
  `docs/multi-project.md`, `docs/cli-reference.md`, `docs/run-audit.md`.
