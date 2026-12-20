#!/usr/bin/env bash
# Model of /home/schindler/bin/fusion-prod-redeploy-on-landing.sh at the shape RUFU-1305 inserts into.
# The real script is operator-owned and outside this card's write boundary; this driver reproduces only
# the contract the window block is told to satisfy: staging + early exit above, the freeze call, the
# window_acquire call (replacing the two samples), and the named exit codes.
#
#   PATH_KIND=refusal|deployed|dirty|build|healthfail   which exit path the run takes
#   MERGE_ACTIVITY_COUNT=<n>                            legacy single-count stub (kept for negative controls)
#   DW_SCENARIO=<name>                                  env-selected shape for the window block tests
#   DW_REQUEST_ID=<id>                                  pending deploy request identity (episode key)
#   DW_DB_URL=<url>                                     database URL for the library (shimmed in tests)
#   LIBRARY=<path>                                      merge-liveness library to source (the install
#                                                       map's ". $HOME/bin/lib/..." line)
#   WINDOW_BLOCK=<path>                                 window block to source (PART A)
#   DW_NO_PREFREEZE=1                                   skip the script's own freeze_acquire so the
#                                                       window block's drain acquires the freeze itself
#   DW_EMPTY_LANES=1                                    test hook: model an empty terminal lane vocabulary
#   NOTHING_TO_ACTIVATE=1                               the script's own "prod is at tip" early exit
#
# The window block is sourced AFTER the freeze block (PART A order) and its window_acquire call replaces
# the two-sample guard. The episode state directory is shared across invocations so durability across the
# 3-minute restart is what is under test.
#
# FNXC:DeployWindowDriver 2026-12-20-09:53 (RUFU-1305):
# The driver gains the hooks the window-block scenarios need: LIBRARY sources the merge-liveness
# library, DW_NO_PREFREEZE lets the drain acquire the freeze itself, DW_EMPTY_LANES models an empty
# terminal lane vocabulary, and DW_DB_URL keeps the unset-vs-empty distinction so an explicitly empty
# URL reaches the library as absent. The window block captures DW_STATE_DIR/DW_LOG at SOURCE time, so
# DEPLOY_WINDOW_STATE_DIR/DEPLOY_WINDOW_LOG are exported BEFORE the source — exporting them after
# would leave the block writing to its defaults.
set -euo pipefail

: "${PATH_KIND:=refusal}"
: "${STATE_DIR:?STATE_DIR must point at a scratch directory}"
: "${FREEZE_BLOCK:?FREEZE_BLOCK must point at deploy-freeze-block.sh}"
watchdog_state="$STATE_DIR/state"

# WINDOW_BLOCK is optional: when set, the window block's window_acquire replaces the two samples.
# When unset, the legacy two-sample shape remains (RUFU-1187 negative controls).

# --- staging region and the script's own early exit (above the freeze, by design) ---
if [ "${NOTHING_TO_ACTIVATE:-0}" = "1" ]; then
  printf 'NOOP prod already at staged tip\n' >>"$watchdog_state"
  exit 0
fi

# shellcheck disable=SC1090
source "$FREEZE_BLOCK"   # PART A: helpers + the EXIT trap that releases on every path

# The merge-liveness library — the install map's source line ". $HOME/bin/lib/fusion-merge-liveness.sh".
# Without it window_acquire refuses with merge-liveness-lib-missing, exactly like a half-installed host.
if [ -n "${LIBRARY:-}" ] && [ -r "$LIBRARY" ]; then
  # shellcheck disable=SC1090
  source "$LIBRARY"
fi

# Test hook: model an operator who configured an EMPTY terminal lane vocabulary. The library refuses
# with lane-vocabulary-unreadable instead of defaulting to "nothing is terminal".
if [ "${DW_EMPTY_LANES:-0}" = "1" ]; then
  MLV_TERMINAL_LANES=""
fi

