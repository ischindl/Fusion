#!/usr/bin/env bash
# ===================================================================================================
# fusion-merge-liveness-lib.sh — RUFU-1305
#
# Sourced library that answers ONE question honestly: how many merges are actually held, by whom, and
# on what basis. The protocol (docs/deploy-handoff.md step 3) already advertises this library at the
# host path `$HOME/bin/lib/fusion-merge-liveness.sh`; this file is its repo source of truth.
#
# Public API (the advertised call shape — do not change without updating the protocol and the drift
# test `scripts/__tests__/merge-liveness-drift.test.mjs`):
#
#     merge_liveness_counts <DATABASE_URL>
#       After the call the caller reads:
#         MERGE_STATUS                = "measured" | one of the not-measured codes below
#         MERGE_LIVE                  = count of rows that OCCUPY the merge front
#         MERGE_LIVE_IDS              = space-separated task ids of the live rows
#         MERGE_IGNORED               = count of rows excluded by proof
#         MERGE_IGNORED_IDS           = space-separated task ids of the ignored rows
#         MERGE_IGNORED_BASIS         = space-separated "<taskId>:<basis>" pairs
#         MERGE_LAPSED_ON_OPEN        = count of running rows on OPEN cards whose claim lapsed
#         MERGE_NOT_MEASURED_REASON   = the closed reason code when MERGE_STATUS != measured
#
#     merge_liveness_note
#       Prints one single-line ASCII sentence naming live count with ids, ignored count with ids and
#       their basis, the lapsed-on-open count, the lane vocabulary used, and both windows.
#
# FNXC:MergeLivenessLib 2026-12-20-09:13 (RUFU-1305):
# The deploy watchdog guard waited for a condition this board cannot produce: 971 refusals in 9 days
# because the guard summed a card's mirror `merging` status plus every `running` work item on merge
# nodes, and the majority of those rows were abandoned leftovers of already-finished cards (measured
# 2026-12-01: 11 of 12 rows belonged to cards already in `done`). The watchdog is a NEW process every
# 3 minutes (OnUnitActiveSec=3min), so no counter in this library can live in a shell variable — the
# durable refusal episode lives in the window block, not here.
#
# Decision rule — mirrors packages/core/src/task-store/work-item-claim-liveness.ts fail-open polarity:
#   * The LANE decides what is IGNORED: a running row whose card sits in a terminal lane (done /
#     converted / published) is abandoned state, not a live merge. It is ignored and its id is named.
#   * The CLAIM arm decides what is REPORTED but NEVER DEMOTED: a running row on an OPEN card counts
#     as live even when its lease lapsed or it never had one — demotion belongs to the engine sweep
#     `reconcile-expired-work-item-claims` (RUFU-1173), never to the deployer.
#   * The LANDING EVIDENCE decides what is EXCLUDED by proof: a row is excluded with basis
#     `landed-proof` ONLY on recorded delivery proof — merge_details.mergeConfirmed = true, or a
#     NON-EMPTY commitSha VALUE. A key that is present with a null/empty value is an UNKNOWN, never
#     a proof: the row stays live (absence of evidence is never the decision maker).
#   * A row that CANNOT be proven non-live is OCCUPYING. A false "occupied" costs a wait; a false
#     "unclaimed" costs a card its in-flight work. Fail-open, never fail-closed on absence.
#
# Fail-closed vocabulary (closed and documented — never returns success on not-measured):
#   database-url-absent   DATABASE_URL was not supplied
#   psql-missing          the psql client is not on PATH
#   psql-failed           psql exited non-zero
#   unparsable-output     the query returned rows that could not be parsed
#   lane-vocabulary-unreadable  the terminal lane vocabulary was configured empty
#   timeout               the statement or wall-clock bound was exceeded
#
# DATABASE_URL never appears in any output or log line.
# ===================================================================================================

# --- configuration (overridable for tests; production defaults are the built-in workflow terminal lanes) ---

# Project schema. The shared schema holds every project's rows; one daemon serves them all.
MLV_SCHEMA="${MERGE_LIVENESS_SCHEMA:-project}"

