#!/usr/bin/env bash
# shellcheck disable=SC2015,SC2030,SC2031,SC2317  # `A && ok || bad` is the assertion idiom throughout;
# every case runs its writer inside a subshell on purpose so one case cannot leak env into the next; the
# EXIT trap that reaps the board stub is reached by the shell, not by a branch shellcheck can follow.
# RUFU-1204 harness for the reply-fields block. Every verdict is derived from the composed bytes and
# from on-disk state — the repo checker's own verdict over the composed record is the primary witness,
# never what the block claims about itself.
#
# Nothing here binds, probes, freezes or kills :4040. The board figure is measured against a stub that
# binds 127.0.0.1 with port 0 and prints its own port, and the whole run talks only to that port. The
# real channel is never opened: every path the block reads is overridden at the block's own override
# name, and the final case asserts the real channel's bytes are untouched by the run.
#
#   bash docs/deploy/tests/reply-fields-run-tests.sh            # all cases
#   bash docs/deploy/tests/reply-fields-run-tests.sh --help     # this file's contract
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"          # docs/deploy
REPO="$(cd "$ROOT/../.." && pwd)"       # repository root, where the checker lives
BLOCK="$ROOT/fusion-handoff-reply-fields-block.sh"
CHECKER="$REPO/scripts/check-deploy-handoff-replies.mjs"
OUT="$HERE/out"

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  sed -n '2,14p' "$0"
  exit 0
fi

for required in "$BLOCK" "$CHECKER"; do
  if [ ! -r "$required" ]; then
    printf 'ABORT  harness subject is not readable: %s\n' "$required"
    printf 'ABORT  refusing to report a verdict over a missing block.\n'
    exit 2
  fi
done
if ! command -v node >/dev/null 2>&1; then
  printf 'ABORT  node is required: the checker is the witness for the field-presence cases.\n'
  exit 2
fi

pass=0
fail=0
ok()  { printf '  PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  FAIL  %s\n' "$1"; fail=$((fail + 1)); }
chk() { if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }

rm -rf "$OUT"
mkdir -p "$OUT/channel" "$OUT/state" "$OUT/fakebin" "$OUT/evidence" "$OUT/verify"

# The run must be timezone-deterministic: the fake engine timestamp and the artifact mtime are compared
# as instants, and a non-UTC local zone would shift one side of that comparison.
export TZ=UTC
export DEPLOY_FREEZE_CURL_MAX_TIME=5

# --- the measured world --------------------------------------------------------------------------------

# A real git checkout, so M1 is a real 40-hex HEAD and not a literal the harness agrees with.
export FAKE_REPO="$OUT/repo"
mkdir -p "$FAKE_REPO/packages/cli/dist"
git -C "$FAKE_REPO" init -q 2>/dev/null
git -C "$FAKE_REPO" config user.email harness@example.invalid
git -C "$FAKE_REPO" config user.name "reply-fields harness"
printf 'artifact\n' >"$FAKE_REPO/packages/cli/dist/bin.js"
printf 'tracked\n' >"$FAKE_REPO/README.md"
git -C "$FAKE_REPO" add -A >/dev/null 2>&1
git -C "$FAKE_REPO" commit -qm "harness fixture" >/dev/null 2>&1
FAKE_HEAD="$(git -C "$FAKE_REPO" rev-parse HEAD 2>/dev/null || true)"

ENGINE_START_EPOCH=$(( $(date +%s) - 7200 ))
export FAKE_ENGINE_PID=424242
export ENGINE_START_EPOCH

# The only systemctl the run may see. It answers the block's ACTUAL query —
# `systemctl [--user] show <unit> -p MainPID -p ExecMainStartTimestamp` — with Key=Value lines read by
# property name (RUFU-1300), and nothing else, so the block cannot accidentally talk to the real init
# system from a test. The previous shim answered positionally and did not tolerate the `--user` scope
# argument, so every composed answer carried `engine: ABSENT:engine-pid-unreadable` followed by prose the
# checker cannot read as an absence — the pre-existing red this repair removes.
cat >"$OUT/fakebin/systemctl" <<'SHIM'
#!/usr/bin/env bash
want_show=0; want_pid=0; want_start=0
for arg in "$@"; do
  case "$arg" in
    show) want_show=1 ;;
    MainPID) want_pid=1 ;;
    ExecMainStartTimestamp) want_start=1 ;;
  esac
done
if [ "$want_show" = "1" ] && [ "$want_pid" = "1" ] && [ "$want_start" = "1" ]; then
  printf 'MainPID=%s\n' "$FAKE_ENGINE_PID"
  printf 'ExecMainStartTimestamp=%s\n' "$(date -u -d "@$ENGINE_START_EPOCH" +'%Y-%m-%d %H:%M:%S')"
fi
exit 0
SHIM
chmod +x "$OUT/fakebin/systemctl"
export PATH="$OUT/fakebin:$PATH"

# The board stub binds port 0 and prints the port it got. /api/health is the real response shape.
BOARD_PID=""
if command -v python3 >/dev/null 2>&1; then
  python3 - "$OUT/board-port" <<'PY' >"$OUT/board.log" 2>&1 &
