#!/usr/bin/env bash
# RUFU-1305 shim harness for docs/deploy/fusion-merge-liveness-lib.sh.
#
# Why this file exists: the merge-liveness library is the predicate the deploy protocol already advertises
# (`. "$HOME/bin/lib/fusion-merge-liveness.sh"` in docs/deploy-handoff.md step 3), and nothing in the repo
# ever exercised it. This harness shims `psql` in a private PATH so every classification case runs without a
# real database. It follows the precedent set by run-reply-fields-tests.sh (private-PATH shims, argv
# assertions, no network, no :4040).
#
# FNXC:DeployHarnessIsolation 2026-12-20-09:13 (RUFU-1305):
# The shim answers the exact SQL shape the library builds, keyed on an env var MLV_SCENARIO that selects
# which world the fixture lives in. Each scenario is one data state from the spec's Surface Enumeration.
#
# IMPORTANT: merge_liveness_counts sets MERGE_* variables in the CURRENT shell. Every case must call it
# directly (never inside a command substitution or a subshell) so the variables propagate to assertions.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
LIB="$ROOT/fusion-merge-liveness-lib.sh"
if [ ! -r "$LIB" ]; then
  printf 'ABORT  harness subject is not readable: %s\n' "$LIB"
  printf 'ABORT  refusing to report a verdict over a missing library.\n'
  exit 2
fi

pass=0; fail=0
ok()  { printf '  PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  FAIL  %s\n' "$1"; fail=$((fail + 1)); }
chk() { if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }

SANDBOX="$(mktemp -d -t mlv-XXXXXX)"
trap 'rm -rf "$SANDBOX"' EXIT
SHIM="$SANDBOX/bin"; mkdir -p "$SHIM"
CALLS="$SANDBOX/psql-calls"
: > "$CALLS"
# The shim is a separate process: CALLS must be EXPORTED or its argv recording silently writes
# nowhere (and the "no psql call was made" assertion would pass vacuously over an always-empty log).
export CALLS

# The psql shim. Records argv (to prove no call when DATABASE_URL is absent) and answers tab-separated
# rows for the scenario selected by MLV_SCENARIO.
cat > "$SHIM/psql" <<'SHIM'
#!/usr/bin/env bash
printf 'psql %s\n' "$*" >> "$CALLS"
scenario="${MLV_SCENARIO:-zero}"
case "$scenario" in
  fail) exit 1 ;;
  timeout) sleep 30; exit 124 ;;
  unparsable) printf 'garbage-line-without-tabs\n'; exit 0 ;;
  zero) exit 0 ;;
  live-open)
    printf 'RUFU-LIVE1\ttodo\tfalse\texecutor:RUFU-LIVE1\t2099-01-01T00:00:00Z\t2026-12-20T09:00:00Z\t2026-12-20T09:00:00Z\tfalse\n'
    exit 0 ;;
  terminal-abandoned)
    for i in $(seq 1 11); do
      printf 'RUFU-DONE%d\tdone\ttrue\texecutor:RUFU-DONE%d\t\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\tfalse\n' "$i" "$i"
    done
    exit 0 ;;
  mixed)
    printf 'RUFU-LIVE1\ttodo\tfalse\texecutor:RUFU-LIVE1\t2099-01-01T00:00:00Z\t2026-12-20T09:00:00Z\t2026-12-20T09:00:00Z\tfalse\n'
    printf 'RUFU-DONE1\tdone\ttrue\t\t\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\tfalse\n'
    printf 'RUFU-DONE2\tconverted\ttrue\t\t\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\tfalse\n'
    printf 'RUFU-LANDED1\tin-review\tfalse\t\t\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\ttrue\n'
    exit 0 ;;
  lapsed-open)
    printf 'RUFU-LAPSED1\ttodo\tfalse\texecutor:RUFU-LAPSED1\t2026-12-20T09:00:00Z\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\tfalse\n'
    exit 0 ;;
  unattributed-open)
    printf 'RUFU-UNATTR1\ttodo\tfalse\t\t\t2026-12-01T10:00:00Z\t2026-12-01T10:00:00Z\tfalse\n'
    exit 0 ;;
  unproven-landing)
    # Models a task whose merge_details is {"commitSha": null}: the SQL's has_landing CASE answers
    # 'false' (a null VALUE is not delivery proof), so the row must stay LIVE on an open lane.
    printf 'RUFU-NULLSHA1\ttodo\tfalse\texecutor:RUFU-NULLSHA1\t2099-01-01T00:00:00Z\t2026-12-20T09:00:00Z\t2026-12-20T09:00:00Z\tfalse\n'
    exit 0 ;;
  *) exit 0 ;;
