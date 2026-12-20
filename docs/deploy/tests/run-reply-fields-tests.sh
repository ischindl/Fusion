#!/usr/bin/env bash
# RUFU-1300 harness for the deploy REPLY block (docs/deploy/fusion-handoff-reply-fields-block.sh).
#
# Why this file exists: `fusion-handoff-reply-fields-block.sh` is the only writer of two of the six `measured:`
# figures — `engine:` and `oproti procesu:` — and it was shipping both as named absences on a host where both
# were measurable (RUFU-1300). Every other harness here (run-tests.sh) tests the FREEZE blocks and stubs the
# board API; nothing in the repo ever exercised the reply block's reads.
#
# Everything is a shim in a private PATH: no network, no socket, no :4040, no sleeps, no systemd. The shim
# answers in the order the real systemd 262 answers, because the defect being guarded is a POSITIONAL read of
# a multi-property query.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
BLOCK="$ROOT/fusion-handoff-reply-fields-block.sh"
if [ ! -r "$BLOCK" ]; then
  printf 'ABORT  harness subject is not readable: %s\n' "$BLOCK"
  printf 'ABORT  refusing to report a verdict over a missing block.\n'
  exit 2
fi

pass=0; fail=0
ok()  { printf '  PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  FAIL  %s\n' "$1"; fail=$((fail + 1)); }
chk() { if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }

SANDBOX="$(mktemp -d -t reply-fields-XXXXXX)"
trap 'rm -rf "$SANDBOX"' EXIT
SHIM="$SANDBOX/bin"; mkdir -p "$SHIM"
CALLS="$SANDBOX/systemctl-calls"
: > "$CALLS"

# The user manager owns fusion-engine.service on this host; the system manager does not know it and answers
# MainPID=0 with an empty ExecMainStartTimestamp (measured rc=0, so nothing about the exit status says "wrong
# manager"). $REPLY_MODE picks which world the shim lives in.
cat > "$SHIM/systemctl" <<'SHIM'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "$CALLS"
case "$*" in
  *--user*)
    case "$REPLY_MODE" in
      swap)    # systemd 262 answers `-p MainPID -p ExecMainStartTimestamp` with the timestamp FIRST
        printf 'ExecMainStartTimestamp=Tue 2026-12-01 13:15:15 CET\nMainPID=3055245\n'; exit 0 ;;
      empty)   printf 'MainPID=7\nExecMainStartTimestamp=\n'; exit 0 ;;
      na)      printf 'MainPID=7\nExecMainStartTimestamp=n/a\n'; exit 0 ;;
      *)       printf 'MainPID=3055245\nExecMainStartTimestamp=Tue 2026-12-01 13:15:15 CET\n'; exit 0 ;;
    esac ;;
  *) printf 'MainPID=0\nExecMainStartTimestamp=\n'; exit 0 ;;   # the system manager, rc=0
esac
SHIM
chmod +x "$SHIM/systemctl"

# Never let the block look at the real board or the real artifact during a test.
printf '#!/usr/bin/env bash\nprintf "{\\"status\\":\\"ok\\",\\"engine\\":{\\"available\\":true}}"\n' > "$SHIM/curl"
printf '#!/usr/bin/env bash\nprintf "LISTEN 0 511 0.0.0.0:4040 0.0.0.0:* users:(\\"node\\",pid=3101541,fd=28))"\n' > "$SHIM/ss"
chmod +x "$SHIM/curl" "$SHIM/ss"

# A real artifact in a fake main checkout: the freshness verdict is a comparison, so it needs both sides.
#
# FNXC:DeployHarnessIsolation 2026-12-03-15:55:
# The override name is DEPLOY_MAIN_REPO, not DHT_MAIN_REPO. The block composes the figure from
# `DHT_MAIN_REPO="${DEPLOY_MAIN_REPO:-$HOME/git/Fusion}"` (fusion-handoff-reply-fields-block.sh:58) on purpose —
# the RUFU-1187 freeze block reads the same name, so one export moves both sides of one measurement. This
# harness exported `DHT_MAIN_REPO`, a name the block never reads, so the fixture was inert and the pinned
# 2026-11-30 mtime never reached the comparison: every freshness case measured the DEVELOPER'S REAL
# packages/cli/dist/bin.js. The case here was therefore green only while the real artifact was older than the
# shimmed process start, and went red the moment the redeploy rebuilt dist (measured: verdict read
# `STALE o 184595 s (build mtima 2026-12-03T15:31:50Z)` against a shimmed start of 2026-12-01T12:15:15Z).
# Invariant: a harness that shims systemd, curl and ss must shim the artifact path it measures too — a
# fixture that names an unread variable is not a fixture, it is a fact about whoever last ran a build.