import http.server, json, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({
            "status": "ok",
            "database": {"healthy": True},
            "engine": {"available": True},
            "version": "harness",
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a):
        pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
with open(sys.argv[1], "w") as fh:
    fh.write(str(server.server_port))
server.serve_forever()
PY
  BOARD_PID=$!
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    [ -s "$OUT/board-port" ] && break
    sleep 0.2
  done
fi
if [ -s "$OUT/board-port" ]; then
  export DHT_BOARD_PORT
  DHT_BOARD_PORT="$(cat "$OUT/board-port")"
  ok "board stub listening on 127.0.0.1:$DHT_BOARD_PORT (never :4040)"
else
  bad "board stub never reported a port; the board figure would go unmeasured"
fi

cleanup() {
  if [ -n "$BOARD_PID" ]; then
    kill "$BOARD_PID" 2>/dev/null
  fi
}
trap cleanup EXIT

# The channel mirror. The real directory is outside this session's worktree boundary and the guide
# forbids writing to it from a card, so the harness witnesses a mirror of the same file family.
REQUEST_STAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
write_channel() {
  local tgt="${1:-${FAKE_HEAD:-unknown}}"
  printf '## D-0101 - %s - TICK -> DEPLOYER - REQUEST\n- state: OPEN\n- action: DEPLOY\n- measured-at-claim: %s\n- target: %s\n' \
    "$REQUEST_STAMP" "$REQUEST_STAMP" "$tgt" >"$OUT/channel/HANDOFF.md"
}
write_channel

# The live channel's fingerprint, taken before any case runs. Reading it is legitimate — the checker
# reads it too — writing to it from a card is what the guide forbids, so the run proves by measurement
# that it left the real bytes alone instead of asserting it from a grep over its own strings.
LIVE_CHANNEL="${HOME}/git/Fusion/.fusion/deploy-handoff"
live_fingerprint() {
  [ -d "$LIVE_CHANNEL" ] || return 1
  # Every regular file in the channel, not just the logs: the CEO side's last-read marker
  # (CEO-LAST-READ) and the per-record claim state live in the same directory, and a writer block that
  # quietly advanced the operator's read pointer or stamped a claim is exactly the damage this proof
  # exists to catch. The lock file and in-flight temp files are excluded because they are transport,
  # not evidence, and a lock touched by another lane is not this run's fault.
  find "$LIVE_CHANNEL" -maxdepth 2 -type f ! -name '.lock' ! -name '*.tmp.*' -print0 2>/dev/null \
    | LC_ALL=C sort -z | xargs -0 sha256sum 2>/dev/null | sha256sum | cut -d' ' -f1
}
LIVE_BEFORE="$(live_fingerprint || echo unreadable)"

# --- composition driver --------------------------------------------------------------------------------

# Sources the block exactly the way pasting Part A into a host writer does, composes the answer for
# D-0101, and prints the record body a writer would append. `refusal=1` prints the documented fallback
# shape a writer composes when dhr_compose_reply_fields refuses.
compose() {
  local mode="${1:-answer}"
  (
    set -euo pipefail
    export DHT_HANDOFF_CHANNEL="$OUT/channel"
    export DHT_HANDOFF_STATE_DIR="$OUT/state"
    export DEPLOY_MAIN_REPO="$FAKE_REPO"
    export DHT_ENGINE_UNIT=fake-engine.service
    export DEPLOY_FREEZE_STATE="$OUT/marker/state"
    export DHT_FREEZE_EVIDENCE="$OUT/evidence/watchdog.log"
    export DHT_FREEZE_JOURNAL_UNIT=""
    export DHT_RECORD_TTL_S="${CASE_TTL_S:-86400}"
    export DHT_LOCK_WAIT_S="${CASE_LOCK_WAIT_S:-10}"
    # shellcheck disable=SC1090
    source "$BLOCK"
    dhr_refuse=""
    if out="$(dhr_compose_reply_fields D-0101 D-0101 2>/dev/null)"; then
      eval "$out"
    else
      eval "$out" || true
      printf 'REFUSE=%s\n' "${dhr_refuse:-unknown}"
      [ "$mode" = "fallback" ] || exit 3
      # The documented refusal shape: the same declared code in both boundaries and in every figure,
      # because a skipped figure is silence and silence is not a refusal. This mirrors the paste
      # instruction at the end of the block, so the harness proves that instruction is checker-valid.
      dhr_code="${dhr_refuse:-claim-expired}"
      DHR_FREEZE_LINE="- freeze: written=$(dhr_absent "$dhr_code") cleared=$(dhr_absent "$dhr_code") duration=- age=- stale=no via=enginePaused-settings"
      DHR_FREEZE_EVIDENCE_LINE="- freeze-absence-evidence: $(dhr_utc) writer=$DHT_WRITER S1=refused:$dhr_code S2=refused:$dhr_code S3=refused:$dhr_code"
      DHR_MEASURED_BLOCK="- measured:
  - prod HEAD: $(dhr_absent "$dhr_code")
  - build: $(dhr_absent "$dhr_code")
  - engine: $(dhr_absent "$dhr_code")
  - board: $(dhr_absent "$dhr_code")
  - oproti procesu: $(dhr_absent "$dhr_code")
  - cas merania: $(dhr_utc)"
    fi
    printf '## D-0101R - %s - DEPLOYER -> CEO - DEPLOYED\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf -- '- state: CLOSED\n'
    printf -- '- action: DEPLOY\n'
    printf -- '- target: %s\n' "${FAKE_HEAD:-unknown}"
    printf '%s\n' "$DHR_FREEZE_LINE"
    if [ -n "$DHR_FREEZE_EVIDENCE_LINE" ]; then
      printf '%s\n' "$DHR_FREEZE_EVIDENCE_LINE"
    fi
    printf '%s\n' "$DHR_MEASURED_BLOCK"
    printf -- '- notes: ReplyFieldsHarness\n'
  )
}

# Verify a composed record. The board figure is judged against the stub's real port, never against
# :4040, because nothing in this harness may bind, probe or kill the reserved production port.
# Records a boundary the way the paste instructions tell a writer to at claim and at release, so S1 has
# a real state file to read back.
record_instant() {
  (
    set -euo pipefail
    export DHT_HANDOFF_CHANNEL="$OUT/channel" DHT_HANDOFF_STATE_DIR="$OUT/state"
    export DEPLOY_MAIN_REPO="$FAKE_REPO" DHT_ENGINE_UNIT=fake-engine.service
    export DEPLOY_FREEZE_STATE="$OUT/marker/state" DHT_FREEZE_EVIDENCE="$OUT/evidence/watchdog.log"
    export DHT_FREEZE_JOURNAL_UNIT=""
    # shellcheck disable=SC1090
    source "$BLOCK"
    dhr_record_freeze_instant D-0101 "$1"
  )
}

verify() {
  local name="$1" body="$2"
  local file="$OUT/verify/$name.md"
  printf '%s\n' "$body" >"$file"
  node "$CHECKER" "$file" --since 2000-01-01T00:00:00Z --board-port "${DHT_BOARD_PORT:-4040}" \
    >"$OUT/verify/$name.out" 2>&1
  printf '%s' "$?" >"$OUT/verify/$name.code"
}
code_of() { cat "$OUT/verify/$1.code"; }
findings_of() { cat "$OUT/verify/$1.out"; }

printf '\nCase A  a composed DEPLOY answer satisfies the checker outright\n'
# The artifact is older than the process start, which is the state a deploy that took effect leaves.
# The opposite state is what Case H measures.
touch -d "@$(( ENGINE_START_EPOCH - 600 ))" "$FAKE_REPO/packages/cli/dist/bin.js"
record_instant written
sleep 1
record_instant cleared
A_BODY="$(compose answer)"
[ -n "$A_BODY" ] && printf '%s\n' "$A_BODY" >"$OUT/A.txt"
verify A "$A_BODY"
chk "checker exits 0 over the composed answer" "$(code_of A)"
case "$A_BODY" in
  *"freeze: written=2"*) ok "freeze line carries a written instant" ;;
  *) bad "freeze line carries no written instant: $(printf '%s' "$A_BODY" | grep -m1 'freeze' || echo none)" ;;