# The window block is optional. When WINDOW_BLOCK is set, source it and replace the two samples
# with window_acquire. When unset, the legacy two-sample shape remains for RUFU-1187 controls.
# The block captures DW_STATE_DIR / DW_LOG at SOURCE time, so the state-dir and log exports must
# happen BEFORE the source — exporting them after would leave the block writing to its defaults.
if [ -n "${WINDOW_BLOCK:-}" ] && [ -r "$WINDOW_BLOCK" ]; then
  export DEPLOY_WINDOW_STATE_DIR="$STATE_DIR/window"
  export DEPLOY_WINDOW_LOG="$STATE_DIR/watchdog-window.log"
  # shellcheck disable=SC1090
  source "$WINDOW_BLOCK"   # PART A: window_acquire, durable episode, decision provenance
  HAS_WINDOW_BLOCK=1
else
  HAS_WINDOW_BLOCK=0
fi

# The guard's measurement. When the window block is active, it drives the measurement through the
# merge-liveness library. Otherwise the legacy single-count stub remains for negative controls.
merging_now() { printf '%s\n' "${MERGE_ACTIVITY_COUNT:-0}"; }

# --- PART B: the one call line, immediately before the guard block ---
# DW_NO_PREFREEZE=1 models the window block's drain acquiring the freeze itself (the freeze-first
# case where the script has NOT frozen before the window call). Otherwise the script's own
# freeze_acquire runs first, exactly as the RUFU-1187 PART B line does on the real host.
if [ "${DW_NO_PREFREEZE:-0}" != "1" ]; then
  freeze_acquire || {
    printf 'REFUSED freeze-write-failed\n' >>"$watchdog_state"
    exit 0
  }
fi

# Model hook for the release-ownership witness: a foreign writer taking the marker over while this run
# works is the state the real script can reach (a tick, an operator, a second deployer). The block, not
# the model, decides what happens next, so the hook only creates the state and asserts nothing.
if [ "${BREAK_MARKER_AFTER_FREEZE:-0}" = "1" ]; then
  printf 'FREEZE_SINCE=%s\nFREEZE_FOR=D-foreign\nFREEZE_WRITER=somebody-else\nFREEZE_PID=999999\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"${DEPLOY_FREEZE_STATE:-$STATE_DIR/freeze-state}"
fi

# The window block's call line replaces the two samples when it is active. DATABASE_URL and REQUEST_ID
# come from the environment; the test harness shims psql so no real database is needed.
if [ "$HAS_WINDOW_BLOCK" = "1" ]; then
  # Distinguish "unset" from "set but empty": an explicitly empty DW_DB_URL must reach the library
  # as absent (database-url-absent), not be silently replaced by the default.
  if [ "${DW_DB_URL+x}" != "x" ]; then
    DW_DB_URL="postgresql://localhost:5432/fusion"
  fi
  DW_REQUEST_ID="${DW_REQUEST_ID:-D-0000}"

  window_acquire "$DW_DB_URL" "$DW_REQUEST_ID" || {
    rc=$?
    case "$rc" in
      1) printf 'REFUSED merge-busy\n' >>"$watchdog_state"; exit 0 ;;
      2) printf 'REFUSED merge-liveness-lib-missing\n' >>"$watchdog_state"; exit 0 ;;
      3) printf 'REFUSED freeze-lever-missing\n' >>"$watchdog_state"; exit 0 ;;
      4) printf 'REFUSED drain-deadline-exceeded\n' >>"$watchdog_state"; exit 0 ;;
      5) printf 'REFUSED merge-not-measured\n' >>"$watchdog_state"; exit 0 ;;
      6) printf 'REFUSED drain-not-monotonic\n' >>"$watchdog_state"; exit 0 ;;
      7) printf 'REFUSED freeze-ownership-lost\n' >>"$watchdog_state"; exit 0 ;;
      8) printf 'REFUSED escape-proof-failed\n' >>"$watchdog_state"; exit 0 ;;
      *) printf 'BUG unknown window rc=%s\n' "$rc" >>"$watchdog_state"; exit 99 ;;
    esac
  }
else
  # Legacy two-sample shape (RUFU-1187 controls).
  m1="$(merging_now)"
  m2="$(merging_now)"
  if [ "$m1" != "0" ] || [ "$m2" != "0" ]; then
    printf 'REFUSED merge in-flight m1=%s m2=%s\n' "$m1" "$m2" >>"$watchdog_state"
    exit 0
  fi
fi

# The freeze is held for the drain inside window_acquire; release is the freeze block's EXIT trap.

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
