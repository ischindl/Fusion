#!/usr/bin/env bash
# RUFU-1187 stub harness. Every verdict is derived from the stub's request log and from on-disk state,
# never from what the scripts claim about themselves. A fresh stub per case keeps every count exact.
# The stub listens on 127.0.0.1 with port 0; :4040 is the reserved production port and is never bound,
# never frozen, and never killed by anything here.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# The two delivered blocks sit one directory up, beside the doc section that names them. Resolve them
# from there and refuse to run when either is missing: a harness that silently skips its subject reports
# PASS over nothing, which is the failure mode this harness already hit once (relocated without these two
# lines and produced 52 FAILs that were path breakage, not behaviour).
ROOT="$(cd "$HERE/.." && pwd)"
OUT="$HERE/out"
BLOCK="$ROOT/fusion-prod-redeploy-freeze-block.sh"
TICK="$ROOT/fusion-deploy-debt-freeze-expiry-block.sh"
for required in "$BLOCK" "$TICK"; do
  if [ ! -r "$required" ]; then
    printf 'ABORT  harness subject is not readable: %s\n' "$required"
    printf 'ABORT  refusing to report a verdict over a missing block.\n'
    exit 2
  fi
done
WDRIVER="$HERE/wrapper-driver.sh"
TDRIVER="$HERE/tick-driver.sh"
CDRIVER="$HERE/control-wrapper.sh"
REQS="$HERE/reqs.py"
STUB_TOKEN="stub-token-ok"
TOKEN_FILE="$OUT/settings-token.json"
CHANNEL="$OUT/channel-mirror"
MARKER_ROOT="$OUT/marker"

pass=0
fail=0
ok()  { printf '  PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  FAIL  %s\n' "$1"; fail=$((fail + 1)); }
chk() { if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }
no_match() { test "$(grep -h -E "$1" "${@:2}" | wc -l | tr -d ' ')" = "0"; }

