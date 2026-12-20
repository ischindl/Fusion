# shellcheck shell=bash
# ===================================================================================================
# deploy-handoff reply fields block — definitions + the one call line.
# Paste into every host writer that appends a `DEPLOYER -> CEO` record into the deploy channel:
#   /home/schindler/bin/fusion-prod-redeploy-on-landing.sh   (the redeploy wrapper)
#   /home/schindler/bin/fusion-deploy-debt-tick.sh           (the debt tick, its REQUEST/CLAIMED arm)
# Both writers keep composing their own record body; this block only returns the two field blocks that
# belong inside it. Every name here is DHR_ or dhr_-prefixed, so it cannot collide with the host
# script's own state, and it survives `set -euo pipefail` and `set -u`.
#
# FNXC:DeployHandoffReply 2026-11-29-15:38:
# docs/deploy-handoff.md declares that a reply without a `measured:` block is not a reply, and that a
# DEPLOY answer must carry a `freeze:` line with both boundaries ("bez neho nie je odpovedou ani
# DEPLOY"). Measured 2026-11-29 over the whole live channel with scripts/check-deploy-handoff-replies.mjs:
# 281 records, 68 answers, and ZERO of them carry a `freeze:` line or an `oproti procesu:` figure; the
# row that actually closed a deploy (D-0014K2) hid its numbers in `notes:` prose. The rules were true of
# no writer that ever ran. This block is the writer that makes them true.
#
# Requirements encoded here — each is a rule of docs/deploy-handoff.md or of AGENTS.md, not a preference:
# * Every figure is a field the checker can parse, or a NAMED absence. An unobservable boundary is
#   never fabricated and never left blank: a blank reads as a measurement that returned nothing, which
#   is how RUFU-372's honest-absence rule and the lane-legs invariant define a lie.
# * Freeze boundaries come from a source order, and `via=` records which source answered:
#     S1 this process's own instants (the RUFU-1187 freeze block holds them in DFZ_FREEZE_SINCE and
#        writes the marker) — the only source that survives the release, because every release path
#        deletes the marker (docs/deploy/fusion-prod-redeploy-freeze-block.sh:376).
#     S2 the freeze owner's watchdog evidence line ("freeze: written … | cleared … | trvanie …" from the
#        wrapper, "freeze-expiry: … cleared: …" from the tick) — where both boundaries live after a
#        release, exactly as the guide's "Kde obe hranice žijú po uvoľnení" paragraph says.
#     S3 the live marker, which proves only that a window is STILL OPEN and therefore yields
#        `cleared=NONE` plus an age, never a cleared instant.
#     S4 a named absence code, from the closed vocabulary the guide and the checker share.
# * Nothing here freezes or releases anything: it reads the marker and the logs. "CEO ani ina karta
#   freeze nepisu" stays true, and this block issues no settings write at all.
# * :4040 is read, never touched. The board probe reads the listener list and GETs /api/health; it never
#   binds, never probes for liveness by killing, and never restarts anything.
# * The append stays append-only and lock-guarded: the log and its `.lock` are the channel's own
#   contract, and the guide's rotation rule (past 400 lines) means the active file may be replaced
#   between reading and writing. So the record is located and replaced UNDER the lock, and the write is
#   a temp-file-plus-rename, never an in-place edit of a file a rotation can move.
# * A claim older than DHT_RECORD_TTL_S refuses instead of answering. The host timer fires every 3
#   minutes and an off-by-one would otherwise answer a five-day-old REQUEST and overwrite a verdict that
#   has already been reached.
# ===================================================================================================

# The channel. Absolute default so the block means the same thing from a systemd unit and from a task
# worktree, where `.fusion/deploy-handoff` does not exist at all.
DHT_CHANNEL="${DHT_HANDOFF_CHANNEL:-$HOME/git/Fusion/.fusion/deploy-handoff}"

# Where this block keeps the freeze instants IT observed, one file per record id, beside the channel's
# own per-record state. This is what makes source S1 possible at all: the marker is gone by reply time
# and the release trap runs after the record is composed, so the only process that ever holds both
# boundaries is the one that wrote them.
DHT_STATE_DIR="${DHT_HANDOFF_STATE_DIR:-$DHT_CHANNEL/record-state}"

# The main checkout the figures measure, and the built artifact inside it. Same override name as the
# RUFU-1187 freeze block uses for the same fact, so one export moves both sides.
DHT_MAIN_REPO="${DEPLOY_MAIN_REPO:-$HOME/git/Fusion}"
DHT_BIN_JS="${DHT_BIN_JS:-packages/cli/dist/bin.js}"

# The engine unit whose restart the build-vs-process comparison needs. `systemctl` answers even when
# fusion-engine.service is masked and a hand-rolled process is running — but only when the manager ASKED owns
# the unit. See DHT_SYSTEMCTL_SCOPE: asking the other manager is not a failed read, it is a read of nothing.
# A timestamp that cannot be parsed is refused as ABSENT rather than guessed.
DHT_ENGINE_UNIT="${DHT_ENGINE_UNIT:-fusion-engine.service}"

# FNXC:DeployHandoffReply 2026-12-01-13:06 (RUFU-1300):
# Which manager owns the unit. `systemctl show` with NO scope argument asks the SYSTEM manager, and for a unit
# the system manager does not know it answers rc=0 with `MainPID=0` and an EMPTY `ExecMainStartTimestamp=`.
# Measured 2026-12-01T13:06Z on this host, where fusion-engine.service is a USER unit:
#   systemctl show fusion-engine.service -p MainPID -p ExecMainStartTimestamp   -> MainPID=0, empty timestamp
#   systemctl --user show …                                                      -> MainPID=3055245, 13:15:15 CET
# So the scope is STATED here once, never guessed per call: `user` for a user unit (this host: the board, the
# engine and every watchdog here run as the user), `system` for a host that installs the unit system-wide.
# An unknown value refuses the figure with `ABSENT:scope-unknown:<value>` instead of falling back to a default,
# because the fallback would reproduce the bug this name exists to prevent.
DHT_SYSTEMCTL_SCOPE="${DHT_SYSTEMCTL_SCOPE:-user}"