esac
printf '%s' "$A_BODY" | grep -qE 'freeze: written=[0-9T:-]+Z cleared=[0-9T:-]+Z duration=[0-9]+ age=- stale=no via=(enginePaused-settings|expiry-tick)$' \
  && ok "S1 answers both boundaries as ISO instants, with a duration and no open-window age" \
  || bad "the S1 freeze line is wrong: $(printf '%s' "$A_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$A_BODY" | grep -q 'freeze-absence-evidence' && bad "a complete answer carries an absence companion" \
  || ok "a complete answer carries no absence companion"
for token in "prod HEAD" "build:" "engine:" "board:" "oproti procesu:" "cas merania:"; do
  printf '%s' "$A_BODY" | grep -q -- "$token" && ok "figure $token present" || bad "figure $token missing"
done
printf '%s' "$A_BODY" | grep -qF "$FAKE_HEAD" && ok "prod HEAD is the real 40-hex HEAD of the fixture repo" \
  || bad "prod HEAD is not the fixture HEAD"
printf '%s' "$A_BODY" | grep -qE 'oproti procesu: čerstvý' && ok "M5 says čerstvý for an artifact older than the process" \
  || bad "M5 did not read čerstvý: $(printf '%s' "$A_BODY" | grep -m1 'oproti' || echo none)"
# RUFU-1306: the prod HEAD figure carries a COMPUTED containment verdict, never the equality label.
printf '%s' "$A_BODY" | grep -q 'obsahuje target:' \
  && ok "the prod HEAD figure carries a containment verdict (obsahuje target:)" \
  || bad "the prod HEAD figure carries no containment verdict"
