#!/usr/bin/env bash
# RUFU-1306 harness for docs/deploy/fusion-delivery-predicate.sh — the delivery predicate leaf.
#
# Why this file exists: the D-0114 chain looped for 19 ledger records because the final recheck
# compared `prod HEAD == target` by string equality (D-0114L), and its target was a fabricated
# 12-character SHA that names no git object (D-0114M). This harness proves, in a scratch repository
# with no production access, that (R1) a target strictly behind prod HEAD reports CONTAINS while
# literal SHA equality is false — the exact loop shape — and (R2) a 12-hex identifier that is not an
# object reports UNRESOLVABLE and never LAG.
#
# Convention follows the sibling harnesses: scratch repo from `git init -q`, one ok/bad line per
# assertion, a final RESULT line, non-zero exit on any failure. Nothing binds, probes or kills
# :4040, there is no network and no production path anywhere in the run.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"          # docs/deploy
PRED="$ROOT/fusion-delivery-predicate.sh"
if [ ! -r "$PRED" ]; then
  printf 'ABORT  harness subject is not readable: %s\n' "$PRED"
  printf 'ABORT  refusing to report a verdict over a missing predicate module.\n'
  exit 2
fi

pass=0; fail=0
ok()  { printf '  PASS  %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  FAIL  %s\n' "$1"; fail=$((fail + 1)); }
chk() { if [ "$2" = "0" ]; then ok "$1"; else bad "$1"; fi; }

SANDBOX="$(mktemp -d -t delivery-predicate-XXXXXX)"
trap 'rm -rf "$SANDBOX"' EXIT

# --- the measured world: one scratch repository, four commits --------------------------------
#
#   P -- C (HEAD of the base branch)          C is prod HEAD; P is strictly behind it (R1).
#   \-- X (diverge branch, from P)            X is divergent: neither X nor C is an ancestor of the other.
#        C -- D (ahead branch, from C)        D is ahead: C is an ancestor of D, D is not of C.
REPO="$SANDBOX/repo"; mkdir -p "$REPO"
git -C "$REPO" init -q
git -C "$REPO" config user.email harness@example.invalid
git -C "$REPO" config user.name "delivery predicate harness"
printf 'P\n' >"$REPO/file.txt"
git -C "$REPO" add -A >/dev/null 2>&1
git -C "$REPO" commit -qm "P" >/dev/null 2>&1
P_SHA="$(git -C "$REPO" rev-parse HEAD)"
BASE_BRANCH="$(git -C "$REPO" branch --show-current)"
printf 'C\n' >"$REPO/file.txt"
git -C "$REPO" commit -qam "C" >/dev/null 2>&1
C_SHA="$(git -C "$REPO" rev-parse HEAD)"

git -C "$REPO" checkout -qb ahead
printf 'D\n' >"$REPO/file.txt"
git -C "$REPO" commit -qam "D" >/dev/null 2>&1
D_SHA="$(git -C "$REPO" rev-parse HEAD)"

git -C "$REPO" checkout -qb diverge "$P_SHA"
printf 'X\n' >"$REPO/file.txt"
git -C "$REPO" add -A >/dev/null 2>&1
git -C "$REPO" commit -qm "X" >/dev/null 2>&1
X_SHA="$(git -C "$REPO" rev-parse HEAD)"

git -C "$REPO" checkout -q "$BASE_BRANCH"

# shellcheck disable=SC1090
. "$PRED"

bash -n "$PRED"; chk "bash -n on the predicate module" "$?"

printf '\n-- R1: the loop shape — target strictly behind prod HEAD --\n'
# Prod HEAD is C; the target is P, one commit behind. Literal string equality P == C is FALSE, which
# is exactly what made the old equality recheck answer NE forever while the content was deployed.
[ "$P_SHA" != "$C_SHA" ]
chk "the fixture itself separates the two SHAs (string equality is false)" "$?"
OUT="$(fdp_contains "$REPO" "$P_SHA")"; RC=$?
[ "$OUT" = "CONTAINS 1" ]
chk "R1: a target one commit behind prod HEAD reports CONTAINS 1" "$?"
[ "$RC" = "0" ]
chk "R1: CONTAINS is the only exit-0 verdict" "$?"

printf '\n-- R2: the fabricated identifier — 12 hex characters that name no object --\n'
OUT="$(fdp_contains "$REPO" 6dc5b6637287)"; RC=$?
[ "$OUT" = "UNRESOLVABLE" ]
chk "R2: the padded 12-hex identifier reports UNRESOLVABLE" "$?"
[ "$RC" = "2" ]
chk "R2: UNRESOLVABLE exits 2, never 0" "$?"
if printf '%s' "$OUT" | grep -q 'LAG'; then bad "R2: UNRESOLVABLE was collapsed into LAG"; else ok "R2: UNRESOLVABLE is never reported as LAG"; fi
# A vanished 40-hex object takes the same named disposition.
OUT="$(fdp_contains "$REPO" 0000000000000000000000000000000000000000)"
[ "$OUT" = "UNRESOLVABLE" ]
chk "a 40-hex identifier that names no object is also UNRESOLVABLE" "$?"