# Terminal lane vocabulary: the complete-lane ids of the built-in workflows.
# Verified against:
#   packages/core/src/workflows/builtin-coding-workflow-ir.ts:69        { id: "done", ... traits: [{ trait: "complete" }] }
#   packages/core/src/workflows/builtin-lead-generation-workflow-ir.ts:37 { id: "converted", ... traits: [{ trait: "complete" }] }
#   packages/core/src/workflows/builtin-marketing-workflow-ir.ts:38      { id: "published", ... traits: [{ trait: "complete" }] }
# An EMPTY vocabulary refuses with lane-vocabulary-unreadable — it must never default to "nothing is terminal".
MLV_TERMINAL_LANES="${MERGE_LIVENESS_TERMINAL_LANES:-done converted published}"

# Merge-node pattern: the shape the guard uses today — any node id containing "merge".
MLV_NODE_PATTERN="${MERGE_LIVENESS_NODE_PATTERN:-%merge%}"

# The two liveness windows, mirroring packages/engine/src/workflows/claim-liveness.ts literally:
#   WORK_ITEM_CLAIM_LAPSE_GRACE_MS = 5 * 60_000        (line :53)
#   WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS = 90 * 60_000 (line :58)
# The drift test binds these numbers text-to-text; do not change one without the other.
MLV_LAPSE_GRACE_S="${MERGE_LIVENESS_LAPSE_GRACE_S:-300}"       # 5 * 60
MLV_UNATTRIBUTED_FLOOR_S="${MERGE_LIVENESS_UNATTRIBUTED_FLOOR_S:-5400}"  # 90 * 60

# Wall-clock bound for the whole read. 15 s.
MLV_TIMEOUT_S="${MERGE_LIVENESS_TIMEOUT_S:-15}"

# --- internal helpers -------------------------------------------------------------------------------------

_mlv_now_iso() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

_mlv_now_minus_s_iso() {
  local seconds="$1"
  date -u -d "@$(( $(date -u +%s) - seconds ))" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null
}

# Build the SQL for one bounded read. Selects running work items at merge-pattern nodes joined to
# their task row, returning per row: task id, lane (tasks.column), whether the lane is terminal, the
# claim state (lease_owner, lease_expires_at, updated_at, created_at), and whether the task carries
# recorded landing evidence in merge_details jsonb. Aggregate in the shell, never a follow-up query.
#
# FNXC:MergeLivenessQuery 2026-12-20-11:13 (RUFU-1305 code review remediation):
# Two review findings pinned the query shape. (1) There is deliberately NO `w.kind` filter: the old
# guard counted every `running` work item on merge nodes, and the core predicate this library mirrors
# counts a running row of ANY kind — merge-region nodes legitimately carry kind 'task'/'prompt' rows
# (packages/engine/src/executor/merge-rearm-candidate.ts), so a kind='merge' filter would produce a
# false measured zero behind an in-flight merge. Select by state + node pattern only. (2) has_landing
# is computed from recorded DELIVERY PROOF, never key presence: mergeConfirmed = 'true' or a non-empty
# commitSha VALUE. A `{"commitSha": null}` object must NOT earn basis landed-proof.
_mlv_build_sql() {
  local schema="$1" terminal_list="$2" node_pattern="$3" grace_iso="$4" floor_iso="$5"
  # Build a SQL IN list for the terminal lanes.
  local lane_list=""
  local lane
  for lane in $terminal_list; do
    if [ -n "$lane_list" ]; then lane_list="$lane_list, "; fi
    lane_list="$lane_list'$lane'"
  done
  cat <<SQL
SELECT
  w.task_id,
  t.column AS lane,
  CASE WHEN t.column IN ($lane_list) THEN 'true' ELSE 'false' END AS is_terminal,
  w.lease_owner,
  COALESCE(w.lease_expires_at, '') AS lease_expires_at,
  COALESCE(w.updated_at, '') AS updated_at,
  COALESCE(w.created_at, '') AS created_at,
  CASE WHEN t.merge_details->>'mergeConfirmed' = 'true'
            OR NULLIF(BTRIM(t.merge_details->>'commitSha'), '') IS NOT NULL
       THEN 'true' ELSE 'false' END AS has_landing
FROM "$schema".workflow_work_items w
JOIN "$schema".tasks t ON t.project_id = w.project_id AND t.id = w.task_id
WHERE w.state = 'running'
  AND w.node_id LIKE '$node_pattern'
ORDER BY w.task_id
SQL
}