# The port the board must hold, and the built artifact inside the main checkout. Read-only inputs: this
# block never binds the port, never probes it by killing anything, and never restarts a service.
DHT_BOARD_PORT="${DHT_BOARD_PORT:-4040}"
DHT_CURL_MAX_TIME="${DEPLOY_FREEZE_CURL_MAX_TIME:-10}"

# Whose freeze window this run may claim as its own boundary. The freeze owner stamps the marker with
# its own author name (`docs/deploy/fusion-prod-redeploy-freeze-block.sh` writes
# `FREEZE_WRITER=redeploy-on-landing`), and the debt tick's expiry arm writes its own. A marker authored
# by a different lane proves a window that exists but is not this answer's, so its instant is never
# copied here; the answer says `ABSENT:not-this-writer` instead of stealing a neighbour's boundary.
DHT_WRITER="${DEPLOY_FREEZE_WRITER:-redeploy-on-landing}"

# The freeze owner's state and evidence, shared by override name with the RUFU-1187 blocks. The tick's
# evidence line goes to stderr (and so to the journal) unless DFZ_FREEZE_TICK_LOG names a file, which is
# why the journal unit is an opt-in here rather than a guessed unit name: a wrong unit silently reports
# nothing, and silence is the failure this block exists to remove.
#
# DHT_FREEZE_EVIDENCE is a space-separated list of readable log files (no spaces in a path); the last
# matching line across all of them wins, narrowed to the line that names this record when it can.
DHT_FREEZE_STATE="${DEPLOY_FREEZE_STATE:-/home/schindler/fusion-watchdogs/deploy-freeze/state}"
DHT_FREEZE_EVIDENCE="${DHT_FREEZE_EVIDENCE:-/home/schindler/fusion-watchdogs/deploy-freeze/watchdog.log}"
DHT_FREEZE_JOURNAL_UNIT="${DHT_FREEZE_JOURNAL_UNIT:-}"

# Insurance bound, read under the SAME name the freeze owner writes it with.
DHT_FREEZE_TTL_S="${FREEZE_TTL_S:-2700}"

# How old a claim may be before this writer refuses to answer it, and how long it will wait for the
# channel lock before saying so instead of appending behind a concurrent writer.
DHT_RECORD_TTL_S="${DHT_RECORD_TTL_S:-86400}"
DHT_LOCK_WAIT_S="${DHT_LOCK_WAIT_S:-10}"
DHT_LOCK_STALE_S="${DHT_LOCK_STALE_S:-120}"

# --- the delivery predicate (RUFU-1306) ---------------------------------------------------------------
# FNXC:DeployHandoff 2026-12-20-13:06 (RUFU-1306): the D-0114 chain measured two defects in one record
# shape — D-0114M recorded a FABRICATED target (a 10-character display SHA padded to 12 hex characters
# that names no git object) and D-0114L recorded the LOOP it fed (the final recheck compared
# `prod HEAD == target` by string equality, which a moving trunk almost always answers NE, so one
# request produced 19 ledger records and ended NEEDS-OPERATOR while its content was deployed). The
# containment verdict below is therefore COMPUTED by the predicate leaf, sourced from its single home
# next to this block — a second copy of the rule is how D-0114 happened. The verdict rides INSIDE the
# existing `prod HEAD` figure: adding a seventh figure would re-epoch every historical answer for no
# operator gain, so the six-figure `measured:` contract stays byte-compatible.
DHR_PREDICATE_LEAF="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)/fusion-delivery-predicate.sh"
DHR_PREDICATE_READY=0
if [ -r "$DHR_PREDICATE_LEAF" ]; then
  # shellcheck disable=SC1090
  . "$DHR_PREDICATE_LEAF"
  DHR_PREDICATE_READY=1
fi

DHR_FREEZE_LINE=""
DHR_FREEZE_EVIDENCE_LINE=""
DHR_MEASURED_BLOCK=""
DHR_LOCK_HELD=0

# --- small helpers -------------------------------------------------------------------------------------

dhr_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Epoch seconds for an ISO instant, or empty. Every arithmetic in this block goes through it, so a value
# that cannot be read as a time can never produce a number that looks measured.
dhr_epoch() {
  local value="${1:-}"
  [ -n "$value" ] || return 0
  date -u -d "$value" +%s 2>/dev/null || true
}

dhr_digits() { printf '%s' "${1:-}" | tr -cd '0-9'; }

# An absence is written the way the checker's grammar names it: ABSENT:<code>.
dhr_absent() { printf 'ABSENT:%s' "${1:-read-failed}"; }

dhr_md_path() { printf '%s/%s' "$DHT_STATE_DIR" "$1"; }

# This block's own per-record state. Written at claim time and at release time by the caller, which is
# the only process that ever observed both boundaries.
dhr_md_key() {
  local key="$1" file="$2"
  [ -r "$file" ] || return 0
  sed -n "s/^$key=//p" "$file" 2>/dev/null | head -n 1
}

dhr_md_write() {
  local key="$1" value="$2" file="$3" tmp
  [ -n "$value" ] || return 0
  mkdir -p "$DHT_STATE_DIR" 2>/dev/null || return 0
  tmp="$file.tmp.$$"
  {
    [ -r "$file" ] && grep -v "^$key=" "$file" 2>/dev/null
    printf '%s=%s\n' "$key" "$value"
  } >"$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
  mv -f "$tmp" "$file" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 1; }
  return 0
}

# --- channel lock --------------------------------------------------------------------------------------

dhr_lock() {
  local deadline now age
  DHR_LOCK_HELD=0
  mkdir -p "$DHT_CHANNEL" 2>/dev/null || return 1
  deadline=$(( $(date +%s) + DHT_LOCK_WAIT_S ))
  while :; do
    if mkdir "$DHT_CHANNEL/.lock" 2>/dev/null; then
      DHR_LOCK_HELD=1
      return 0
    fi
    now="$(date +%s)"
    age=$(( now - $(stat -c %Y "$DHT_CHANNEL/.lock" 2>/dev/null || printf '%s' "$now") ))
    if [ "$age" -gt "$DHT_LOCK_STALE_S" ]; then
      rmdir "$DHT_CHANNEL/.lock" 2>/dev/null || true
      continue
    fi
    if [ "$now" -ge "$deadline" ]; then
      return 1
    fi
    sleep 0.2
  done
}

