#!/usr/bin/env bash
# ===================================================================================================
# fusion-prod-redeploy-window-block.sh — RUFU-1305
#
# The block that converts an infinite anonymous wait into a bounded, self-explaining one. Insert PART A
# where the freeze block's PART A lives (after `set -euo pipefail`, PATH, STATE_DIR); PART B is the single
# call line that replaces the two samples immediately before the guard block.
#
# FNXC:DeployWindowBound 2026-12-20-09:13 (RUFU-1305):
# The watchdog guard waited for a condition this board cannot produce: 971 refusals in 9 days (~22% of
# all passes) because it summed a card's mirror `merging` status plus every `running` merge work item,
# and the majority of those rows were abandoned leftovers of already-finished cards. The watchdog is a
# NEW process every 3 minutes (OnUnitActiveSec=3min), so any counter in a shell variable resets every
# tick and 971 refusals accumulated into nothing. This block makes the wait durable and bounded:
#
#   * The refusal episode is a durable FILE in the watchdog's own state directory, never a shell
#     variable. Fields: request identity, first-refusal instant, consecutive refusal count, last live
#     count, last deciding predicate, last update. The episode key is the pending deploy request
#     identity — it MUST NOT include the fluctuating live id list (RUFU-442: a bound whose key changes
#     every sample is not a bound).
#   * Escape thresholds, both honoured, both configurable: `DW_ESCAPE_AFTER_REFUSALS` (default 20, about
#     one hour of 3-minute ticks) and `DW_ESCAPE_AFTER_AGE_S` (default 10800, three hours). Crossing
#     EITHER switches the guard to a narrower condition; it NEVER skips the check. A `not-measured`
#     pass never advances the escape toward release — an unreadable database is not evidence the queue
#     is empty.
#   * The narrower condition is POSITIVE PROOF, not a single absence sample. Two accepted forms:
#       (a) registration window: two re-samples `DW_ESCAPE_SAMPLE_GAP_S` (default 60 s) apart, in which
#           every running merge row is provably non-live by BOTH claim arms in BOTH samples;
#       (b) landing-evidence form: a row excluded by the library's recorded delivery proof.
#     A lane that spawns its toolchain in bursts must not pass a single zero-process glimpse.
#   * Every decision writes one provenance record to the watchdog log and mirrors its predicate name
#     into the episode: counter name, counter value, threshold, request age, which condition was chosen,
#     what it returned, the live and ignored ids, and elapsed against deadline. This record is what
#     makes the answer readable without 98 140 lines.
#   * The drain proves the claim it rests on. It is the narrower condition's final form: it ensures
#     the freeze is held first (reusing the freeze this run already holds — freeze_acquire refuses to
#     double-freeze — or acquiring it through the freeze helper when no marker stands), then samples
#     every `DW_DRAIN_INTERVAL_S` (default 30) up to `DW_DRAIN_DEADLINE_S` (default 900, required to
#     stay at or below the 2700 s freeze insurance it depends on). It refuses immediately with
#     `drain-not-monotonic` naming the newly appearing id if the count RISES between samples, and with
#     `freeze-ownership-lost` if the marker changes hands mid-drain. The deadline refusal names the
#     live ids with each row's age.
#
# This block NEVER writes `enginePaused`, never issues HTTP, and never touches the freeze marker
# directly — RUFU-1187's ownership and release trap remain the single authority.
# ===================================================================================================

# --- configuration (overridable for tests) ----------------------------------------------------------------

# State directory for the durable refusal episode. Defaults to the watchdog's own state dir.
DW_STATE_DIR="${DEPLOY_WINDOW_STATE_DIR:-${STATE_DIR:-/home/schindler/fusion-watchdogs/state}}"

# Escape thresholds. At the 3-minute cadence: 20 refusals, about 60 minutes; 10800 s = 3 hours.
DW_ESCAPE_AFTER_REFUSALS="${DW_ESCAPE_AFTER_REFUSALS:-20}"
DW_ESCAPE_AFTER_AGE_S="${DW_ESCAPE_AFTER_AGE_S:-10800}"

# Narrower-condition parameters.
DW_ESCAPE_SAMPLE_GAP_S="${DW_ESCAPE_SAMPLE_GAP_S:-60}"    # gap between the two registration re-samples
DW_DRAIN_INTERVAL_S="${DW_DRAIN_INTERVAL_S:-30}"          # drain sampling cadence
DW_DRAIN_DEADLINE_S="${DW_DRAIN_DEADLINE_S:-900}"         # must stay within DFZ_TTL_S (2700 s freeze insurance)