# --- the public predicate ---------------------------------------------------------------------------------

# merge_liveness_counts <DATABASE_URL>
# One bounded read, one round trip. Never logs the connection string.
merge_liveness_counts() {
  local db_url="${1:-}"

  # Reset all return variables — a caller that reuses a shell must never see stale values.
  MERGE_STATUS=""
  MERGE_LIVE=0
  MERGE_LIVE_IDS=""
  MERGE_IGNORED=0
  MERGE_IGNORED_IDS=""
  MERGE_IGNORED_BASIS=""
  MERGE_LAPSED_ON_OPEN=0
  MERGE_NOT_MEASURED_REASON=""

  # --- hard refusals, in order ---
  if [ -z "$db_url" ]; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="database-url-absent"
    return 1
  fi

  if [ -z "$MLV_TERMINAL_LANES" ] || [ -z "${MLV_TERMINAL_LANES// /}" ]; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="lane-vocabulary-unreadable"
    return 1
  fi

  if ! command -v psql >/dev/null 2>&1; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="psql-missing"
    return 1
  fi

  local now_iso grace_iso floor_iso sql OUT rc
  now_iso="$(_mlv_now_iso)"
  grace_iso="$(_mlv_now_minus_s_iso "$MLV_LAPSE_GRACE_S")"
  floor_iso="$(_mlv_now_minus_s_iso "$MLV_UNATTRIBUTED_FLOOR_S")"
  if [ -z "$grace_iso" ] || [ -z "$floor_iso" ]; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="timeout"
    return 1
  fi

  sql="$(_mlv_build_sql "$MLV_SCHEMA" "$MLV_TERMINAL_LANES" "$MLV_NODE_PATTERN" "$grace_iso" "$floor_iso")"

  # One bounded read: -X (no psqlrc), ON_ERROR_STOP, unaligned tab-separated tuples, statement timeout
  # and a wall-clock bound. The connection string is passed as an argument, never logged.
  OUT="$(PGCONNECT_TIMEOUT="$MLV_TIMEOUT_S" timeout "$MLV_TIMEOUT_S" psql \
    -X -A -t -F $'\t' \
    -v ON_ERROR_STOP=1 \
    -c "SET statement_timeout = ${MLV_TIMEOUT_S}000; $sql" \
    "$db_url" 2>/dev/null)"
  rc=$?

  if [ $rc -eq 124 ]; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="timeout"
    return 1
  fi
  if [ $rc -ne 0 ]; then
    MERGE_STATUS="not-measured"
    MERGE_NOT_MEASURED_REASON="psql-failed"
    return 1
  fi

  # --- aggregate in the shell ---
  local task_id lane is_terminal lease_owner lease_expires updated_at created_at has_landing
  local line fields
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    # Expect exactly 8 tab-separated fields. Anything else is unparsable.
    fields="$(printf '%s' "$line" | awk -F'\t' '{print NF}')"
    if [ "$fields" != "8" ]; then
      MERGE_STATUS="not-measured"
      MERGE_NOT_MEASURED_REASON="unparsable-output"
      return 1
    fi
    # Split on tabs preserving empty fields. bash `read` with IFS collapses consecutive delimiters,
    # so use cut which handles empty fields correctly.
    task_id="$(printf '%s' "$line" | cut -f1)"
    lane="$(printf '%s' "$line" | cut -f2)"
    is_terminal="$(printf '%s' "$line" | cut -f3)"
    lease_owner="$(printf '%s' "$line" | cut -f4)"
    lease_expires="$(printf '%s' "$line" | cut -f5)"
    updated_at="$(printf '%s' "$line" | cut -f6)"
    created_at="$(printf '%s' "$line" | cut -f7)"
    has_landing="$(printf '%s' "$line" | cut -f8)"

    # LANDING EVIDENCE decides what is EXCLUDED by proof — before any lane or claim arm.
    if [ "$has_landing" = "true" ]; then
      MERGE_IGNORED=$((MERGE_IGNORED + 1))
      MERGE_IGNORED_IDS="${MERGE_IGNORED_IDS:+$MERGE_IGNORED_IDS }$task_id"
      MERGE_IGNORED_BASIS="${MERGE_IGNORED_BASIS:+$MERGE_IGNORED_BASIS }$task_id:landed-proof"
      continue
    fi

    # The LANE decides what is IGNORED: a terminal-lane card's running row is abandoned state.
    if [ "$is_terminal" = "true" ]; then
      MERGE_IGNORED=$((MERGE_IGNORED + 1))
      MERGE_IGNORED_IDS="${MERGE_IGNORED_IDS:+$MERGE_IGNORED_IDS }$task_id"
      MERGE_IGNORED_BASIS="${MERGE_IGNORED_BASIS:+$MERGE_IGNORED_BASIS }$task_id:terminal-lane-unproven"
      continue
    fi

    # The CLAIM arm decides what is REPORTED but NEVER DEMOTED. A running row on an OPEN card is
    # live front even when its claim lapsed — demotion is the engine sweep's job, not the deployer's.
    MERGE_LIVE=$((MERGE_LIVE + 1))
    MERGE_LIVE_IDS="${MERGE_LIVE_IDS:+$MERGE_LIVE_IDS }$task_id"

    # Report the lapsed-on-open class by name so the operator can see what RUFU-1173 owns.
    if [ -n "$lease_expires" ]; then
      # Parseable expiry at or before now - grace: lapsed.
      local expiry_epoch now_epoch
      expiry_epoch="$(date -u -d "$lease_expires" +%s 2>/dev/null || echo 0)"
      now_epoch="$(date -u +%s)"
      if [ "$expiry_epoch" != "0" ] && [ $((expiry_epoch + MLV_LAPSE_GRACE_S)) -le "$now_epoch" ]; then
        MERGE_LAPSED_ON_OPEN=$((MERGE_LAPSED_ON_OPEN + 1))
      fi
    else
      # No expiry: unattributed if the row clock is older than the floor.
      local clock_text clock_epoch
      clock_text="${updated_at:-$created_at}"
      clock_epoch="$(date -u -d "$clock_text" +%s 2>/dev/null || echo 0)"
      now_epoch="$(date -u +%s)"
      if [ "$clock_epoch" != "0" ] && [ $((now_epoch - clock_epoch)) -ge "$MLV_UNATTRIBUTED_FLOOR_S" ]; then
        MERGE_LAPSED_ON_OPEN=$((MERGE_LAPSED_ON_OPEN + 1))
      fi
    fi
  done <<<"$OUT"

  MERGE_STATUS="measured"
  return 0
}

# merge_liveness_note
# One single-line ASCII sentence naming live count with ids, ignored count with ids and their basis,
# the lapsed-on-open count, the lane vocabulary used, and both windows. Every deploy answer carries
# its own assumptions.
merge_liveness_note() {
  if [ "$MERGE_STATUS" != "measured" ]; then
    printf 'merge-liveness: NOT MEASURED (%s) - refusing to read a zero\n' "${MERGE_NOT_MEASURED_REASON:-unknown}"
    return 1
  fi
  local ignored_detail=""
  if [ "$MERGE_IGNORED" -gt 0 ]; then
    ignored_detail=" ignored=$MERGE_IGNORED [${MERGE_IGNORED_BASIS// /,}]"
  fi
  printf 'merge-liveness: live=%d [%s]%s lapsed-on-open=%d lanes=[%s] grace=%ds floor=%ds\n' \
    "$MERGE_LIVE" "${MERGE_LIVE_IDS:-none}" "$ignored_detail" \
    "$MERGE_LAPSED_ON_OPEN" "$MLV_TERMINAL_LANES" "$MLV_LAPSE_GRACE_S" "$MLV_UNATTRIBUTED_FLOOR_S"
  return 0
}