dhr_unlock() {
  if [ "$DHR_LOCK_HELD" = "1" ]; then
    rmdir "$DHT_CHANNEL/.lock" 2>/dev/null || true
  fi
  DHR_LOCK_HELD=0
  return 0
}

# --- record access -------------------------------------------------------------------------------------

# The active log plus the rotated archives: the rotation rule moves the oldest records out of the active
# file, so a record can leave the file it was claimed in while this writer is still working on it.
dhr_channel_files() {
  local f
  for f in "$DHT_CHANNEL"/HANDOFF*.md; do
    [ -r "$f" ] || continue
    printf '%s\n' "$f"
  done
}

dhr_record_body() {
  local record_id="$1" f
  for f in $(dhr_channel_files); do
    awk -v want="$record_id" '
      /^## / { inrec = ($0 ~ ("^## " want "([[:space:]]|$)")) }
      inrec { print }
    ' "$f" 2>/dev/null | head -n 200
  done
}

dhr_field_value() {
  local key="$1" body="$2"
  printf '%s\n' "$body" | sed -n "s/^[[:space:]]*-[[:space:]]*$key:[[:space:]]*//p" | head -n 1
}

# The instant that anchors the claim. The guide puts it in the REQUEST as `measured-at-claim`; the
# header instant is the fallback, and no-epoch is a NAMED refusal rather than an implicit "assume fresh".
dhr_claim_epoch() {
  local body="$1" stamp
  stamp="$(dhr_field_value 'measured-at-claim' "$body")"
  if [ -z "$stamp" ]; then
    stamp="$(printf '%s\n' "$body" | sed -n 's/^## [^ ]* - \([0-9TZ:-]*\) -.*/\1/p' | head -n 1)"
  fi
  dhr_epoch "$stamp"
}

# --- freeze boundaries: the source order ---------------------------------------------------------------

DHR_F_WRITTEN=""
DHR_F_CLEARED=""
DHR_F_DURATION=""
DHR_F_AGE=""
DHR_F_STALE="no"
DHR_F_VIA=""

# S1 — this process's own instants. Only legal when THIS run froze the window, which the RUFU-1187
# freeze block records in DFZ_FREEZE_SINCE and in this block's own per-record state.
dhr_freeze_from_self() {
  local record_id="$1" file written cleared via
  file="$(dhr_md_path "$record_id")"
  if [ ! -r "$file" ]; then
    DHR_F_NOTE_S1="S1=$file:record-state-missing"
    return 1
  fi
  written="$(dhr_md_key FREEZE_WRITTEN "$file")"
  if [ -z "$written" ]; then
    DHR_F_NOTE_S1="S1=$file:field-FREEZE_WRITTEN-missing"
    return 1
  fi
  DHR_F_NOTE_S1="S1=$file:answered"
  via="$(dhr_md_key FREEZE_VIA "$file")"
  DHR_F_WRITTEN="$written"
  DHR_F_VIA="${via:-enginePaused-settings}"
  cleared="$(dhr_md_key FREEZE_CLEARED "$file")"
  if [ -n "$cleared" ]; then
    DHR_F_CLEARED="$cleared"
    local we ce
    we="$(dhr_epoch "$written")"
    ce="$(dhr_epoch "$cleared")"
    if [ -n "$we" ] && [ -n "$ce" ] && [ "$ce" -ge "$we" ]; then
      DHR_F_DURATION=$(( ce - we ))
    else
      DHR_F_DURATION="-"
    fi
    DHR_F_AGE="-"
    return 0
  fi
  # Still open at composition time. The age is the number the insurance bound compares against, so it is
  # computed here rather than left for a reader to redo, and `stale` says which side of the bound it is.
  DHR_F_CLEARED="NONE"
  DHR_F_DURATION="-"
  local we now
  we="$(dhr_epoch "$written")"
  now="$(date +%s)"
  if [ -n "$we" ]; then
    DHR_F_AGE=$(( now - we ))
    dhr_stale "$DHR_F_AGE"
  else
    DHR_F_AGE="NA"
  fi
  return 0
}

dhr_stale() {
  local age="$1"
  if [ -n "$age" ] && [ "$age" != "-" ] && [ "$age" != "NA" ] && [ "$age" -gt "$DHT_FREEZE_TTL_S" ]; then
    DHR_F_STALE="yes"
  else
    DHR_F_STALE="no"
  fi
}

