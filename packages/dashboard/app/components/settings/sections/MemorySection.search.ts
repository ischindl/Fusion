/**
 * Search entries for the Memory section.
 *
 * FNXC:SettingsSearch 2026-07-15-17:35:
 * One entry per settings control the section renders, co-located so a setting and its index entry change in the same edit. Labels and help mirror the section's `t()` calls verbatim: the index matches on the copy operators actually read, so a paraphrase here would make search miss the words on screen.
 * The section's retrieval tester, memory-file picker, and file editor are deliberately absent — they edit no settings key, so they are not settings an operator can search for.
 */
import type { SettingsSearchEntry } from "../search/types";

export const memorySearchEntries: SettingsSearchEntry[] = [
  {
    sectionId: "memory",
    key: "memoryEnabled",
    labelKey: "settings.memory.enableMemoryTools",
    labelFallback: " Enable memory tools ",
    helpKey: "settings.memory.agentsGetMemorySearchMemoryGetAndMemory",
    helpFallback:
      "Agents get memory_search, memory_get, and memory_append tools. Search defaults to qmd with a local file fallback. Default: enabled.",
    keywords: ["recall", "knowledge"],
  },
  /*
  FNXC:StashSessionCapture 2026-08-19-05:09:
  (RUFU-122) Task-terminal transcript upload controls (Stash backend only).
  executorSessionCaptureIncludeStatus is schema-only by design and has no row,
  so it is deliberately absent from this index.
  */
  {
    sectionId: "memory",
    key: "executorSessionCaptureEnabled",
    labelKey: "settings.memory.executorSessionCapture",
    labelFallback: "Executor session capture",
    helpKey: "settings.memory.uploadTaskAgentLogTranscriptToStash",
    helpFallback:
      "Upload each task's agent-log transcript (agent-log.jsonl) to Stash when the task terminalizes (done or failed). Off: only the completion/failure anchor event is captured. Default: enabled.",
    keywords: ["transcript", "agent log", "session"],
  },
  {
    sectionId: "memory",
    key: "executorSessionCaptureMaxEvents",
    labelKey: "settings.memory.maxTranscriptEventsPerTask",
    labelFallback: "Max transcript events per task",
    helpKey: "settings.memory.capOnTranscriptEventsUploadedPerTask",
    helpFallback: "Cap on transcript events uploaded per task (default 20000). The most recent events are kept.",
    keywords: ["cap", "limit", "volume"],
  },
  {
    sectionId: "memory",
    key: "memoryAutoSummarizeEnabled",
    labelKey: "settings.memory.autoSummarizeMemory",
    labelFallback: " Auto-Summarize Memory ",
    helpKey: "settings.memory.automaticallyCompactMemoryWhenItExceedsTheThreshold",
    helpFallback:
      "Automatically compact memory when it exceeds the threshold on a schedule. Default: disabled.",
    keywords: ["condense", "prune", "shrink"],
  },
  {
    sectionId: "memory",
    key: "memoryAutoSummarizeThresholdChars",
    labelKey: "settings.memory.compactionThresholdChars",
    labelFallback: "Compaction Threshold (chars)",
    helpKey: "settings.memory.memoryWillBeCompactedWhenItExceedsThis",
    helpFallback:
      "Memory will be compacted when it exceeds this character count. Default: 50000.",
    keywords: ["size limit", "trigger"],
  },
  {
    /*
    FNXC:SettingsSearch 2026-07-15-17:35:
    Auto-summarize and insight extraction share the label "Schedule (cron)" and its i18n key, so entries are distinguished by `key` alone. This is exactly why the index is keyed by settings field name rather than i18n key — two controls here would otherwise collide.
    */
    sectionId: "memory",
    key: "memoryAutoSummarizeSchedule",
    labelKey: "settings.memory.scheduleCron",
    labelFallback: "Schedule (cron)",
    helpKey: "settings.memory.cronExpressionForAutoSummarizeScheduleDefaultDaily",
    helpFallback:
      "Cron expression for auto-summarize schedule. Default: 0 3 * * * (daily at 3 AM).",
    keywords: ["auto-summarize", "compaction schedule", "timing"],
  },
  {
    sectionId: "memory",
    key: "insightExtractionEnabled",
    labelKey: "settings.memory.enableInsightExtraction",
    labelFallback: " Enable Insight Extraction ",
    helpKey: "settings.memory.periodicallyExtractDurableInsightsFromCompletedTasks",
    helpFallback:
      "Periodically extract durable insights/learnings from completed tasks into memory",
    keywords: ["lessons", "retrospective"],
  },
  {
    sectionId: "memory",
    key: "insightExtractionSchedule",
    labelKey: "settings.memory.scheduleCron",
    labelFallback: "Schedule (cron)",
    helpKey: "settings.memory.cronExpressionForInsightExtractionScheduleDefaultDaily",
    helpFallback:
      "Cron expression for insight extraction schedule (default: daily at 2 AM)",
    keywords: ["insight", "timing"],
  },
  {
    sectionId: "memory",
    key: "memoryDreamsEnabled",
    labelKey: "settings.memory.processDreamsFromDailyMemory",
    labelFallback: " Process dreams from daily memory ",
    helpKey: "settings.memory.turnsDailyNotesIntoDREAMSMdAndPromotes",
    helpFallback:
      "Turns daily notes into DREAMS.md and promotes reusable lessons into MEMORY.md. Default: disabled.",
    keywords: ["synthesis", "consolidation"],
  },
  {
    sectionId: "memory",
    key: "memoryDreamsSchedule",
    labelKey: "settings.memory.dreamSchedule",
    labelFallback: "Dream Schedule",
    helpKey: "settings.memory.cronExpressionForDreamProcessing",
    helpFallback:
      "Cron expression for dream processing. Default: 0 4 * * * (daily at 4 AM).",
    keywords: ["timing"],
  },
  /*
  FNXC:StashSessionCapture 2026-08-19-05:09:
  (RUFU-122) The backend selector and the stash-only URL row were rendered with
  descriptor keys but never registered here — the search-index drift guard
  (settings-search-index.test.ts) fails on any rendered-but-unindexed key, so
  both are indexed alongside the RUFU-122 transcript rows.
  */
  {
    sectionId: "memory",
    key: "memoryBackendType",
    labelKey: "settings.memory.backendLabel",
    labelFallback: "Memory backend",
    helpKey: "settings.memory.backendHelp",
    helpFallback:
      "Which store agent memory reads/writes. Per project: qmd (indexed, default), local files, a read-only backend, or Stash (personal knowledge-base). Switching backends retro-actively is not supported.",
    keywords: ["qmd", "backend", "stash", "store"],
  },
  {
    sectionId: "memory",
    key: "stashUrl",
    labelKey: "settings.memory.stashUrlLabel",
    labelFallback: "Stash server URL",
    helpKey: "settings.memory.stashUrlHelp",
    helpFallback:
      "Base URL of the Stash server (e.g. http://127.0.0.1:3457). Used only when the backend above is Stash. The API key lives in the global secrets store, never in settings.",
    keywords: ["url", "endpoint", "server"],
  },
  /*
  FNXC:StashSemanticRecallRow 2026-12-03-13:59 (RUFU-1313):
  The rendered row and this descriptor must agree — the drift guard fails when a rendered descriptor key
  is missing here, and the help text is what Settings search shows, so it is the same string the row
  renders. Keywords name the affordance rather than the key: an operator searching "semantic", "vector",
  "embedding" or "meaning" is looking for this row and will not type `stashVectorSearch`.
  */
  {
    sectionId: "memory",
    key: "stashVectorSearch",
    labelKey: "settings.memory.semanticRecall",
    labelFallback: "Stash semantic recall",
    helpKey: "settings.memory.semanticRecallHelp",
    helpFallback:
      "Ask Stash for meaning-based recall when a search has two or more words; single-word searches stay on the keyword path. If Stash refuses or fails, the keyword result is returned unchanged, and this server is not asked again for one hour after a 401, 403, 404, 405, 501 or 503. Default: disabled.",
    keywords: ["semantic", "vector", "embedding", "meaning"],
  },
  /*
  FNXC:StashProjectScopeRow 2026-12-03-16:05 (RUFU-1154):
  The rendered row and this descriptor must agree — `settings-search-index.test.ts` fails on a rendered
  descriptor key missing here, and this help text is what Settings search shows, so it is the same string
  the row renders (including the cost sentence: an operator searching for why old memory vanished should
  meet the price of the scope in the same line). Keywords name the affordance, not the key name.
  */
  {
    sectionId: "memory",
    key: "stashScopeUserId",
    labelKey: "settings.memory.stashScopeLabel",
    labelFallback: "Stash project scope (workspace UUID)",
    helpKey: "settings.memory.stashScopeHelp",
    helpFallback:
      "A Stash workspace UUID sent on every memory request, so Stash itself — not Fusion — keeps other projects' rows out. Leave empty to keep today's shared read domain, where Fusion drops foreign rows after they arrive. The price: Stash does not move older memory into a scope, so anything saved before you set this stops appearing in results, and there is no migration to request. A refused scope means this key is not a member of that workspace — a provisioning fix, not something to retry.",
    keywords: ["scope", "workspace", "isolation", "tenancy", "header", "x-stash-scope"],
  },
  /*
  FNXC:StashLegacyReadLaneRow 2026-12-07-00:49 (RUFU-1352):
  The discharge row for the temporary dual-read lane shipped in `0d6be7a0e2` with its half of this pairing
  missing: the row rendered and the drift guard (`settings-search-index.test.ts`) has been RED on `main`
  ever since, because it refuses a rendered descriptor key with no entry here. Search is also the only
  discovery path that matters on mobile, where the operator cannot read the section by scrolling, so a
  lane they want to retire stays unreachable even though the switch is on screen.
  Copy is byte-identical to what the row renders. Keywords name the words an operator reaches for that
  appear nowhere in that copy — "dual read", "pre-scope", "old memory" — never a restatement of the label.
  */
  {
    sectionId: "memory",
    key: "stashLegacyPersonalReadLane",
    labelKey: "settings.memory.stashLegacyLaneLabel",
    labelFallback: "Stash legacy personal read lane",
    helpKey: "settings.memory.stashLegacyLaneHelp",
    helpFallback:
      "While a project scope is set, every Stash search asks twice: once with the scope header and once without it, and the two answers are merged and deduplicated, so memory saved before the scope existed keeps appearing. Turn this off to retire the second request; from then on only rows inside the scope are readable. With no scope configured this changes nothing — there is one store and one request. The merged answer falls back to the scoped half alone when the first request took more than half of the 4-second dual-lane budget. Default: enabled.",
    keywords: ["dual read", "dual lane", "pre-scope", "old memory", "personal domain", "cutover"],
  },
  /*
  FNXC:PerTurnMemoryRecall 2026-08-19-15:05:
  (RUFU-120) The per-turn recall rows were rendered with descriptor keys but never
  registered here — the search-index drift guard (settings-search-index.test.ts) fails
  on any rendered-but-unindexed key, so both rows are indexed now (fixes the red guard).
  */
  {
    sectionId: "memory",
    key: "memoryPerTurnRecallEnabled",
    labelKey: "settings.memory.perTurnRecall",
    labelFallback: " Per-turn memory recall ",
    helpKey: "settings.memory.perTurnRecallHelp",
    helpFallback:
      "Recalls the most relevant memory snippets for the current topic before each chat or task step turn and injects a short, deduped cue into the prompt. Default: enabled.",
    keywords: ["recall", "cue", "focus", "context"],
  },
  {
    sectionId: "memory",
    key: "memoryPerTurnRecallTopK",
    labelKey: "settings.memory.perTurnRecallTopK",
    labelFallback: " Max snippets per turn ",
    helpKey: "settings.memory.perTurnRecallTopKHelp",
    helpFallback: "Maximum number of memory snippets injected per turn. Default: 3.",
    keywords: ["topk", "snippets", "limit"],
  },
  /*
  FNXC:ChatContextGuard 2026-08-19-15:05:
  (RUFU-118) Opt-out toggle for the LCM B.1 pre-overflow compaction gate.
  */
  {
    sectionId: "memory",
    key: "chatPreOverflowCompactionEnabled",
    labelKey: "settings.memory.preOverflowCompaction",
    labelFallback: "Pre-overflow compaction guard",
    helpKey: "settings.memory.preOverflowCompactionHelp",
    helpFallback:
      "Compacts the chat context at ~80% of the model window before a turn would overflow it, preventing single-token replies at the context wall. Default: enabled.",
    keywords: ["compaction", "overflow", "guard", "context", "lcm"],
  },
  {
    sectionId: "memory",
    key: "chatContextBudgetEnabled",
    labelKey: "settings.memory.chatContextBudget",
    labelFallback: "Chat context budget (64K window fit)",
    helpKey: "settings.memory.chatContextBudgetHelp",
    helpFallback:
      "Bounds the chat static context: oversized memory becomes a bounded heading index and chat sessions use the curated chat toolset, so agent chat fits 64K-window models. Disable to restore unbounded memory injection and the full tool set (pre-RUFU-135 behavior). Default: enabled.",
    keywords: ["context", "budget", "memory", "tools", "64k", "lcm", "floor", "kill switch"],
  },
  /*
  FNXC:ChatHandoff 2026-09-09-22:00:
  RUFU-199: cross-session Direct-chat handoff surfaced in the Memory section beside the
  compaction toggles. Handoff is NOT compaction — it moves the conversation to a fresh
  session seeded with a briefing instead of compressing in place — so its search keywords
  deliberately include "continue"/"new chat" rather than only context words.
  */
  {
    sectionId: "memory",
    key: "chatHandoffEnabled",
    labelKey: "settings.memory.chatHandoff",
    labelFallback: "Chat handoff (continue in a fresh chat)",
    helpKey: "settings.memory.chatHandoffHelp",
    helpFallback:
      "Once a chat passes the context threshold below, its header offers one click to continue in a fresh chat with the same agent/model, briefed with a summary of the old conversation. The old chat is archived, not deleted. Unrelated to in-session compaction. Default: enabled.",
    keywords: ["handoff", "continue", "new chat", "fresh chat", "summary", "archive", "long chat"],
  },
  {
    sectionId: "memory",
    key: "chatHandoffThresholdPercent",
    labelKey: "settings.memory.chatHandoffThreshold",
    labelFallback: "Chat handoff context threshold (%)",
    helpKey: "settings.memory.chatHandoffThresholdHelp",
    helpFallback:
      "Context-usage percentage past which the chat header offers the handoff button (50-95). Values outside the range fall back to the default: 75.",
    keywords: ["handoff", "threshold", "context", "percent", "usage"],
  },
];
