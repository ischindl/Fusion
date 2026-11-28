#!/usr/bin/env bash
# Model of /home/schindler/bin/fusion-prod-redeploy-on-landing.sh at the shape RUFU-1187 has to insert
# into. The real script could not be read from this session (the worktree boundary refuses
# /home/schindler/bin), so this driver reproduces only the contract the block is told to satisfy:
# staging + early exit above, the freeze call immediately before the guard, the guard's two samples,
# and the named exit codes. Sourcing the block is exactly what pasting Part A does, and the trap the
# block installs is what must release the freeze on every one of those paths.
#
#   PATH_KIND=refusal|deployed|dirty|build|healthfail   which exit path the run takes
#   MERGE_ACTIVITY_COUNT=<n>                            the guard's injected sample (see notes doc)
#   NOTHING_TO_ACTIVATE=1                               the script's own "prod is at tip" early exit
set -euo pipefail

: "${PATH_KIND:=refusal}"
: "${STATE_DIR:?STATE_DIR must point at a scratch directory}"
: "${FREEZE_BLOCK:?FREEZE_BLOCK must point at deploy-freeze-block.sh}"
watchdog_state="$STATE_DIR/state"

# --- staging region and the script's own early exit (above the freeze, by design) ---
if [ "${NOTHING_TO_ACTIVATE:-0}" = "1" ]; then
  printf 'NOOP prod already at staged tip\n' >>"$watchdog_state"
  exit 0
fi

# shellcheck disable=SC1090
source "$FREEZE_BLOCK"   # PART A: helpers + the EXIT trap that releases on every path

# The guard's measurement, injected count behind the same sample shape: what the number MEANS is
# unchanged ("cards in merging* plus running merge work items"), only where it comes from.
merging_now() { printf '%s\n' "${MERGE_ACTIVITY_COUNT:-0}"; }

# --- PART B: the one line, immediately before the guard block, refusal wired to the script's own ---
freeze_acquire || {
  printf 'REFUSED freeze-write-failed\n' >>"$watchdog_state"
  exit 0
}

# Model hook for the release-ownership witness: a foreign writer taking the marker over while this run
# works is the state the real script can reach (a tick, an operator, a second deployer). The block, not
# the model, decides what happens next, so the hook only creates the state and asserts nothing.
if [ "${BREAK_MARKER_AFTER_FREEZE:-0}" = "1" ]; then
  printf 'FREEZE_SINCE=%s\nFREEZE_FOR=D-foreign\nFREEZE_WRITER=somebody-else\nFREEZE_PID=999999\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$DEPLOY_FREEZE_STATE"
fi

m1="$(merging_now)"
m2="$(merging_now)"
if [ "$m1" != "0" ] || [ "$m2" != "0" ]; then
  printf 'REFUSED merge in-flight m1=%s m2=%s\n' "$m1" "$m2" >>"$watchdog_state"
  exit 0
fi

case "$PATH_KIND" in
  refusal)
    printf 'REFUSED merge in-flight (post-freeze)\n' >>"$watchdog_state"
    exit 0
    ;;
  dirty)
    printf 'REFUSED tracked dirt or low disk\n' >>"$watchdog_state"
    exit 5
    ;;
  build)
    printf 'REFUSED fast-forward, install or build\n' >>"$watchdog_state"
    exit 6
    ;;
  healthfail)
    printf 'REFUSED health loop did not confirm the restart\n' >>"$watchdog_state"
    exit 7
    ;;
  deployed)
    printf 'DEPLOYED\n' >>"$watchdog_state"
    exit 0
    ;;
  *)
    printf 'BUG unknown PATH_KIND\n' >>"$watchdog_state"
    exit 99
    ;;
esac