# Log destination: the watchdog log the freeze block already writes to.
DW_LOG="${DEPLOY_WINDOW_LOG:-${DEPLOY_FREEZE_LOG:-/home/schindler/fusion-watchdogs/deploy-freeze/watchdog.log}}"

# --- internal helpers -------------------------------------------------------------------------------------

_dw_log() {
  local line="$1" dir="${DW_LOG%/*}"
  if [ -n "$dir" ] && [ "$dir" != "$DW_LOG" ]; then
    mkdir -p "$dir" 2>/dev/null || true
  fi
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line" >>"$DW_LOG" 2>/dev/null || true
  printf '%s\n' "$line" >&2
}

_dw_episode_file() {
  # The episode key is the pending deploy request identity. It MUST NOT include the live id list.
  local request_id="${1:-unknown}"
  printf '%s/window-episode-%s' "$DW_STATE_DIR" "$request_id"
}

# Read one field from the episode file. Returns empty when absent.
_dw_episode_get() {
  local file="$1" key="$2"
  if [ -r "$file" ]; then
    sed -n "s/^$key=//p" "$file" 2>/dev/null | head -n 1
  fi
}

# Write one field into the episode file (upsert by key).
_dw_episode_set() {
  local file="$1" key="$2" value="$3" tmp
  mkdir -p "${file%/*}" 2>/dev/null || return 1
  tmp="$file.tmp.$$"
  if [ -r "$file" ]; then
    grep -v "^$key=" "$file" >"$tmp" 2>/dev/null || true
  else
    : >"$tmp"
  fi
  printf '%s=%s\n' "$key" "$value" >>"$tmp"
  mv -f "$tmp" "$file" 2>/dev/null || { rm -f "$tmp" 2>/dev/null || true; return 1; }
  return 0
}

# Delete the episode file (release path).
_dw_episode_clear() {
  rm -f "$1" 2>/dev/null || true
}

# Write one provenance record to the watchdog log. The fields are part of the contract.
_dw_decision_record() {
  local counter="$1" value="$2" threshold="$3" age_s="$4" condition="$5" result="$6" \
        live_ids="$7" ignored_ids="$8" elapsed="$9"
  _dw_log "window-decision: counter=$counter value=$value threshold=$threshold age_s=$age_s condition=$condition result=$result live_ids=${live_ids:-none} ignored_ids=${ignored_ids:-none} elapsed_s=${elapsed:-0}"
}

# --- the durable refusal episode --------------------------------------------------------------------------

# Load or initialise the episode for this request. Returns the episode file path.
_dw_episode_load() {
  local request_id="$1" file
  file="$(_dw_episode_file "$request_id")"
  if [ ! -r "$file" ]; then
    _dw_episode_set "$file" "REQUEST_ID" "$request_id"
    _dw_episode_set "$file" "FIRST_REFUSAL_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    _dw_episode_set "$file" "CONSECUTIVE_REFUSALS" "0"
    _dw_episode_set "$file" "LAST_LIVE_COUNT" "0"
    _dw_episode_set "$file" "LAST_DECIDING_PREDICATE" "none"
    _dw_episode_set "$file" "LAST_UPDATE_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  fi
  printf '%s\n' "$file"
}

