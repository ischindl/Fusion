#!/usr/bin/env bash
# Model of the top of one round of /home/schindler/bin/fusion-deploy-debt-tick.sh. The block is
# pasted at the very start of the real round, before debt detection, and everything below it stands
# for that debt half — in the real script it is the part authorized to append
# `TICK -> DEPLOYER - REQUEST` to HANDOFF.md, deduplicating by reading that same file. With
# DFZ_TICK_EXPIRY_ONLY=1 the block exits inside the insurance, so that half must never run.
set -euo pipefail

: "${TICK_BLOCK:?TICK_BLOCK must point at tick-expiry-block.sh}"

# shellcheck disable=SC1090
source "$TICK_BLOCK"

printf 'debt-half-ran at %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"${DEBT_RAN:?DEBT_RAN must name a scratch file}"