STUB_PIDS=()
cleanup() { local p; for p in "${STUB_PIDS[@]}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; }
trap cleanup EXIT

rm -rf "$OUT"; mkdir -p "$OUT" "$MARKER_ROOT"
printf '{"daemonToken":"%s","other":"unrelated"}\n' "$STUB_TOKEN" >"$TOKEN_FILE"

# Scratch mirror of the deploy channel. The real directory is outside this session's worktree boundary
# (measured unreachable) and its own contract forbids writing to it from a card, so the harness
# witnesses a mirror carrying the same file family: active log, lock, rotation siblings, a pre-existing
# .tmp. The sensitivity self-test runs against the mirror, never against the real channel.
mkdir -p "$CHANNEL"
printf '## D-0014 - 2026-11-23T14:36:36Z - TICK -> DEPLOYER - REQUEST\n- state: REFUSED\n' >"$CHANNEL/HANDOFF.md"
printf 'lock\n' >"$CHANNEL/.lock"
printf 'old\n' >"$CHANNEL/HANDOFF-archive-202611.md"
printf 'pre-existing tmp, not this card.s leftover\n' >"$CHANNEL/HANDOFF.md.tmp"

snap() {
  local d="$1" o="$2"
  : >"$o"
  if [ -d "$d" ]; then
    find "$d" -maxdepth 1 -type f -print0 2>/dev/null | sort -z | xargs -0 -r sha256sum >>"$o" 2>/dev/null
    printf 'files=%s\n' "$(find "$d" -maxdepth 1 -type f 2>/dev/null | wc -l | tr -d ' ')" >>"$o"
  fi
}

witness() {
  local label="$1" d="$2" base="$3" now="$OUT/witness-now.txt"
  snap "$d" "$now"
  if [ "$(grep -c . "$base")" -le 1 ]; then
    bad "$label: baseline is empty - a witness over zero files passes vacuously"
    return
  fi
  if cmp -s "$base" "$now"; then
    ok "$label: byte-identical"
  else
    bad "$label: CHANGED"
    diff "$base" "$now" | head -6 | sed 's/^/        /'
  fi
}

start_stub() {
  local tag="$1" i=0
  local dir="$OUT/$tag"
  rm -rf "$dir"; mkdir -p "$dir"
  : >"$dir/requests.jsonl"
  STUB_LOG="$dir/requests.jsonl" STUB_PORT_FILE="$dir/port" STUB_TOKEN="$STUB_TOKEN" \
    python3 "$HERE/stub.py" >"$dir/stub.log" 2>&1 &
  STUB_PIDS+=("$!")
  while [ ! -s "$dir/port" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
  CUR_TAG="$tag"; CUR_DIR="$dir"; REQ_LOG="$dir/requests.jsonl"
  # Separate read from assignment: a failed `cat` must not silently become the API value.
  local stub_port
  stub_port="$(cat "$dir/port")"
  API="http://127.0.0.1:$stub_port"
  export API
}

stop_stub() {
  local p="${STUB_PIDS[-1]:-}"
  [ -n "$p" ] && { kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; }
  return 0
}

reqs() { python3 "$REQS" "$REQ_LOG" 2>/dev/null; }
count_put()  { reqs | grep -c "|PUT|/api/settings|${1}|-|True"; }     # True | False
count_post() { reqs | grep -c "|POST|/api/messages|None|"; }
first_put_seq() { reqs | grep "|PUT|/api/settings|${1}|-|True" | head -n 1 | cut -d'|' -f1; }
req_total() { reqs | grep -c "|"; }
wlog() { printf '%s/watchdog.log' "$CUR_DIR"; }
marker_here() { printf '%s/marker-state' "$CUR_DIR"; }

mk_marker() {
  local path="$1" age="$2" since="${3:-}"
  mkdir -p "$(dirname "$path")"
  if [ -z "$since" ]; then
    since="$(date -u -d "@$(( $(date -u +%s) - age ))" +%Y-%m-%dT%H:%M:%SZ)"
  fi
  {
    printf 'FREEZE_SINCE=%s\n' "$since"
    printf 'FREEZE_FOR=D-0099\n'
    printf 'FREEZE_WRITER=redeploy-on-landing\n'
    printf 'FREEZE_PID=424242\n'
    printf 'FREEZE_TTL_S=2700\n'
  } >"$path"
  printf '%s' "$since"
}

# The bogus env candidate exists only to make the 401 ladder walk; it is never the real daemon token
# and is never printed. With ENV_TOKEN unset the variable is set to empty, which the block reads as
# "no env candidate" and skips.
token_args() {
  if [ -n "${ENV_TOKEN:-}" ]; then
    printf 'FUSION_DAEMON_TOKEN=%s\n' "$ENV_TOKEN"
  else
    printf 'FUSION_DAEMON_TOKEN=\n'
  fi
}

run_wrapper() {
  local mkr sdir
  mkr="$(marker_here)"; sdir="$CUR_DIR/run"
  rm -rf "$sdir"; mkdir -p "$sdir"
  local -a tokenv
  read -r -a tokenv <<<"$(token_args)"
  snap "$CHANNEL" "$CUR_DIR/w.base"
  env "${tokenv[@]}" \
    DEPLOY_FREEZE_STATE="$mkr" \
    DEPLOY_FREEZE_LOG="$CUR_DIR/watchdog.log" \
    DEPLOY_FREEZE_SETTINGS_FILE="$TOKEN_FILE" \
    DEPLOY_FREEZE_TOKEN_SOURCES="${TOKSRC:-file}" \
    DEPLOY_FREEZE_FOR="${FFOR:-D-0099}" \
    STATE_DIR="$sdir" FREEZE_BLOCK="$BLOCK" \
    FREEZE_TTL_S="${TTL:-2700}" \
    PATH_KIND="${PK:-refusal}" MERGE_ACTIVITY_COUNT="${MAC:-0}" NOTHING_TO_ACTIVATE="${NTA:-0}" \
    BREAK_MARKER_AFTER_FREEZE="${BRK:-0}" \
    bash "$WDRIVER" >"$CUR_DIR/run.out" 2>&1
  RC=$?
  CUR_MARK="$mkr"
  witness "channel witness ($CUR_TAG)" "$CHANNEL" "$CUR_DIR/w.base"
}

run_tick() {
  local mkr="$1" ttl="${2:-2700}"
  local -a tokenv
  read -r -a tokenv <<<"$(token_args)"
  snap "$CHANNEL" "$CUR_DIR/w.base"
  env "${tokenv[@]}" \
    DEPLOY_FREEZE_STATE="$mkr" \
    DEPLOY_FREEZE_NOTIFY_STAMP="$CUR_DIR/notify-stamp" \
    DEPLOY_FREEZE_TICK_LOG="$CUR_DIR/tick.log" \
    DEPLOY_FREEZE_SETTINGS_FILE="$TOKEN_FILE" \
    DEPLOY_FREEZE_TOKEN_SOURCES="${TOKSRC:-file}" \
    FREEZE_TTL_S="$ttl" \
    DFZ_TICK_EXPIRY_ONLY=1 \
    TICK_BLOCK="$TICK" DEBT_RAN="$CUR_DIR/debt-half-ran" \
    bash "$TDRIVER" >"$CUR_DIR/run.out" 2>&1
  RC=$?
  CUR_MARK="$mkr"
  witness "channel witness ($CUR_TAG)" "$CHANNEL" "$CUR_DIR/w.base"
}

printf '\n=============== Test A: the refusal path freezes and releases, leaving no marker =============\n'
start_stub A
MAC=1 run_wrapper
chk "A: refusal path exits 0" "$RC"
chk "A: exactly one PUT enginePaused true" "$(test "$(count_put True)" = "1"; echo $?)"
chk "A: exactly one PUT enginePaused false (the release)" "$(test "$(count_put False)" = "1"; echo $?)"
seq_t="$(first_put_seq True)"; seq_f="$(first_put_seq False)"
chk "A: the release came after the freeze (order read off the request log, not from stdout)" \
  "$(test -n "$seq_t" && test -n "$seq_f" && [ "$seq_f" -gt "$seq_t" ]; echo $?)"
chk "A: no marker left on disk" "$(test ! -e "$CUR_MARK"; echo $?)"
chk "A: watchdog log carries written | cleared | trvanie | reason" \
  "$(grep -Eq 'freeze: written [0-9TZ:-]+ \| cleared [0-9TZ:-]+ \| trvanie [0-9]+ \|' "$(wlog)"; echo $?)"
chk "A: the script still wrote its own refusal state" "$(grep -q 'REFUSED merge in-flight' "$CUR_DIR/run/state"; echo $?)"
stop_stub

printf '\n=============== Test A-negative: the unmodified shape freezes nothing at all =================\n'
start_stub Aneg
snap "$CHANNEL" "$CUR_DIR/w.base"
env STATE_DIR="$CUR_DIR" bash "$CDRIVER" >"$CUR_DIR/run.out" 2>&1; RC=$?
witness "channel witness (Aneg)" "$CHANNEL" "$CUR_DIR/w.base"
chk "A-negative: exits 0" "$RC"
chk "A-negative: ZERO settings requests - this absence is the shipped defect the block removes" \
  "$(test "$(count_put True)" = "0" && test "$(count_put False)" = "0" && test "$(req_total)" = "0"; echo $?)"
stop_stub

printf '\n=============== Test B: the DEPLOYED path freezes, releases and records a duration ==========\n'
start_stub B
PK=deployed run_wrapper
chk "B: DEPLOYED exits 0" "$RC"
chk "B: one PUT true" "$(test "$(count_put True)" = "1"; echo $?)"
chk "B: one PUT false" "$(test "$(count_put False)" = "1"; echo $?)"
chk "B: no marker left" "$(test ! -e "$CUR_MARK"; echo $?)"
chk "B: evidence line carries a measured duration" \
  "$(grep -Eq 'freeze: written .* \| cleared .* \| trvanie [0-9]+ \|' "$(wlog)"; echo $?)"
dur="$(sed -n 's/.*trvanie \([0-9]\{1,\}\) |.*/\1/p' "$(wlog)" | head -n 1)"
chk "B: trvanie is a real number measured from FREEZE_SINCE" "$(test -n "$dur"; echo $?)"
chk "B: the DEPLOYED outcome survived" "$(grep -q 'DEPLOYED' "$CUR_DIR/run/state"; echo $?)"
stop_stub

printf '\n=============== Test B-codes: the trap preserves every named exit code (5/6/7) ==============\n'
for pk in dirty build healthfail; do
  case "$pk" in dirty) want=5 ;; build) want=6 ;; healthfail) want=7 ;; esac
  start_stub "B-$pk"
  PK="$pk" run_wrapper
  chk "B-codes: $pk keeps exit $want" "$(test "$RC" = "$want"; echo $?)"
  chk "B-codes: $pk still released the freeze" "$(test "$(count_put False)" = "1"; echo $?)"
  chk "B-codes: $pk left no marker" "$(test ! -e "$CUR_MARK"; echo $?)"
  stop_stub