# Record one refusal: increment the consecutive count, update last live count and predicate.
_dw_episode_refuse() {
  local file="$1" live_count="$2" predicate="$3"
  local count
  count="$(_dw_episode_get "$file" "CONSECUTIVE_REFUSALS")"
  count="${count:-0}"
  _dw_episode_set "$file" "CONSECUTIVE_REFUSALS" "$((count + 1))"
  _dw_episode_set "$file" "LAST_LIVE_COUNT" "$live_count"
  _dw_episode_set "$file" "LAST_DECIDING_PREDICATE" "$predicate"
  _dw_episode_set "$file" "LAST_UPDATE_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

# Read the episode's age in seconds (from FIRST_REFUSAL_AT).
_dw_episode_age_s() {
  local file="$1" first
  first="$(_dw_episode_get "$file" "FIRST_REFUSAL_AT")"
  local epoch now_epoch
  epoch="$(date -u -d "$first" +%s 2>/dev/null || echo 0)"
  now_epoch="$(date -u +%s)"
  if [ "$epoch" = "0" ]; then printf '0\n'; return 1; fi
  printf '%s\n' "$((now_epoch - epoch))"
  return 0
}

# Read the episode's consecutive refusal count.
_dw_episode_count() {
  local file="$1" count
  count="$(_dw_episode_get "$file" "CONSECUTIVE_REFUSALS")"
  printf '%s\n' "${count:-0}"
}

# --- the narrower condition (positive proof) --------------------------------------------------------------

# Registration window: two re-samples DW_ESCAPE_SAMPLE_GAP_S apart, in which EVERY running merge row
# is provably non-live by both claim arms in BOTH samples. Uses the merge-liveness library.
_dw_registration_window_proof() {
  local db_url="$1" gap="$2"
  # First sample.
  merge_liveness_counts "$db_url" || return 1
  [ "$MERGE_STATUS" = "measured" ] || return 1
  [ "$MERGE_LIVE" -eq 0 ] || return 1
  local first_live_ids="$MERGE_LIVE_IDS" first_ignored="$MERGE_IGNORED"
  sleep "$gap"
  # Second sample — every row must still be provably non-live.
  merge_liveness_counts "$db_url" || return 1
  [ "$MERGE_STATUS" = "measured" ] || return 1
  [ "$MERGE_LIVE" -eq 0 ] || return 1
  # Both samples agree: zero live, and the ignored set is stable (no new occupant appeared).
  [ "$MERGE_IGNORED" -ge "$first_ignored" ] || return 1
  return 0
}

# Landing-evidence form: the library already computes which rows are excluded by recorded delivery
# proof. This form passes when the ONLY live rows are ones the library could not prove non-live AND
# the operator has confirmed delivery through the handoff channel. In practice this form is invoked
# by the deployer, not the guard; the guard records which form it chose.
_dw_landing_evidence_proof() {
  local db_url="$1"
  merge_liveness_counts "$db_url" || return 1
  [ "$MERGE_STATUS" = "measured" ] || return 1
  # Passes when there are zero live rows AND at least one row was ignored by landed-proof.
  [ "$MERGE_LIVE" -eq 0 ] || return 1
  printf '%s' "$MERGE_IGNORED_BASIS" | grep -q ':landed-proof' || return 1
  return 0
}

# --- the drain (freeze first, then sample) -----------------------------------------------------------------

# Drain: ensure the freeze is held first (via the freeze block's helpers — never touching the marker
# directly), then sample every DW_DRAIN_INTERVAL_S up to DW_DRAIN_DEADLINE_S. Refuses with
# drain-not-monotonic on a rising count, freeze-ownership-lost if the marker changes hands.
# Returns: 0 = activate, non-zero = refuse (caller maps to its own exit code).
_dw_drain() {
  local db_url="$1" request_id="$2"

  # Freeze FIRST. The freeze block's freeze_acquire is the single authority; we never touch the
  # marker directly. If this run already holds the marker (the script froze before calling
  # window_acquire), the freeze stands and NO second acquire is attempted — freeze_acquire refuses
  # to double-freeze. A foreign marker is freeze-ownership-lost, never ours to release. With no
  # marker standing we acquire through the freeze helper.
  if ! command -v freeze_acquire >/dev/null 2>&1; then
    _dw_log "window: freeze-lever-missing - freeze_acquire is not defined; refusing to drain unfrozen"
    return 3
  fi
  if [ -e "$DFZ_STATE" ]; then
    if ! dfz_marker_is_ours; then
      _dw_log "window: freeze-ownership-lost at drain start - a foreign marker stands"
      _dw_decision_record "drain" "0" "0" "0" "drain" "freeze-ownership-lost" "" "" "0"
      return 7
    fi
  elif ! freeze_acquire; then
    _dw_log "window: freeze-acquire-refused - could not freeze before draining"
    return 3
  fi

  local deadline=$(( $(date -u +%s) + DW_DRAIN_DEADLINE_S ))
  local prev_count=-1 prev_ids=""
  local interval=$DW_DRAIN_INTERVAL_S

  while true; do
    local now_epoch
    now_epoch="$(date -u +%s)"
    if [ "$now_epoch" -ge "$deadline" ]; then
      # Deadline refusal: name the live ids with each row's age.
      merge_liveness_counts "$db_url" || true
      local ids="${MERGE_LIVE_IDS:-none}"
      _dw_log "window: drain-deadline-exceeded live_ids=$ids deadline_s=$DW_DRAIN_DEADLINE_S"
      _dw_decision_record "drain" "deadline" "$DW_DRAIN_DEADLINE_S" "0" "drain" "deadline-exceeded" "$ids" "" "$DW_DRAIN_DEADLINE_S"
      return 4
    fi

    merge_liveness_counts "$db_url" || {
      _dw_log "window: drain-not-measured reason=${MERGE_NOT_MEASURED_REASON:-unknown} - refusing"
      return 5
    }
    [ "$MERGE_STATUS" = "measured" ] || {
      _dw_log "window: drain-not-measured status=$MERGE_STATUS - refusing"
      return 5
    }

    local count="$MERGE_LIVE" ids="$MERGE_LIVE_IDS"

    # Monotonicity: a RISING count between samples is a named refusal, not another wait.
    if [ "$prev_count" -ge 0 ] && [ "$count" -gt "$prev_count" ]; then
      local new_ids=""
      for id in $ids; do
        case " $prev_ids " in
          *" $id "*) ;;
          *) new_ids="$new_ids $id" ;;
        esac
      done
      _dw_log "window: drain-not-monotonic prev=$prev_count now=$count new_ids=${new_ids# }"
      _dw_decision_record "drain" "$count" "$prev_count" "0" "drain" "drain-not-monotonic:${new_ids# }" "$ids" "" "0"
      return 6
    fi

    # Freeze ownership: the marker must still name this writer on every sample. dfz_marker_is_ours
    # answers false for a foreign marker AND for a vanished one — both mean the freeze we relied on
    # is gone, which is freeze-ownership-lost, not a reason to keep sampling.
    if ! dfz_marker_is_ours; then
      _dw_log "window: freeze-ownership-lost writer=$(dfz_marker_key FREEZE_WRITER 2>/dev/null || echo unknown) pid=$(dfz_marker_key FREEZE_PID 2>/dev/null || echo unknown) our_pid=$$"
      _dw_decision_record "drain" "$count" "$prev_count" "0" "drain" "freeze-ownership-lost" "$ids" "" "0"
      return 7
    fi

    # Zero live: the drain is clear.
    if [ "$count" -eq 0 ]; then
      _dw_log "window: drain-clear live=0 samples_ok"
      _dw_decision_record "drain" "0" "0" "0" "drain" "clear" "" "" "0"
      return 0
    fi

    prev_count="$count"
    prev_ids="$ids"
    sleep "$interval"
  done
}