esac
SHIM
chmod +x "$SHIM/psql"

export PATH="$SHIM:$PATH"
# shellcheck disable=SC1090
source "$LIB"

# Each case: set the scenario, clear the call log, call merge_liveness_counts in the CURRENT shell,
# capture rc, then assert on the MERGE_* variables.
case_run() {
  MLV_SCENARIO="$1"
  export MLV_SCENARIO
  : > "$CALLS"
  merge_liveness_counts "${2:-postgresql://localhost:5432/fusion}" 2>/dev/null
  CASE_RC=$?
}

# === Case 1: one live open-lane row ================================================================
printf '\n=============== Case 1: one live open-lane row ==========================================\n'
case_run live-open
chk "C1: returns 0 (measured)" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C1: MERGE_STATUS=measured" "$(test "$MERGE_STATUS" = "measured"; echo $?)"
chk "C1: MERGE_LIVE=1" "$(test "$MERGE_LIVE" = "1"; echo $?)"
chk "C1: MERGE_LIVE_IDS names RUFU-LIVE1" "$(printf '%s' "$MERGE_LIVE_IDS" | grep -q 'RUFU-LIVE1'; echo $?)"
chk "C1: MERGE_IGNORED=0" "$(test "$MERGE_IGNORED" = "0"; echo $?)"

# === Case 2: eleven terminal-lane abandoned rows =================================================
printf '\n=============== Case 2: eleven terminal-lane abandoned rows (D-0107 shape) ==================\n'
case_run terminal-abandoned
chk "C2: returns 0 (measured)" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C2: MERGE_STATUS=measured" "$(test "$MERGE_STATUS" = "measured"; echo $?)"
chk "C2: MERGE_LIVE=0 (all eleven ignored)" "$(test "$MERGE_LIVE" = "0"; echo $?)"
chk "C2: MERGE_IGNORED=11" "$(test "$MERGE_IGNORED" = "11"; echo $?)"
chk "C2: ignored ids name RUFU-DONE1..11" "$(printf '%s' "$MERGE_IGNORED_IDS" | grep -q 'RUFU-DONE1' && printf '%s' "$MERGE_IGNORED_IDS" | grep -q 'RUFU-DONE11'; echo $?)"
chk "C2: basis is terminal-lane-unproven" "$(printf '%s' "$MERGE_IGNORED_BASIS" | grep -q 'terminal-lane-unproven'; echo $?)"
chk "C2: MERGE_LAPSED_ON_OPEN=0" "$(test "$MERGE_LAPSED_ON_OPEN" = "0"; echo $?)"

# === Case 3: mixed set ============================================================================
printf '\n=============== Case 3: mixed set ==========================================================\n'
case_run mixed
chk "C3: returns 0" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C3: MERGE_LIVE=1" "$(test "$MERGE_LIVE" = "1"; echo $?)"
chk "C3: MERGE_IGNORED=3" "$(test "$MERGE_IGNORED" = "3"; echo $?)"
chk "C3: basis carries both terminal-lane-unproven and landed-proof" \
  "$(printf '%s' "$MERGE_IGNORED_BASIS" | grep -q 'terminal-lane-unproven' && printf '%s' "$MERGE_IGNORED_BASIS" | grep -q 'landed-proof'; echo $?)"

