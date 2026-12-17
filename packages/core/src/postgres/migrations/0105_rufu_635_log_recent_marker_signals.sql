/*
FNXC:TaskLogProjectionsV2In0105 2026-12-17-12:12:
The v2 envelope markers (surfacing prefix slots, doneMarkerAt, verificationBufferFailure) are
produced by project.fusion_task_log_projections(), but the deployed body of that function predates
the markers: migration 0092 created it and was then edited in place, and migrations never re-run,
so every installed database still holds the v1 body. A backfill that recomputes log_recent through
a v1 function can never converge - the v<>'2' filter keeps matching its own output - which is what
hung the automatic and manual runs of this migration for hours (measured 2026-12-17: 8.5 h and
2.6 h of non-converging PASS 1, board crash-looping on its lock). The v2 body is therefore
installed HERE, inside the migration that depends on it, before the first read: idempotent on
fresh installs (0092 already carries the v2 body there) and the convergence prerequisite on
installed ones. Source body: migration 0092 lines 126-379, verbatim.
*/

CREATE OR REPLACE FUNCTION project.fusion_task_log_projections(p_log jsonb)
RETURNS TABLE(timing_total_ms double precision, log_recent jsonb)
LANGUAGE plpgsql IMMUTABLE
AS $fn$
DECLARE
  v_len        int := 0;
  v_i          int;
  v_e          jsonb;
  v_a          text;
  v_o          text;
  v_t          text;
  v_ts         double precision;
  v_timing     double precision := 0;
  v_num        double precision;
  v_match      text[];
  v_latest     text;
  v_latest_ms  double precision := '-infinity';
  v_surf       text;
  v_surf_ms    double precision := '-infinity';
  v_unparse    int := 0;
  v_re_ord     int[]  := '{}';
  v_re_ts      text[] := '{}';
  v_re_ms      double precision[] := '{}';
  v_in_ord     int[]  := '{}';
  v_in_ts      text[] := '{}';
  v_in_ms      double precision[] := '{}';
  v_re_json    jsonb;
  v_re_drop    double precision;
  v_in_json    jsonb;
  v_in_drop    double precision;
  /*
  FNXC:TaskLogProjections 2026-12-16-19:04 (RUFU-635):
  THE v2 MARKER SIGNALS' RUNNING STATE. The three surfacing slots are parallel arrays keyed by prefix
  index (1 = stale-paused-todo, 2 = stale-paused-review, 3 = in-review-stalled) so the identical
  newest-candidate rule runs once per prefix; `v_mk_ms` starts at -infinity exactly like the TypeScript
  side's NEGATIVE_INFINITY slots. The done marker and the verification buffer failure are single slots.
  Every one of them is updated ONLY behind the shared parse gate below — an entry whose timestamp fails
  `fusion_task_log_ts_ms` is invisible to them and counted in `v_unparse`, which is the envelope's own
  "I cannot prove this" signal (RUFU-636 vocabulary), so a corrupted entry can never silently erase a
  marker.
  */
  v_mk_prefixes text[] := ARRAY['Stale paused todo surfaced', 'Stale paused review surfaced', 'In-review stalled surfaced'];
  v_mk_p        int;
  v_mk_code     text[] := ARRAY[NULL, NULL, NULL];
  v_mk_at       text[] := ARRAY[NULL, NULL, NULL];
  v_mk_ms       double precision[] := ARRAY['-infinity', '-infinity', '-infinity'];
  v_mk_trunc    boolean := false;
  v_mk_code_txt text;
  v_mk_close    int;
  v_done_at     text;
  v_done_ms     double precision := '-infinity';
  v_ver_kind    text;
  v_ver_best    text;
  v_ver_ms      double precision := '-infinity';
  v_tail_code  text;
  v_tail_first text;
  v_tail_reason text;
  v_tail_count int := 0;
  v_tail_at    text[] := '{}';
  v_code       text;
  v_ord        int := 0;
