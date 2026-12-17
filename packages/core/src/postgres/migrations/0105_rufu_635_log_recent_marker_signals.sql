/*
FNXC:TaskLogProjections 2026-12-16-20:00 (RUFU-635):
The envelope version 2 backfill. The v2 marker signals (three surfacing prefix slots, the done-marker
timestamp, the verification-buffer-failure kind) are derived by `project.fusion_task_log_projections()`
at every write seam, so every NEW write is already v2 — but every envelope authored BEFORE this
migration is still v1, and a v1 envelope answers "signal unknown" (RUFU-636's `unknown-envelope-version`
refusal) rather than carrying the markers. This migration upgrades both authors' existing envelopes so
the marker sweeps can run on log-free reads over the whole board, not only over cards touched since the
upgrade.

THE TWO AUTHORS, AND WHY EACH IS RECOMPUTED FROM ITS OWN SOURCE:
  - The ROW author (`tasks.log_recent` + `tasks.timing_total_ms`, stamped by `tasks.log_projection_at`)
    is derived by the compound-write seam over the `log` value it writes in the SAME statement. Since
    RUFU-312 every log append goes to the side table instead, so `tasks.log` is frozen at the last
    compound write — which means `fusion_task_log_projections(tasks.log)` IS exactly what the write seam
    would produce for that row. Pass 1 recomputes it wholesale through the tested SQL twin.
  - The ROLLUP author (`task_log_rollup.log_recent`, stamped by `computed_at`) is derived over the
    MERGED legacy+side view at every append. Its v1 fields (the tail walk, the windowed match arrays)
    are order-sensitive and were computed at write time over a merge order this SQL cannot reproduce
    faithfully (the TypeScript merge sorts with a lenient `Date.parse`, PostgreSQL cannot). So pass 2
    preserves the rollup's v1 fields byte-for-byte and recomputes ONLY the v2 signals from the merged
    candidate set — every v2 signal is a pure max-style aggregate, order-independent except for
    timestamp ties, and the tie-break below reproduces the merge order (legacy entries precede side
    entries, then array ordinal / seq order).

THE PICK RULE IS NOT DISTURBED: neither witness (`tasks.log_projection_at`, `task_log_rollup.computed_at`)
is stamped by this migration. Stamping one author would make `pickTaskLogEnvelope` prefer it over the
other and move badges on unrelated cards — the migration upgrades envelopes, it does not re-decide
which author wins.

BATCHED like migration 0093 (200 rows per statement) so an interrupted run resumes; a second run is a
no-op because the `v <> '2'` filter excludes every upgraded envelope. No heap reclamation and no legacy
column drop: those are operator-only maintenance windows (docs/storage.md).
*/

DO $fn$
DECLARE
  v_batch int := 200;
  v_cap   int := 1000; -- DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT: the merged view's retention cap.
  v_found int;
  v_has_log boolean;