done

printf '\n=============== Test O1: a marker already standing is NOT our window =====================\n'
# The arm that decides whether an orphan freeze survives: freeze_acquire must refuse to double-freeze and
# must not release what it did not author. Zero HTTP requests is the whole verdict here.
start_stub O1
mk_marker "$(marker_here)" 60 >/dev/null
marker_path="$(marker_here)"
marker_before="$(sha256sum "$marker_path" | cut -d' ' -f1)"
MAC=0 run_wrapper
chk "O1: the run still exits on the script's own path (0)" "$(test "$RC" = "0"; echo $?)"
chk "O1: ZERO settings requests - no second freeze AND no release of somebody else's" "$(test "$(req_total)" = "0"; echo $?)"
chk "O1: the log names freeze-skipped-existing-marker" "$(grep -q 'freeze-skipped-existing-marker' "$(wlog)"; echo $?)"
chk "O1: the foreign marker is byte-identical, not deleted" \
  "$(test -e "$marker_path" && test "$(sha256sum "$marker_path" | cut -d' ' -f1)" = "$marker_before"; echo $?)"
chk "O1: nothing was activated behind the refusal" "$(grep -q 'DEPLOYED' "$CUR_DIR/run/state"; test $? = 1; echo $?)"
stop_stub

printf '\n=============== Test O2: a marker taken over mid-run is not deleted and not released =========\n'
# The release's deletion witness: FREEZE_WRITER / FREEZE_PID must still name this process, or the trap
# leaves both the file and the setting alone. Writing enginePaused false here would end a window that
# belongs to another writer, which is the one direction this card must never get wrong.
start_stub O2
BRK=1 PK=deployed run_wrapper
chk "O2: the run exits on its own path" "$(test "$RC" = "0"; echo $?)"
chk "O2: this run did author its own freeze (PUT true happened)" "$(test "$(count_put True)" = "1"; echo $?)"
chk "O2: the release wrote NO enginePaused false - a foreign marker is not ours to release" \
  "$(test "$(count_put False)" = "0"; echo $?)"