printf '\n-- the remaining containment states --\n'
# Equal: a commit is its own ancestor, so target == prod HEAD reports CONTAINS 0.
OUT="$(fdp_contains "$REPO" "$C_SHA")"; RC=$?
[ "$OUT" = "CONTAINS 0" ] && [ "$RC" = "0" ]
chk "target equal to prod HEAD reports CONTAINS 0 with exit 0" "$?"
# Ahead: D sits on top of C, so the deployment lacks D — LAG, never CONTAINS.
git -C "$REPO" merge-base --is-ancestor "$C_SHA" "$D_SHA" 2>/dev/null
chk "the ahead fixture really has prod HEAD as an ancestor of the target" "$?"
OUT="$(fdp_contains "$REPO" "$D_SHA")"; RC=$?
[ "$OUT" = "LAG 1" ] && [ "$RC" = "1" ]
chk "a target ahead of prod HEAD reports LAG 1 with exit 1" "$?"
# Divergent: X shares P with prod HEAD but neither contains the other — LAG.
git -C "$REPO" merge-base --is-ancestor "$X_SHA" "$C_SHA" 2>/dev/null; RC1=$?
git -C "$REPO" merge-base --is-ancestor "$C_SHA" "$X_SHA" 2>/dev/null; RC2=$?
[ "$RC1" = "1" ] && [ "$RC2" = "1" ]
chk "the divergent fixture is an ancestor of neither side" "$?"
OUT="$(fdp_contains "$REPO" "$X_SHA")"; RC=$?
[ "$OUT" = "LAG 1" ] && [ "$RC" = "1" ]
chk "a target on a divergent line reports LAG 1 with exit 1" "$?"

printf '\n-- the measurement cannot run --\n'
OUT="$(fdp_contains "$SANDBOX/no-such-dir" "$C_SHA")"; RC=$?
[ "$OUT" = "GIT-UNAVAILABLE" ] && [ "$RC" = "3" ]
chk "a missing prod repository directory reports GIT-UNAVAILABLE" "$?"
# git refusing to run: a shim that answers every call with exit 1.
FAKEBIN="$SANDBOX/fakebin"; mkdir -p "$FAKEBIN"
printf '#!/usr/bin/env bash\nexit 1\n' >"$FAKEBIN/git"
chmod +x "$FAKEBIN/git"
# shellcheck disable=SC2016  # single quotes are deliberate: $0/$1/$2 expand inside the child bash
OUT="$(env PATH="$FAKEBIN:$PATH" bash -c '. "$0"; fdp_contains "$1" "$2"' "$PRED" "$REPO" "$C_SHA")"; RC=$?
[ "$OUT" = "GIT-UNAVAILABLE" ] && [ "$RC" = "3" ]
chk "git refusing to run reports GIT-UNAVAILABLE, never a verdict" "$?"

printf '\n-- fdp_target_sha: the four observed spellings --\n'
OUT="$(fdp_target_sha "main@$C_SHA - fix: read the carried approval request")"; RC=$?
[ "$OUT" = "$C_SHA" ] && [ "$RC" = "0" ]
chk "the main@<sha> - subject spelling yields the bare 40-hex SHA" "$?"
OUT="$(fdp_target_sha "$C_SHA")"; RC=$?
[ "$OUT" = "$C_SHA" ] && [ "$RC" = "0" ]
chk "the bare <sha> spelling yields the 40-hex SHA" "$?"
OUT="$(fdp_target_sha "$C_SHA (prose after the sha)")"; RC=$?
[ "$OUT" = "$C_SHA" ] && [ "$RC" = "0" ]
chk "the <sha> (prose) spelling yields the 40-hex SHA" "$?"
ERR="$(fdp_target_sha "" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "an empty target value is refused with target-sha-not-40" "$?"
ERR="$(fdp_target_sha 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "an absent target value is refused with target-sha-not-40" "$?"

printf '\n-- fdp_target_sha: the shape gate refuses what git would bend --\n'
ERR="$(fdp_target_sha "main@6dc5b6637287 - padded display sha" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "the hand-padded 12-hex display SHA is refused with target-sha-not-40" "$?"
ERR="$(fdp_target_sha "6dc5b66372" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "a 10-character display abbreviation is refused" "$?"
ERR="$(fdp_target_sha "main tip" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "prose without a SHA (the main tip spelling) is refused" "$?"
UPPER="$(printf '%s' "$C_SHA" | tr 'a-f' 'A-F')"
ERR="$(fdp_target_sha "$UPPER" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "an upper-case 40-hex spelling is refused by the shape gate" "$?"
MIXED="$(printf '%s' "$C_SHA" | sed 's/^./A/')"
ERR="$(fdp_target_sha "$MIXED" 2>&1 >/dev/null)"; RC=$?
[ "$RC" = "1" ] && [ "$ERR" = "target-sha-not-40" ]
chk "a mixed-case 40-hex spelling is refused" "$?"
# The same hole through fdp_contains: git resolves upper-case hex, so the predicate must refuse it
# even when the object exists.
OUT="$(fdp_contains "$REPO" "$UPPER")"; RC=$?
[ "$OUT" = "UNRESOLVABLE" ] && [ "$RC" = "2" ]
chk "fdp_contains refuses an upper-case spelling even though git resolves it" "$?"
# A real but abbreviated object must not resolve either.
OUT="$(fdp_contains "$REPO" "${C_SHA%????????}")"; RC=$?
[ "$OUT" = "UNRESOLVABLE" ] && [ "$RC" = "2" ]
chk "fdp_contains refuses a 32-hex abbreviation of a real commit" "$?"

printf '\n-- fdp_target_from_main: the value comes from the official command or not at all --\n'
OUT="$(fdp_target_from_main "$REPO")"; RC=$?
[ "$OUT" = "$C_SHA" ] && [ "$RC" = "0" ]
chk "fdp_target_from_main prints the repo HEAD as 40 hex" "$?"
OUT="$(fdp_target_from_main "$SANDBOX/no-such-dir" 2>/dev/null)"; RC=$?
[ -z "$OUT" ] && [ "$RC" = "1" ]
chk "fdp_target_from_main prints nothing and fails on a missing repo" "$?"

printf '\n===============================================================================================\n'
printf 'RESULT  PASS=%s  FAIL=%s\n' "$pass" "$fail"
[ "$fail" = "0" ] || exit 1
exit 0
