---
"@runfusion/fusion": patch
---

summary: Saving a plan or task log no longer warns about dashes, arrows, or quotes - warnings mean a foreign letter again.
category: fix
dev: The agent-text guard (`findDisallowedAgentTextChars`/`assertAgentTextAllowed` in `@fusion/core`) decides by the same three-clause Unicode-script rule as `scripts/check-nonlatin-tracked-text.mjs` instead of an enumerated Slovak roster, so script-less glyphs and non-Slovak Latin diacritics are accepted at every guarded surface while every non-Latin letter is still refused. `fn_task_prompt_write` publishes the mandated `Before -> After Transformation` heading with no warning or `task:agent-text-charset-warned` row. Pinned by the duplicated agreement probe corpus in `packages/core/src/__tests__/agent-text-charset.test.ts` and `scripts/__tests__/check-nonlatin-tracked-text.test.mjs`.
