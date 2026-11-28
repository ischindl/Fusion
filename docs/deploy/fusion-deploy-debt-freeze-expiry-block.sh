# shellcheck shell=bash
# ===================================================================================================
# freeze-expiry block — paste at the VERY TOP of the round in /home/schindler/bin/fusion-deploy-debt-tick.sh,
# before any debt detection and before any channel write. It defines its helpers, runs the one pass, and
# (when the test flag is set) exits there, so the round's debt half never runs in a test.
#
# FNXC:DeployWindowFreeze 2026-11-28-06:26:
# The wrapper that freezes the engine for an activation window can die between the freeze and the
# release, and `enginePaused` has no auto-unpause of its own — it is a persistent project setting that
# survives the very restart the activation performs. docs/deploy-handoff.md therefore assigns the
# expiry to a process that is not a child of the board, and that process is this tick (systemd
# fusion-deploy-debt.timer, OnUnitActiveSec=15min, measured enabled and active 2026-11-28T06:2xZ).
# Until this block, the section existed only as prose: the protocol said "neither mechanism is written
# yet" and the deployer performed the freeze by hand when it remembered.
#
# Decision table — this block implements exactly these arms and no other:
#   marker absent                    -> do nothing, no log noise
#   marker present, age <= bound     -> do nothing
#   expired + live enginePaused true -> PUT false, verify by GET, rm marker, ONE operator message
#   expired + live value already false-> rm marker, log `expired-already-unfrozen`, NO message
#   GET failed / timed out / 503 code "engine-starting"
#                                    -> write nothing, keep the marker, notify at most once
#   FREEZE_SINCE unparseable         -> write nothing, keep the marker, notify once naming it as
#                                       unparseable rather than staying silent about an unclassifiable
#                                       freeze
#   release attempted but unverified -> keep the marker (a later tick retries), notify once
#
# Rules the table encodes:
# * WITHOUT A MARKER DO NOT INTERVENE. `enginePaused: true` with no marker belongs to the operator, who
#   wrote it by hand and has an owner; releasing it automatically is the defect this whole shape exists
#   to avoid, and it is why the age can never come from the setting either — the setting is an untimed
#   boolean and updateSettingsImpl bumps the shared configuration revision on every write, so an age
#   read from it is a lying read. The setting alone authorizes no write in either direction; the
#   precondition is always the marker AND the live value together.
# * FREEZE_PID is diagnostic only and is NEVER a release gate here: a stale pid proves nothing about
#   who owns a freeze. It is the wrapper's own-identity witness in its own exit trap, nothing more.
# * FREEZE_SINCE is deliberately not refreshable. Refreshing it would destroy the meaning of the age, so
#   the tick can reach the bound while the deployer is still alive (an activation slower than 45 min).
#   That ordering is why an already-false live value counts as success: the consequence of an early
#   release is that merges may resume before the restart — the pre-change status quo, still guarded —
#   never a stuck freeze. The bound must therefore stay above the worst-case activation window.
# * This stays the single documented exception to "the tick never touches production": it clears a state
#   that has no owner of its own; it does not build, merge, restart, publish or push, and it never
#   touches the deploy channel. DFZ_TICK_EXPIRY_ONLY=1 makes a run stop here, before the debt half, so
#   a test can never append a `TICK -> DEPLOYER - REQUEST` record to HANDOFF.md.
# * Every curl carries --max-time: /api/health legitimately answers in ~5.5 s (taskIdIntegrity runs
#   inline), so a shorter bound manufactures a false "daemon is dead" verdict.
# * Defaults are byte-identical to the wrapper's own (API, DEPLOY_FREEZE_STATE, FREEZE_TTL_S). An
#   agreement failure here would make the insurance look at a file the freeze never wrote.
# ===================================================================================================

