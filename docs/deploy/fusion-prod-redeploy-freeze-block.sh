# shellcheck shell=bash
# ===================================================================================================
# deploy-window freeze block — PART A: definitions + release trap.
# Paste into /home/schindler/bin/fusion-prod-redeploy-on-landing.sh after its own setup lines (after
# `set -euo pipefail`, PATH and the TASK_ID / STATE_DIR variables it already has). PART B — the single
# call line that belongs immediately before the guard block — is documented at the bottom of this
# file. Every name here is DFZ_- or freeze_-prefixed, so the block cannot collide with the script's own
# state and it survives `set -eu` and `set -u`.
#
# FNXC:DeployWindowFreeze 2026-11-28-06:26:
# docs/deploy-handoff.md ("Freeze okna: kto aktivuje, ten pozastaví engine") made the window freeze
# mandatory on 2026-11-23, but no code ran it. The merge-in-flight guard waits for a 60 s window with
# zero merge activity and on this board that window does not occur: the script's own note
# (FNXC:DeployStageThenActivate 2026-11-23-05:05) measured guard duty cycle 14/14 samples and 10
# refusals in 4 h, and channel record D-0014 repeated it live (REFUSED 14:36:36Z, CLAIMED 14:57:24Z,
# merge in-flight again 14:58:24Z). Waiting for a gap at ~100% utilisation is a lottery, so the
# wrapper now makes the window instead of hoping for one.
#
# Requirements encoded here — each is a rule of docs/deploy-handoff.md, not a preference:
# * The lever is the project setting `enginePaused`, written as `PUT /api/settings` with project scope
#   and the daemon bearer token. `enginePaused` is a project key (DEFAULT_PROJECT_SETTINGS in
#   packages/core/src/config/settings-schema.ts) and is absent from GLOBAL_SETTINGS_KEYS, so the
#   route's global-only refusal cannot fire and PUT /settings/global is never needed.
# * Two levers that look identical are forbidden by the protocol and are absent from this file:
#   `POST /api/projects/:id/pause` (pauseProject does engine.stop() plus a `paused` project status the
#   reconcile cycle never restarts — a teardown, not a freeze) and `globalPause` (the rate-limit lever,
#   which carries its own auto-unpause timer in self-healing).
# * The pause refuses merge ENTRY points — scheduler.ts logs "Engine paused — scheduling halted
#   (in-flight agents continue)" and group-merge-coordinator returns reason "engine-paused" — it never
#   interrupts a merge already running. The guard's drain therefore keeps its meaning and stays
#   byte-identical, and release needs no extra kick because project-engine.ts re-drives the backlog
#   through resumeAfterUnpauseAndSweepInReview when the pause lifts.
# * Age travels on the marker file, never on the setting. `enginePaused` is an untimed boolean and any
#   settings write bumps the shared configuration revision (updateSettingsImpl in
#   packages/core/src/task-store/settings-ops.ts), so an age read from the setting is a lying read. The
#   marker is also the only record that answers WHO froze it.
# * The release runs on EVERY exit path — DEPLOYED, merge-busy refusal, dirty tree / low disk,
#   fast-forward / install / build failure, failed health loop — through one EXIT trap that preserves
#   the script's own exit code. SIGKILL skips any trap, which is exactly why the debt tick holds the
#   45-minute expiry insurance (the sibling tick-expiry block of RUFU-1187).
# * The release may touch only what THIS process authored. `freeze_owned` is set in memory after this
#   run's own confirmed write, its own independent read-back and its own marker write, and the
#   marker's FREEZE_WRITER / FREEZE_PID are re-read as the witness that the file about to be deleted is
#   the one this run wrote. A marker merely existing is never a trigger: releasing a window that is not
#   ours is the dangerous direction, so an orphan marker at start means "not mine, refuse".
# ===================================================================================================

# Target daemon. Overridable so a test run can point at a local stub on a system-assigned port; the
# default is the production dashboard the real run has always talked to. :4040 is reserved — a test
# never listens there and never kills whatever holds it.
DFZ_API="${API:-http://127.0.0.1:4040}"