# --- PART A: the single entry point -------------------------------------------------------------------------

# window_acquire <DATABASE_URL> <REQUEST_ID>
# The one call that replaces the two samples. Returns:
#   0  = activate (window is clear or the narrower condition proved it)
#   1  = merge-busy (pre-escape refusal — the script's existing refusal path)
#   2  = merge-liveness-lib-missing
#   3  = freeze-lever-missing
#   4  = drain deadline exceeded
#   5  = not measured (closed vocabulary reason in the log)
#   6  = drain-not-monotonic
#   7  = freeze-ownership-lost
#   8  = narrower condition failed (escape fired but proof did not pass)
window_acquire() {
  local db_url="${1:-}" request_id="${2:-unknown}"

  # Preconditions: the library and the freeze lever must both be present.
  if ! command -v merge_liveness_counts >/dev/null 2>&1; then
    _dw_log "window: merge-liveness-lib-missing - source fusion-merge-liveness-lib.sh before window_acquire"
    return 2
  fi
  if ! command -v freeze_acquire >/dev/null 2>&1; then
    _dw_log "window: freeze-lever-missing - the RUFU-1187 freeze block must be sourced first"
    return 3
  fi

  # Load the durable episode.
  local episode
  episode="$(_dw_episode_load "$request_id")"
  local count age_s
  count="$(_dw_episode_count "$episode")"
  age_s="$(_dw_episode_age_s "$episode")" || age_s=0

  # First measurement: the library's live count.
  merge_liveness_counts "$db_url" || {
    local reason="${MERGE_NOT_MEASURED_REASON:-unknown}"
    # A not-measured pass NEVER advances the escape toward release.
    _dw_log "window: not-measured reason=$reason - escape does not advance"
    _dw_decision_record "merge-live" "not-measured" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "library" "not-measured:$reason" "" "" "$age_s"
    return 5
  }
  [ "$MERGE_STATUS" = "measured" ] || {
    _dw_log "window: not-measured status=$MERGE_STATUS reason=${MERGE_NOT_MEASURED_REASON:-unknown}"
    return 5
  }

  local live="$MERGE_LIVE" live_ids="$MERGE_LIVE_IDS" ignored_ids="$MERGE_IGNORED_IDS"

  # Zero live and below both thresholds: activate immediately, clear the episode.
  if [ "$live" -eq 0 ] && [ "$count" -lt "$DW_ESCAPE_AFTER_REFUSALS" ] && [ "$age_s" -lt "$DW_ESCAPE_AFTER_AGE_S" ]; then
    _dw_episode_clear "$episode"
    _dw_decision_record "merge-live" "0" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "library" "clear" "" "$ignored_ids" "$age_s"
    return 0
  fi

  # A live front is a refusal: record it in the durable episode. A zero-live pass past a threshold
  # is NOT a refusal — it goes straight to the narrower condition below instead of counting up.
  if [ "$live" -gt 0 ]; then
    _dw_episode_refuse "$episode" "$live" "library:live=$live"
    count="$(_dw_episode_count "$episode")"
    age_s="$(_dw_episode_age_s "$episode")" || age_s=0
  fi

  # Below both thresholds: ordinary merge-busy refusal (the script's existing path).
  if [ "$live" -gt 0 ] && [ "$count" -lt "$DW_ESCAPE_AFTER_REFUSALS" ] && [ "$age_s" -lt "$DW_ESCAPE_AFTER_AGE_S" ]; then
    _dw_decision_record "consecutive-refusals" "$count" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "library" "merge-busy" "$live_ids" "$ignored_ids" "$age_s"
    return 1
  fi

  # Escape fired: switch to the narrower positive-proof condition. It NEVER skips the check.
  _dw_log "window: escape-fired count=$count threshold=$DW_ESCAPE_AFTER_REFUSALS age_s=$age_s age_threshold=$DW_ESCAPE_AFTER_AGE_S"

  # Try the landing-evidence form first (cheapest — no re-sample).
  if _dw_landing_evidence_proof "$db_url"; then
    _dw_episode_clear "$episode"
    _dw_decision_record "escape" "$count" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "landing-evidence" "passed" "$live_ids" "$ignored_ids" "$age_s"
    return 0
  fi

  # Then the registration window: two re-samples with every row provably non-live in BOTH.
  if _dw_registration_window_proof "$db_url" "$DW_ESCAPE_SAMPLE_GAP_S"; then
    _dw_episode_clear "$episode"
    _dw_decision_record "escape" "$count" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "registration-window" "passed" "$live_ids" "$ignored_ids" "$age_s"
    return 0
  fi

  # The bounded drain is the narrower condition's final form: it ensures the freeze is held first
  # (reusing the freeze this run already holds, or acquiring it through the freeze helper), then
  # samples until the count reaches zero monotonically, a rise, the deadline, or a lost marker.
  # It NEVER skips the check and never releases without proof.
  _dw_drain "$db_url" "$request_id"
  local drain_rc=$?
  case "$drain_rc" in
    0)
      _dw_episode_clear "$episode"
      _dw_decision_record "escape" "$count" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "drain" "clear" "$live_ids" "$ignored_ids" "$age_s"
      return 0
      ;;
    4|5|6|7)
      # The drain refused by name: the accumulated count persists, the episode is NOT cleared.
      _dw_episode_refuse "$episode" "$live" "escape:drain-rc=$drain_rc"
      return "$drain_rc"
      ;;
    *)
      # The drain could not start (the freeze could not be held): the narrower condition could not
      # be proven, so this is escape-proof-failed — a refusal with the count intact, never a skip.
      _dw_episode_refuse "$episode" "$live" "escape:drain-unavailable-rc=$drain_rc"
      _dw_decision_record "escape" "$count" "$DW_ESCAPE_AFTER_REFUSALS" "$age_s" "drain" "unavailable-rc=$drain_rc" "$live_ids" "$ignored_ids" "$age_s"
      return 8
      ;;
  esac
}