# === Case 4: zero rows ============================================================================
printf '\n=============== Case 4: zero rows ==========================================================\n'
case_run zero
chk "C4: returns 0 (measured)" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C4: MERGE_STATUS=measured" "$(test "$MERGE_STATUS" = "measured"; echo $?)"
chk "C4: MERGE_LIVE=0" "$(test "$MERGE_LIVE" = "0"; echo $?)"
chk "C4: MERGE_IGNORED=0" "$(test "$MERGE_IGNORED" = "0"; echo $?)"

# === Case 5: not-measured paths ===================================================================
printf '\n=============== Case 5: not-measured paths ==================================================\n'

# 5a: DATABASE_URL absent — no psql call at all.
: > "$CALLS"
MLV_SCENARIO=zero; export MLV_SCENARIO
merge_liveness_counts "" 2>/dev/null; rc=$?
chk "C5a: absent DATABASE_URL returns non-zero" "$(test "$rc" != "0"; echo $?)"
chk "C5a: reason=database-url-absent" "$(test "$MERGE_NOT_MEASURED_REASON" = "database-url-absent"; echo $?)"
chk "C5a: NO psql call was made" "$(test ! -s "$CALLS"; echo $?)"

# 5b: psql missing (remove from PATH).
: > "$CALLS"
SAVED_PATH="$PATH"
mkdir -p "$SANDBOX/empty-bin"
export PATH="$SANDBOX/empty-bin"
merge_liveness_counts "postgresql://x" 2>/dev/null; rc=$?
export PATH="$SAVED_PATH"
chk "C5b: psql-missing returns non-zero" "$(test "$rc" != "0"; echo $?)"
chk "C5b: reason=psql-missing" "$(test "$MERGE_NOT_MEASURED_REASON" = "psql-missing"; echo $?)"

# 5c: psql fails.
case_run fail
chk "C5c: psql-failed returns non-zero" "$(test "$CASE_RC" != "0"; echo $?)"
chk "C5c: reason=psql-failed" "$(test "$MERGE_NOT_MEASURED_REASON" = "psql-failed"; echo $?)"

# 5d: unparsable output.
case_run unparsable
chk "C5d: unparsable-output returns non-zero" "$(test "$CASE_RC" != "0"; echo $?)"
chk "C5d: reason=unparsable-output" "$(test "$MERGE_NOT_MEASURED_REASON" = "unparsable-output"; echo $?)"

# 5e: empty terminal lane vocabulary.
MLV_TERMINAL_LANES=""
case_run zero
# Restore the default (NOT unset — set -u would kill the script on the next reference).
MLV_TERMINAL_LANES="done converted published"
chk "C5e: lane-vocabulary-unreadable returns non-zero" "$(test "$CASE_RC" != "0"; echo $?)"
chk "C5e: reason=lane-vocabulary-unreadable" "$(test "$MERGE_NOT_MEASURED_REASON" = "lane-vocabulary-unreadable"; echo $?)"

# === Case 6: lapsed-on-open reporting =============================================================
printf '\n=============== Case 6: lapsed-on-open reporting ==========================================\n'
case_run lapsed-open
chk "C6: returns 0" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C6: MERGE_LIVE=1" "$(test "$MERGE_LIVE" = "1"; echo $?)"
chk "C6: MERGE_LAPSED_ON_OPEN=1" "$(test "$MERGE_LAPSED_ON_OPEN" = "1"; echo $?)"

case_run unattributed-open
chk "C6b: unattributed row counts as live" "$(test "$MERGE_LIVE" = "1"; echo $?)"
chk "C6b: MERGE_LAPSED_ON_OPEN=1" "$(test "$MERGE_LAPSED_ON_OPEN" = "1"; echo $?)"

# === Case 7: merge_liveness_note ==================================================================
printf '\n=============== Case 7: merge_liveness_note ===============================================\n'
case_run mixed >/dev/null 2>&1
note="$(merge_liveness_note)"
chk "C7: note starts with live=1" "$(printf '%s' "$note" | grep -q '^merge-liveness: live=1'; echo $?)"
chk "C7: note names live ids" "$(printf '%s' "$note" | grep -q 'RUFU-LIVE1'; echo $?)"
chk "C7: note names ignored count and basis" "$(printf '%s' "$note" | grep -q 'ignored=3' && printf '%s' "$note" | grep -q 'landed-proof'; echo $?)"
chk "C7: note names lane vocabulary and both windows" \
  "$(printf '%s' "$note" | grep -q 'lanes=\[done converted published\]' && printf '%s' "$note" | grep -q 'grace=300s' && printf '%s' "$note" | grep -q 'floor=5400s'; echo $?)"

