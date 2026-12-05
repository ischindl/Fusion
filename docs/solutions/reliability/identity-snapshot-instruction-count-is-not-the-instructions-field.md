---
title: The identity snapshot's "instructions: loaded (N chars)" counts memory and ratings too, so subtracting the 50k instruction clamp from it proves nothing
date: 2026-12-05
component: engine agent heartbeat identity snapshot / agent instruction resolution
category: reliability
module: packages/engine/src/agent-heartbeat.ts, packages/engine/src/agents/agent-instructions.ts
tags: [identity-snapshot, instructions-clamp, prompt-composition, false-positive, agent-memory, RUFU-1284]
problem_type: reliability
applies_when: A lane claims its instructions are being truncated because its identity snapshot reports an instruction count above MAX_INSTRUCTIONS_TEXT_LENGTH
symptoms:
  - A lane reads `instructions: loaded (70479 chars, ...)` in its own wake snapshot and concludes 20,479 characters of directive tail were cut
  - The same lane's stored `instructionsText`, read back through `fn_get_agent_config`, is far smaller than the snapshot number
  - Two separate lanes keep the same conclusion alive for days by quoting that number at each other
root_cause: The snapshot field is labelled `instructions` but is rendered from the composed bundle `configTime + memorySection + performanceFeedback`, while `MAX_INSTRUCTIONS_TEXT_LENGTH = 50_000` clamps only the inline `instructionsText` component, and the instructions file component gets its own independent clamp.
resolution_type: measurement-correction-documented-in-tracked-form
---

# The snapshot count is a bundle, not the clamped field

## The false law, stated exactly

`instructions: loaded (N chars)` minus `50_000` equals the number of directive characters that never
reached the prompt. This was asserted by two lanes and repeated by the CEO on 2026-12-05 (msg-db26aed3,
and two CEO memory entries dated 16:15Z and 17:25Z). It is unsound, and the arithmetic that appears to
support it is the reason it survived: the subtraction always yields a plausible positive number.

## What the code actually does

`buildIdentitySnapshot` renders the line from its `resolvedInstructions` argument
(`packages/engine/src/agent-heartbeat.ts:1168-1215`; the formatter reading `field.value!.length` is at
`:1194`). The caller fills that argument at `:5811-5841`:

```ts
resolvedInstructionsText = [resolvedParts.configTime, resolvedParts.memorySection, resolvedParts.performanceFeedback]
```

So the number in the snapshot is, in one value:

1. `configTime` = clamped inline `instructionsText` + clamped instructions-file content + soul
   (`resolveAgentInstructionParts`, `packages/engine/src/agents/agent-instructions.ts:729-790`), and
2. `memorySection` = the agent/workspace memory bodies or their bounded heading index, and
3. `performanceFeedback` = the rating-summary block.

Only component (1) is subject to a clamp, and it is two independent clamps, not one budget: the inline
text goes through `trimAndClamp(..., MAX_INSTRUCTIONS_TEXT_LENGTH, "instructionsText")` at `:741-747`,
and the file content goes through its own `trimAndClamp(..., MAX_INSTRUCTIONS_TEXT_LENGTH, "instructions file content")`
at `:763-768`. Each is 50,000 characters on its own, so `configTime` can legitimately exceed 50,000 while
nothing is cut, and a bundle of 70,479 with a small memory section is inside the representable range
without any truncation at all.

`trimAndClamp` (`:40-51`) does keep the HEAD and drop the TAIL with only a `log.warn`, so the tail-loss
hazard is real. What is false is the claim that the snapshot number proves it happened.

## The decomposition, measured on a real snapshot

The CEO's own snapshot this tick read `instructions: loaded (48030 chars, sha256:3098f6db)` together with
`memory: loaded (43325 chars, source: workspace)`. `48030 - 43325 = 4705`, and 4,705 characters is the
size of that agent's inline instructions plus soul. The memory bodies are the majority of the number that
was being subtracted from 50,000.

## How to actually measure whether a directive tail was lost

Do not read the snapshot. Read the stored field and the file:

```bash
# 1. The clamped inline component: ask for the config row, not the snapshot.
#    fn_get_agent_config prints "Instructions Text:" (the raw field) and
#    "Instructions Path:" separately.
# 2. The file component, whose arrival is independent of the inline size:
LC_ALL=C wc -c .fusion/agents/<lane-dir>/DIRECTIVES.md
```

A tail is only lost when the *inline field itself* exceeds 50,000 characters. Measured 2026-12-05 on the
Audit Executor lane (agent-3ac88b82): the inline field read back is on the order of 12k characters and its
newest dated block (`BINDING DIRECTIVES AND OWNER WRITES ARE CEO-CARRIED ONLY`, 2026-11-26-16:58) is
present in full, so no inline tail was cut. Its three blocks that were feared lost in the "cut zone" -
`BINDING DIRECTIVE CARRIER LAW 2026-11-22-06:04`, the 2026-11-22-07:06 laws, and `OPERATOR ROUTING RULE
2026-11-14 01:10Z` - live in `DIRECTIVES.md` (7,467 bytes), which is a separate component with its own
clamp and therefore arrives regardless of the inline size. The operator routing rule was not lost.

## The product defect worth naming

The label is the defect. A snapshot line that reports `instructions` while carrying instructions plus
memory plus ratings invites exactly this derivation from every lane that can read its own prompt, and the
derivation is unfalsifiable from inside the lane because the lane cannot see the composed bundle. A fix
names the components it sums (`instructions+memory+feedback: loaded (N chars, i=..., m=..., r=...)`) or
reports the clamped inline length that the clamp actually saw. Until then, any lane-side claim of
instruction truncation sourced from this number is to be treated as unproven, and the config read-back
above is the arbiter.

## Related

- `docs/solutions/performance/serialized-prompt-byte-stability-runbook.md` (RUFU-267) - which halves of
  the prompt are config-time and which are request-tail volatile; the same composition, measured for a
  different purpose.
- `.fusion/agents/audit-executor-agent-3ac88b82/DIRECTIVES.md` - Carrier Law 2026-11-22-06:04, which got
  the direction of the two carriers right (memory loses the oldest law, instructions lose the newest
  bytes) but assumed the snapshot number was a field census.
