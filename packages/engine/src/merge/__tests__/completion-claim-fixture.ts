/*
FNXC:CompletionClaimEvidence 2026-12-03-09:23 (RUFU-484):
The canonical RUFU-355 claim text, in ONE module both completion-claim suites replay. The task spec
records the incident's particulars — the `DELIVERED (landed on main, card done)` headline, commits
`976a2034d` and `59c633591`, "3 files / 222 insertions, 3 passing tests", the
`packages/engine/src/prompts/heartbeat.ts` artifact, and the pre-emptive "would be a false REVISE"
clause — but not its byte-for-byte text, so this fixture is the canonical shape the parser is pinned
against. It is a plain module rather than an export of the guard's own test file because importing a
`*.test.ts` would re-register that suite's cases inside the importer's run.

The layout is deliberate: each cited SHA sits on a line that also carries a commit-context keyword,
because the citation window this parser owns is the LINE — a path's dots are not sentence punctuation,
so a line is the only split that is decidable in this text domain.
*/
export const RUFU_355_CLAIM_TEXT = [
  "DELIVERED (landed on main, card done)",
  "",
  "commit 976a2034d and commit 59c633591 landed on main.",
  "Files touched: 3, 222 insertions, 3 passing tests.",
  "Artifacts are present on main: packages/engine/src/prompts/heartbeat.ts",
  "The missing-artifact finding would be a false REVISE because the artifacts ARE present on main.",
].join("\n");
