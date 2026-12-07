---
"@runfusion/fusion": patch
---

summary: A completion summary containing a shell command no longer refuses its own card at the merge door.
category: fix
dev: Citation extraction in `packages/engine/src/merge/completion-claim-evidence-guard.ts` stops harvesting path tokens that follow a command-runner keyword on the same line (`pnpm`, `npx`, `vitest`, `tsc`, …), because a command's argument list is not a delivery claim. Measured on RUFU-654: landed test file, `mergeConfirmed: true`, re-refused at 04:51Z/04:52Z/07:55Z over `pnpm --filter @fusion/engine exec vitest run src/__tests__/merge-orphan-durable-write-inventory-drift.test.ts` quoted in its closing summary. Suppression is positional, not a package-root resolution, so the proof-entry suffix match and its misattribution property are unchanged; the RUFU-780 replay fixture now asserts the new contract (its delivery bullet is still harvested) and a paired case locks that a file named in prose before the command is still held to it.