if printf '%s' "$A_BODY" | grep -q 'zhoda s targetom'; then bad "the equality label is back in a composed answer"; else ok "no composed answer carries the equality label"; fi
printf '%s' "$A_BODY" | grep -qE "obsahuje target: $FAKE_HEAD ANO, lag 0" \
  && ok "target equal to prod HEAD composes ANO with lag 0 (self-ancestor)" \
  || bad "the self-ancestor case did not compose ANO lag 0: $(printf '%s' "$A_BODY" | grep -m1 'prod HEAD' || echo none)"

printf '\nCase B  no evidence and no marker: the named absence, never a blank and never a number\n'
rm -f "$OUT/marker/state" "$OUT/evidence/watchdog.log" "$OUT/state/D-0101"
B_BODY="$(compose answer)"
verify B "$B_BODY"
chk "an honest absence still passes the checker" "$(code_of B)"
printf '%s' "$B_BODY" | grep -qE 'freeze: written=ABSENT:marker-missing cleared=ABSENT:marker-missing' \
  && ok "both boundaries name marker-missing" \
  || bad "boundaries are not the named absence: $(printf '%s' "$B_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$B_BODY" | grep -q 'freeze-absence-evidence:' \
  && ok "the companion line names the sources tried" \
  || bad "no freeze-absence-evidence line was written"
printf '%s' "$B_BODY" | grep -A1 'freeze-absence-evidence' | grep -qE 'S1=.*S2=.*S3=' \
  && ok "all three sources appear in the companion line" \
  || bad "the companion line does not name S1, S2 and S3"

printf '\nCase C  S2 is the freeze owner log line, and its cleared instant is copied, not re-derived\n'
NOW_EPOCH="$(date +%s)"
OWNER_WRITTEN="$(date -u -d "@$(( NOW_EPOCH - 1500 ))" +%Y-%m-%dT%H:%M:%SZ)"
OWNER_CLEARED="$(date -u -d "@$(( NOW_EPOCH - 420 ))" +%Y-%m-%dT%H:%M:%SZ)"
printf '%s freeze: written %s | cleared %s | trvanie 1080 | cestou: PUT /api/settings enginePaused | for D-0101\n' \
  "$OWNER_WRITTEN" "$OWNER_WRITTEN" "$OWNER_CLEARED" >"$OUT/evidence/watchdog.log"
# A hostile mtime: if the block ever substituted a file timestamp for a boundary, this is what it would
# produce, and the assertion below is what catches it.
touch -d "@$(( NOW_EPOCH - 99999 ))" "$OUT/evidence/watchdog.log"
C_BODY="$(compose answer)"
verify C "$C_BODY"
chk "an S2-composed answer passes the checker" "$(code_of C)"
printf '%s' "$C_BODY" | grep -qF "written=$OWNER_WRITTEN" && ok "written is the owner's instant" \
  || bad "written is not the owner's instant: $(printf '%s' "$C_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$C_BODY" | grep -qF "cleared=$OWNER_CLEARED" && ok "cleared is the owner's instant" \
  || bad "cleared is not the owner's instant"
printf '%s' "$C_BODY" | grep -q 'duration=1080' && ok "duration agrees with the two instants the owner reported" \
  || bad "duration does not match the owner's instants"
HOSTILE_ISO="$(date -u -d "@$(( NOW_EPOCH - 99999 ))" +%Y-%m-%dT%H:%M:%SZ)"
printf '%s' "$C_BODY" | grep -qF "$HOSTILE_ISO" && bad "a file timestamp leaked into the freeze line" \
  || ok "no file timestamp appears anywhere in the freeze line (no ctime substitution)"
printf '%s' "$C_BODY" | grep -q 'via=enginePaused-settings$' && ok "a window the settings lever froze says enginePaused-settings" \
  || bad "the line does not name the freezing mechanism: $(printf '%s' "$C_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$C_BODY" | grep -q 'freeze-absence-evidence' && bad "a copied boundary is not an absence and must not claim one" \
  || ok "a copied boundary carries no absence companion"

# The tick's own line is the other S2 shape, and it is the only one that names the insurance bound.
printf '%s freeze-expiry: expired freeze (age 2880 s, bound 2700, written %s, for D-0101) -> nezachovane, cleared: NONE - poistka ticku\n' \
  "$OWNER_WRITTEN" "$OWNER_WRITTEN" >"$OUT/evidence/watchdog.log"
C2_BODY="$(compose answer)"
verify C2 "$C2_BODY"
chk "a tick-copied answer passes the checker" "$(code_of C2)"
printf '%s' "$C2_BODY" | grep -q 'cleared=NONE' && printf '%s' "$C2_BODY" | grep -q 'via=expiry-tick$' \
  && ok "the tick's line yields an open cleared plus via=expiry-tick, so the two S2 shapes are distinguishable" \
  || bad "the tick shape did not survive composition: $(printf '%s' "$C2_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$C2_BODY" | grep -q 'stale=yes' && ok "an age past the bound carried in the owner's own words stays flagged" \
  || bad "the tick's stale age was not flagged: $(printf '%s' "$C2_BODY" | grep -m1 freeze || echo none)"

