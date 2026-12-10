---
"@runfusion/fusion": patch
---

summary: Droid tool results now reach the model inside the shared untrusted-data envelope instead of as raw text.
category: fix
dev: plugins/fusion-plugin-droid-runtime routes all four tool-result sites through markToolResultAsUntrusted from a byte-identical carrier of packages/pi-claude-cli/src/tool-result-authority.ts (RUFU-885 Resolution C, chosen by measurement: the bare package specifier fails emitted mode and the dependency edge breaks the lockfile and package-build derivation); scripts/check-tool-result-authority-drift.mjs enforces byte-identity in the blocking pretest and gate chains, so the zero-authority rule now holds on both owned prompt-assembly layers.