# S2 — the freeze owner's evidence line. This is the source that survives a release, and it is the only
# one that can put both boundaries on a record this process did not freeze itself.
dhr_freeze_from_owner() {
  local record_id="$1" for_target="$2" line="" src=""
  local f readable=""
  for f in $DHT_FREEZE_EVIDENCE; do
    [ -r "$f" ] || continue
    readable="$readable $f"
    local hit
    hit="$(grep -h -E '(^|[[:space:]])freeze(-expiry)?:' "$f" 2>/dev/null | tail -n 400)"
    [ -n "$hit" ] || continue
    local named=""
    if [ -n "$for_target" ]; then
      named="$(printf '%s\n' "$hit" | grep -F -- "$for_target" | tail -n 1)"
    fi
    line="${named:-$(printf '%s\n' "$hit" | tail -n 1)}"
    [ -n "$line" ] || continue
    src="$f"
    break
  done
  if [ -z "$line" ] && [ -n "$DHT_FREEZE_JOURNAL_UNIT" ] && command -v journalctl >/dev/null 2>&1; then
    line="$(journalctl --no-pager -q -u "$DHT_FREEZE_JOURNAL_UNIT" -n 400 2>/dev/null \
      | grep -h -E '(^|[[:space:]])freeze(-expiry)?:' \
      | while IFS= read -r candidate; do
          if [ -z "$for_target" ] || printf '%s' "$candidate" | grep -qF -- "$for_target"; then
            printf '%s\n' "$candidate"
          fi
        done | tail -n 1)"
    [ -n "$line" ] && src="journal:$DHT_FREEZE_JOURNAL_UNIT"
  fi
  if [ -z "$line" ]; then
    DHR_F_NOTE_S2="S2=${readable:-$DHT_FREEZE_EVIDENCE}:no-evidence-line${for_target:+ for=$for_target}"
    return 1
  fi

  local written cleared rest age_s
  # Wrapper shape: `freeze: written <ISO> | cleared <ISO|already-unfrozen|NONE - poistka ticku> |
  # trvanie <s> | cestou: <cesta> | for <for>`. The `for` key exists precisely so a reply can bind an
  # evidence line to the record it froze the window for (RUFU-1187 named RUFU-1204 as its reader).
  # The `for` key of the owner's line names the record the window was frozen for, and the wrapper line
  # and the tick's expiry line are distinguishable by their own shape.
  if printf '%s' "$line" | grep -q 'freeze: written '; then
    written="$(printf '%s' "$line" | sed -n 's/.*freeze: written \([^ |]*\).*/\1/p')"
    cleared="$(printf '%s' "$line" | sed -n 's/.*| cleared \([^|]*\) |.*/\1/p' | sed 's/[[:space:]]*$//')"
    age_s="$(printf '%s' "$line" | sed -n 's/.*| trvanie \([^ |]*\).*/\1/p')"
    DHR_F_VIA="enginePaused-settings"
  # Tick shape: `freeze-expiry: expired freeze (age <s> s, bound <s>, written <ISO>, for <for>) ->
  # <outcome>, cleared: <ISO|NONE - poistka ticku>`.
  elif printf '%s' "$line" | grep -q 'freeze-expiry:'; then
    written="$(printf '%s' "$line" | sed -n 's/.*written \([^,)]*\).*/\1/p')"
    cleared="$(printf '%s' "$line" | sed -n 's/.*cleared: //p' | sed 's/[[:space:]]*$//')"
    age_s="$(printf '%s' "$line" | sed -n 's/.*age \([0-9]*\) s.*/\1/p')"
    DHR_F_VIA="expiry-tick"
  else
    return 1
  fi

  [ -n "$written" ] || return 1
  DHR_F_WRITTEN="$written"
  case "$cleared" in
    "")
      return 1
      ;;
    NONE*)
      DHR_F_CLEARED="NONE"
      DHR_F_DURATION="-"
      DHR_F_AGE="${age_s:-NA}"
      [ "$DHR_F_AGE" = "-" ] && DHR_F_AGE="NA"
      dhr_stale "$DHR_F_AGE"
      ;;
    *)
      DHR_F_CLEARED="$cleared"
      local we ce
      we="$(dhr_epoch "$written")"
      ce="$(dhr_epoch "$cleared")"
      if [ -n "$we" ] && [ -n "$ce" ] && [ "$ce" -ge "$we" ]; then
        DHR_F_DURATION=$(( ce - we ))
      else
        DHR_F_DURATION="${age_s:--}"
        [ -n "$DHR_F_DURATION" ] || DHR_F_DURATION="-"
      fi
      DHR_F_AGE="-"
      DHR_F_STALE="no"
      ;;
  esac
  [ -n "$src" ] && DHR_F_VIA_SRC="$src"
  DHR_F_NOTE_S2="S2=$src:answered"
  return 0
}

# S3 — the live marker. It can only ever say "a window is open right now", and only when it names this
# writer. It never yields a cleared instant, because the marker records no release: the release path is
# what deletes it.
dhr_freeze_from_marker() {
  if [ ! -r "$DHT_FREEZE_STATE" ]; then
    DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:unreadable-or-missing"
    return 1
  fi
  local since writer for_val
  since="$(sed -n 's/^FREEZE_SINCE=//p' "$DHT_FREEZE_STATE" 2>/dev/null | head -n 1)"
  if [ -z "$since" ]; then
    DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:field-FREEZE_SINCE-missing"
    return 1
  fi
  writer="$(sed -n 's/^FREEZE_WRITER=//p' "$DHT_FREEZE_STATE" 2>/dev/null | head -n 1)"
  case "$writer" in
    "$DHT_WRITER")
      ;;
    "")
      # A marker that names no author at all cannot be credited to this run either; the code below
      # still says which shape refused, and the note keeps the raw value out of the record.
      DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:field-FREEZE_WRITER-missing"
      DHR_F_ABSENCE_OVERRIDE="not-this-writer"
      return 1
      ;;
    *)
      # A marker this run did not author proves a window somebody else owns. Its instant is not this
      # answer's boundary, and copying it would credit this deploy with a freeze it did not make. The
      # code says so directly: the file is present and readable, so `marker-missing` would be a lie.
      DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:foreign-writer=$writer"
      DHR_F_ABSENCE_OVERRIDE="not-this-writer"
      return 1
      ;;
  esac
  for_val="$(sed -n 's/^FREEZE_FOR=//p' "$DHT_FREEZE_STATE" 2>/dev/null | head -n 1)"
  if [ -n "$for_val" ] && [ "$for_val" != "$DHR_COMPOSE_TARGET" ]; then
    # The marker was raised for a different request, so its instant belongs to that answer's window.
    DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:foreign-target"
    DHR_F_ABSENCE_OVERRIDE="not-this-writer"
    return 1
  fi
  DHR_F_NOTE_S3="S3=$DHT_FREEZE_STATE:answered"
  DHR_F_WRITTEN="$since"
  DHR_F_CLEARED="NONE"
  DHR_F_DURATION="-"
  local we now
  we="$(dhr_epoch "$since")"
  now="$(date +%s)"
  if [ -n "$we" ]; then
    DHR_F_AGE=$(( now - we ))
    dhr_stale "$DHR_F_AGE"
  else
    DHR_F_AGE="NA"
  fi
  DHR_F_VIA="enginePaused-settings"
  return 0
}

# S4 — the named absence. Which code applies is read from the marker's own state, never asserted.
dhr_marker_absence_code() {
  if [ -n "$DHR_F_ABSENCE_OVERRIDE" ]; then
    printf '%s' "$DHR_F_ABSENCE_OVERRIDE"
  elif [ ! -e "$DHT_FREEZE_STATE" ]; then
    printf 'marker-missing'
  elif [ ! -r "$DHT_FREEZE_STATE" ]; then
    printf 'marker-unreadable'
  else
    printf 'marker-field-missing'
  fi
}