chk "O2: the trap refused by name" "$(grep -q 'release refused - marker no longer names this writer' "$(wlog)"; echo $?)"
chk "O2: the foreign marker survived the exit trap" "$(test -e "$CUR_MARK"; echo $?)"
chk "O2: the surviving marker still names the foreign writer" "$(grep -q 'FREEZE_WRITER=somebody-else' "$CUR_MARK"; echo $?)"
stop_stub

printf '\n=============== Test E: the freeze could not be written => refuse, do not activate =========\n'
STUB_FAIL_PUT=1 start_stub E
PK=deployed run_wrapper
chk "E: exit 0 on the script's own freeze-write-failed refusal path" "$RC"
chk "E: the run refused instead of activating" "$(grep -q 'REFUSED freeze-write-failed' "$CUR_DIR/run/state"; echo $?)"
chk "E: no marker was created" "$(test ! -e "$CUR_MARK"; echo $?)"
chk "E: the log names freeze-write-failed" "$(grep -q 'freeze-write-failed' "$(wlog)"; echo $?)"
chk "E: NO enginePaused false anywhere - an unconfirmed freeze is not ours to release" \
  "$(test "$(count_put False)" = "0"; echo $?)"
chk "E: nothing was deployed after the failed freeze" \
  "$(test "$(grep -c 'DEPLOYED' "$CUR_DIR/run/state")" = "0"; echo $?)"
stop_stub

printf '\n=============== Test E2: PUT answered 200 but the read-back refuses => one undo PUT ========\n'
STUB_FAIL_GET=1 start_stub E2
PK=deployed run_wrapper
chk "E2: the run refused to activate" "$(grep -q 'REFUSED freeze-write-failed' "$CUR_DIR/run/state"; echo $?)"
chk "E2: the log names the unconfirmed read-back as the reason" \
  "$(grep -q 'read-back is not true' "$(wlog)"; echo $?)"
chk "E2: the undo was one PUT, not a retry storm" \
  "$(test "$(count_put False)" = "1"; echo $?)"
chk "E2: nothing was deployed after the unconfirmed freeze" \
  "$(test "$(grep -c 'DEPLOYED' "$CUR_DIR/run/state")" = "0"; echo $?)"
