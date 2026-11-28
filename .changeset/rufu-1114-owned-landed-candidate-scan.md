---
"@runfusion/fusion": patch
---

summary: A card is no longer told its delivery is unproven when one history match was refused.
category: fix
dev: The owned-landed proof now tries every bounded `git log --grep` candidate (named bound `OWNED_LANDED_CANDIDATE_HYDRATION_BOUND` = 20, `--max-count=20` unchanged) instead of only the first hit, and the `unproven` `missing-evidence` details gained `refusedCandidateCount` plus deduped `refusalReasons` (`foreign-project` | `anachronistic`) so a refusal is distinguishable from an empty grep. Refusal strictness is unchanged.
