/*
FNXC:TipAdvanceParkOwner 2026-12-08-00:31:
RUFU-1374. The tip-advance exhaustion park (AiMergeIntegrationTipAdvanceExhaustedError, written by
the merge lane's catch arm in project-engine.ts) is a refusal class that can park a card, so per the
repo's RefusalOwnership standing rule the recovery matcher must consume the SAME exported literal the
producer writes — a repeated sentence on the matching side is the drift that silently orphans every
parked card. This module is that single source: the token, the window bound, and the recognizer.

The producer (merger-ai.ts) composes its error message from TIP_ADVANCE_EXHAUSTED_TOKEN, and the
recovery owner (self-healing.ts `reconcileTipAdvanceExhaustionParks`) recognizes the persisted
`task.error` through `isTipAdvanceExhaustedError`. Neither side may restate the sentence.

Why the window constant lives here too: the park's own premise is self-negating — after
TIP_ADVANCE_REBUILD_WINDOW_MS the merge lane's `carryEpisodeAcrossTipAdvance` resets the rebuild
counter to 1 by construction, so a terminal `failed` park written by the ceiling is re-derivable as
runnable once the window expires. The recovery sweep must read the SAME window the producer counts
against; a copied 6 h literal on the matching side would let the two disagree about when a park is
stale. The value is the repo's shared re-notify cooldown, never a second invented duration.
*/
import { WEDGE_RENOTIFY_COOLDOWN_MS } from "@fusion/core";

/**
 * The stable envelope of the tip-advance exhaustion error message. The producer template must start
 * with this exact string and the recognizer must test for it with `startsWith`; changing either
 * side alone breaks the owner link and re-orphans the class.
 */
export const TIP_ADVANCE_EXHAUSTED_TOKEN = "AI merge stopped: the integration branch moved";

/**
 * The rebuild-counting window, shared verbatim with `carryEpisodeAcrossTipAdvance`
 * (merger-ai.ts). A park older than this window has a reset counter by construction.
 */
export const TIP_ADVANCE_REBUILD_WINDOW_MS = WEDGE_RENOTIFY_COOLDOWN_MS;

/** True when a persisted `task.error` carries the tip-advance exhaustion park envelope. */
export function isTipAdvanceExhaustedError(error: string | undefined): boolean {
  return typeof error === "string" && error.startsWith(TIP_ADVANCE_EXHAUSTED_TOKEN);
}