printf '\nCase D  an open window past the insurance bound says stale=yes\n'
rm -f "$OUT/evidence/watchdog.log" "$OUT/state/D-0101"
mkdir -p "$OUT/marker"
OPEN_SINCE="$(date -u -d "@$(( $(date +%s) - 3000 ))" +%Y-%m-%dT%H:%M:%SZ)"
printf 'FREEZE_SINCE=%s\nFREEZE_FOR=D-0101\nFREEZE_WRITER=redeploy-on-landing\nFREEZE_PID=4242\nFREEZE_TTL_S=2700\n' \
  "$OPEN_SINCE" >"$OUT/marker/state"
D_BODY="$(compose answer)"
verify D "$D_BODY"
chk "an open-window answer passes the checker" "$(code_of D)"
printf '%s' "$D_BODY" | grep -qF "written=$OPEN_SINCE cleared=NONE" \
  && ok "S3 yields written plus cleared=NONE, never a cleared instant" \
  || bad "S3 shape wrong: $(printf '%s' "$D_BODY" | grep -m1 freeze || echo none)"
printf '%s' "$D_BODY" | grep -q 'stale=yes' && ok "an age past the bound is reported as stale" \
  || bad "the stale flag did not follow the age: $(printf '%s' "$D_BODY" | grep -m1 freeze || echo none)"

printf '\nCase E  a claim older than the TTL refuses instead of answering\n'
export CASE_TTL_S=60
printf '## D-0101 - %s - TICK -> DEPLOYER - REQUEST\n- state: OPEN\n- action: DEPLOY\n- measured-at-claim: %s\n' \
  "2020-01-01T00:00:00Z" "2020-01-01T00:00:00Z" >"$OUT/channel/HANDOFF.md"
E_BEFORE="$(cat "$OUT/channel/HANDOFF.md")"
E_OUT="$(compose fallback)"
E_AFTER="$(cat "$OUT/channel/HANDOFF.md")"
unset CASE_TTL_S
write_channel
if printf '%s' "$E_OUT" | grep -q 'REFUSE=claim-expired'; then
  ok "the refusal names claim-expired"
else
  bad "no claim-expired refusal: $(printf '%s' "$E_OUT" | head -n 1)"
fi
printf '%s' "$E_OUT" | grep -q 'written=ABSENT:claim-expired' \
  && ok "the fallback a writer composes on refusal still names the reason" \
  || bad "the fallback hides the refusal: $(printf '%s' "$E_OUT" | grep -m1 freeze || echo none)"
# A refusal must stay checker-valid, or the protocol would tell writers to answer with a shape the
# auditor rejects. The REFUSE= line is harness-only chatter, so it is dropped before the record is judged.
printf '%s\n' "$E_OUT" | tail -n +2 >"$OUT/verify/E.txt"
node "$CHECKER" "$OUT/verify/E.txt" --since 2000-01-01T00:00:00Z --board-port "${DHT_BOARD_PORT:-4040}" \
  >"$OUT/verify/E.out" 2>&1
E_CODE=$?
[ "$E_CODE" = "0" ] && ok "the refusal-shaped answer passes the checker" \
  || bad "a refused answer is checker-invalid: $(head -n 4 "$OUT/verify/E.out" | tr '\n' ' ')"
printf '%s' "$E_OUT" | grep -q 'freeze-absence-evidence:' \
  && ok "the refusal names the sources it refused to read" \
  || bad "no absence companion on the refusal"
for token in "build:" "engine:" "board:" "oproti procesu:" "cas merania:"; do
  printf '%s' "$E_OUT" | grep -q -- "$token" && ok "refusal carries figure $token" \
    || bad "refusal omits figure $token, which the checker counts as a missing figure"
done
[ "$E_BEFORE" = "$E_AFTER" ] && ok "the channel bytes are untouched by a refused claim" \
  || bad "a refused claim still wrote to the channel"

printf '\nCase F  a marker this writer did not author lends the answer no instant\n'
printf 'FREEZE_SINCE=%s\nFREEZE_FOR=D-somebody-else\nFREEZE_WRITER=operator-hand-freeze\nFREEZE_PID=1\n' \
  "$OPEN_SINCE" >"$OUT/marker/state"
F_BODY="$(compose answer)"
verify F "$F_BODY"
chk "the foreign-marker answer still passes the checker" "$(code_of F)"
printf '%s' "$F_BODY" | grep -qF "written=$OPEN_SINCE" && bad "a foreign marker's instant was copied" \
  || ok "the foreign marker's instant appears nowhere in the answer"
printf '%s' "$F_BODY" | grep -q 'foreign-writer=operator-hand-freeze' \
  && ok "the companion line names the foreign writer it refused" \
  || bad "the companion line does not name the refusal: $(printf '%s' "$F_BODY" | grep -m1 absence || echo none)"
printf '%s' "$F_BODY" | grep -qF 'written=ABSENT:not-this-writer' \
  && ok "the absence code says the window belongs to someone else, not that the marker is missing" \
  || bad "the code misnames the refusal: $(printf '%s' "$F_BODY" | grep -m1 freeze || echo none)"