# FNXC:DeployHandoffReply 2026-11-29-16:12:
# `via` names the mechanism the boundaries were produced BY, from the documented closed set, and it is
# derived from the source that answered rather than asserted: this run's own settings write or a live
# marker says `enginePaused-settings`, the tick's insurance line says `expiry-tick`. No key outside the
# documented six is ever written here — the repo checker rejects an undeclared `via-src` key on the
# first harness run, and the guide, not the writer, owns the vocabulary.

dhr_compose_freeze() {
  local record_id="$1" for_target="${2:-}"
  DHR_F_WRITTEN=""; DHR_F_CLEARED=""; DHR_F_DURATION=""; DHR_F_AGE=""; DHR_F_STALE="no"; DHR_F_VIA=""
  DHR_F_VIA_SRC=""; DHR_F_NOTE_S1=""; DHR_F_NOTE_S2=""; DHR_F_NOTE_S3=""; DHR_F_ABSENCE_OVERRIDE=""
  # The request this answer speaks for. The marker names a request, so the comparison needs the same
  # identity: a bare id and its `R` answer id name one target.
  DHR_COMPOSE_TARGET="${for_target:-$record_id}"
  case "$DHR_COMPOSE_TARGET" in *R) DHR_COMPOSE_TARGET="${DHR_COMPOSE_TARGET%R}" ;; esac

  if ! dhr_freeze_from_self "$record_id"; then
    if ! dhr_freeze_from_owner "$record_id" "$for_target"; then
      if ! dhr_freeze_from_marker; then
        local code
        code="$(dhr_marker_absence_code)"
        # The companion line is what makes an absence auditable: it names every source that was tried
        # and what each one refused with, so "the writer did not look" is distinguishable from "there
        # was nothing to read" without rerunning anything.
        DHR_FREEZE_LINE="- freeze: written=$(dhr_absent "$code") cleared=$(dhr_absent "$code") duration=- age=- stale=no via=enginePaused-settings"
        DHR_FREEZE_EVIDENCE_LINE="- freeze-absence-evidence: ${DHR_F_NOTE_S1:-S1=not-attempted} ${DHR_F_NOTE_S2:-S2=not-attempted} ${DHR_F_NOTE_S3:-S3=not-attempted}"
        return 0
      fi
    fi
  fi

  # S1 answered and this run froze the window, yet the marker is gone and no evidence line named this
  # record: the window did end before this reply, and nobody in this process saw how. That is
  # `cleared-before-reply`, which is the honest reading and not a failure to look.
  if [ "$DHR_F_CLEARED" = "NONE" ] && [ ! -e "$DHT_FREEZE_STATE" ] && [ -z "$DHR_F_VIA_SRC" ]; then
    DHR_F_CLEARED="$(dhr_absent 'cleared-before-reply')"
    DHR_F_DURATION="-"
  fi

  DHR_FREEZE_LINE="- freeze: written=${DHR_F_WRITTEN} cleared=${DHR_F_CLEARED} duration=${DHR_F_DURATION:-"-"} age=${DHR_F_AGE:-"-"} stale=${DHR_F_STALE} via=${DHR_F_VIA:-enginePaused-settings}"
  DHR_FREEZE_EVIDENCE_LINE=""
  case "$DHR_FREEZE_LINE" in
    *ABSENT:*)
      DHR_FREEZE_EVIDENCE_LINE="- freeze-absence-evidence: ${DHR_F_NOTE_S1:-S1=not-attempted} ${DHR_F_NOTE_S2:-S2=not-attempted} ${DHR_F_NOTE_S3:-S3=not-attempted}"
      ;;
  esac
  return 0
}

# --- measurement figures -------------------------------------------------------------------------------

# Each figure function writes its line into DHR_FIG instead of printing it, because the composition needs
# to run in THIS shell: `DHR_MEASURED_BLOCK="$(dhr_figure_build)"` would put every figure in a subshell,
# and M5's two inputs — the artifact mtime and the process start — are exactly the values one figure
# measures and the next one compares. A composition that silently lost them would report
# `ABSENT:comparison-impossible` on every host, which is the same blindness the card is fixing.
DHR_FIG=""

# FNXC:DeployHandoff 2026-12-20-13:06 (RUFU-1306): this figure used to echo the caller's target next to
# a string-equality label (`zhoda s targetom: $target`, plus its `neuvedeny` variant). D-0114L measured
# what that label did on a moving trunk: `prod HEAD po == target` is almost always NE, so the request
# looped through 19 ledger records while its content was deployed from the second attempt onward. The
# verdict is now COMPUTED at measurement time by the predicate leaf — never a caller-supplied word:
#   CONTAINS  -> (obsahuje target: <sha40> ANO, lag N)  the deployment carries the target
#   LAG       -> (obsahuje target: <sha40> NE, lag N)   the deployment lacks N commits
#   UNRESOLVABLE / GIT-UNAVAILABLE -> (obsahuje target: ABSENT:<code>)
# A commit is its own ancestor, so target == prod HEAD reports ANO with lag 0 — the existing harness
# fixture depends on exactly that. The equality label is deleted from the producer; it survives only in
# the checker's rejection vocabulary and in pre-epoch fixtures.
dhr_figure_head() {
  local sha target resolved verdict lag
  if [ ! -d "$DHT_MAIN_REPO" ]; then
    DHR_FIG="  - prod HEAD: $(dhr_absent prod-repo-missing)"
    return 0
  fi
  sha="$(git -C "$DHT_MAIN_REPO" rev-parse HEAD 2>/dev/null || true)"
  if [ -z "$sha" ]; then
    DHR_FIG="  - prod HEAD: $(dhr_absent git-unavailable)"
    return 0
  fi
  if [ "$DHR_PREDICATE_READY" != "1" ]; then
    DHR_FIG="  - prod HEAD: $sha (obsahuje target: $(dhr_absent predicate-unavailable))"
    return 0
  fi
  target="${1:-}"
  if ! resolved="$(fdp_target_sha "$target" 2>/dev/null)"; then
    # The record's own target is not exactly 40 lowercase hex: the figure names the absence instead
    # of echoing a SHA nobody can re-measure (D-0114M's padded 12-hex fiction).
    DHR_FIG="  - prod HEAD: $sha (obsahuje target: $(dhr_absent target-unresolvable))"
    return 0
  fi
  verdict="$(fdp_contains "$DHT_MAIN_REPO" "$resolved")"
  case "$verdict" in
    CONTAINS\ *)
      lag="${verdict#CONTAINS }"
      DHR_FIG="  - prod HEAD: $sha (obsahuje target: $resolved ANO, lag $lag)"
      ;;
    LAG\ *)
      lag="${verdict#LAG }"
      DHR_FIG="  - prod HEAD: $sha (obsahuje target: $resolved NE, lag $lag)"
      ;;
    UNRESOLVABLE)
      DHR_FIG="  - prod HEAD: $sha (obsahuje target: $(dhr_absent target-unresolvable))"
      ;;
    GIT-UNAVAILABLE)
      DHR_FIG="  - prod HEAD: $sha (obsahuje target: $(dhr_absent git-unavailable))"
      ;;
    *)
      DHR_FIG="  - prod HEAD: $sha (obsahuje target: $(dhr_absent predicate-unavailable))"
      ;;
  esac
  return 0
}