DFZ_API="${API:-http://127.0.0.1:4040}"
DFZ_STATE="${DEPLOY_FREEZE_STATE:-/home/schindler/fusion-watchdogs/deploy-freeze/state}"
DFZ_TTL_S="${FREEZE_TTL_S:-2700}"
DFZ_SETTINGS_FILE="${DEPLOY_FREEZE_SETTINGS_FILE:-$HOME/.fusion/settings.json}"
DFZ_TOKEN_SOURCES="${DEPLOY_FREEZE_TOKEN_SOURCES:-env,file}"
DFZ_PROJECT_QUERY="${DEPLOY_FREEZE_PROJECT_QUERY:-}"
DFZ_CURL_MAX_TIME="${DEPLOY_FREEZE_CURL_MAX_TIME:-10}"
DFZT_AUTH_SOURCE=""

# Where the "one message" promise is kept. Deliberately in the freeze directory and not in the tick's
# own debt/dedup directory, so it cannot collide with the per-target state the tick keeps there. The
# stamp holds the key that was already reported; a new freeze (new FREEZE_SINCE) releases the next
# notification, and no stamp is ever created for a notification that did not happen.
DFZ_NOTIFY_STAMP="${DEPLOY_FREEZE_NOTIFY_STAMP:-${DFZ_STATE%/*}/notify-stamp}"
DFZT_LOG="${DEPLOY_FREEZE_TICK_LOG:-}"

dfzt_log() {
  local line="$1" dir
  if [ -n "$DFZT_LOG" ]; then
    dir="${DFZT_LOG%/*}"
    if [ -n "$dir" ] && [ "$dir" != "$DFZT_LOG" ]; then
      mkdir -p "$dir" 2>/dev/null || true
    fi
    printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line" >>"$DFZT_LOG" 2>/dev/null || true
  fi
  # STDERR, never stdout: dfzt_api is consumed inside a command substitution, so a log line on stdout
  # would be parsed as part of the HTTP response body. Measured: one auth-announcement line turned five
  # tick cases red at once for exactly this reason.
  printf '%s\n' "$line" >&2
}

dfzt_settings_token() {
  if [ -r "$DFZ_SETTINGS_FILE" ]; then
    sed -n 's/.*"daemonToken"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DFZ_SETTINGS_FILE" 2>/dev/null |
      head -n 1
  fi
}

dfzt_token_candidates() {
  local source from_file
  for source in ${DFZ_TOKEN_SOURCES//,/ }; do
    if [ "$source" = "env" ]; then
      if [ -n "${FUSION_DAEMON_TOKEN:-}" ]; then
        printf 'env:%s\n' "$FUSION_DAEMON_TOKEN"
      fi
    elif [ "$source" = "file" ]; then
      from_file="$(dfzt_settings_token)"
      if [ -n "$from_file" ]; then
        printf 'file:%s\n' "$from_file"
      fi
    fi
  done
  return 0
}

# dfzt_api <path> <method> <json-body> -> `<http-code>` then the body; 000 = no candidate or transport
# death. Two routes live here — /api/settings to read and release, /api/messages to report — and a 401
# walks to the next token candidate once, naming the source and never the value.
dfzt_api() {
  local path="$1" method="$2" body="$3"
  local candidates labels label token out code
  candidates="$(dfzt_token_candidates)"
  labels="$(printf '%s\n' "$candidates" | sed 's/:.*$//')"
  if [ -n "$DFZT_AUTH_SOURCE" ]; then
    labels="$(printf '%s\n%s\n' "$DFZT_AUTH_SOURCE" \
      "$(printf '%s\n' "$labels" | grep -vx "$DFZT_AUTH_SOURCE" || true)")"
  fi
  while IFS= read -r label; do
    if [ -z "$label" ]; then
      continue
    fi
    token="$(printf '%s\n' "$candidates" | sed -n "s|^$label:||p" | head -n 1)"
    if [ -z "$token" ]; then
      continue
    fi
    out="$(curl -s --max-time "$DFZ_CURL_MAX_TIME" -X "$method" \
      -H "Authorization: Bearer $token" \
      -H 'Content-Type: application/json' \
      --data "$body" \
      -w '\n%{http_code}' \
      "$DFZ_API$path$DFZ_PROJECT_QUERY" 2>&1)"
    code="${out##*$'\n'}"
    if [ "$code" = "401" ]; then
      dfzt_log "freeze-expiry: 401 from token source $label - trying the next candidate"
      continue
    fi
    case "$code" in
      '' | *[!0-9]*)
        printf '000\n'
        return 1
        ;;
    esac
    DFZT_AUTH_SOURCE="$label"
    # Same reason as the wrapper's copy: dfzt_api runs inside a command substitution, so the label is
    # announced where it is earned rather than claimed later.
    dfzt_log "freeze-expiry: authenticated through token source $label ($method)"
    printf '%s\n%s\n' "$code" "${out%$'\n'*}"
    return 0
  done <<EOF
$labels
EOF
  printf '000\n'
  return 1
}

