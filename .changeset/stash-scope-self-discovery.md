---
"@runfusion/fusion": minor
---

summary: Settings → Memory can pull a project's Stash scope from the Stash server instead of pasting a UUID.
category: feature
dev: `POST /api/memory/stash/scope` with `{op:"discover"|"provision", label?, apply?}`. Discovery sends no `X-Stash-Scope` header and contains no activation call site (asserted in `stash-scope-discovery.test.ts`); `provision` needs an explicit label and refuses a duplicate label instead of minting a second, unrecoverable workspace. Nothing is written to `stashScopeUserId` without `apply: true`.