printf '\nCase F2  a marker authored by this writer but raised for another request lends nothing either\n'
# The marker the real freeze block writes always carries FREEZE_FOR=<request id>, so the target has to
# be compared too: an earlier draft matched only the author name and would have credited whichever
# answer happened to be composed while a neighbour's window was open.
printf 'FREEZE_SINCE=%s\nFREEZE_FOR=D-9999\nFREEZE_WRITER=redeploy-on-landing\nFREEZE_PID=4242\n' \
  "$OPEN_SINCE" >"$OUT/marker/state"
F2_BODY="$(compose answer)"
verify F2 "$F2_BODY"
chk "the foreign-target answer still passes the checker" "$(code_of F2)"
printf '%s' "$F2_BODY" | grep -qF "written=$OPEN_SINCE" && bad "another request's window was copied into this answer" \
  || ok "the other request's instant appears nowhere in the answer"
printf '%s' "$F2_BODY" | grep -qF 'written=ABSENT:not-this-writer' \
  && ok "the same code covers both shapes of a window that is not this one" \
  || bad "the target refusal did not name itself: $(printf '%s' "$F2_BODY" | grep -m1 freeze || echo none)"

printf '\nCase G  a held channel lock refuses and leaves no litter\n'
write_channel
rm -f "$OUT/marker/state"
mkdir -p "$OUT/channel/.lock"
export CASE_LOCK_WAIT_S=1
G_ERR="$( (
  set -uo pipefail
  export DHT_HANDOFF_CHANNEL="$OUT/channel" DHT_HANDOFF_STATE_DIR="$OUT/state"
  export DEPLOY_MAIN_REPO="$FAKE_REPO" DHT_ENGINE_UNIT=fake-engine.service
  export DEPLOY_FREEZE_STATE="$OUT/marker/state" DHT_FREEZE_EVIDENCE="$OUT/evidence/watchdog.log"
  export DHT_LOCK_WAIT_S=1
  # shellcheck disable=SC1090
  source "$BLOCK"
  dhr_record_state D-0101 $'## D-0101 - 2020-01-01T00:00:00Z - TICK -> DEPLOYER - REQUEST\n- state: ANSWERED\n'
) 2>&1 )"
G_CODE=$?
unset CASE_LOCK_WAIT_S
[ "$G_CODE" != "0" ] && ok "the locked write fails instead of appending behind a concurrent writer" \
  || bad "the locked write succeeded"
printf '%s' "$G_ERR" | grep -q 'dhr-locked' && ok "the refusal names the lock" || bad "the refusal is unnamed: $G_ERR"
[ "$(grep -c 'state: ANSWERED' "$OUT/channel/HANDOFF.md")" = "0" ] && ok "the channel file is unchanged" \
  || bad "the locked write still changed the file"
[ -z "$(find "$OUT/channel" -maxdepth 1 -name '*.tmp*' -print -quit)" ] && ok "no temp file was left in the channel" \
  || bad "a temp file was left behind"
rmdir "$OUT/channel/.lock" 2>/dev/null

printf '\nCase G2  the same write without the lock lands, atomically and in place\n'
(
  set -euo pipefail
  export DHT_HANDOFF_CHANNEL="$OUT/channel" DHT_HANDOFF_STATE_DIR="$OUT/state"
  export DEPLOY_MAIN_REPO="$FAKE_REPO" DHT_ENGINE_UNIT=fake-engine.service
  export DEPLOY_FREEZE_STATE="$OUT/marker/state" DHT_FREEZE_EVIDENCE="$OUT/evidence/watchdog.log"
  # shellcheck disable=SC1090
  source "$BLOCK"
  dhr_record_state D-0101 $'## D-0101 - 2020-01-01T00:00:00Z - TICK -> DEPLOYER - REQUEST\n- state: ANSWERED\n- action: DEPLOY\n'
) >/dev/null 2>&1
chk "the unlocked write returns success" "$?"
[ "$(grep -c 'state: ANSWERED' "$OUT/channel/HANDOFF.md")" = "1" ] && ok "the record body was replaced" \
  || bad "the record body was not replaced"
[ -z "$(find "$OUT/channel" -maxdepth 1 -name '*.tmp*' -print -quit)" ] && ok "and it left no temp file" \
  || bad "an atomic write left a temp file"

printf '\nCase H  the block is syntactically sound and the STALE arm discriminates\n'
write_channel
bash -n "$BLOCK"
chk "bash -n accepts the block" "$?"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -x -s bash "$BLOCK" >"$OUT/shellcheck.out" 2>&1
  chk "shellcheck reports nothing" "$?"
else
  printf '  SKIP  shellcheck is not installed on this host\n'
fi
touch -d "@$(( $(date +%s) + 600 ))" "$FAKE_REPO/packages/cli/dist/bin.js"
H_BODY="$(compose answer)"
printf '%s' "$H_BODY" | grep -qE 'oproti procesu: STALE o [0-9]+ s' \
  && ok "an artifact newer than the process start reads STALE with a gap" \
  || bad "M5 cannot distinguish the stale case: $(printf '%s' "$H_BODY" | grep -m1 oproti || echo none)"