# true | false | unknown. The 503 `code: "engine-starting"` that a cold foreign project answers is not
# a value, so it falls in `unknown` and the arm that owns unknown writes nothing.
dfzt_engine_paused() {
  local out code body
  out="$(dfzt_api /api/settings GET '{}')" || true
  code="$(printf '%s\n' "$out" | head -n 1)"
  body="$(printf '%s\n' "$out" | tail -n +2)"
  if [ "$code" != "200" ]; then
    printf 'unknown\n'
    return 1
  fi
  if printf '%s' "$body" | grep -q '"enginePaused"[[:space:]]*:[[:space:]]*true'; then
    printf 'true\n'
    return 0
  fi
  if printf '%s' "$body" | grep -q '"enginePaused"[[:space:]]*:[[:space:]]*false'; then
    printf 'false\n'
    return 0
  fi
  printf 'unknown\n'
  return 1
}

dfzt_put_engine_paused() {
  local want="$1" out code
  out="$(dfzt_api /api/settings PUT "{\"enginePaused\":$want}")" || true
  code="$(printf '%s\n' "$out" | head -n 1)"
  [ "$code" = "200" ]
}

# Parses the marker with sed and NEVER sources it: sourcing an on-disk file executes it.
dfzt_marker_key() {
  if [ -r "$DFZ_STATE" ]; then
    sed -n "s/^$1=//p" "$DFZ_STATE" 2>/dev/null | head -n 1
    return 0
  fi
  return 1
}

# The sidecar, never the setting, decides whether the operator has already been told. No file appears
# unless a message was actually handed over.
dfzt_already_notified() {
  [ -r "$DFZ_NOTIFY_STAMP" ] || return 1
  [ "$(cat "$DFZ_NOTIFY_STAMP" 2>/dev/null)" = "$1" ]
}

dfzt_notify_once() {
  local key="$2" content="$1" out code stamp_dir
  if dfzt_already_notified "$key"; then
    return 0
  fi
  if [ "${#content}" -gt 1900 ]; then
    content="${content:0:1900}"
  fi
  out="$(dfzt_api /api/messages POST \
    "{\"toId\":\"dashboard\",\"toType\":\"user\",\"type\":\"agent-to-user\",\"content\":$(printf '%s' "$content" | sed 's/\\/\\\\/g; s/"/\\"/g' | sed 's/^/"/; s/$/"/')}")" || true
  code="$(printf '%s\n' "$out" | head -n 1)"
  if [ "$code" = "201" ] || [ "$code" = "200" ]; then
    stamp_dir="${DFZ_NOTIFY_STAMP%/*}"
    mkdir -p "$stamp_dir" 2>/dev/null || true
    printf '%s\n' "$key" >"$DFZ_NOTIFY_STAMP" 2>/dev/null || true
    dfzt_log "freeze-expiry: operator notified (source ${DFZT_AUTH_SOURCE:-unknown})"
  else
    dfzt_log "freeze-expiry: operator notification FAILED (http $code) - no stamp written, a later tick retries"
  fi
}