dhr_figure_build() {
  local bin="$DHT_MAIN_REPO/$DHT_BIN_JS" stat_line bytes epoch_iso mtime
  DHR_BUILD_MTIME_EPOCH=""
  if ! stat_line="$(stat -c '%s %Y' "$bin" 2>/dev/null)"; then
    DHR_FIG="  - build: $(dhr_absent artifact-unreadable)"
    return 0
  fi
  bytes="${stat_line%% *}"
  epoch_iso="${stat_line##* }"
  mtime="$(date -u -d "@$epoch_iso" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  if [ -z "$mtime" ]; then
    DHR_FIG="  - build: $(dhr_absent mtime-unreadable)"
    return 0
  fi
  DHR_BUILD_MTIME_EPOCH="$epoch_iso"
  DHR_FIG="  - build: $DHT_BIN_JS $bytes bajtov, mtime $mtime"
}

# FNXC:DeployHandoffReply 2026-12-01-13:06 (RUFU-1300):
# This figure produced `engine: ABSENT:engine-pid-unreadable`, and downstream
# `oproti procesu: ABSENT:comparison-impossible`, ON A HOST WHERE BOTH ARE MEASURABLE — measured
# 2026-12-01T12:57Z while `systemctl --user show` answered MainPID=3055245 and
# ExecMainStartTimestamp=Tue 2026-12-01 13:15:15 CET. The purpose of the field is to say whether the RUNNING
# PROCESS contains the DEPLOYED BUILD; shipping an absence for a value the writer could have read is the
# failure this rewrite removes. Three requirements, each learned from a measured behaviour of the old body:
# * ASK THE MANAGER THAT OWNS THE UNIT (DHT_SYSTEMCTL_SCOPE). The old call had no scope, so it asked the system
#   manager, which returned MainPID=0 and an empty timestamp — an empty answer is "wrong manager", never "gone".
# * READ PROPERTIES BY NAME, NEVER BY LINE POSITION. The old body took `head -n 1` as the pid and `tail -n 1`
#   as the timestamp of a two-property query, but systemd 262 answers
#   `-p MainPID,ActiveEnterTimestamp --value` with the TIMESTAMP FIRST:
#       Tue 2026-12-01 13:15:15 CET   <- read as the pid, and `tr -cd '0-9'` made it the non-zero 2026120131515
#       3055245                       <- read as the start instant
#   so the absence guard could not fire and a swapped record would have passed the checker (M3 accepts any
#   digit). Same class as `rev-parse HEAD` at an unmaterialised lane leg: the read succeeds and describes the
#   wrong thing. `-p MainPID -p ExecMainStartTimestamp` without `--value` prints `Key=Value`, parsed by sed.
# * AN EMPTY TIMESTAMP IS NOT A PARSE FAILURE, IT IS A MISSING VALUE, AND GNU `date` DOES NOT REFUSE IT:
#   `date -u -d "" +%s` answers 1796083200, which formats as 2026-12-01T00:00:00Z — a plausible instant that
#   silently flips the freshness verdict on any host whose engine did not start at midnight. Empty, `n/a` and
#   whitespace-only are therefore refused BEFORE the parse. The property is ExecMainStartTimestamp, the
#   process start the guide's post-deploy checklist asks for; ActiveEnterTimestamp would credit a restart to a
#   unit that re-activated without re-execing its main process.
dhr_figure_engine() {
  local fields pid started epoch_iso scope_args
  DHR_ENGINE_START_EPOCH=""
  if ! command -v systemctl >/dev/null 2>&1; then
    DHR_FIG="  - engine: $(dhr_absent systemctl-unavailable)"
    return 0
  fi
  case "$DHT_SYSTEMCTL_SCOPE" in
    user) scope_args="--user" ;;
    system) scope_args="" ;;
    *)
      DHR_FIG="  - engine: $(dhr_absent "scope-unknown:$DHT_SYSTEMCTL_SCOPE")"
      return 0
      ;;
  esac
  fields="$(systemctl $scope_args show "$DHT_ENGINE_UNIT" -p MainPID -p ExecMainStartTimestamp 2>/dev/null || true)"
  pid="$(printf '%s\n' "$fields" | sed -n 's/^MainPID=//p' | head -n 1)"
  started="$(printf '%s\n' "$fields" | sed -n 's/^ExecMainStartTimestamp=//p' | head -n 1)"
  started="${started#"${started%%[![:space:]]*}"}"   # strip leading whitespace only; an empty value stays empty
  if [ -z "$pid" ] || [ "$pid" = "0" ]; then
    DHR_FIG="  - engine: $(dhr_absent engine-pid-unreadable) (scope=${DHT_SYSTEMCTL_SCOPE} hodnota=${pid:-prazdna})"
    return 0
  fi
  # Refuse an absent value BEFORE handing it to `date`, which invents an instant for the empty string.
  if [ -z "$started" ] || [ "$started" = "n/a" ]; then
    DHR_FIG="  - engine: MainPID $pid start $(dhr_absent timestamp-unparseable) (hodnota: ${started:-prazdna})"
    return 0
  fi
  DHR_ENGINE_START_EPOCH="$(date -u -d "$started" +%s 2>/dev/null || true)"
  epoch_iso="$(date -u -d "$started" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || true)"
  if [ -n "$epoch_iso" ] && [ -n "$DHR_ENGINE_START_EPOCH" ]; then
    DHR_FIG="  - engine: MainPID $pid start $epoch_iso"
  else
    # The timestamp exists but this host will not parse it. Say which value refused and keep the pid
    # that IS known, rather than dropping the whole figure or inventing an instant.
    DHR_FIG="  - engine: MainPID $pid start $(dhr_absent timestamp-unparseable) (hodnota: ${started:-empty})"
  fi
}