touch -d "@$(( ENGINE_START_EPOCH - 600 ))" "$FAKE_REPO/packages/cli/dist/bin.js"

printf '\nCase I  the negative control: the pre-block composition is reported for BOTH missing fields\n'
# The shape the host writers have today, with no block sourced anywhere near the record. This is the
# reproduction of the symptom this card was filed for, run against the same checker the guide names.
I_BODY="$(
  printf '## D-0101R - %s - DEPLOYER -> CEO - DEPLOYED\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf -- '- state: CLOSED\n- action: DEPLOY\n'
  printf -- '- target: %s\n' "${FAKE_HEAD:-unknown}"
  printf -- '- notes: Merane po dokonceni: prod=%s engine=424242 board=neviem.\n' "${FAKE_HEAD:-unknown}"
)"
verify I "$I_BODY"
[ "$(code_of I)" = "1" ] && ok "the checker refuses the prose-only shape" || bad "the checker accepted the prose-only shape"
findings_of I | grep -q 'missing freeze' && ok "it reports the missing freeze line" || bad "it does not report the missing freeze line"
findings_of I | grep -q 'missing measured block' && ok "it reports the missing measured block" || bad "it does not report the missing measured block"

printf '\nCase J  the run never wrote to the live channel\n'
printf '%s' "$A_BODY$B_BODY$C_BODY$C2_BODY$D_BODY$F_BODY$G_ERR" | grep -qF "/.fusion/deploy-handoff/HANDOFF.md" \
  && bad "a composed line names the live channel path" \
  || ok "no composed line carries a live-channel path"
[ "$(grep -c 'D-0101' "$OUT/channel/HANDOFF.md")" -ge 1 ] && ok "every write landed in the harness mirror" \
  || bad "the harness mirror never received the writes, so the runs proved nothing"
LIVE_AFTER="$(live_fingerprint || echo unreadable)"
if [ "$LIVE_BEFORE" = "unreadable" ]; then
  printf '  SKIP  the live channel is not readable from this checkout, so its fingerprint cannot be proved\n'
  if [ -d "$LIVE_CHANNEL" ]; then
    bad "the live channel exists but its fingerprint failed to read"
  else
    ok "no live channel exists here, so there was nothing this run could have written"
  fi
else
  [ "$LIVE_BEFORE" = "$LIVE_AFTER" ] \
    && ok "the live channel bytes are identical before and after the whole run ($LIVE_BEFORE)" \
    || bad "the live channel CHANGED during the run: $LIVE_BEFORE -> $LIVE_AFTER"
fi

printf '\nCase K  a composed record cannot disturb the consumers that read this channel line by line\n'
# The debt tick, the per-card watchdog and the CEO last-read marker all resolve records by their header
# line and by grepping field lines. A composed answer may therefore add exactly one header and only
# field-shaped lines, or those consumers start seeing records that do not exist.
K_LINES="$OUT/verify/A.md"
K_HEADERS="$(grep -c '^## ' "$K_LINES")"
[ "$K_HEADERS" = "1" ] && ok "exactly one header line, so a header grep counts one record" \
  || bad "the composed answer carries $K_HEADERS header lines"
K_STRAY="$(grep -vE '^(## |- |  - )' "$K_LINES" | grep -c . || true)"
[ "$K_STRAY" = "0" ] && ok "every other line is a field or a nested field, never free prose" \
  || bad "$K_STRAY composed lines are neither a header nor a field"
[ "$(grep -c '^- state:' "$K_LINES")" = "1" ] && ok "state: appears exactly once, so the first match is the only match" \
  || bad "state: appears more than once in one record"
[ "$(grep -c '^- action:' "$K_LINES")" = "1" ] && ok "action: appears exactly once" || bad "action: appears more than once"
grep -q '^## D-0101R - [0-9]\{4\}-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z - DEPLOYER -> CEO - ' "$K_LINES" \
  && ok "the header keeps the instant and direction spelling the historical parsers read" \
  || bad "the header shape drifted from the documented spelling"

printf '\nCase L  the block composes identically twice, so a re-run cannot invent a different history\n'
# What must be stable across two compositions of the same world is the SHAPE: which fields exist and
# which absence codes appear. Instants, ages and process elapsed times legitimately move between the two
# calls, so every digit collapses before the comparison — a drifting number is not a drifting contract.
rm -f "$OUT/state/D-0101"
L_FILTER='s/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]Z/T/g; s/[0-9][0-9]*/N/g'
L_ONE="$(compose answer | grep -E '^- freeze|^- measured|  - ' | sed "$L_FILTER")"
L_TWO="$(compose answer | grep -E '^- freeze|^- measured|  - ' | sed "$L_FILTER")"
[ "$L_ONE" = "$L_TWO" ] && ok "two compositions of the same world produce the same fields" \
  || { printf '  FAIL  the composition is not deterministic\n'; bad "compose drifted between two runs"; }
