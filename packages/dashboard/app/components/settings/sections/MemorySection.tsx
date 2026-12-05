import { Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { MemoryBackendCapabilities, MemoryBackendStatus, MemoryFileInfo, MemoryRetrievalTestResult, } from "../../../api";
import { MemoryStashScopeNotice, MemoryStashScopeStateNotice } from "../../MemoryStashScopeNotice";
import { FileEditor } from "../../FileEditor";
import { SettingsToggleRow } from "../SettingsToggleRow";
import { SettingsNumberRow } from "../SettingsNumberRow";
import { SettingsTextRow } from "../SettingsTextRow";
import { SettingsSelectRow } from "../SettingsSelectRow";
import { SettingsHelpTip } from "../SettingsHelpTip";
import { StashScopeDiscover } from "../StashScopeDiscover";
import type { SectionBaseProps } from "./context";
import { LoadingSpinner } from "../../LoadingSpinner";
const MEMORY_FILE_OPTION_LABEL_MAX_CHARS = 72;
function truncateMiddle(value: string, maxChars: number): string {
    if (value.length <= maxChars) {
        return value;
    }
    const visibleChars = Math.max(1, maxChars - 1);
    const startChars = Math.ceil(visibleChars / 2);
    const endChars = Math.floor(visibleChars / 2);
    return `${value.slice(0, startChars)}…${value.slice(value.length - endChars)}`;
}
function formatMemoryFileOptionLabel(file: MemoryFileInfo): string {
    const fullLabel = `${file.label} — ${file.path}`;
    return truncateMiddle(fullLabel, MEMORY_FILE_OPTION_LABEL_MAX_CHARS);
}
export interface MemorySectionMemoryProps {
    memoryCapabilities: MemoryBackendCapabilities | null;
    /** Project the Stash scope lookup runs against; the route reads `stashUrl` and the key from it. */
    projectId?: string;
    memoryBackendStatus: MemoryBackendStatus | null;
    memoryBackendLoading: boolean;
    memoryBackendError: string | null;
    memoryFiles: MemoryFileInfo[];
    selectedMemoryPath: string;
    setSelectedMemoryPath: (path: string) => void;
    memoryContent: string;
    setMemoryContent: (content: string) => void;
    memoryLoading: boolean;
    memoryDirty: boolean;
    setMemoryDirty: (dirty: boolean) => void;
    memoryTestQuery: string;
    setMemoryTestQuery: (query: string) => void;
    memoryTestLoading: boolean;
    memoryTestResult: MemoryRetrievalTestResult | null;
    qmdInstallLoading: boolean;
    dreamRunning: boolean;
    memoryCompactLoading: boolean;
    onInstallQmd: () => void;
    onTestMemoryRetrieval: () => void;
    onDreamNow: () => void;
    onCompactMemory: () => void;
    onSaveMemory: () => void;
}
export interface MemorySectionProps extends SectionBaseProps {
    memory: MemorySectionMemoryProps;
}
export function MemorySection({ form, setForm, memory }: MemorySectionProps) {
    const { t } = useTranslation("app");
    const { projectId, memoryCapabilities: capabilities, memoryBackendStatus: backendStatus, memoryBackendLoading: backendLoading, memoryBackendError: backendError, memoryFiles, selectedMemoryPath, setSelectedMemoryPath, memoryContent, setMemoryContent, memoryLoading, memoryDirty, setMemoryDirty, memoryTestQuery, setMemoryTestQuery, memoryTestLoading, memoryTestResult, qmdInstallLoading, dreamRunning, memoryCompactLoading, onInstallQmd, onTestMemoryRetrieval, onDreamNow, onCompactMemory, onSaveMemory, } = memory;
    // Determine if editing is allowed
    const isMemoryEnabled = form.memoryEnabled !== false;
    const backendStatusResolved = !backendLoading && backendStatus !== null;
    const isBackendWritable = backendStatusResolved ? (capabilities?.writable ?? true) : true;
    const isEditingAllowed = isMemoryEnabled && isBackendWritable;
    const selectedMemoryFile = memoryFiles.find((file) => file.path === selectedMemoryPath);
    const memoryLayerNames: Record<MemoryFileInfo["layer"], string> = {
        "long-term": "Long-term",
        daily: "Daily",
        dreams: "Dreams",
    };
    return (<>
      {/*
      FNXC:SettingsHelp 2026-07-16-12:45:
      Section intro moved behind the shared "?" beside the heading — operator requirement: no inline description paragraphs in Settings.
      */}
      <div className="settings-field-label-row">
        <h4 className="settings-section-heading">{t("settings.memory.memory", "Memory")}</h4>
        <SettingsHelpTip settingKey="memory-section">{t("settings.memory.memoryLivesIn", " Memory lives in ")}<code>.fusion/memory/</code>{t("settings.memory.agentsSearchWithQmdFirstFallBackTo", ". Agents search with qmd first, fall back to local files when qmd is missing, and open exact line windows only when needed. ")}</SettingsHelpTip>
      </div>

      <SettingsToggleRow
        descriptor={{
          key: "memoryEnabled",
          label: t("settings.memory.enableMemoryTools", " Enable memory tools "),
          help: t("settings.memory.agentsGetMemorySearchMemoryGetAndMemory", "Agents get memory_search, memory_get, and memory_append tools. Search defaults to qmd with a local file fallback. Default: enabled."),
          scope: "project",
        }}
        value={form.memoryEnabled !== false}
        onChange={(v) => setForm((f) => ({ ...f, memoryEnabled: v === true }))}
      />

      {/*
      FNXC:StashSessionCapture 2026-08-19-04:37:
      (RUFU-122) Task-terminal transcript upload controls, shown only when the
      backend is Stash (same condition as the other stash rows — the feature is
      inert for every other backend) and disabled (not hidden) when memory is
      off. The toggle gates the transcript upload only (the RUFU-068 terminal
      anchor still fires when off) and defaults ON; the number row caps
      transcript events per task (min 100 / max 100000 / step 1000, default
      20000, most recent events kept). executorSessionCaptureIncludeStatus is
      schema-only by design and deliberately has NO row here.
      */}
      {form.memoryBackendType === "stash" && (<SettingsToggleRow
          descriptor={{
            key: "executorSessionCaptureEnabled",
            label: t("settings.memory.executorSessionCapture", "Executor session capture"),
            help: t("settings.memory.uploadTaskAgentLogTranscriptToStash", "Upload each task's agent-log transcript (agent-log.jsonl) to Stash when the task terminalizes (done or failed). Off: only the completion/failure anchor event is captured. Default: enabled."),
            scope: "project",
            disabled: !isMemoryEnabled,
          }}
          value={form.executorSessionCaptureEnabled ?? true}
          onChange={(v) => setForm((f) => ({ ...f, executorSessionCaptureEnabled: v === true }))}
        />)}
      {form.memoryBackendType === "stash" && (<SettingsNumberRow
          descriptor={{
            key: "executorSessionCaptureMaxEvents",
            label: t("settings.memory.maxTranscriptEventsPerTask", "Max transcript events per task"),
            help: t("settings.memory.capOnTranscriptEventsUploadedPerTask", "Cap on transcript events uploaded per task (default 20000). The most recent events are kept."),
            scope: "project",
            min: 100,
            max: 100000,
            step: 1000,
            disabled: !isMemoryEnabled,
          }}
          value={typeof form.executorSessionCaptureMaxEvents === "number" ? form.executorSessionCaptureMaxEvents : 20000}
          onChange={(v) => setForm((f) => ({ ...f, executorSessionCaptureMaxEvents: v === null ? 20000 : v }))}
        />)}

      {/*
      FNXC:PerTurnMemoryRecall 2026-08-19-01:15:
      RUFU-120 (B.2 LCM phase 2): per-turn proactive memory recall. Before every
      agent chat/step prompt, a bounded recall for the current topic is prepended
      so relevant memory stays in context even when older cues were evicted by
      compaction. On by default (memoryPerTurnRecallEnabled: true); recall costs
      nothing when there is no topical memory to surface, and the top-K row is
      gated on the toggle (same pattern as the auto-summarize threshold below).
      */}
      <SettingsToggleRow
        descriptor={{
          key: "memoryPerTurnRecallEnabled",
          label: t("settings.memory.perTurnRecall", " Per-turn memory recall "),
          help: t("settings.memory.perTurnRecallHelp", "Recalls the most relevant memory snippets for the current topic before each chat or task step turn and injects a short, deduped cue into the prompt. Default: enabled."),
          scope: "project",
        }}
        value={form.memoryPerTurnRecallEnabled !== false}
        onChange={(v) => setForm((f) => ({ ...f, memoryPerTurnRecallEnabled: v === true }))}
      />

      {(form.memoryPerTurnRecallEnabled !== false) && (
        <SettingsNumberRow
          descriptor={{
            key: "memoryPerTurnRecallTopK",
            label: t("settings.memory.perTurnRecallTopK", " Max snippets per turn "),
            help: t("settings.memory.perTurnRecallTopKHelp", "Maximum number of memory snippets injected per turn. Default: 3."),
            scope: "project",
            min: 1,
            max: 10,
            step: 1,
          }}
          value={form.memoryPerTurnRecallTopK ?? 3}
          onChange={(v) => setForm((f) => ({ ...f, memoryPerTurnRecallTopK: v || 3 }))}
        />
      )}

      {/*
      FNXC:ChatContextGuard 2026-08-19-15:05:
      RUFU-118: LCM B.1 as an opt-out project option (selectable feature, not
      always-on — user requirement: not every operator wants the pre-overflow
      compaction gate). On by default: without it a context at the model wall
      degrades to 1-token replies (pi threshold compaction never fires for
      zero-usage providers — earendil-works/pi#8328). Sits next to the B.2 recall
      toggle because operators think of LCM as one feature pair.
      */}
      <SettingsToggleRow
        descriptor={{
          key: "chatPreOverflowCompactionEnabled",
          label: t("settings.memory.preOverflowCompaction", "Pre-overflow compaction guard"),
          help: t("settings.memory.preOverflowCompactionHelp", "Compacts the chat context at ~80% of the model window before a turn would overflow it, preventing single-token replies at the context wall. Default: enabled."),
          scope: "project",
        }}
        value={form.chatPreOverflowCompactionEnabled !== false}
        onChange={(v) => setForm((f) => ({ ...f, chatPreOverflowCompactionEnabled: v === true }))}
      />

      {/*
      FNXC:ChatContextBudget 2026-08-20-16:20:
      Runtime kill switch for the RUFU-135 chat context budget (bounded memory
      inlining + curated chat tool allowlist). Sits next to the guard toggle
      because operators think of LCM as one feature pair; disabling restores
      the pre-RUFU-135 unbounded-memory / full-toolset prompt shape without a
      redeploy (user requirement: every LCM behavior change must be disableable
      as a feature).
      */}
      <SettingsToggleRow
        descriptor={{
          key: "chatContextBudgetEnabled",
          label: t("settings.memory.chatContextBudget", "Chat context budget (64K window fit)"),
          help: t("settings.memory.chatContextBudgetHelp", "Bounds the chat static context: oversized memory becomes a bounded heading index and chat sessions use the curated chat toolset, so agent chat fits 64K-window models. Disable to restore unbounded memory injection and the full tool set (pre-RUFU-135 behavior). Default: enabled."),
          scope: "project",
        }}
        value={form.chatContextBudgetEnabled !== false}
        onChange={(v) => setForm((f) => ({ ...f, chatContextBudgetEnabled: v === true }))}
      />

      {/*
      FNXC:ChatHandoff 2026-09-09-22:00:
      RUFU-199: cross-session Direct-chat handoff. Sits with the two compaction-adjacent
      toggles above because operators evaluate them as one context-health group, but the
      mechanism is deliberately different: those compact IN one session, while this offers a
      fresh session seeded with a briefing of the old one. The enable row is the kill switch
      (same opt-out-as-a-feature shape as the neighbors, per the LCM user requirement that
      every behavior change be disableable without a redeploy); the threshold row gates when
      the header button appears, measured against the same advisory percentage the read-only
      context meter shows. Range matches the server clamp (50-95); values outside it fall
      back to 75 rather than firing the button on every chat or never.
      */}
      <SettingsToggleRow
        descriptor={{
          key: "chatHandoffEnabled",
          label: t("settings.memory.chatHandoff", "Chat handoff (continue in a fresh chat)"),
          help: t("settings.memory.chatHandoffHelp", "Once a chat passes the context threshold below, its header offers one click to continue in a fresh chat with the same agent/model, briefed with a summary of the old conversation. The old chat is archived, not deleted. Unrelated to in-session compaction. Default: enabled."),
          scope: "project",
        }}
        value={form.chatHandoffEnabled !== false}
        onChange={(v) => setForm((f) => ({ ...f, chatHandoffEnabled: v === true }))}
      />

      {(form.chatHandoffEnabled !== false) && (
        <SettingsNumberRow
          descriptor={{
            key: "chatHandoffThresholdPercent",
            label: t("settings.memory.chatHandoffThreshold", "Chat handoff context threshold (%)"),
            help: t("settings.memory.chatHandoffThresholdHelp", "Context-usage percentage past which the chat header offers the handoff button (50-95). Values outside the range fall back to the default: 75."),
            scope: "project",
            min: 50,
            max: 95,
            step: 1,
          }}
          value={form.chatHandoffThresholdPercent ?? 75}
          onChange={(v) => setForm((f) => ({ ...f, chatHandoffThresholdPercent: v || 75 }))}
        />
      )}

      {backendLoading ? (<div className="form-group">
          <small className="settings-muted">{t("settings.memory.checkingMemoryWriteAccess", "Checking memory write access...")}</small>
        </div>) : backendError ? (<div className="form-group">
          <small className="field-error">{t("settings.memory.failedToLoadBackendStatus", "Failed to load backend status: ")}{backendError}</small>
        </div>) : null}

      {backendStatusResolved && backendStatus.qmdAvailable === false && (<div className="settings-empty-state memory-status-message">
          <span>{t("settings.memory.qmdIsNotInstalledSearchWillUseLocal", " qmd is not installed. Search will use local files. Install indexed retrieval: ")}<code>{backendStatus.qmdInstallCommand || "bun install -g @tobilu/qmd"}</code>
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onInstallQmd} disabled={qmdInstallLoading}>
            {qmdInstallLoading ? t("settings.memory.installing", "Installing…") : t("settings.memory.installQmd", "Install qmd")}
          </button>
        </div>)}

      {/*
      FNXC:MemoryIndexTruth 2026-11-24-10:30 (RUFU-927):
      The line the operator needed and no surface carried: `qmdAvailable` is a true statement about a binary
      and says nothing about whether the collection indexes THIS workspace. After a move or rename the
      collection name still derives from the old absolute path, so the lane returned empty forever while this
      page said qmd was installed. The sentence is core-authored (`qmdIndex.sentence`) and both directory
      paths are shown, because the pair IS the diagnosis — an operator repairs a binding by naming where it
      points, and `qmd collection add` cannot re-bind a name the registry already holds.
      */}
      {backendStatusResolved && backendStatus.qmdIndex && backendStatus.qmdIndex.verdict !== "bound" && (
        <div className="settings-empty-state memory-status-message">
          <span>
            <code>{backendStatus.qmdIndex.collectionName}</code>
            {": "}
            {backendStatus.qmdIndex.sentence}
            {backendStatus.qmdIndex.verdict === "drifted" && backendStatus.qmdIndex.reportedPath ? (
              <>
                {" "}
                {t("settings.memory.indexPointsAt", "It indexes ")}
                <code>{backendStatus.qmdIndex.reportedPath}</code>
                {t("settings.memory.insteadOf", " instead of ")}
                <code>{backendStatus.qmdIndex.memoryDir}</code>.
              </>
            ) : null}
          </span>
        </div>
      )}

      {/*
      FNXC:MemoryBackendSelector 2026-08-13-16:35:
      Per-project memory backend selector (RUFU-068). memoryBackendType is a
      ProjectSettings key, so each project resolves its own backend independently
      (qmd default / file / readonly / stash). Selecting persists on save via the
      form. TencentDB is intentionally absent (operator decision 2026-08-12).
      */}
      <SettingsSelectRow
        descriptor={{
          key: "memoryBackendType",
          label: t("settings.memory.backendLabel", "Memory backend"),
          help: t("settings.memory.backendHelp", "Which store agent memory reads/writes. Per project: qmd (indexed, default), local files, a read-only backend, or Stash (personal knowledge-base). Switching backends retro-actively is not supported."),
          scope: "project",
          options: [
            { value: "qmd", label: t("settings.memory.backendQmd", "qmd (indexed retrieval — default)") },
            { value: "file", label: t("settings.memory.backendFile", "Local files (.fusion/memory)") },
            { value: "readonly", label: t("settings.memory.backendReadonly", "Read-only (external management)") },
            { value: "stash", label: t("settings.memory.backendStash", "Stash (personal knowledge-base)") },
          ],
        }}
        value={form.memoryBackendType ?? "qmd"}
        onChange={(v) => setForm((f) => ({ ...f, memoryBackendType: v ?? "qmd" }))}
      />
      {/*
      FNXC:StashConfig 2026-08-13-16:35:
      Per-project Stash server URL, used only when the backend above is "stash".
      The stash API key is NOT entered here — it lives in the global secrets
      store ("stash-api-key") and is resolved by the engine; a per-project
      override key is handled through the secrets path for hard isolation.
      TencentDB's memoryBackendUrl row is intentionally NOT ported.
      */}
      {form.memoryBackendType === "stash" && (<SettingsTextRow
          descriptor={{
            key: "stashUrl",
            label: t("settings.memory.stashUrlLabel", "Stash server URL"),
            help: t("settings.memory.stashUrlHelp", "Base URL of the Stash server (e.g. http://127.0.0.1:3457). Used only when the backend above is Stash. The API key lives in the global secrets store, never in settings."),
            scope: "project",
            placeholder: t("settings.memory.stashUrlPlaceholder", "http://127.0.0.1:3457"),
          }}
          value={form.stashUrl ?? ""}
          onChange={(v) => setForm((f) => ({ ...f, stashUrl: v || undefined }))}
        />)}

      {/*
      FNXC:StashSemanticRecallRow 2026-12-03-13:59 (RUFU-1313):
      `stashVectorSearch` has been schema-only since RUFU-126: the server read path consumed it
      (`memory-backend.ts:2095` materializes the Stash backend with `vectorSearch`), but nothing in the
      product rendered a control, so on a Stash project it stayed at its `false` default forever and the
      only way to turn it on was to know the key name and edit settings by hand.
      Stash-only, like `stashUrl`. Deliberately NOT gated on `isMemoryEnabled` the way the transcript rows
      above are: `memoryEnabled` gates tool exposure and is read nowhere under `packages/core/src/memory/`,
      so it does not gate the search path this setting configures — gating it would advertise a dependency
      that does not exist. The help text is bound to the shipped behavior (multi-word-only trigger, byte-
      identical keyword fallback, the one-hour negative cache with its six status codes); changing that
      behavior must change this copy in the same commit.
      */}
      {form.memoryBackendType === "stash" && (<SettingsToggleRow
          descriptor={{
            key: "stashVectorSearch",
            label: t("settings.memory.semanticRecall", "Stash semantic recall"),
            help: t("settings.memory.semanticRecallHelp", "Ask Stash for meaning-based recall when a search has two or more words; single-word searches stay on the keyword path. If Stash refuses or fails, the keyword result is returned unchanged, and this server is not asked again for one hour after a 401, 403, 404, 405, 501 or 503. Default: disabled."),
            scope: "project",
          }}
          value={form.stashVectorSearch === true}
          onChange={(v) => setForm((f) => ({ ...f, stashVectorSearch: v === true }))}
        />)}

      {/*
      FNXC:StashProjectScopeRow 2026-12-03-15:42 (RUFU-1154):
      The scope was schema-and-transport only until now: STAS-494 sanctions exactly one header
      (`X-Stash-Scope: <workspace uuid>`) and the backend sends it on every read and write, but with no row
      the operator could not turn isolation on, could not see it was on, and could not read a refusal. The
      help text therefore carries the cost STAS-494 section 4 leaves on the client — pre-scope memory does
      not migrate — because a setting whose price is invisible is a setting that gets enabled by accident.
      Stash-only, and deliberately not gated on `memoryEnabled`, matching the row above for the same reason:
      that flag gates tool exposure and is read nowhere under `packages/core/src/memory/`.
      */}
      {form.memoryBackendType === "stash" && (<SettingsTextRow
        descriptor={{
          key: "stashScopeUserId",
          label: t("settings.memory.stashScopeLabel", "Stash project scope (workspace UUID)"),
          help: t(
            "settings.memory.stashScopeHelp",
            "A Stash workspace UUID sent on every memory request, so Stash itself — not Fusion — keeps other projects' rows out. Default: empty, which sends no header and keeps today's shared read domain, where Fusion drops foreign rows after they arrive. The price: Stash does not move older memory into a scope, so anything saved before you set this stops appearing in results, and there is no migration to request. A refused scope means this key is not a member of that workspace — a provisioning fix, not something to retry.",
          ),
          scope: "project",
          placeholder: t("settings.memory.stashScopePlaceholder", "e.g. 8f2a1c6e-… (empty = no scope header sent)"),
        }}
        value={form.stashScopeUserId ?? ""}
        onChange={(v) => setForm((f) => ({ ...f, stashScopeUserId: v?.trim() || undefined }))}
      />)}

      {/*
      FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
      The row above takes a UUID the operator had to obtain outside the product (curl, then paste). This is the
      read-side affordance that replaces that trip: it asks the project's own Stash for the scope and FILLS the
      row. The write authority stays with Save on purpose — the operator chose "discover, len doplni pole", and
      a value that arrives through setForm goes down the same revision-tracked path as one that was typed.
      Stash-only, matching the row it belongs to: on any other backend there is no scope to look up.
      */}
      {form.memoryBackendType === "stash" && (
        <StashScopeDiscover
          projectId={projectId}
          currentScope={form.stashScopeUserId ?? null}
          onAdopt={(scopeUserId) => setForm((f) => ({ ...f, stashScopeUserId: scopeUserId }))}
        />
      )}

      {/*
      FNXC:StashLegacyReadLaneRow 2026-12-05-20:21 (RUFU-1352):
      RUFU-1348 gave the temporary dual-read lane a discharge condition — "code-determined completion, or a
      flag an operator flips, never a quiet permanent state" — and shipped only the flag half:
      `stashLegacyPersonalReadLane` was read at `memory-backend.ts:2111` and declared in the schema, while
      `grep stashLegacyPersonalReadLane packages/dashboard` answered zero files. The only way to flip it was a
      whole-settings-object write, which is the very last-write-wins footgun the operator is warned about
      elsewhere in this section. This is the missing half, on the same per-key path `stashVectorSearch` uses.

      The row binds to the RESOLVED value (`!== false`), not to the presence of a stored override, and that
      inversion is the deliverable: the schema default is `true`, so a row reading `form.x === true` would
      render unchecked on an unset project and advertise an off lane that is in fact serving every request —
      the operator would believe the personal domain is retired while two Stash requests still run per search.
      Visibility matches the sibling scope rows (Stash-only): outside Stash there is no lane to retire.
      The help text is bound to shipped behavior (`dualLaneActive()` at memory-backend-stash.ts:1777 and the
      merge/timeout path at :1752-1768); changing that behavior must change this copy in the same commit.
      */}
      {form.memoryBackendType === "stash" && (<SettingsToggleRow
          descriptor={{
            key: "stashLegacyPersonalReadLane",
            label: t("settings.memory.stashLegacyLaneLabel", "Stash legacy personal read lane"),
            help: t(
              "settings.memory.stashLegacyLaneHelp",
              "While a project scope is set, every Stash search asks twice: once with the scope header and once without it, and the two answers are merged and deduplicated, so memory saved before the scope existed keeps appearing. Turn this off to retire the second request; from then on only rows inside the scope are readable. With no scope configured this changes nothing — there is one store and one request. The merged answer falls back to the scoped half alone when the first request took more than half of the 4-second dual-lane budget. Default: enabled.",
            ),
            scope: "project",
          }}
          value={form.stashLegacyPersonalReadLane !== false}
          onChange={(v) => setForm((f) => ({ ...f, stashLegacyPersonalReadLane: v === true }))}
        />)}

      <SettingsToggleRow
        descriptor={{
          key: "memoryAutoSummarizeEnabled",
          label: t("settings.memory.autoSummarizeMemory", " Auto-Summarize Memory "),
          help: t("settings.memory.automaticallyCompactMemoryWhenItExceedsTheThreshold", "Automatically compact memory when it exceeds the threshold on a schedule. Default: disabled."),
          scope: "project",
        }}
        value={form.memoryAutoSummarizeEnabled || false}
        onChange={(v) => setForm((f) => ({ ...f, memoryAutoSummarizeEnabled: v === true }))}
      />

      {(form.memoryAutoSummarizeEnabled || false) && (<>
          {/*
          FNXC:MemoryCompaction 2026-07-15-17:35:
          An empty or unparseable threshold falls back to the 50000 schema default rather than persisting undefined: the auto-summarize scheduler reads this value directly, so a blank field must still compact at the documented default instead of disabling compaction silently.
          */}
          <SettingsNumberRow
            descriptor={{
              key: "memoryAutoSummarizeThresholdChars",
              label: t("settings.memory.compactionThresholdChars", "Compaction Threshold (chars)"),
              help: t("settings.memory.memoryWillBeCompactedWhenItExceedsThis", "Memory will be compacted when it exceeds this character count. Default: 50000."),
              scope: "project",
              min: 1000,
            }}
            value={form.memoryAutoSummarizeThresholdChars ?? 50000}
            onChange={(v) => setForm((f) => ({ ...f, memoryAutoSummarizeThresholdChars: v || 50000 }))}
          />
          <SettingsTextRow
            descriptor={{
              key: "memoryAutoSummarizeSchedule",
              label: t("settings.memory.scheduleCron", "Schedule (cron)"),
              help: t("settings.memory.cronExpressionForAutoSummarizeScheduleDefaultDaily", "Cron expression for auto-summarize schedule. Default: 0 3 * * * (daily at 3 AM)."),
              scope: "project",
              placeholder: t("settings.memory.03", "0 3 * * *"),
            }}
            value={form.memoryAutoSummarizeSchedule ?? "0 3 * * *"}
            onChange={(v) => setForm((f) => ({ ...f, memoryAutoSummarizeSchedule: v ?? "" }))}
          />
        </>)}

      <SettingsToggleRow
        descriptor={{
          key: "insightExtractionEnabled",
          label: t("settings.memory.enableInsightExtraction", " Enable Insight Extraction "),
          help: t("settings.memory.periodicallyExtractDurableInsightsFromCompletedTasks", "Periodically extract durable insights/learnings from completed tasks into memory"),
          scope: "project",
        }}
        value={form.insightExtractionEnabled || false}
        onChange={(v) => setForm((f) => ({ ...f, insightExtractionEnabled: v === true }))}
      />

      {(form.insightExtractionEnabled || false) && (
          <SettingsTextRow
            descriptor={{
              key: "insightExtractionSchedule",
              label: t("settings.memory.scheduleCron", "Schedule (cron)"),
              help: t("settings.memory.cronExpressionForInsightExtractionScheduleDefaultDaily", "Cron expression for insight extraction schedule (default: daily at 2 AM)"),
              scope: "project",
              placeholder: t("settings.memory.02", "0 2 * * *"),
            }}
            value={form.insightExtractionSchedule ?? "0 2 * * *"}
            onChange={(v) => setForm((f) => ({ ...f, insightExtractionSchedule: v ?? "" }))}
          />)}

      <div style={{ borderTop: "1px solid var(--border)", margin: "var(--space-lg) 0" }}/>

      {/*
      FNXC:MemoryDreams 2026-07-15-17:35:
      Dream processing reads the daily memory layer, so the toggle is disabled whenever memory tools are off — there is nothing to synthesize from. The schedule row below stays gated on both flags for the same reason.
      */}
      <SettingsToggleRow
        descriptor={{
          key: "memoryDreamsEnabled",
          label: t("settings.memory.processDreamsFromDailyMemory", " Process dreams from daily memory "),
          help: t("settings.memory.turnsDailyNotesIntoDREAMSMdAndPromotes", "Turns daily notes into DREAMS.md and promotes reusable lessons into MEMORY.md. Default: disabled."),
          scope: "project",
          disabled: !isMemoryEnabled,
        }}
        value={form.memoryDreamsEnabled === true}
        onChange={(v) => setForm((f) => ({ ...f, memoryDreamsEnabled: v === true }))}
      />

      {isMemoryEnabled && form.memoryDreamsEnabled === true && (<>
          <SettingsTextRow
            descriptor={{
              key: "memoryDreamsSchedule",
              label: t("settings.memory.dreamSchedule", "Dream Schedule"),
              help: t("settings.memory.cronExpressionForDreamProcessing", "Cron expression for dream processing. Default: 0 4 * * * (daily at 4 AM)."),
              scope: "project",
            }}
            value={form.memoryDreamsSchedule ?? "0 4 * * *"}
            onChange={(v) => setForm((f) => ({ ...f, memoryDreamsSchedule: v ?? "" }))}
          />
          <div className="form-group">
            <button type="button" className="btn btn-sm" onClick={onDreamNow} disabled={dreamRunning || form.memoryDreamsEnabled !== true}>
              {dreamRunning ? (<>
                  <Loader2 size={14} className="animate-spin"/>{t("settings.memory.dreaming", " Dreaming\u2026 ")}</>) : (t("settings.memory.dreamNow", "Dream Now"))}
            </button>
            {/*
            FNXC:SettingsHelp 2026-07-16-12:45:
            Inline help moved behind the shared "?" affordance — operator requirement: no inline description paragraphs in Settings, action buttons included. The tip is a sibling of the button; the button's own label still names the action.
            */}
            <SettingsHelpTip settingKey="memory-dream-now">{t("settings.memory.manuallyTriggerDreamProcessingNow", "Manually trigger dream processing now.")}</SettingsHelpTip>
          </div>
        </>)}

      {/*
      FNXC:SettingsSearch 2026-07-15-17:35:
      The retrieval tester, memory-file picker, and editor below stay on plain `form-group` markup on purpose: none of them edits a settings key. They are a transient query box, a file selector gated on unsaved edits, and a document editor, so rendering them as settings rows would file them in the settings search index as configuration an operator can set — which they are not.
      */}
      <div className="memory-retrieval-test">
        <div className="form-group">
          {/*
          FNXC:SettingsHelp 2026-07-15-21:40:
          The tester is not a settings key (see the note above), but its help still hangs off the shared "?" so this section does not mix a help icon and a paragraph in adjacent rows. `settingKey` reuses the input's id — the tip only needs a stable handle for its bubble id, not a real settings key.
          */}
          <div className="settings-field-label-row">
            <label htmlFor="memoryRetrievalQuery">{t("settings.memory.testRetrieval", "Test Retrieval")}</label>
            <SettingsHelpTip settingKey="memoryRetrievalQuery">{t("settings.memory.runsTheSameQmdBackedMemorySearchPath", "Runs the same qmd-backed memory_search path agents use.")}</SettingsHelpTip>
          </div>
          <input id="memoryRetrievalQuery" type="text" value={memoryTestQuery} onChange={(e) => setMemoryTestQuery(e.target.value)} placeholder={t("settings.memory.searchMemoryWithQmd", "Search memory with qmd")}/>
        </div>
        <div className="form-group">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onTestMemoryRetrieval} disabled={memoryTestLoading}>
            {memoryTestLoading ? t("settings.memory.testing", "Testing…") : t("settings.memory.testRetrieval", "Test Retrieval")}
          </button>
        </div>
        {memoryTestResult && (<div className="memory-test-result">
            <strong>
              {memoryTestResult.results.length}{t("settings.memory.result", " result")}{memoryTestResult.results.length === 1 ? "" : "s"}
              {" "}{t("settings.memory.for", "for \"")}{memoryTestResult.query}"
            </strong>
            <small>{t("settings.memory.qmd", " qmd ")}{memoryTestResult.qmdAvailable ? "available" : "missing"} · {memoryTestResult.usedFallback ? "local fallback used" : "qmd path used"}
            </small>
            {/*
            FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008):
            "0 results" and "the server answered, but for another project" used to render identically.
            A Stash account shared by several Fusion projects answers a query with every project's rows
            (the route scopes by owner only), so this notice is what makes a filtered-away answer
            visible to an operator looking at a memory that appears empty. The wording is the shared
            `MemoryStashScopeNotice`, identical to the Memory view's by construction.
            */}
            <MemoryStashScopeNotice scope={memoryTestResult.stashReadScope} />
            {/*
            FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
            Mounted beside the drop notice, not instead of it: the two notices answer different questions —
            "rows arrived and were filtered" and "was the server-side scope even in force". Same shared
            component as the Memory view, so the two surfaces cannot word a refusal differently.
            */}
            <MemoryStashScopeStateNotice
              state={{
                configuredScope: memoryTestResult.stashScopeConfigured,
                isolation: memoryTestResult.stashScopeIsolation,
                refusal: memoryTestResult.stashScopeRefusal,
                outcome: memoryTestResult.stashReadOutcome,
              }}
            />
            {memoryTestResult.results.length > 0 ? (<ul>
                {memoryTestResult.results.map((result, index) => (<li key={`${result.path}-${result.lineStart}-${index}`}>
                    <span>{result.path}:{result.lineStart}</span>
                    <p>{result.snippet}</p>
                  </li>))}
              </ul>) : (<small>{t("settings.memory.noMatchingMemoryFound", "No matching memory found.")}</small>)}
          </div>)}
      </div>

      {!isMemoryEnabled && (<div className="settings-empty-state memory-status-message">{t("settings.memory.memoryIsCurrentlyDisabledYouCanViewThe", " Memory is currently disabled. You can view the file, but editing is read-only until memory is re-enabled. ")}</div>)}
      {isMemoryEnabled && backendStatusResolved && !isBackendWritable && (<div className="settings-empty-state memory-status-message">{t("settings.memory.memoryIsConfiguredWithAReadOnlyBackend", " Memory is configured with a read-only backend. You can view the file, but saving is disabled. ")}</div>)}

      {memoryLoading ? (<div className="settings-empty-state"><LoadingSpinner label={t("settings.memory.loadingMemory", "Loading memory\u2026")} /></div>) : (<div className="memory-editor-section">
          <div className="form-group">
            {/*
            FNXC:SettingsHelp 2026-07-16-12:45:
            The descriptive branch moved behind the shared "?" beside the label — operator requirement: no inline description paragraphs in Settings. The dirty-state line below stays inline: it is the live reason the select is DISABLED, not help, and must be visible without opening a tip.
            */}
            <div className="settings-field-label-row">
              <label htmlFor="memoryFilePath">{t("settings.memory.memoryFile", "Memory File")}</label>
              <SettingsHelpTip settingKey="memoryFilePath">Choose any project memory file to view or edit. Dreams is selected by default.</SettingsHelpTip>
            </div>
            <select id="memoryFilePath" value={selectedMemoryPath} onChange={(e) => {
                setSelectedMemoryPath(e.target.value);
                setMemoryDirty(false);
            }} disabled={memoryDirty}>
              {memoryFiles.map((file) => (<option key={file.path} value={file.path} title={`${file.label} — ${file.path}`}>
                  {formatMemoryFileOptionLabel(file)}
                </option>))}
            </select>
            {memoryDirty && (<small>{t("settings.memory.saveBeforeSwitching", "Save or discard the current edits before switching files.")}</small>)}
          </div>
          {selectedMemoryFile && (<div className="memory-file-summary">
              <span>{memoryLayerNames[selectedMemoryFile.layer]}</span>
              <strong>{selectedMemoryFile.path}</strong>
              <small>
                {selectedMemoryFile.size.toLocaleString()}{t("settings.memory.bytesUpdated", " bytes \u00B7 updated ")}{new Date(selectedMemoryFile.updatedAt).toLocaleString()}
              </small>
            </div>)}
          <div className="form-group memory-editor-form-group">
            {/*
            FNXC:SettingsHelp 2026-07-16-12:45:
            Per-layer orientation copy moved behind the shared "?" beside the editor label — operator requirement: no inline description paragraphs in Settings. The bubble content still tracks the file picker, so it always describes the currently selected file.
            */}
            <div className="settings-field-label-row">
              <label>{selectedMemoryFile?.label || "Memory Editor"}</label>
              <SettingsHelpTip settingKey="memory-editor">
                {selectedMemoryFile?.layer === "long-term" && "Curated durable decisions, conventions, constraints, and pitfalls promoted from dreams."}
                {selectedMemoryFile?.layer === "daily" && "Raw daily observations, open loops, and running context for dream processing."}
                {selectedMemoryFile?.layer === "dreams" && "Synthesized patterns and open loops promoted from daily memory."}
                {!selectedMemoryFile && "Edits the selected memory file."}
              </SettingsHelpTip>
            </div>
            <div className="memory-editor-frame">
              <FileEditor content={memoryContent} onChange={(content) => {
                setMemoryContent(content);
                setMemoryDirty(true);
            }} readOnly={!isEditingAllowed} filePath={selectedMemoryPath}/>
            </div>
          </div>
        </div>)}

      {!memoryLoading && (<div className="form-group">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onCompactMemory} disabled={!isEditingAllowed || memoryDirty || memoryCompactLoading}>
            {memoryCompactLoading ? t("settings.memory.compacting", "Compacting…") : t("settings.memory.compactSelectedFile", "Compact Selected File")}
          </button>
          {/*
          FNXC:SettingsHelp 2026-07-16-12:45:
          The descriptive branch moved behind the shared "?" beside the action button — operator requirement: no inline description paragraphs in Settings. The dirty-state line stays inline: it is the live reason the button is DISABLED, not help.
          */}
          <SettingsHelpTip settingKey="memory-compact-file">{`Compacts ${selectedMemoryPath} and writes the result back to the same file.`}</SettingsHelpTip>
          {memoryDirty && (<small>{t("settings.memory.saveBeforeCompacting", "Save or discard edits before compacting this file.")}</small>)}
        </div>)}

      {memoryDirty && isEditingAllowed && (<div className="form-group">
          <button type="button" className="btn btn-primary btn-sm" onClick={onSaveMemory}>
            {t("settings.memory.saveMemory", "Save Memory")}
          </button>
        </div>)}
      {memoryDirty && !isEditingAllowed && (<div className="form-group">
          <small className="field-error">{t("settings.memory.cannotSave", "Cannot save: ")}{isMemoryEnabled ? "Backend is read-only" : "Memory is disabled"}</small>
        </div>)}
    </>);
}
export default MemorySection;