BEGIN
  IF p_log IS NULL OR jsonb_typeof(p_log) <> 'array' THEN
    RETURN QUERY SELECT 0::double precision, project.fusion_task_log_recent_empty();
    RETURN;
  END IF;

  v_len := jsonb_array_length(p_log);
  v_i := 0;
  WHILE v_i < v_len LOOP
    v_e := p_log -> v_i;
    IF v_e IS NULL OR jsonb_typeof(v_e) <> 'object' THEN
      v_i := v_i + 1;
      CONTINUE;
    END IF;
    v_a := CASE WHEN jsonb_typeof(v_e -> 'action')    = 'string' THEN v_e ->> 'action'    ELSE '' END;
    v_o := CASE WHEN jsonb_typeof(v_e -> 'outcome')   = 'string' THEN v_e ->> 'outcome'   ELSE '' END;
    v_t := CASE WHEN jsonb_typeof(v_e -> 'timestamp') = 'string' THEN v_e ->> 'timestamp' ELSE '' END;

    -- computeTimedExecutionMs, over the WHOLE log and never windowed.
    IF strpos(v_a, '[timing]') > 0 OR strpos(v_o, '[timing]') > 0 THEN
      v_match := regexp_match(v_a || E'\n' || v_o, '(\d+(?:\.\d+)?)ms\y', 'i');
      IF v_match IS NOT NULL THEN
        -- `isfinite()` is not portable across builds, and `Number.isFinite` is what the TypeScript side
        -- calls. A 400-digit run casts to infinity here and reads as Infinity there — both skip it.
        v_num := v_match[1]::double precision;
        IF v_num = v_num AND v_num <> 'infinity'::double precision AND v_num <> '-infinity'::double precision THEN
          v_timing := v_timing + v_num;
        END IF;
      END IF;
    END IF;

    v_ts := project.fusion_task_log_ts_ms(NULLIF(v_t, ''));
    IF v_ts IS NULL THEN
      v_unparse := v_unparse + 1;
      v_i := v_i + 1;
      CONTINUE;
    END IF;

    -- The two stalled-review heuristics are tested independently: one entry can match both.
    IF strpos(v_a, 'Auto-recovered: eligible in-review task re-enqueued for merge') > 0 THEN
      v_re_ord := v_re_ord || v_ord;
      v_re_ts  := v_re_ts  || v_t;
      v_re_ms  := v_re_ms  || v_ts;
    END IF;
    IF v_a  ~ $pat$Invalid transition: '[^']+' → '[^']+'$pat$
       OR v_o ~ $pat$Invalid transition: '[^']+' → '[^']+'$pat$ THEN
      v_in_ord := v_in_ord || v_ord;
      v_in_ts  := v_in_ts  || v_t;
      v_in_ms  := v_in_ms  || v_ts;
    END IF;

    IF v_ts > v_latest_ms THEN
      v_latest    := v_t;
      v_latest_ms := v_ts;
    END IF;
    IF starts_with(v_a, 'In-review stall surfaced [') AND v_ts > v_surf_ms THEN
      v_surf    := v_t;
      v_surf_ms := v_ts;
    END IF;

    /*
    FNXC:TaskLogProjections 2026-12-16-19:04 (RUFU-635):
    THE v2 MARKER SIGNALS, identical rules to the TypeScript derivation. Surfacing: for each of the three
    engine prefixes, the newest entry starting with `${prefix} [` wins (max parseable timestamp, ties keep
    the first — the strict `>` of the TypeScript side); its bracketed code is the text between the opening
    bracket and the first closing one, NULL when the bracket is malformed or empty, and a code over 64
    chars is stored capped AND raises the explicit truncation marker (never silent). Done marker: the newest
    entry whose action is EXACTLY `Task marked done by agent`. Verification buffer failure: the newest
    entry whose action contains any of the three literals, the kind being the first literal in predicate
    order (test, build, buffer) — the kind carries what distinguishes output-size-shaped failures from
    the two exit-0 failures.
    */
    FOR v_mk_p IN 1..3 LOOP
      IF starts_with(v_a, v_mk_prefixes[v_mk_p] || ' [') THEN
        v_mk_code_txt := substr(v_a, length(v_mk_prefixes[v_mk_p]) + 3);
        v_mk_close := position(']' in v_mk_code_txt);
        IF v_mk_close > 1 THEN
          v_mk_code_txt := left(v_mk_code_txt, v_mk_close - 1);
        ELSE
          v_mk_code_txt := NULL;
        END IF;
        IF v_ts > v_mk_ms[v_mk_p] THEN
          v_mk_ms[v_mk_p] := v_ts;
          v_mk_at[v_mk_p] := v_t;
          IF v_mk_code_txt IS NOT NULL AND length(v_mk_code_txt) > 64 THEN
            v_mk_code[v_mk_p] := left(v_mk_code_txt, 64);
            v_mk_trunc := true;
          ELSE
            v_mk_code[v_mk_p] := v_mk_code_txt;
          END IF;
        END IF;
      END IF;
    END LOOP;
    IF v_a = 'Task marked done by agent' AND v_ts > v_done_ms THEN
      v_done_ms := v_ts;
      v_done_at := v_t;
    END IF;
    v_ver_kind := CASE
      WHEN strpos(v_a, '[verification] test command failed (exit 0)') > 0 THEN 'test'
      WHEN strpos(v_a, '[verification] build command failed (exit 0)') > 0 THEN 'build'
      WHEN strpos(v_a, 'output exceeded buffer') > 0 THEN 'buffer'
      ELSE NULL
    END;
    IF v_ver_kind IS NOT NULL AND v_ts > v_ver_ms THEN
      v_ver_ms := v_ts;
      v_ver_best := v_ver_kind;
    END IF;

    v_ord := v_ord + 1;
    v_i   := v_i + 1;
  END LOOP;

  -- `ms DESC, ord ASC` is the same total order the TypeScript side sorts by, because two implementations
  -- that disagreed about which of two equal-timestamp entries survived would make the equivalence proof
  -- flake on data that has nothing wrong with it.
  SELECT jsonb_agg(x.t ORDER BY x.ord),
         (SELECT ms FROM unnest(v_re_ord, v_re_ms) AS u(ord, ms) ORDER BY ms DESC, ord ASC OFFSET 16 LIMIT 1)
    INTO v_re_json, v_re_drop
    FROM (SELECT ord, t, ms FROM unnest(v_re_ord, v_re_ts, v_re_ms) AS u(ord, t, ms)
           ORDER BY ms DESC, ord ASC LIMIT 16) x;
  SELECT jsonb_agg(x.t ORDER BY x.ord),
         (SELECT ms FROM unnest(v_in_ord, v_in_ms) AS u(ord, ms) ORDER BY ms DESC, ord ASC OFFSET 16 LIMIT 1)
    INTO v_in_json, v_in_drop
    FROM (SELECT ord, t, ms FROM unnest(v_in_ord, v_in_ts, v_in_ms) AS u(ord, t, ms)
           ORDER BY ms DESC, ord ASC LIMIT 16) x;

  -- The trailing identical-stall run, walked backwards from the end exactly as the reader does.
  v_tail_first := NULL;
  v_i := v_len - 1;
  WHILE v_i >= 0 LOOP
    v_e := p_log -> v_i;
    IF v_e IS NULL OR jsonb_typeof(v_e) <> 'object' THEN
      v_i := v_i - 1;
      CONTINUE;
    END IF;
    v_a := CASE WHEN jsonb_typeof(v_e -> 'action')    = 'string' THEN v_e ->> 'action'    ELSE '' END;
    v_t := CASE WHEN jsonb_typeof(v_e -> 'timestamp') = 'string' THEN v_e ->> 'timestamp' ELSE '' END;
    v_tail_first := v_a;
    EXIT;
  END LOOP;
  v_tail_code := project.fusion_task_stall_code(v_tail_first);
  IF v_tail_code IS NOT NULL THEN
    -- `btrim(x)` alone trims spaces only; the JavaScript side calls `.trim()`, so the ASCII set is explicit.
  v_tail_reason := btrim(COALESCE(project.fusion_task_stall_reason(v_tail_first), ''), E' \t\n\r\f\v');
    v_i := v_len - 1;
    WHILE v_i >= 0 LOOP
      v_e := p_log -> v_i;
      IF v_e IS NULL OR jsonb_typeof(v_e) <> 'object' THEN
        v_i := v_i - 1;
        CONTINUE;
      END IF;
      v_a := CASE WHEN jsonb_typeof(v_e -> 'action')    = 'string' THEN v_e ->> 'action'    ELSE '' END;
      v_t := CASE WHEN jsonb_typeof(v_e -> 'timestamp') = 'string' THEN v_e ->> 'timestamp' ELSE '' END;
      v_code := project.fusion_task_stall_code(v_a);
      IF v_code IS DISTINCT FROM v_tail_code THEN EXIT; END IF;
      IF btrim(COALESCE(project.fusion_task_stall_reason(v_a), ''), E' \t\n\r\f\v') <> v_tail_reason THEN EXIT; END IF;
      v_tail_count := v_tail_count + 1;
      IF coalesce(array_length(v_tail_at, 1), 0) < 16 THEN
        v_tail_at := v_tail_at || v_t;
      END IF;
      v_i := v_i - 1;
    END LOOP;
  END IF;

  RETURN QUERY SELECT
    v_timing,
    jsonb_build_object(
      'v', 2,
      'latestAt', v_latest,
      'stallSurfacedAt', v_surf,
      'unparseableCount', v_unparse,
      'reenqueueAt', coalesce(v_re_json, '[]'::jsonb),
      'reenqueueNewestDroppedAt', v_re_drop,
      'invalidTransitionAt', coalesce(v_in_json, '[]'::jsonb),
      'invalidTransitionNewestDroppedAt', v_in_drop,
      'tailCode', v_tail_code,
      'tailReason', CASE WHEN length(v_tail_reason) > 200 THEN left(v_tail_reason, 200) ELSE v_tail_reason END,
      'tailReasonTruncated', coalesce(length(v_tail_reason) > 200, false),
      'tailCount', v_tail_count,
      'tailAt', to_jsonb(v_tail_at),
      'tailTruncated', v_tail_count > 16,
      'surfacingPausedTodoCode', v_mk_code[1],
      'surfacingPausedTodoAt', v_mk_at[1],
      'surfacingPausedReviewCode', v_mk_code[2],
      'surfacingPausedReviewAt', v_mk_at[2],
      'surfacingInReviewStalledCode', v_mk_code[3],
      'surfacingInReviewStalledAt', v_mk_at[3],
      'surfacingCodeTruncated', v_mk_trunc,
      'doneMarkerAt', v_done_at,
      'verificationBufferFailure', v_ver_best
    );
END
$fn$;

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