printf '%s\n' "$L_TWO" | grep -qE '  - oproti procesu: ' \
  && ok "the comparison against the running process is a field of its own, not prose inside another figure" \
  || bad "the figure set drifted: $(printf '%s' "$L_TWO" | tr '\n' '|')"

printf '\nCase M  the loop case: a target behind prod HEAD composes ANO, never an equality verdict\n'
# The exact D-0114L shape: the request's target is the FIRST of two commits and prod HEAD is the
# SECOND. Literal string equality is false — the old recheck answered NE here forever — while ancestry
# says the deployment carries the target, one commit beyond it.
write_channel
printf 'second\n' >"$FAKE_REPO/second.txt"
git -C "$FAKE_REPO" add -A >/dev/null 2>&1
git -C "$FAKE_REPO" commit -qm "second commit" >/dev/null 2>&1
M_HEAD="$(git -C "$FAKE_REPO" rev-parse HEAD)"
# A known-good S1 freeze state, so the case judges the containment figure and not leftover evidence.
rm -f "$OUT/state/D-0101"
record_instant written
sleep 1
record_instant cleared
[ "$M_HEAD" != "$FAKE_HEAD" ] && ok "the fixture moved prod HEAD past the request target" \
  || bad "the loop fixture did not move prod HEAD"
M_BODY="$(compose answer)"
printf '%s\n' "$M_BODY" >"$OUT/M.txt"
printf '%s' "$M_BODY" | grep -qF "$M_HEAD" \
  && ok "the prod HEAD figure names the real new HEAD" \
  || bad "the prod HEAD figure does not name the new HEAD"
printf '%s' "$M_BODY" | grep -qE "obsahuje target: $FAKE_HEAD ANO, lag 1" \
  && ok "a target one commit behind prod HEAD composes ANO with lag 1" \
  || bad "the loop case did not compose ANO lag 1: $(printf '%s' "$M_BODY" | grep -m1 'prod HEAD' || echo none)"
if printf '%s' "$M_BODY" | grep -q 'zhoda s targetom'; then bad "the equality label is back in the loop-case answer"; else ok "the loop-case answer carries no equality label"; fi
verify M "$M_BODY"
chk "the checker accepts the containment-spelled loop-case answer" "$(code_of M)"

printf '\nCase N  a vanished 40-hex target composes the named absence, never a verdict\n'
# The target is well-formed (40 lowercase hex) but names no object in the prod repo: the figure must
# say ABSENT:target-unresolvable and must never claim ANO or NE — "not resolvable" and "not contained"
# are different dispositions with different remedies.
write_channel "0000000000000000000000000000000000000000"
N_BODY="$(compose answer)"
printf '%s\n' "$N_BODY" >"$OUT/N.txt"
printf '%s' "$N_BODY" | grep -q 'obsahuje target: ABSENT:target-unresolvable' \
  && ok "the vanished target composes the named absence" \
  || bad "the vanished target did not compose ABSENT:target-unresolvable: $(printf '%s' "$N_BODY" | grep -m1 'prod HEAD' || echo none)"
if printf '%s' "$N_BODY" | grep -qE 'obsahuje target: [0-9a-f]{40} (ANO|NE)'; then bad "a verdict was claimed for a target nobody can re-measure"; else ok "no verdict is claimed for the vanished target"; fi
verify N "$N_BODY"
chk "the checker accepts the named-absence answer" "$(code_of N)"
write_channel

printf '\nCase O  a malformed target refuses composition instead of answering about it\n'
# The D-0114M shape: a hand-padded 12-hex display SHA. The block must refuse with the named code and
# compose nothing — a retry cannot repair an identifier that does not exist.
write_channel "main@6dc5b6637287 - padded display sha"
O_OUT="$(compose answer 2>&1)"; O_RC=$?
printf '%s\n' "$O_OUT" | grep -q 'REFUSE=target-unresolvable' \
  && ok "the malformed target refuses with target-unresolvable" \
  || bad "the malformed target did not refuse with the named code: $O_OUT"
[ "$O_RC" = "3" ] && ok "the refusal exits non-zero so the writer takes the fallback path" \
  || bad "the refusal exit code drifted: $O_RC"
if printf '%s\n' "$O_OUT" | grep -q 'DHR_MEASURED_BLOCK='; then bad "a measured block was composed for a target nobody can re-measure"; else ok "no measured block is composed for the malformed target"; fi
# The documented fallback a writer pastes on refusal names the code in every slot.
O_FB="$(compose fallback 2>&1)"
printf '%s\n' "$O_FB" | grep -q 'ABSENT:target-unresolvable' \
  && ok "the refusal fallback names target-unresolvable in every slot" \
  || bad "the refusal fallback does not name the code: $O_FB"
write_channel

printf '\n----------------------------------------\n'
printf 'reply-fields harness:  %s passed, %s failed\n' "$pass" "$fail"
printf '%s\n' '----------------------------------------'
[ "$fail" = "0" ] || exit 1
exit 0