REPO="$SANDBOX/repo"; mkdir -p "$REPO/packages/cli"
printf 'x\n' > "$REPO/packages/cli/dist/bin.js" 2>/dev/null || { mkdir -p "$REPO/packages/cli/dist"; printf 'x\n' > "$REPO/packages/cli/dist/bin.js"; }
touch -d '2026-11-30T16:15:38Z' "$REPO/packages/cli/dist/bin.js"

measure() {
  # measure <mode> <scope> [target] -> prints the composed measured block
  # The target defaults to a well-formed 40-hex literal that names NO object in the fixture repo, so
  # the prod HEAD figure composes the named absence ABSENT:target-unresolvable (RUFU-1306) instead of
  # an equality echo. Pass a real fixture SHA to exercise a computed verdict.
  local mode="$1" scope="$2" target="${3:-239e9a431bfd690455d983e3c0bbb320a14a6095}" out=""
  out="$(
    set +u
    export PATH="$SHIM:$PATH" CALLS="$CALLS" REPLY_MODE="$mode"
    export DHT_HANDOFF_STATE_DIR="$SANDBOX/state" DEPLOY_MAIN_REPO="$REPO" DHT_SYSTEMCTL_SCOPE="$scope"
    . "$BLOCK"
    dhr_compose_measured "$target"
    printf '%s\n' "$DHR_MEASURED_BLOCK"
  )"
  printf '%s' "$out"
}

printf '\n-- engine: figure and the verdict that consumes it --\n'

: > "$CALLS"
B="$(measure ordered user)"
printf '%s\n' "$B" | sed -n 's/^/    /p'
printf '%s' "$B" | grep -q 'engine: MainPID 3055245 start 2026-12-01T12:15:15Z'
chk "scope=user reads MainPID and ExecMainStartTimestamp into a real instant" "$?"
grep -q '^  - oproti procesu: čerstvý' <<<"$B"
chk "the freshness verdict is stated, not absent, when both sides were read" "$?"
# Positive control on the fixture itself: only the sandbox artifact carries this instant, so a block that ever
# reads the real checkout again cannot satisfy this line even if its own verdict happens to match.
printf '%s' "$B" | grep -q 'build mtima 2026-11-30T16:15:38Z'
chk "the measured build mtime is the fixture's, never the real checkout's" "$?"
grep -q -- '--user' "$CALLS"
chk "the ask named the manager that owns the unit (--user)" "$?"

B="$(measure swap user)"
printf '%s\n' "$B" | sed -n '/engine:/p;s/^/    /'
printf '%s' "$B" | grep -q 'engine: MainPID 3055245 start 2026-12-01T12:15:15Z'
chk "properties are read BY NAME: systemd answering the timestamp first still yields the right pid" "$?"
printf '%s' "$B" | grep -q '2026120131515'
if [ "$?" = "0" ]; then bad "the date digits must never become the pid (positional read is back)"; else ok "no date digits leaked into the pid"; fi

B="$(measure ordered system)"
printf '%s\n' "$B" | sed -n '/engine:/p;s/^/    /'
printf '%s' "$B" | grep -q 'engine: ABSENT:engine-pid-unreadable'
chk "the system manager's MainPID=0 is a named absence, never a fabricated start" "$?"
printf '%s' "$B" | grep -q 'oproti procesu: ABSENT:comparison-impossible'
chk "the verdict refuses when the start is unknown" "$?"

printf '\n-- GNU date invents an instant for an empty string; the block must not hand it one --\n'
# `date -u -d "" +%s` answers 1796083200 = 2026-12-01T00:00:00Z. An empty ExecMainStartTimestamp therefore
# becomes a PLAUSIBLE start instant that silently flips the verdict on any engine that did not start at midnight.
for mode in empty na; do
  B="$(measure "$mode" user)"
  LINE="$(printf '%s' "$B" | grep 'engine:')"
  printf '    %s\n' "$LINE"
  printf '%s' "$LINE" | grep -q 'ABSENT:timestamp-unparseable'
  chk "an absent timestamp ($mode) is refused before the parse" "$?"
  printf '%s' "$LINE" | grep -Eq 'start (20[0-9][0-9]-|ABSENT)' && ! printf '%s' "$LINE" | grep -Eq 'start 20[0-9][0-9]-'
  chk "no invented instant on an absent timestamp ($mode)" "$?"
  printf '%s' "$B" | grep -q 'oproti procesu: ABSENT:comparison-impossible'
  chk "the verdict stays absent downstream of a refused timestamp ($mode)" "$?"
done

printf '\n-- the manager is stated, never guessed --\n'
: > "$CALLS"
B="$(measure ordered machine)"
printf '    %s\n' "$(printf '%s' "$B" | grep 'engine:')"
printf '%s' "$B" | grep -q 'engine: ABSENT:scope-unknown:machine'
chk "an unstated scope refuses instead of falling back to a default manager" "$?"
[ "$(wc -l < "$CALLS" | tr -d ' ')" = "0" ]
chk "the refusal asks systemd nothing (no silent fallback call)" "$?"