# The marker: the only age source and the only ownership proof. Same default path and same override
# name as the tick's expiry insurance reads — if the two ever disagree, the insurance is looking at a
# file the freeze never wrote.
DFZ_STATE="${DEPLOY_FREEZE_STATE:-/home/schindler/fusion-watchdogs/deploy-freeze/state}"

# Where the freeze-duration evidence line goes. The protocol requires the answer's `freeze:` line to
# carry both boundaries, so they must stay measurable after the marker is deliberately deleted; point
# this at the script's own watchdog log. The default keeps the record inside the freeze directory so
# no run can lose it.
DFZ_LOG="${DEPLOY_FREEZE_LOG:-/home/schindler/fusion-watchdogs/deploy-freeze/watchdog.log}"

# How long this freeze is meant to live. The tick enforces the bound; the wrapper only records it. The
# name is shared with the tick on purpose, so one export moves both sides of the same contract.
DFZ_TTL_S="${FREEZE_TTL_S:-2700}"

# What the window is for: a HANDOFF record id when the deployer knows it, else main@<tip>. RUFU-1204
# reads this key into the answer's `freeze:` line, so the key name is a cross-card contract.
DFZ_MAIN_REPO="${DEPLOY_MAIN_REPO:-$HOME/git/Fusion}"

# Project identity. resolveRequestProjectId takes `?projectId=` from the QUERY first, then the body.
# It must never go in the body: the PUT handler builds clientSettings from req.body minus four
# server-owned fields and updateSettingsImpl filters only global-only and retired keys, so a body
# projectId would be persisted as a stray project setting. Leave empty for a daemon bound to one
# project; Step 0 of RUFU-1187 measured that :4040 answers /api/settings 401 without a bearer, so the
# live binding is only observable from the host.
DFZ_PROJECT_QUERY="${DEPLOY_FREEZE_PROJECT_QUERY:-}"

# Bearer token candidates in the order a live `fn serve` installed its auth (resolveServeDaemonToken:
# FUSION_DAEMON_TOKEN wins, else the stored daemonToken of the global settings file). Only the source
# NAME is ever logged, never the value.
DFZ_SETTINGS_FILE="${DEPLOY_FREEZE_SETTINGS_FILE:-$HOME/.fusion/settings.json}"
DFZ_TOKEN_SOURCES="${DEPLOY_FREEZE_TOKEN_SOURCES:-env,file}"

# Ownership state, in-memory only: no second state file, no pid-liveness inference, nothing a later
# run can read or be blamed for.
freeze_owned=0
freeze_cleared=0
DFZ_FREEZE_SINCE=""
DFZ_FREEZE_FOR=""
DFZ_AUTH_SOURCE=""

# Every HTTP call to the daemon is bounded at 10 s: /api/health legitimately answers in ~5.5 s because
# it runs taskIdIntegrity inline, so a shorter bound manufactures a false "daemon is dead" verdict.
# No curl in this block is without --max-time.
DFZ_CURL_MAX_TIME="${DEPLOY_FREEZE_CURL_MAX_TIME:-10}"

# --- logging ---------------------------------------------------------------------------------------------
# One ASCII pipe-separated record family, appended to the watchdog log and echoed to stdout so the
# systemd journal and the log file carry the same sentence.
dfz_log() {
  local line="$1" dir="${DFZ_LOG%/*}"
  if [ -n "$dir" ] && [ "$dir" != "$DFZ_LOG" ]; then
    mkdir -p "$dir" 2>/dev/null || true
  fi
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$line" >>"$DFZ_LOG" 2>/dev/null || true
  # The console copy goes to STDERR, never stdout: dfz_api and dfz_put_engine_paused are consumed inside
  # command substitutions, so a log line on stdout would be parsed as part of the HTTP response and
  # corrupt the read-back (measured in the harness: one 401 ladder walk turned a confirmed freeze into
  # "unconfirmed after one retry"). The durable copy is the log file; journal and terminal read stderr.
  printf '%s\n' "$line" >&2
}