# Not-measured note refuses.
MLV_SCENARIO=fail; export MLV_SCENARIO
merge_liveness_counts "postgresql://x" 2>/dev/null
note_rc=0; merge_liveness_note >/dev/null 2>&1 || note_rc=$?
chk "C7b: note on not-measured returns non-zero" "$(test "$note_rc" != "0"; echo $?)"

# === Case 8: query shape — argv assertions on the recorded psql call ===========================
# The shim answers fixture rows regardless of the SQL text, so the ONLY way to pin which rows the
# query selects is to inspect the argv the library actually passed. These assertions are the P0/P1
# regression pins: a kind='merge' filter (which would hide running kind='task' rows at merge nodes
# behind a false measured zero) and a key-presence landing check (which would grant landed-proof to
# a {"commitSha": null} object) must both fail these assertions.
printf '\n=============== Case 8: query shape (argv assertions) ==================================\n'
case_run live-open
chk "C8: query selects state='running'" "$(grep -qF "w.state = 'running'" "$CALLS"; echo $?)"
chk "C8: query selects by node pattern" "$(grep -qF 'w.node_id LIKE' "$CALLS"; echo $?)"
chk "C8: NO kind filter (any work-item kind at a merge node counts)" \
  "$(grep -qF 'w.kind' "$CALLS" && echo 1 || echo 0)"
chk "C8: landing proof reads mergeConfirmed" "$(grep -qF 'mergeConfirmed' "$CALLS"; echo $?)"
chk "C8: landing proof reads the commitSha value" "$(grep -qF 'commitSha' "$CALLS"; echo $?)"
chk "C8: NO key-presence landing check (? 'commitSha')" \
  "$(grep -qF "? 'commitSha'" "$CALLS" && echo 1 || echo 0)"

# === Case 9: a null/empty commitSha value is NOT landing proof =================================
printf '\n=============== Case 9: unproven landing stays live =====================================\n'
case_run unproven-landing
chk "C9: returns 0 (measured)" "$(test "$CASE_RC" = "0"; echo $?)"
chk "C9: row with null commitSha stays LIVE" "$(test "$MERGE_LIVE" = "1"; echo $?)"
chk "C9: row is NOT ignored" "$(test "$MERGE_IGNORED" = "0"; echo $?)"
chk "C9: no landed-proof basis was granted" \
  "$(printf '%s' "$MERGE_IGNORED_BASIS" | grep -q 'landed-proof' && echo 1 || echo 0)"

# === Code-only ratchets ===========================================================================
printf '\n=============== Code-only ratchets =========================================================\n'
chk "R1: no executable mirror merging-status query" \
  "$(test "$(grep -v '^[[:space:]]*#' "$LIB" | grep -v '^[[:space:]]*\*' | grep -c "state = 'merging" || true)" = "0"; echo $?)"
chk "R2: no curl in the library" "$(test "$(grep -v '^[[:space:]]*#' "$LIB" | grep -c 'curl' || true)" = "0"; echo $?)"
chk "R3: no kill in the library" "$(test "$(grep -v '^[[:space:]]*#' "$LIB" | grep -cE '(^|[^a-z])kill ' || true)" = "0"; echo $?)"
chk "R4: no port 4040 in the library" "$(test "$(grep -c '4040' "$LIB" || true)" = "0"; echo $?)"
bash -n "$LIB"; chk "R5: bash -n on the library" "$?"

printf '\n==============================================================================================\n'
printf 'RESULT  PASS=%s  FAIL=%s\n' "$pass" "$fail"
[ "$fail" = "0" ] || exit 1