chk "E2: exactly one undo PUT false (a maximum of one, not zero and not many)" \
  "$(test "$(count_put False)" = "1"; echo $?)"
chk "E2: no marker" "$(test ! -e "$CUR_MARK"; echo $?)"
stop_stub

printf '\n=============== Test C: the tick releases an expired freeze (the insurance fires) ============\n'
STUB_PAUSED=true start_stub C
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
chk "C: tick exits 0" "$RC"
chk "C: tick wrote enginePaused false" "$(test "$(count_put False)" = "1"; echo $?)"
chk "C: marker deleted" "$(test ! -e "$CUR_MARK"; echo $?)"
chk "C: exactly ONE operator message" "$(test "$(count_post)" = "1"; echo $?)"
chk "C: addressed to the dashboard user as agent-to-user" \
  "$(grep -q '"toId": "dashboard", "toType": "user", "type": "agent-to-user"' "$REQ_LOG"; echo $?)"
chk "C: notify stamp holds the key that was reported" "$(grep -q '|released$' "$CUR_DIR/notify-stamp"; echo $?)"
chk "C: the message names the age, FREEZE_SINCE and FREEZE_FOR" \
  "$(grep -q 'FREEZE_SINCE=' "$REQ_LOG" && grep -q 'FREEZE_FOR=D-0099' "$REQ_LOG" && grep -q '3600' "$REQ_LOG"; echo $?)"
stop_stub

printf '\n=============== Test D: WITHOUT A MARKER the tick touches nothing (the required negative) ===\n'
start_stub D
run_tick "$(marker_here)" 2700
chk "D: exits 0 with no marker present" "$RC"
chk "D: NO PUT enginePaused at all - an operator's hand freeze survives" \
  "$(test "$(count_put True)" = "0" && test "$(count_put False)" = "0"; echo $?)"
chk "D: not even a settings read - no intervention without a marker" "$(test "$(req_total)" = "0"; echo $?)"
chk "D: no notify stamp created" "$(test ! -e "$CUR_DIR/notify-stamp"; echo $?)"
chk "D: no log noise" "$(test ! -s "$CUR_DIR/tick.log"; echo $?)"
stop_stub

printf '\n=============== Test F: an unexpired marker is left alone ====================================\n'
start_stub F
mk_marker "$(marker_here)" 5 >/dev/null
run_tick "$(marker_here)" 2700
chk "F: no PUT while the age is under the bound" "$(test "$(count_put False)" = "0"; echo $?)"
chk "F: marker intact" "$(test -e "$CUR_MARK"; echo $?)"
chk "F: no message" "$(test "$(count_post)" = "0"; echo $?)"
stop_stub

printf '\n=============== Test G-i: settings unreadable (503 engine-starting) => fail-closed =========\n'
STUB_PAUSED=true STUB_FAIL_GET=1 start_stub G1
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
chk "G-i: nothing PUT while the live value is unreadable" "$(test "$(count_put False)" = "0"; echo $?)"
chk "G-i: marker kept" "$(test -e "$CUR_MARK"; echo $?)"
chk "G-i: operator told once" "$(test "$(count_post)" = "1"; echo $?)"
chk "G-i: stamp records the unreadable report" "$(grep -q '|unreadable$' "$CUR_DIR/notify-stamp"; echo $?)"
stop_stub

printf '\n=============== Test G-ii: FREEZE_SINCE that is not a date is named, not silenced =========\n'
STUB_PAUSED=true start_stub G2
mk_marker "$(marker_here)" 0 "jablko" >/dev/null
run_tick "$(marker_here)" 2700
chk "G-ii: no PUT for an unclassifiable age" "$(test "$(count_put False)" = "0"; echo $?)"
chk "G-ii: marker kept" "$(test -e "$CUR_MARK"; echo $?)"
chk "G-ii: exactly one message" "$(test "$(count_post)" = "1"; echo $?)"
chk "G-ii: the message names the value as an invalid date" "$(grep -q 'neplatny datum' "$REQ_LOG"; echo $?)"
stop_stub

printf '\n=============== Test G-iii: expired but the live value is already false ====================\n'
start_stub G3
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
chk "G-iii: marker removed" "$(test ! -e "$CUR_MARK"; echo $?)"
chk "G-iii: the run says expired-already-unfrozen" "$(grep -q 'expired-already-unfrozen' "$CUR_DIR/tick.log"; echo $?)"
chk "G-iii: NO message about a freeze that is not happening" "$(test "$(count_post)" = "0"; echo $?)"
chk "G-iii: no PUT was needed" "$(test "$(count_put False)" = "0"; echo $?)"
stop_stub