BEGIN
  /*
  A database whose `tasks` predates the projection function has nothing to upgrade; skipping is the 0093
  precedent — a rollup is a cache of the log, and a missing cache costs a fallback read, never a failed
  upgrade.
  */
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'project' AND p.proname = 'fusion_task_log_projections'
  ) THEN
    RETURN;
  END IF;

  /*
  The 0093 guard, verbatim in purpose: a database whose `tasks` predates the `log` column (a partial
  fixture the upgrade chain reaches before the column's own migration) has nothing here to recompute,
  and referencing the column would fail the whole upgrade with 42703.
  */
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'project' AND table_name = 'tasks' AND column_name = 'log'
  ) INTO v_has_log;
  IF NOT v_has_log THEN
    RETURN;
  END IF;

  /*
  PASS 1 — THE ROW AUTHOR. Every live task row whose `log_recent` is not already v2 gets the envelope
  (and timing total) the write seam would have written for its current `log` value. The `log IS NOT NULL`
  filter stays but NO jsonb_typeof filter does: the derivation function answers a non-array value with
  the defined empty envelope, which is exactly what the write seam produces for such a value, so a
  malformed stored log upgrades into a defined envelope instead of staying a v1 unknown. The `->> 'v'`
  text comparison is deliberately total: a malformed jsonb (a stored string) reads NULL, which is
  DISTINCT FROM '2', so it is recomputed rather than crashing a cast.
  */
  LOOP
    WITH picked AS (
      SELECT t.project_id, t.id
        FROM project.tasks t
       WHERE t.deleted_at IS NULL
         AND t.log IS NOT NULL
         AND t.log_recent IS NOT NULL
         AND (t.log_recent ->> 'v') IS DISTINCT FROM '2'
       ORDER BY t.project_id, t.id
       LIMIT v_batch
    ), upgraded AS (
      /*
      The derivation is a RETURNS TABLE function, so it cannot be field-accessed inside SET; each
      scalar subquery invokes it once over one small jsonb value. The function is IMMUTABLE, so the
      two invocations cannot disagree.
      */
      UPDATE project.tasks t
         SET log_recent = (SELECT f.log_recent FROM project.fusion_task_log_projections(t.log) f),
             timing_total_ms = (SELECT f.timing_total_ms FROM project.fusion_task_log_projections(t.log) f)
        FROM picked p
       WHERE t.project_id = p.project_id
         AND t.id = p.id
      RETURNING 1
    )
    SELECT count(*) INTO v_found FROM upgraded;
    EXIT WHEN v_found = 0;
  END LOOP;

  /*
  PASS 2 — THE ROLLUP AUTHOR. For every rollup row whose envelope is not already v2: keep the v1 fields
  and recompute the v2 signals from the merged candidate set (legacy array elements, objects only, PLUS
  the side-table rows — identity duplicates are irrelevant here because an identity includes timestamp
  AND action, so both members of a duplicate carry the same (action, timestamp) pair the signals read).

  The cap reproduces `mergeTaskLogViews`' retention: the merged array keeps the newest `v_cap` entries
  in (timestamp, ordinal) sort order, so the candidate window is the newest `v_cap` by that order —
  rank DESC with parseable stamps before unparseable ones (which sort oldest and drop first). Entries
  whose timestamp fails the shared strict parse rule are invisible to every signal (the derivation's
  own parse gate) and never enter the ranking below.

  The tie-break reproduces the merge order for equal timestamps: legacy entries (src 0) precede side
  rows (src 1), then array ordinal / seq order — the derivation keeps the FIRST candidate on a tie
  (its strict `>` convention), which is the smallest (src, idx).
  */
  LOOP
    WITH picked AS (
      SELECT r.project_id, r.task_id
        FROM project.task_log_rollup r
       WHERE r.log_recent IS NOT NULL
         AND (r.log_recent ->> 'v') IS DISTINCT FROM '2'
         /* Soft-deleted tasks are skipped, matching pass 1's deleted_at filter: their envelopes are
            never read, and the FK keeps the rollup row reachable only while the task row is. */
         AND EXISTS (
           SELECT 1 FROM project.tasks t
            WHERE t.project_id = r.project_id AND t.id = r.task_id
              AND t.deleted_at IS NULL
         )
       ORDER BY r.project_id, r.task_id
       LIMIT v_batch
    ),
    cand AS (
      SELECT p.project_id, p.task_id, 0 AS src, (x.ord)::bigint AS idx,
             elem ->> 'action' AS action, elem ->> 'timestamp' AS ts
        FROM picked p
        JOIN project.tasks t ON t.project_id = p.project_id AND t.id = p.task_id
        CROSS JOIN LATERAL jsonb_array_elements(t.log) WITH ORDINALITY AS x(elem, ord)
       WHERE jsonb_typeof(t.log) = 'array'
         AND jsonb_typeof(elem) = 'object'
      UNION ALL
      SELECT p.project_id, p.task_id, 1, e.seq, e.action, e.timestamp
        FROM picked p
        JOIN project.task_log_entries e ON e.project_id = p.project_id AND e.task_id = p.task_id
    ),
    ranked AS (
      SELECT c.project_id, c.task_id, c.src, c.idx, c.action, c.ts,
             project.fusion_task_log_ts_ms(c.ts) AS ts_ms,
             row_number() OVER (
               PARTITION BY c.project_id, c.task_id
               ORDER BY project.fusion_task_log_ts_ms(c.ts) DESC NULLS LAST, c.idx DESC
             ) AS rn
        FROM cand c
    ),
    kept AS (
      SELECT project_id, task_id, src, idx, action, ts, ts_ms
        FROM ranked
       WHERE rn <= v_cap
         AND ts_ms IS NOT NULL
    ),
    /* One candidate set for the three surfacing prefixes: the prefix parameter is a literal list, so
       the LIKE patterns below carry no user data and no LIKE metacharacters (verified against the
       constants in task-log-projections.ts). */
    surf_cand AS (
      SELECT k.project_id, k.task_id, k.src, k.idx, k.ts, k.ts_ms,
             pref.prefix,
             substr(k.action, length(pref.prefix) + 3) AS code_txt
        FROM kept k
        CROSS JOIN (VALUES
          ('Stale paused todo surfaced'),
          ('Stale paused review surfaced'),
          ('In-review stalled surfaced')
        ) AS pref(prefix)
       WHERE k.action LIKE pref.prefix || ' [%'
    ),
    surf_best AS (
      SELECT DISTINCT ON (project_id, task_id, prefix)
             project_id, task_id, prefix, ts AS at,
             CASE WHEN position(']' in code_txt) > 1
                  THEN left(code_txt, position(']' in code_txt) - 1)
                  ELSE NULL
             END AS code
        FROM surf_cand
       ORDER BY project_id, task_id, prefix, ts_ms DESC, src ASC, idx ASC
    ),
    surf AS (
      SELECT project_id, task_id,
             bool_or(length(code) > 64) AS trunc,
             max(code) FILTER (WHERE prefix = 'Stale paused todo surfaced') AS todo_code,
             max(at)   FILTER (WHERE prefix = 'Stale paused todo surfaced') AS todo_at,
             max(code) FILTER (WHERE prefix = 'Stale paused review surfaced') AS review_code,
             max(at)   FILTER (WHERE prefix = 'Stale paused review surfaced') AS review_at,
             max(code) FILTER (WHERE prefix = 'In-review stalled surfaced') AS stalled_code,
             max(at)   FILTER (WHERE prefix = 'In-review stalled surfaced') AS stalled_at
        FROM surf_best
       GROUP BY project_id, task_id
    ),
    done AS (
      SELECT DISTINCT ON (project_id, task_id) project_id, task_id, ts AS at
        FROM kept
       WHERE action = 'Task marked done by agent'
       ORDER BY project_id, task_id, ts_ms DESC, src ASC, idx ASC
    ),
    ver AS (
      SELECT DISTINCT ON (project_id, task_id) project_id, task_id,
             CASE
               WHEN strpos(action, '[verification] test command failed (exit 0)') > 0 THEN 'test'
               WHEN strpos(action, '[verification] build command failed (exit 0)') > 0 THEN 'build'
               WHEN strpos(action, 'output exceeded buffer') > 0 THEN 'buffer'
             END AS kind
        FROM kept
       WHERE strpos(action, '[verification] test command failed (exit 0)') > 0
          OR strpos(action, '[verification] build command failed (exit 0)') > 0
          OR strpos(action, 'output exceeded buffer') > 0
       ORDER BY project_id, task_id, ts_ms DESC, src ASC, idx ASC
    ),
    upgraded AS (
      UPDATE project.task_log_rollup r
         SET log_recent = (
               CASE WHEN jsonb_typeof(r.log_recent) = 'object'
                    THEN r.log_recent
                    ELSE project.fusion_task_log_recent_empty()
               END
             ) || jsonb_build_object(
               'v', 2,
               'surfacingPausedTodoCode', surf.todo_code,
               'surfacingPausedTodoAt', surf.todo_at,
               'surfacingPausedReviewCode', surf.review_code,
               'surfacingPausedReviewAt', surf.review_at,
               'surfacingInReviewStalledCode', surf.stalled_code,
               'surfacingInReviewStalledAt', surf.stalled_at,
               'surfacingCodeTruncated', coalesce(surf.trunc, false),
               'doneMarkerAt', done.at,
               'verificationBufferFailure', ver.kind
             )
        FROM picked p
        LEFT JOIN surf ON surf.project_id = p.project_id AND surf.task_id = p.task_id
        LEFT JOIN done ON done.project_id = p.project_id AND done.task_id = p.task_id
        LEFT JOIN ver ON ver.project_id = p.project_id AND ver.task_id = p.task_id
       WHERE r.project_id = p.project_id
         AND r.task_id = p.task_id
      RETURNING 1
    )
    SELECT count(*) INTO v_found FROM upgraded;
    EXIT WHEN v_found = 0;
  END LOOP;
END
$fn$;