printf '\n-- the prod HEAD figure: a computed containment verdict, never an equality echo (RUFU-1306) --\n'
# FNXC:DeployHandoff 2026-12-20-13:08: D-0114L measured the loop the equality label caused and D-0114M
# the fabricated 12-hex target that fed it. The figure must carry a verdict computed by the predicate
# leaf — ANO/NE with a lag, or a named absence — and never the string-equality label.
# The RUFU-1300 fixture repo was never git-initialized (its prod HEAD figure has always been
# ABSENT:git-unavailable, and no assertion ever checked it), so initialize it here: the containment
# verdict needs a real HEAD to measure against. Committing does not touch the pinned artifact mtime.
git -C "$REPO" init -q
git -C "$REPO" config user.email harness@example.invalid
git -C "$REPO" config user.name "reply-fields harness"
git -C "$REPO" add -A >/dev/null 2>&1
git -C "$REPO" commit -qm "fixture" >/dev/null 2>&1
B="$(measure ordered user)"
printf '%s\n' "$B" | grep -m1 'prod HEAD'
printf '%s' "$B" | grep -q 'obsahuje target: ABSENT:target-unresolvable'
chk "a well-formed target that names no object composes the named absence" "$?"
if printf '%s' "$B" | grep -q 'zhoda s targetom'; then bad "the equality label is back in the composed block"; else ok "no composed block carries the equality label"; fi
if printf '%s' "$B" | grep -qE 'obsahuje target: [0-9a-f]{40} (ANO|NE)'; then bad "a verdict was claimed for a target nobody can re-measure"; else ok "no verdict is claimed for the vanished target"; fi

printf '\n-- the loop case: a target behind prod HEAD composes ANO with its lag --\n'
# The exact D-0114L shape: the request target is the FIRST of two commits and prod HEAD is the SECOND.
# Literal string equality is false; ancestry says the deployment carries the target.
LOOP_FIRST="$(git -C "$REPO" rev-parse HEAD)"
printf 'second\n' >"$REPO/second.txt"
git -C "$REPO" add -A >/dev/null 2>&1
git -C "$REPO" commit -qm "second commit" >/dev/null 2>&1
LOOP_HEAD="$(git -C "$REPO" rev-parse HEAD)"
[ "$LOOP_HEAD" != "$LOOP_FIRST" ] && ok "the fixture moved prod HEAD past the request target" \
  || bad "the loop fixture did not move prod HEAD"
B="$(measure ordered user "$LOOP_FIRST")"
printf '%s\n' "$B" | grep -m1 'prod HEAD'
printf '%s' "$B" | grep -qF "$LOOP_HEAD"
chk "the prod HEAD figure names the real new HEAD" "$?"
printf '%s' "$B" | grep -qE "obsahuje target: $LOOP_FIRST ANO, lag 1"
chk "a target one commit behind prod HEAD composes ANO with lag 1" "$?"

printf '\n-- ratchet: the two reads that caused RUFU-1300 may not come back in CODE --\n'
# Prose names the thing it forbids: this block's FNXC notes contain the words `--value` and
# `ActiveEnterTimestamp` precisely to explain why neither may be used. A scan that matches comments would be a
# false-positive machine, so every ratchet below looks at code lines only.
CODE_ONLY() { grep -vE '^[[:space:]]*(#|\*|/)' "$BLOCK"; }
CODE_ONLY | grep -Eq 'systemctl.*--value'
if [ "$?" = "0" ]; then bad "the engine query uses --value again (Key=Value is what makes name-parsing possible)"; else ok "engine query answers as Key=Value lines"; fi
CODE_ONLY | grep -Eq "head -n 1 \| tr -cd '0-9'"
if [ "$?" = "0" ]; then bad "the positional pid read is back"; else ok "no positional pid read"; fi
CODE_ONLY | grep -Eq 'ActiveEnterTimestamp'
if [ "$?" = "0" ]; then bad "ActiveEnterTimestamp is in the code: a re-activated unit would be credited a process restart"; else ok "freshness reads the process start, not unit activation"; fi
CODE_ONLY | grep -Eq 'systemctl[^)]*show'
chk "the engine query still goes through systemctl (the ratchet is not green because the call vanished)" "$?"
bash -n "$BLOCK"; chk "bash -n on the reply block" "$?"

printf '\n-- the delivery predicate leaf (RUFU-1306) --\n'
# The predicate module is the single source of the containment verdict the reply block composes in
# Step 2 of that card; this harness proves the leaf itself (R1 loop shape, R2 fabricated identifier)
# before the block is allowed to trust it.
bash "$HERE/delivery-predicate-run-tests.sh"
chk "the delivery predicate harness passes (containment with a named third state)" "$?"

printf '\n===============================================================================================\n'
printf 'RESULT  PASS=%s  FAIL=%s\n' "$pass" "$fail"
[ "$fail" = "0" ] || exit 1