printf '\n=============== Test H: repetition sends no second message ===================================\n'
STUB_PAUSED=true start_stub H
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
posts_after_first="$(count_post)"
run_tick "$(marker_here)" 2700
chk "H: the second run exits 0 although the marker is already gone" "$(test "$RC" = "0"; echo $?)"
chk "H: exactly one message across two runs" "$(test "$posts_after_first" = "1" && test "$(count_post)" = "1"; echo $?)"
chk "H: only one PUT false across two runs" "$(test "$(count_put False)" = "1"; echo $?)"
stop_stub

printf '\n=============== Test H2: a failed release keeps the marker and stays at one message ========\n'
STUB_FAIL_PUT=1 STUB_PAUSED=true start_stub H2
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
chk "H2: marker kept when the release cannot be verified (a later tick retries)" \
  "$(test -e "$CUR_MARK"; echo $?)"
chk "H2: one message after the first failed round" "$(test "$(count_post)" = "1"; echo $?)"
run_tick "$(marker_here)" 2700
chk "H2: the second failed round adds NO second message (the stamp, not the marker, decides)" \
  "$(test "$(count_post)" = "1"; echo $?)"
stop_stub

printf '\n=============== Test T: a 401 walks the token ladder and names the source that worked ======\n'
start_stub T
ENV_TOKEN="bogus-candidate-not-a-token" TOKSRC="env,file" PK=deployed run_wrapper
chk "T: the freeze ultimately succeeded" "$(test "$(count_put True)" = "1"; echo $?)"
chk "T: the log says which source authenticated" "$(grep -q 'authenticated through token source file' "$(wlog)"; echo $?)"
chk "T: the bogus candidate was rejected once, named by source and not by value" \
  "$(grep -q '401 from token source env' "$(wlog)" && ! grep -q 'bogus-candidate' "$(wlog)"; echo $?)"
stop_stub

printf '\n=============== Test I: the channel writer is fenced and the witness is sensitive =========\n'
STUB_PAUSED=true start_stub I
mk_marker "$(marker_here)" 3600 >/dev/null
run_tick "$(marker_here)" 2700
chk "I: the tick never reached its debt half - no TICK -> DEPLOYER - REQUEST could be filed" \
  "$(test ! -e "$CUR_DIR/debt-half-ran"; echo $?)"
start_stub I2
PK=deployed run_wrapper
chk "I: the wrapper run left the witnessed channel untouched too" \
  "$(cmp -s "$CUR_DIR/w.base" "$OUT/witness-now.txt"; echo $?)"
chk "I: no new channel record exists in the mirror" \
  "$(test "$(grep -c 'TICK -> DEPLOYER' "$CHANNEL/HANDOFF.md")" = "1"; echo $?)"
chk "I: the pre-existing .lock and .tmp were left in place, not cleaned up" \
  "$(test -e "$CHANNEL/.lock" && test -e "$CHANNEL/HANDOFF.md.tmp"; echo $?)"
snap "$CHANNEL" "$OUT/channel.baseline"
printf '## D-0099 - injected by the sensitivity self-test\n' >>"$CHANNEL/HANDOFF.md"
snap "$CHANNEL" "$OUT/channel.mutated"
chk "I-sensitivity: the witness notices an appended record on the active log" \
  "$(cmp -s "$OUT/channel.baseline" "$OUT/channel.mutated"; test $? = 1; echo $?)"
printf '## D-0099 - injected by the sensitivity self-test\n' >>"$CHANNEL/HANDOFF-archive-202611.md"
snap "$CHANNEL" "$OUT/channel.mutated2"
chk "I-sensitivity: a rotation sibling is inside the witness" \
  "$(cmp -s "$OUT/channel.mutated" "$OUT/channel.mutated2"; test $? = 1 && grep -q 'HANDOFF-archive' "$OUT/channel.baseline"; echo $?)"