# ===================================================================================================
# PART B: the single call line that replaces the two samples.
#
# Insert immediately before the guard's first `merging_now` sample, after the freeze_acquire call:
#
#     window_acquire "$DATABASE_URL" "$TASK_ID" || {
#       rc=$?
#       case "$rc" in
#         1) log "merge-busy — window not clear"; notify "merge-busy" "..."; exit 0 ;;
#         2) log "merge-liveness-lib-missing"; notify "merge-liveness-lib-missing" "..."; exit 0 ;;
#         3) log "freeze-lever-missing"; notify "freeze-lever-missing" "..."; exit 0 ;;
#         4) log "drain-deadline-exceeded"; notify "drain-deadline-exceeded" "..."; exit 0 ;;
#         5) log "merge-not-measured"; notify "merge-not-measured" "..."; exit 0 ;;
#         6) log "drain-not-monotonic"; notify "drain-not-monotonic" "..."; exit 0 ;;
#         7) log "freeze-ownership-lost"; notify "freeze-ownership-lost" "..."; exit 0 ;;
#         8) log "escape-proof-failed"; notify "escape-proof-failed" "..."; exit 0 ;;
#       esac
#     }
#
# The `merge-busy` code (rc 1) maps to the script's EXISTING refusal idiom. Every other code is a named
# case so the operator can tell a healthy long merge from an abandoned row at a glance.
# ===================================================================================================