dhr_board_pid() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | grep -F ":$DHT_BOARD_PORT " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1
    return 0
  fi
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$DHT_BOARD_PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $2}' | head -n 1
    return 0
  fi
  return 1
}

dhr_http_health() {
  local url="http://127.0.0.1:$DHT_BOARD_PORT/api/health"
  if command -v curl >/dev/null 2>&1; then
    curl -s --max-time "$DHT_CURL_MAX_TIME" "$url" 2>/dev/null
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    wget -q -T "$DHT_CURL_MAX_TIME" -O - "$url" 2>/dev/null
    return 0
  fi
  return 1
}

dhr_figure_board() {
  local pid etime body status available
  pid="$(dhr_board_pid || true)"
  if [ -z "$pid" ]; then
    DHR_FIG="  - board: $(dhr_absent listener-unreadable)"
    return 0
  fi
  etime="$(ps -o etime= -p "$pid" 2>/dev/null | tr -d ' ')"
  body="$(dhr_http_health || true)"
  if [ -z "$body" ]; then
    DHR_FIG="  - board: :$DHT_BOARD_PORT pid $pid, /api/health $(dhr_absent health-unreadable)"
    return 0
  fi
  status="$(printf '%s' "$body" | sed -n 's/.*"status"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  available="$(printf '%s' "$body" | sed -n 's/.*"available"[[:space:]]*:[[:space:]]*\([a-z]*\).*/\1/p' | head -n 1)"
  DHR_FIG="  - board: :$DHT_BOARD_PORT pid $pid"
  [ -n "$etime" ] && DHR_FIG="$DHR_FIG, etime $etime"
  DHR_FIG="$DHR_FIG, /api/health status ${status:-neznam}"
  [ -n "$available" ] && DHR_FIG="$DHR_FIG, engine available $available"
  return 0
}

# M5 — the one figure that has never existed in this channel, and the one that catches the redeploy that
# built nothing: a build artifact NEWER than the running process means the daemon never picked it up.
dhr_figure_against_process() {
  local build="${DHR_BUILD_MTIME_EPOCH:-}" start="${DHR_ENGINE_START_EPOCH:-}"
  local build_iso start_iso
  if [ -z "$build" ] || [ -z "$start" ]; then
    DHR_FIG="  - oproti procesu: $(dhr_absent comparison-impossible)"
    return 0
  fi
  build_iso="$(date -u -d "@$build" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown')"
  start_iso="$(date -u -d "@$start" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || printf 'unknown')"
  if [ "$build" -le "$start" ]; then
    DHR_FIG="  - oproti procesu: čerstvý (build mtima $build_iso <= start procesu $start_iso)"
  else
    # The running process started BEFORE the artifact on disk was written: the deploy built something
    # the daemon never loaded. The number is how much newer the artifact is, which is the delay a
    # restart has to close.
    DHR_FIG="  - oproti procesu: STALE o $(( build - start )) s (build mtima $build_iso je novsi ako start procesu $start_iso)"
  fi
  return 0
}

dhr_compose_measured() {
  local target="${1:-}" resolved
  # FNXC:DeployHandoff 2026-12-20-13:06 (RUFU-1306): an answer whose target is not exactly 40 lowercase
  # hex is REFUSED, not composed — the figure would describe a SHA nobody can re-measure (D-0114M's
  # padded 12-hex fiction, and a retry cannot repair an identifier that does not exist). The refusal
  # travels as dhr_refuse="target-unresolvable", the same named code the containment absence uses for a
  # vanished object; a missing predicate leaf refuses as predicate-unavailable instead of guessing.
  if [ "$DHR_PREDICATE_READY" != "1" ]; then
    dhr_refuse="predicate-unavailable"
    return 1
  fi
  if ! resolved="$(fdp_target_sha "$target" 2>/dev/null)"; then
    dhr_refuse="target-unresolvable"
    return 1
  fi
  DHR_MEASURED_BLOCK="- measured:"
  dhr_figure_head "$resolved";     DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
$DHR_FIG"
  dhr_figure_build;               DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
$DHR_FIG"
  dhr_figure_engine;              DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
$DHR_FIG"
  dhr_figure_board;               DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
$DHR_FIG"
  dhr_figure_against_process;     DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
$DHR_FIG"
  DHR_MEASURED_BLOCK="$DHR_MEASURED_BLOCK
  - cas merania: $(dhr_utc)"
  return 0
}

# --- the public call lines -----------------------------------------------------------------------------

# dhr_compose_reply_fields <record-id> [for-target]
#   Composes both field blocks and echoes them on stdout, quoted for `eval`. It never touches the
#   channel: a writer that composes its record body itself can take these strings and append once.
#   Returns 1 when the claim is too old to answer, having echoed nothing.
dhr_compose_reply_fields() {
  local record_id="${1:-}" for_target="${2:-$1}" body claim now
  [ -n "$record_id" ] || return 1
  body="$(dhr_record_body "$record_id")"
  if [ -z "$body" ]; then
    printf 'dhr_refuse="record-not-found"\n'
    return 1
  fi
  claim="$(dhr_claim_epoch "$body")"
  if [ -z "$claim" ]; then
    printf 'dhr_refuse="claim-epoch-missing"\n'
    return 1
  fi
  now="$(date +%s)"
  if [ $(( now - claim )) -gt "$DHT_RECORD_TTL_S" ]; then
    printf 'dhr_refuse="claim-expired"\n'
    return 1
  fi
  dhr_compose_freeze "$record_id" "$for_target"
  if ! dhr_compose_measured "$(dhr_field_value 'target' "$body")"; then
    printf 'dhr_refuse="%s"\n' "${dhr_refuse:-target-unresolvable}"
    return 1
  fi
  printf 'DHR_FREEZE_LINE=%q\n' "$DHR_FREEZE_LINE"
  printf 'DHR_FREEZE_EVIDENCE_LINE=%q\n' "$DHR_FREEZE_EVIDENCE_LINE"
  printf 'DHR_MEASURED_BLOCK=%q\n' "$DHR_MEASURED_BLOCK"
  return 0
}