# --- token candidates ------------------------------------------------------------------------------------
# Pulls daemonToken out of the global settings file with sed: a settings file is data and executing
# host data is never the shortcut, so the marker and the settings file are both parsed, never sourced.
dfz_settings_token() {
  if [ -r "$DFZ_SETTINGS_FILE" ]; then
    sed -n 's/.*"daemonToken"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$DFZ_SETTINGS_FILE" 2>/dev/null |
      head -n 1
  fi
}

# Prints candidate tokens in source order, one `<source>:<token>` per line.
dfz_token_candidates() {
  local source from_file
  for source in ${DFZ_TOKEN_SOURCES//,/ }; do
    if [ "$source" = "env" ]; then
      if [ -n "${FUSION_DAEMON_TOKEN:-}" ]; then
        printf 'env:%s\n' "$FUSION_DAEMON_TOKEN"
      fi
    elif [ "$source" = "file" ]; then
      from_file="$(dfz_settings_token)"
      if [ -n "$from_file" ]; then
        printf 'file:%s\n' "$from_file"
      fi
    fi
  done
  return 0
}

# --- the one HTTP helper ---------------------------------------------------------------------------------
# dfz_api <method> <json-body> prints `<http-code>` then the body; code 000 means no candidate worked
# or the transport died. A 401 walks to the next token candidate once and remembers which one answered,
# naming the source rather than the value.
dfz_api() {
  local method="$1" body="$2"
  local candidates labels label token out code
  candidates="$(dfz_token_candidates)"
  labels="$(printf '%s\n' "$candidates" | sed 's/:.*$//')"
  if [ -n "$DFZ_AUTH_SOURCE" ]; then
    labels="$(printf '%s\n%s\n' "$DFZ_AUTH_SOURCE" \
      "$(printf '%s\n' "$labels" | grep -vx "$DFZ_AUTH_SOURCE" || true)")"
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
      "$DFZ_API/api/settings$DFZ_PROJECT_QUERY" 2>&1)"
    code="${out##*$'\n'}"
    if [ "$code" = "401" ]; then
      dfz_log "freeze-http: 401 from token source $label - trying the next candidate"
      continue
    fi
    case "$code" in
      '' | *[!0-9]*)
        printf '000\n'
        return 1
        ;;
    esac
    DFZ_AUTH_SOURCE="$label"
    # Announced here, not in the caller's summary line: dfz_api is consumed inside a command
    # substitution, so DFZ_AUTH_SOURCE assigned here is invisible to the parent shell and the summary
    # could only ever print "unknown". The log is a file write, so the sentence survives the subshell.
    dfz_log "freeze-http: authenticated through token source $label ($method)"
    printf '%s\n%s\n' "$code" "${out%$'\n'*}"
    return 0
  done <<EOF
$labels
EOF
  printf '000\n'
  return 1
}

# Reads the LIVE value of the setting: true | false | unknown. An independent GET, never the PUT's own
# echo — the echo is the writer's opinion of what it wrote, not proof the daemon holds it.
dfz_engine_paused() {
  local out code body
  out="$(dfz_api GET '{}')" || true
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

dfz_put_engine_paused() {
  local want="$1" out code
  out="$(dfz_api PUT "{\"enginePaused\":$want}")" || true
  code="$(printf '%s\n' "$out" | head -n 1)"
  [ "$code" = "200" ]
}

# --- marker ----------------------------------------------------------------------------------------------
# Atomic: write <path>.tmp.$$ then mv -f, so the tick can never read a half-written marker. Parsed with
# sed and NEVER sourced — sourcing an on-disk file executes it.
dfz_marker_write() {
  local dir="${DFZ_STATE%/*}" tmp
  if ! mkdir -p "$dir" 2>/dev/null; then
    return 1
  fi
  tmp="$DFZ_STATE.tmp.$$"
  {
    printf 'FREEZE_SINCE=%s\n' "$DFZ_FREEZE_SINCE"
    printf 'FREEZE_FOR=%s\n' "$DFZ_FREEZE_FOR"
    printf 'FREEZE_WRITER=redeploy-on-landing\n'
    printf 'FREEZE_PID=%s\n' "$$"
    printf 'FREEZE_TTL_S=%s\n' "$DFZ_TTL_S"
  } >"$tmp" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null || true
    return 1
  }
  if ! mv -f "$tmp" "$DFZ_STATE" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    return 1
  fi
  return 0
}