printf '## D-0099 - injected by the sensitivity self-test\n' >>"$CHANNEL/HANDOFF.md.tmp"
snap "$CHANNEL" "$OUT/channel.mutated3"
chk "I-sensitivity: the pre-existing HANDOFF.md.tmp is inside the witness" \
  "$(cmp -s "$OUT/channel.mutated2" "$OUT/channel.mutated3"; test $? = 1 && grep -q 'HANDOFF.md.tmp' "$OUT/channel.baseline"; echo $?)"
stop_stub
stop_stub

printf '\n=============== Static checks over both delivered blocks ===================================\n'
# Addresses only: the check parses the URL each curl actually targets, so prose that NAMES a forbidden
# lever (as the header comments do, to explain why it is forbidden) cannot trip it.
# The freeze block hard-codes its one URL; the tick passes its path as an argument, so the audit reads
# the call sites. Either way the question is the same: which endpoint does this code actually address?
freeze_addresses_only_settings() {
  test "$(grep -v '^[[:space:]]*#' "$1" | grep -F '"$DFZ_API' | grep -vF '/api/settings' | wc -l | tr -d ' ')" = "0"
}
tick_addresses_only_authorized() {
  test "$(grep -v '^[[:space:]]*#' "$1" \
    | grep -oE 'dfzt_api [^ )"]+' \
    | grep -vE '^dfzt_api /api/(settings|messages)$' \
    | wc -l | tr -d ' ')" = "0"
}
freeze_addresses_only_settings "$BLOCK"
chk "freeze block addresses exactly one endpoint, /api/settings - never projects/:id/pause" "$?"
tick_addresses_only_authorized "$TICK"
chk "every tick call site addresses /api/settings or /api/messages - never a pause lever" "$?"
no_match '^[[:space:]]*(source|\.)[[:space:]].*DFZ_STATE' "$BLOCK" "$TICK"
chk "the marker file is never sourced (parsed with sed only)" "$?"
no_match 'systemctl|pkill|(^|[^a-z])kill ' "$BLOCK" "$TICK"
chk "neither block calls systemctl, kill or pkill" "$?"
chk "every curl call in the freeze block carries --max-time" \
  "$(test "$(grep -v '^[[:space:]]*#' "$BLOCK" | grep -c 'curl -s')" = "$(grep -v '^[[:space:]]*#' "$BLOCK" | grep -c 'curl -s --max-time')"; echo $?)"
chk "every curl call in the tick block carries --max-time" \
  "$(test "$(grep -v '^[[:space:]]*#' "$TICK" | grep -c 'curl -s')" = "$(grep -v '^[[:space:]]*#' "$TICK" | grep -c 'curl -s --max-time')"; echo $?)"
chk "both blocks share the same defaults for API, DEPLOY_FREEZE_STATE and FREEZE_TTL_S" \
  "$(grep -q 'DFZ_TTL_S="\${FREEZE_TTL_S:-2700}"' "$BLOCK" && grep -q 'DFZ_TTL_S="\${FREEZE_TTL_S:-2700}"' "$TICK" && \
    grep -q 'DFZ_STATE="\${DEPLOY_FREEZE_STATE:-/home/schindler/fusion-watchdogs/deploy-freeze/state}"' "$BLOCK" && \
    grep -q 'DFZ_STATE="\${DEPLOY_FREEZE_STATE:-/home/schindler/fusion-watchdogs/deploy-freeze/state}"' "$TICK" && \
    grep -q 'DFZ_API="\${API:-http://127.0.0.1:4040}"' "$BLOCK" && \
    grep -q 'DFZ_API="\${API:-http://127.0.0.1:4040}"' "$TICK"; echo $?)"
bash -n "$BLOCK";   chk "bash -n on the freeze block" "$?"
bash -n "$TICK";    chk "bash -n on the tick block" "$?"
bash -n "$WDRIVER"; chk "bash -n on the wrapper model" "$?"
bash -n "$TDRIVER"; chk "bash -n on the tick model" "$?"

# The reply-fields block is a third subject with its own shims (a fake systemctl, a fake board), and it is the
# only writer of the `engine:` and `oproti procesu:` figures. Run it here so `bash run-tests.sh` still means
# "every delivered deploy block was exercised", and let its exit code count as one case of this run.
bash "$HERE/run-reply-fields-tests.sh"; chk "the reply-fields block measures the engine figures it claims" "$?"

printf '\n===============================================================================================\n'
printf 'RESULT  PASS=%s  FAIL=%s\n' "$pass" "$fail"
[ "$fail" = "0" ] || exit 1