# dhr_record_freeze_instant <record-id> <written|cleared> [via]
#   Records the instant THIS process observed, so a reply composed later in the same run can reach it.
#   This is what makes source S1 exist: the release trap deletes the marker and runs AFTER the record is
#   composed, so nothing else in the system ever holds both boundaries of a window this run opened.
dhr_record_freeze_instant() {
  local record_id="${1:-}" which="${2:-}" instant="${3:-}" via="${4:-enginePaused-settings}"
  [ -n "$record_id" ] || return 1
  case "$which" in
    written|cleared) ;;
    *) return 1 ;;
  esac
  [ -n "$instant" ] || instant="$(dhr_utc)"
  dhr_md_write "FREEZE_${which^^}" "$instant" "$(dhr_md_path "$record_id")" || return 1
  dhr_md_write "FREEZE_VIA" "$via" "$(dhr_md_path "$record_id")" || return 1
  return 0
}

# dhr_record_state <record-id> <record-body>
#   Locates the record under the channel lock and replaces its body with the caller-supplied one,
#   temp-file-plus-rename, preserving the rest of the file byte-for-byte. A rotation between read and
#   write moves the active file, which is why the record is located INSIDE the lock and not before it.
dhr_record_state() {
  local record_id="${1:-}" body="$2" target="" f found=0
  [ -n "$record_id" ] || return 1
  if ! dhr_lock; then
    printf 'dhr-locked: %s\n' "$DHT_CHANNEL/.lock" >&2
    return 1
  fi
  for f in $(dhr_channel_files); do
    if grep -qE "^## $record_id([[:space:]]|$)" "$f" 2>/dev/null; then
      target="$f"
      found=1
      break
    fi
  done
  if [ "$found" != "1" ]; then
    dhr_unlock
    printf 'dhr-record-missing: %s\n' "$record_id" >&2
    return 1
  fi
  local out="$target.tmp.$$"
  # The caller-supplied body REPLACES the record including its `## ` header. Nothing is appended when the
  # record is not in the file: a body written for a record this pass cannot see would be a fabricated
  # answer, which is the class of lie this card exists to remove.
  awk -v want="$record_id" -v body="$body" '
    /^## / { inrec = ($0 ~ ("^## " want "([[:space:]]|$)")) }
    inrec { if (!done) { printf "%s\n", body; done = 1 } ; next }
          { print }
  ' "$target" >"$out" 2>/dev/null || { rm -f "$out" 2>/dev/null; dhr_unlock; return 1; }
  if ! grep -qE "^## $record_id([[:space:]]|$)" "$out" 2>/dev/null; then
    rm -f "$out" 2>/dev/null
    dhr_unlock
    printf 'dhr-record-vanished: %s\n' "$record_id" >&2
    return 1
  fi
  if ! mv -f "$out" "$target" 2>/dev/null; then
    rm -f "$out" 2>/dev/null
    dhr_unlock
    printf 'dhr-atomic-write-failed: %s\n' "$target" >&2
    return 1
  fi
  dhr_unlock
  return 0
}

# ===================================================================================================
# The two call lines a host writer pastes, and what each guarantees.
#
# At CLAIM time, immediately after the freeze has been acquired (RUFU-1187's PART B line), where the
# window's opening instant is still this process's own knowledge:
#
#     dhr_record_freeze_instant "$RECORD_ID" written
#
# When composing the answer, before appending it:
#
#     eval "$(dhr_compose_reply_fields "$RECORD_ID" "${FREEZE_FOR:-main@tip}")" || {
#       # A refusal is a NAMED absence in EVERY slot, never a silent skip of the two field blocks: the
#       # checker requires all six figures to be present, and an absent figure is a stated figure.
#       dhr_code="${dhr_refuse:?dhr_compose_reply_fields returned without dhr_refuse}"
#       DHR_FREEZE_LINE="- freeze: written=$(dhr_absent "$dhr_code") cleared=$(dhr_absent "$dhr_code") duration=- age=- stale=no via=enginePaused-settings"
#       DHR_FREEZE_EVIDENCE_LINE="- freeze-absence-evidence: $(dhr_utc) writer=$DHT_WRITER S1=refused:$dhr_code S2=refused:$dhr_code S3=refused:$dhr_code"
#       DHR_MEASURED_BLOCK="- measured:
#   - prod HEAD: $(dhr_absent "$dhr_code")
#   - build: $(dhr_absent "$dhr_code")
#   - engine: $(dhr_absent "$dhr_code")
#   - board: $(dhr_absent "$dhr_code")
#   - oproti procesu: $(dhr_absent "$dhr_code")
#   - cas merania: $(dhr_utc)"
#     }
#     body="$body
#     $DHR_FREEZE_LINE
#     $DHR_FREEZE_EVIDENCE_LINE
#     $DHR_MEASURED_BLOCK"
#
#   The three refusal codes (record-not-found, claim-epoch-missing, claim-expired) are declared in
#   FREEZE_ABSENCE_CODES precisely so that a writer-refused answer stays checker-valid; inventing a
#   value here (`not-measured` was the first draft) makes the record a violation instead of a refusal.
#
# and at release time, so the closing boundary is recorded while it is still observable:
#
#     dhr_record_freeze_instant "$RECORD_ID" cleared
#
# Two conditions the person pasting this must check against the real scripts, whose anchors were read
# off the live host 2026-11-29T16:2xZ and are recorded in INSTALL-RUFU-1204.md (sections 0 and 5):
#   1. `dhr_record_freeze_instant … written` must sit AFTER the freeze is actually acquired, never
#      before it, or the reply would carry a window this run does not own.
#   2. It must run in the SAME process as the release, or the instants this block stored are the
#      only ones a later reply can reach. No host script does either today: neither RUFU-1187 block
#      is installed (`deploy-freeze/` does not exist) and no `~/bin` script writes a DEPLOY answer, so
#      the consumer of these two lines is the deployer SESSION until the freeze blocks land.
# ===================================================================================================