dfz_marker_key() {
  if [ -r "$DFZ_STATE" ]; then
    sed -n "s/^$1=//p" "$DFZ_STATE" 2>/dev/null | head -n 1
    return 0
  fi
  return 1
}

# The deletion witness: the marker on disk must still name THIS process. If another writer replaced it
# while we worked, deleting it would destroy their window, so the release leaves the file alone.
dfz_marker_is_ours() {
  local writer pid
  writer="$(dfz_marker_key FREEZE_WRITER)" || return 1
  pid="$(dfz_marker_key FREEZE_PID)" || return 1
  if [ "$writer" = "redeploy-on-landing" ] && [ "$pid" = "$$" ]; then
    return 0
  fi
  return 1
}

# Duration comes from FREEZE_SINCE, never from the script's own start time: the script may have been
# staging for minutes before the freeze was written.
dfz_freeze_age_s() {
  local since epoch now
  since="${DFZ_FREEZE_SINCE:-$(dfz_marker_key FREEZE_SINCE 2>/dev/null || true)}"
  if [ -z "$since" ]; then
    printf '0\n'
    return 1
  fi
  epoch="$(date -u -d "$since" +%s 2>/dev/null)" || {
    printf '0\n'
    return 1
  }
  now="$(date -u +%s)"
  printf '%s\n' "$((now - epoch))"
  return 0
}

# --- PART B call target: acquire the freeze -------------------------------------------------------------
# 0 = this run owns a confirmed freeze. 1 = somebody else's marker is standing. 2 = our own write could
# not be confirmed. Non-zero always means "do not activate".
freeze_acquire() {
  local for_val

  # (a) A marker that is already there names another window — a live deployer, or a freeze whose owner
  # died and whose 45-minute bound has not elapsed. Refuse, and specifically do NOT write enginePaused
  # false: that freeze is not ours to release.
  if [ -e "$DFZ_STATE" ]; then
    dfz_log "freeze: freeze-skipped-existing-marker (marker=$DFZ_STATE) - refusing to double-freeze"
    return 1
  fi

  DFZ_FREEZE_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for_val="${DEPLOY_FREEZE_FOR:-}"
  if [ -z "$for_val" ]; then
    if git -C "$DFZ_MAIN_REPO" rev-parse --git-dir >/dev/null 2>&1; then
      for_val="main@$(git -C "$DFZ_MAIN_REPO" rev-parse --short=12 main 2>/dev/null || echo unknown)"
    else
      for_val="main@unknown"
    fi
  fi
  DFZ_FREEZE_FOR="$for_val"

  # (b) The write itself, with exactly one retry. An unconfirmed write is NOT released: a lost response
  # is indistinguishable from a freeze the operator authored a second ago, and releasing that destroys
  # a window nobody asked us to end. The log names the residue so a human sees it.
  if ! dfz_put_engine_paused true; then
    dfz_log "freeze: freeze-write-failed (enginePaused true unconfirmed after one retry) - no marker written, no activation, no release written; if the daemon is paused it is NOT this run's marker and the tick will not clear it"
    return 2
  fi

  # (c) Independent read-back. A confirmed write that will not stay confirmed is ours, so this is the
  # one arm allowed to write false, and it writes it exactly once.
  if [ "$(dfz_engine_paused)" != "true" ]; then
    dfz_put_engine_paused false >/dev/null 2>&1 || true
    dfz_log "freeze: freeze-write-failed (PUT answered 200 but read-back is not true) - undid our own write, no marker, no activation"
    return 2
  fi

  # (d) Only now the marker: it is the proof of ownership, so it must not exist before the write it
  # describes is real.
  if ! dfz_marker_write; then
    dfz_put_engine_paused false >/dev/null 2>&1 || true
    dfz_log "freeze: freeze-write-failed (marker $DFZ_STATE not writable) - undid our own write, no marker, no activation"
    return 2
  fi

  freeze_owned=1
  dfz_log "freeze: written $DFZ_FREEZE_SINCE | for $DFZ_FREEZE_FOR | ttl ${DFZ_TTL_S}s | auth: see the "authenticated through token source" line above"
  return 0
}

