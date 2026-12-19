export * from "./recall-types.js";
export * from "./recall-dedup.js";
export * from "./recall-search.js";
export {
  appendRecall,
  deleteRecallRecord,
  getRecallRecord,
  listRecall,
  mergeRecallGraphNodeIds,
  searchRecall,
} from "./recall-store.js";

export {
  buildPerTurnMemoryRecallCue,
  deriveRecallKeywords,
  __resetPerTurnRecallDedupForTests,
  PER_TURN_RECALL_CUE_MAX_CHARS,
  PER_TURN_RECALL_LANE_T_SHARE_MAX_CHARS,
  // FNXC:MemoryTruncationNotice 2026-12-19-02:51 (RUFU-822): the cue's omission-notice reserve and
  // formatter must ride the recall facade (and therefore the main barrel via `export *`) so an
  // engine-side consumer can assert the cue against the shared formatter instead of a re-derivation.
  // index.gate.ts lists them separately; this list is what index.ts actually re-exports.
  PER_TURN_RECALL_OMISSION_NOTICE_RESERVE_CHARS,
  formatPerTurnRecallOmissionNotice,
  PER_TURN_RECALL_SNIPPET_MAX_CHARS,
  PER_TURN_RECALL_TOPIC_MAX_CHARS,
  PER_TURN_RECALL_TOPK_DEFAULT,
  PER_TURN_RECALL_TOPK_MAX,
  PER_TURN_RECALL_TOPK_MIN,
  PER_TURN_RECALL_DEDUP_MAX_SESSIONS,
  PER_TURN_RECALL_DEDUP_MAX_SIGNATURES,
  RECALL_KEYWORD_MAX_QUERY_LENGTH,
  RECALL_KEYWORD_MAX_TERM_LENGTH,
  RECALL_KEYWORD_MAX_TERMS,
} from "./per-turn-recall.js";
export type { PerTurnRecallOptions } from "./per-turn-recall.js";

/*
FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822):
The recall facade carries the shared bounded-excerpt helper beside the cue builder that uses it,
so a recall consumer can clamp its own excerpts through the ONE marker shape instead of a rival
silent cut.
*/
export { clampMemoryExcerpt, buildMemoryOmissionMarker, type BoundedMemoryExcerpt } from "../memory-excerpt.js";