dfzt_expiry() {
  local since for_val epoch now age live cleared outcome key

  if [ ! -e "$DFZ_STATE" ]; then
    # No marker: either nothing froze or an operator froze the engine by hand. Both are "not ours", and
    # silence is the required output — a per-round log line here would be noise for 96 rounds a day.
    return 0
  fi

  since="$(dfzt_marker_key FREEZE_SINCE 2>/dev/null)" || since=""
  for_val="$(dfzt_marker_key FREEZE_FOR 2>/dev/null || true)"

  epoch=""
  if [ -n "$since" ]; then
    epoch="$(date -u -d "$since" +%s 2>/dev/null || true)"
  fi
  if [ -z "$epoch" ]; then
    # Unparseable age: do NOT treat it as "age unknown, therefore leave it quiet". Something is frozen
    # and nobody can classify the freeze, so say so once, and change nothing.
    live="$(dfzt_engine_paused 2>/dev/null || true)"
    key="${since:-empty}|unparseable"
    dfzt_log "freeze-expiry: FREEZE_SINCE unparseable (value='${since:-empty}') - nothing written, marker kept, live enginePaused=${live:-unknown}"
    dfzt_notify_once "Deploy freeze sa neda klasifikovat: FREEZE_SINCE je neplatny datum ('${since:-empty}'). Marker $DFZ_STATE, live enginePaused=${live:-unknown}. Tick nic nezapisal - exspirovacnia poistka nemeni nastavenie bez platneho veku; hranice zmrazenia existuju len v markery, uvolni freeze rucne." "$key"
    return 0
  fi

  now="$(date -u +%s)"
  age=$((now - epoch))
  if [ "$age" -le "$DFZ_TTL_S" ]; then
    return 0
  fi

  live="$(dfzt_engine_paused 2>/dev/null || true)"

  if [ "$live" = "unknown" ]; then
    key="${since}|unreadable"
    dfzt_log "freeze-expiry: marker is $age s old (bound $DFZ_TTL_S) but enginePaused is unreadable - writing nothing, marker kept"
    dfzt_notify_once "Deploy freeze expiroval, ale stav enginu nebol citatelny. Marker $DFZ_STATE, FREEZE_SINCE=$since, FREEZE_FOR=${for_val:-unknown}, vek $age s. Tick nic nezapisal — skontroluj daemon a uvolni rucne." "$key"
    return 0
  fi

  if [ "$live" = "false" ]; then
    # The wrapper's trap or an operator already released it; only the marker is left over. Removing it
    # is the whole job, so the operator is not told about a freeze that is not happening.
    rm -f "$DFZ_STATE" 2>/dev/null || true
    dfzt_log "expired-already-unfrozen: marker $age s old (bound $DFZ_TTL_S), enginePaused uz false, marker zmazany (FREEZE_SINCE=$since FREEZE_FOR=${for_val:-unknown})"
    return 0
  fi

  # The release itself. An unverified release keeps the marker on purpose: the next round re-derives the
  # same verdict from marker plus live value and retries, so a transient daemon outage can neither lose
  # the freeze record nor leave the engine paused without a trace.
  if dfzt_put_engine_paused false && [ "$(dfzt_engine_paused 2>/dev/null || true)" = "false" ]; then
    cleared="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    rm -f "$DFZ_STATE" 2>/dev/null || true
    outcome="released"
    key="${since}|released"
  else
    cleared="NONE - poistka ticku"
    outcome="release-failed (marker kept, a later tick retries)"
    key="${since}|release-failed"
  fi
  dfzt_log "freeze-expiry: expired freeze (age $age s, bound $DFZ_TTL_S, written $since, for ${for_val:-unknown}) -> $outcome, cleared: $cleared"
  dfzt_notify_once "Deploy freeze expiroval po $age s (bound $DFZ_TTL_S). FREEZE_SINCE=$since, FREEZE_FOR=${for_val:-unknown}, vysledok: $outcome, cleared: $cleared. Exspirovacnia poistka ticku, RUFU-1187." "$key"
  return 0
}

dfzt_expiry

# Test isolation: the round's debt half is the part of this script that is authorized to append
# `TICK -> DEPLOYER - REQUEST` to HANDOFF.md, and its per-tip dedup reads that very file — so a
# redirected STATE_DIR does not neuter it. This flag stops the round inside the insurance instead,
# which is the only shape that keeps a test from filing a real production activation. Unset under the
# systemd timer, so production behaviour is exactly what it was.
if [ "${DFZ_TICK_EXPIRY_ONLY:-0}" = "1" ]; then
  exit 0
fi