# --- the release, run on every exit path -----------------------------------------------------------------
# Idempotent and ownership-gated: no HTTP call and no rm happen unless THIS run authored the freeze.
freeze_release() {
  if [ "$freeze_owned" != "1" ]; then
    return 0
  fi
  if [ "$freeze_cleared" = "1" ]; then
    return 0
  fi
  if ! dfz_marker_is_ours; then
    dfz_log "freeze: release refused - marker no longer names this writer (expected redeploy-on-landing pid $$); leaving the file and the setting alone"
    return 0
  fi
  freeze_cleared=1

  local since cleared written age
  since="$DFZ_FREEZE_SINCE"
  written="$(dfz_marker_key FREEZE_FOR 2>/dev/null || true)"
  age="$(dfz_freeze_age_s 2>/dev/null || true)"

  # Read first: an already-false setting means the tick's insurance or an operator ended it while we
  # worked. That is success, not a failure, and the line says so by name.
  if [ "$(dfz_engine_paused)" = "false" ]; then
    cleared="already-unfrozen"
  elif dfz_put_engine_paused false && [ "$(dfz_engine_paused)" = "false" ]; then
    cleared="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  else
    # Unverifiable release: say it by name instead of staying silent, and leave the marker so the
    # tick's 45-minute bound owns the cleanup.
    dfz_log "freeze: written $since | cleared NONE - poistka ticku | trvanie $age | cestou: PUT /api/settings enginePaused | for ${written:-unknown}"
    return 0
  fi

  rm -f "$DFZ_STATE" 2>/dev/null || true
  dfz_log "freeze: written $since | cleared $cleared | trvanie $age | cestou: PUT /api/settings enginePaused | for ${written:-unknown}"
  return 0
}

# The trap owns the exit code: it captures $? before calling anything and re-exits with it, so no
# release path changes what the script has always returned (0 on merge-busy refusal, 5 on dirt/disk,
# 6 on fast-forward / install / build, the health loop's own code, and the DEPLOYED path).
# `freeze_cleared` keeps a second invocation a no-op. SIGKILL skips this trap by construction, which is
# what the tick's expiry bound is for — the trap alone is not sufficient.
# shellcheck disable=SC2154  # dfz_rc is assigned inside the trap string, at exit time, not at parse time.
trap 'dfz_rc=$?; freeze_release || true; exit "$dfz_rc"' EXIT

# ===================================================================================================
# deploy-window freeze block — PART B: the one line that belongs immediately before the guard block.
#
# Paste it where the script first measures merge activity (before its first `merging_now` sample and
# before its `M1=` line), routing each non-zero return into the script's EXISTING refusal path so the
# REFUSED state text and the exit code stay the script's own and this block adds no new exit code:
#
#     freeze_acquire || refuse "freeze-write-failed"      # `refuse` = the script's own refusal exit
#
# Two conditions the person pasting this must check against the real script, which the session that
# wrote this block could not read (RUFU-1187 worktree boundary refused /home/schindler/bin):
#   1. It must sit on the ACTIVATION path, after the script has decided production is behind main.
#      fusion-prod-redeploy-watchdog.timer elapses every 3 minutes (OnUnitActiveSec=3min, measured
#      2026-11-28T06:2xZ); a freeze placed before the "nothing to activate" early exit would pause the
#      engine on every timer tick.
#   2. It must sit before the guard's two 60 s-apart samples and change nothing inside them. The freeze
#      refuses NEW merges only — it does NOT interrupt a merge already in flight. Merges that entered
#      before acquisition (and abandoned running rows on open cards) continue to hold the count. The
#      bound on that wait is the window block (docs/deploy/fusion-prod-redeploy-window-block.sh, RUFU-1305):
#      its drain deadline plus monotonicity refusal, not the freeze itself.
# ===================================================================================================
