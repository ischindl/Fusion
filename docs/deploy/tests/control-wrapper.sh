#!/usr/bin/env bash
# Negative control: the shape the host script has TODAY, with no freeze block anywhere near the guard.
# It performs its guard and its refusal exactly as the modelled script does. Its purpose is one measured
# fact: this shape issues ZERO settings requests, so a green Test A proves the block -- and not some
# daemon-side behavior -- is what makes the freeze appear at all.
set -euo pipefail
: "${STATE_DIR:?}"
printf 'REFUSED merge in-flight m1=1 m2=1\n' >>"$STATE_DIR/state"
exit 0
