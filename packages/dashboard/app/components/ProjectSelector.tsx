import "./ProjectSelector.css";
import { useState, useCallback, useRef, useEffect, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ChevronDown,
  Check,
  Folder,
  Grid3X3,
  Search,
  Clock,
  Star,
  X,
  Play,
  Pause,
  Square,
  HelpCircle,
} from "lucide-react";
import type { ProjectInfo } from "../api";
import type { ProjectStatus } from "@fusion/core";
import { getTrailingPath } from "../utils/pathDisplay";
import { getProjectStatusConfig, isInitializingStatus } from "../utils/projectStatusConfig";
import { projectStateGroup, sortProjectsByStateThenName } from "../utils/projectDisplayOrder";
import { useProjectBookmarks } from "../hooks/useProjectBookmarks";
import { useNodeRegistry, type NodeRegistry } from "../context/NodeRegistryContext";

/*
FNXC:CrossProjectHandoff 2026-09-10-00:05 (RUFU-211):
Stable fallback for the optional `recentProjectIds` prop. An inline `= []` default is a BRAND-NEW
array on every render, so it churns the `recentProjects`/`displayProjects` memos, and those feed the
auto-highlight effect whose `[isOpen, searchQuery, displayProjects]` deps then re-run its
`setHighlightedIndex(-1)` reset branch on a render that only meant to move the keyboard highlight
(RUFU-211's ArrowDown-survives-Escape-claim test caught this). A hoisted frozen constant keeps the
memo inputs referentially stable so the highlight a host's re-render must NOT touch, survives.
*/
const NO_RECENT_IDS = Object.freeze<string[]>([]) as string[];

/*
FNXC:ProjectRuntimeOff 2026-11-07-17:41 (RUFU-871):
Module scope, not inside the component: a component declared in another component's render is a new
element type every render, which remounts the row and destroys typing in the search box above it
(FN-8606's exact failure). This is plain markup, so it returns elements with no element type.

The sentence names WHY the row does nothing. A project whose runtime the operator unloaded otherwise
looks identical to a running one, and "unloaded" is the word that explains the absence of work.
*/
function renderProjectStateLine(project: ProjectInfo, t: (key: string, fallback: string) => string) {
  const group = projectStateGroup(project);
  if (group === "live") return null;
  const label = group === "off"
    ? t("projectSelector.runtimeOffState", "Runtime off — unloaded, nothing runs")
    : t("projectSelector.pausedState", "Paused");
  return (
    <span
      className={`project-selector__item-state project-selector__item-state--${group}`}
      data-project-state={group}
      data-testid={`project-state-${project.id}`}
    >
      {label}
    </span>
  );
}

/*
FNXC:ProjectRuntimeVisibility 2026-11-07-20:23 (RUFU-871):
The text state line tells an operator who reads it; the ICON lets them see it without reading.
Module scope, and a lowercase render function returning elements rather than a component, for the
same reason as `renderProjectStateLine` above — a component declared inside the selector would be a
new element type every render and would remount the row under the search input (FN-8606).

MAPPING RULE — the four colours and why each one is honest:
- `off` (RED stop) wins over everything. `runtimeState: "disabled"`, or the legacy
  `runtimeEnabled === false` when `runtimeState` is absent, means the operator unloaded this
  project's engine runtime: an `active` project in that shape does no engine work, and green there
  would be a lie.
- `unknown` (NEUTRAL, dimmed) is the absence of a reading, never a state. Measured 2026-11-07:
  14 of 25 projects answered `unknown` only because their settings could not be read. Painting
  those red produced a UI where a merely paused project showed "Engine start" beside "Runtime off"
  at the same time. Colour must never claim what nobody read.
- `paused` (YELLOW) only for a loaded runtime whose project row is paused.
- `running` (GREEN play) for everything else: runtime loaded, row not paused.

`errored` / `initializing` / unrecognised `status` values keep their dedicated status icon: they
carry information this runtime axis does not have, and a green play over an errored project would be
the same class of lie as green over an unloaded one.
*/
type ProjectStateIndicator = "running" | "paused" | "off" | "unknown";

/*
Copy per indicator, keyed by state. Labels are short (the accessible name); titles explain (the
tooltip). Glyphs resolve lazily in `renderProjectStateGlyph` rather than sitting here as component
references: a host module that mocks `lucide-react` with a partial factory makes an eager module-level
dereference throw while the string table alone stays harmless, and the icon is never needed until a
row actually renders.
*/
const PROJECT_STATE_COPY: Record<
  ProjectStateIndicator,
  { labelKey: string; labelDefault: string; titleKey: string; titleDefault: string }
> = {
  running: {
    labelKey: "projectSelector.stateRunning",
    labelDefault: "Running",
    titleKey: "projectSelector.stateRunningTitle",
    titleDefault: "Engine runtime loaded — this project runs",
  },
  paused: {
    labelKey: "projectSelector.statePaused",
    labelDefault: "Paused",
    titleKey: "projectSelector.statePausedTitle",
    titleDefault: "Project paused — dispatch is held",
  },
  off: {
    labelKey: "projectSelector.stateOff",
    labelDefault: "Runtime off",
    titleKey: "projectSelector.stateOffTitle",
    titleDefault: "Engine runtime unloaded — this project does no engine work",
  },
  unknown: {
    labelKey: "projectSelector.stateUnknown",
    labelDefault: "State unknown",
    titleKey: "projectSelector.stateUnknownTitle",
    titleDefault: "Runtime state could not be read",
  },
};

/**
 * Glyph per state, reusing the dashboard's existing engine vocabulary: `Play`/`Pause` as the project
 * status and executor badge already use them, `Square` is the stop-rectangle the stopped engine and
 * the engine-control menu both show, and `HelpCircle` is the established "not known" mark.
 */
function renderProjectStateGlyph(indicator: ProjectStateIndicator) {
  switch (indicator) {
    case "running":
      return <Play size={14} aria-hidden="true" />;
    case "paused":
      return <Pause size={14} aria-hidden="true" />;
    case "off":
      return <Square size={14} aria-hidden="true" />;
    case "unknown":
    default:
      return <HelpCircle size={14} aria-hidden="true" />;
  }
}

/**
 * Classify one project for its leading icon. Returns `null` when `status` carries a state this axis
 * does not speak to (`errored`, `initializing`, anything unrecognised), so the caller keeps the
 * status icon instead of overriding it.
 */
function projectStateIndicator(project: ProjectInfo): ProjectStateIndicator | null {
  if (project.status !== "active" && project.status !== "paused") return null;
  if (project.runtimeState === "disabled") return "off";
  if (project.runtimeState === undefined && project.runtimeEnabled === false) return "off";
  if (project.runtimeState === "unknown") return "unknown";
  if (project.status === "paused") return "paused";
  return "running";
}

/** Leading status/lifecycle icon — the fallback when the runtime axis has nothing to say. */
function renderProjectStatusIcon(status: ProjectStatus) {
  const config = getProjectStatusConfig(status);
  const Icon = config.icon;
  return <Icon size={14} style={{ color: config.color }} className={isInitializingStatus(status) ? "animate-spin" : ""} />;
}

/**
 * The row's state indicator. Colour is never the only carrier: the wrapper is a labelled `img` role
 * with a tooltip, and the icon itself is `aria-hidden`. Rendered for every entry, including a
 * running one — "nothing to report" is still an answer the operator is owed at a glance.
 */
function renderProjectStateIcon(project: ProjectInfo, t: (key: string, fallback: string) => string) {
  const indicator = projectStateIndicator(project);
  if (!indicator) {
    return (
      <span
        className="project-selector__item-state-icon project-selector__item-state-icon--status"
        data-project-state-icon="status"
        data-testid={`project-state-icon-${project.id}`}
      >
        {renderProjectStatusIcon(project.status)}
      </span>
    );
  }

  const { labelKey, labelDefault, titleKey, titleDefault } = PROJECT_STATE_COPY[indicator];
  const label = t(labelKey, labelDefault);
  return (
    <span
      className={`project-selector__item-state-icon project-selector__item-state-icon--${indicator}`}
      role="img"
      aria-label={label}
      title={t(titleKey, titleDefault)}
      data-project-state-icon={indicator}
      data-testid={`project-state-icon-${project.id}`}
    >
      {renderProjectStateGlyph(indicator)}
    </span>
  );
}

/*
FNXC:ProjectHostNodeChip 2026-12-13-21:47 (RUFU-1461):
Operator directive 2026-12-13: when picking a project the operator must primarily SEE the node
that hosts it (RunFusion → `rufu`; ownerless projects → the central `local` node). The chip is a
module-scope render function returning elements — never a component declared in render — for the
same FN-8606 remount reason as the state line above. The registry is the only naming authority:
an unresolvable owner id and an empty registry render NOTHING, never a fabricated node name.
*/
function resolveHostNodeName(project: ProjectInfo, registry: NodeRegistry): string | undefined {
  if (project.nodeId) return registry.get(project.nodeId)?.name;
  for (const node of registry.values()) {
    if (node.type === "local") return node.name;
  }
  return undefined;
}

function renderHostNodeChip(project: ProjectInfo, registry: NodeRegistry, t: (key: string, fallback: string, options?: Record<string, unknown>) => string) {
  const name = resolveHostNodeName(project, registry);
  if (!name) return null;
  return (
    <span
      className="project-selector__item-node"
      data-testid={`project-host-node-${project.id}`}
      title={t("projectSelector.hostedOnTitle", "Hosted on node {{node}}", { node: name })}
    >
      {t("projectSelector.hostedOn", "on {{node}}", { node: name })}
    </span>
  );
}

/*
FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
The default-project badge + in-row action for a selector row. Module scope, and a lowercase render
function returning elements rather than a component, for the same FN-8606 reason as the state line
above. The action is a `role="button"` SPAN because a row is itself a `<button>`/`role="option"` and a
nested `<button>` is invalid HTML — the same shape as the bookmark toggle. It lives INSIDE the row so
`totalItems` and the keyboard index math do not change; firing it stops propagation so the row is
never selected and the dropdown never closes. The badge is subordinate to the project name (rendered
after it) and is never a click target: it has no handler.
*/
function renderDefaultProjectControls(
  project: ProjectInfo,
  defaultProjectId: string | undefined,
  onSetDefaultProject: ((project: ProjectInfo, next: boolean) => void | Promise<void>) | undefined,
  t: (key: string, fallback: string) => string,
) {
  if (!onSetDefaultProject) return null;
  const isDefault =
    project.isDefault === true ||
    (defaultProjectId !== undefined && project.id === defaultProjectId);
  const label = isDefault
    ? t("projectDefault.clearAction", "Clear default")
    : t("projectDefault.setAction", "Set as default");
  return (
    <>
      {isDefault && (
        <span className="project-selector__default-badge" data-testid="project-default-badge">
          {t("projectDefault.badge", "Default")}
        </span>
      )}
      <span
        role="button"
        tabIndex={0}
        className={`project-selector__default-action${isDefault ? " is-default" : ""}`}
        aria-label={label}
        title={label}
        data-testid={isDefault ? `project-clear-default-${project.id}` : `project-set-default-${project.id}`}
        onClick={(e) => {
          e.stopPropagation();
          void onSetDefaultProject(project, !isDefault);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.stopPropagation();
            e.preventDefault();
            void onSetDefaultProject(project, !isDefault);
          }
        }}
      >
        {label}
      </span>
    </>
  );
}

export interface ProjectSelectorProps {
  projects: ProjectInfo[];
  currentProject: ProjectInfo | null;
  onSelect?: (project: ProjectInfo) => void;
  /** Optional in picker hosts (transfer modal) that have no project overview to navigate to. */
  onViewAll?: () => void;
  /*
  FNXC:DefaultProjectWritableFromUI 2026-12-18-02:34 (RUFU-270):
  Default-project affordance. BOTH props are optional and the affordance renders ONLY when
  `onSetDefaultProject` is provided — exactly how `onViewAll` keeps the footer out of picker hosts
  (transfer modal, platform-project settings). `defaultProjectId` lets a host name the default when
  the rows themselves do not carry the projected `isDefault` field; the row field and the prop are OR-ed
  so neither source alone can hide the badge. `next` carries the DESIRED state: `false` clears.
  */
  defaultProjectId?: string;
  onSetDefaultProject?: (project: ProjectInfo, next: boolean) => void | Promise<void>;
  recentProjectIds?: string[];
  allowSingleProject?: boolean;
  viewAllLabel?: string;
  /*
  FNXC:CrossProjectHandoff 2026-09-09-05:03 (RUFU-203):
  Transfer-modal picker options. All optional so the existing header switcher is byte-for-byte
  unchanged: `triggerLabel` replaces the current-project trigger text with a picker prompt, and
  `getDisabledReason` marks entries the host cannot accept (cross-node remote projects for a
  transfer) — they render disabled with the reason visible, never silently hidden, so the operator
  sees the target exists but learns WHY it cannot receive a copy. Omitting `onViewAll` drops the
  "View All Projects" footer row from a picker that has no overview to navigate to.
  */
  triggerLabel?: string;
  getDisabledReason?: (project: ProjectInfo) => string | undefined;
  /*
  FNXC:CrossProjectHandoff 2026-09-10-19:19 (RUFU-211):
  Reports dropdown open/close so a HOST can yield Escape to this innermost layer. A host cannot win
  this keystroke by listener ordering: both it and this component claim on `document` in the capture
  phase, and same-node/same-phase listeners run in registration order — the host registers first
  because it must be open before its dropdown can open. The host therefore reads this signal and
  stands down, while this component's capture claim (`stopPropagation`) keeps the keystroke from
  reaching the overlays stacked BENEATH the host, which all listen in the bubble phase.
  */
  onOpenChange?: (open: boolean) => void;
}

/**
 * HighlightMatch — Renders text with matching substring highlighted (bold + accent underline).
 * Used to show which part of a project name/path matches the autocomplete query.
 */
function HighlightMatch({
  text,
  query,
}: {
  text: string;
  query: string;
}): ReactNode {
  if (!query.trim()) return <>{text}</>;

  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const matchIndex = lowerText.indexOf(lowerQuery);

  if (matchIndex === -1) return <>{text}</>;

  const before = text.slice(0, matchIndex);
  const match = text.slice(matchIndex, matchIndex + query.length);
  const after = text.slice(matchIndex + query.length);

  return (
    <>
      {before}
      <mark className="project-selector__highlight">{match}</mark>
      {after}
    </>
  );
}

/**
 * ProjectSelector - Project switcher dropdown with autocomplete/type-ahead
 * 
 * Features:
 * - Dropdown trigger showing current project name + chevron
 * - Always-visible search input with type-ahead filtering
 * - Text highlighting showing matched portions of project names/paths
 * - Dropdown menu with project list, status icons, "View All Projects" option
 * - Keyboard navigation: arrow keys, enter to select, escape to close
 * - Recent projects section (last 3 accessed)
 * - Bookmarked projects section (star toggle, persisted in localStorage)
 * - Exact match detection: auto-highlights and Enter-selects the exact match
 * - No matches state with clear messaging
 */
export function ProjectSelector({
  projects,
  currentProject,
  onSelect,
  onViewAll,
  defaultProjectId,
  onSetDefaultProject,
  recentProjectIds = NO_RECENT_IDS,
  allowSingleProject = false,
  viewAllLabel,
  triggerLabel,
  getDisabledReason,
  onOpenChange,
}: ProjectSelectorProps) {
  const { t } = useTranslation("app");
  /*
   * FNXC:ProjectSelector 2026-06-20-20:51:
   * The trigger fallback must remain readable when translation fixtures omit the optional project-selector key; provide the English default at the component seam instead of leaking the i18n key into the header.
   */
  const projectsLabel = t("projectSelector.projects", "Projects");
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const { bookmarkedIds, toggleBookmark, isBookmarked } = useProjectBookmarks();
  /*
  FNXC:ProjectHostNodeChip 2026-12-13-21:47 (RUFU-1461):
  The registry snapshot arrives via the shared NodeRegistryProvider (App's single useNodes()
  owner), so the chip adds no polling and no prop drilling through Header.
  */
  const nodeRegistry = useNodeRegistry();

  // Close dropdown on outside click
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
        setSearchQuery("");
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [isOpen]);

  /*
  FNXC:CrossProjectHandoff 2026-09-10-19:19 (RUFU-211):
  While the dropdown is open, Escape is CLAIMED here so one press closes exactly one layer. The
  listener is CAPTURE-phase on `document`: every surface that can host this picker (task detail,
  board card, list view, the app-wide Escape arbiter) listens on `document` in the BUBBLE phase, and a
  capture listener always runs before every bubble listener, so `stopPropagation()` means none of them
  dismisses its own layer behind the operator's back. `preventDefault()` marks the keystroke consumed
  for hosts that defer on `event.defaultPrevented` (the RUFU-205 idiom). Escape-only: every other key
  still reaches the dropdown's own handlers byte-identical. This claim cannot preempt a host that also
  claims at document capture — hence the `onOpenChange` yield protocol above; neither mechanism alone
  is sufficient.
  */
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setIsOpen(false);
      setSearchQuery("");
      triggerRef.current?.focus();
    };

    document.addEventListener("keydown", handleKeyDown, true);
    // Capture-flag symmetry: `removeEventListener` matches on the exact capture flag, so a capture
    // listener removed without `true` is never removed and keeps dismissing layers forever.
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [isOpen]);

  /*
  FNXC:CrossProjectHandoff 2026-09-10-19:19 (RUFU-211):
  Publishes open/close to the host's yield flag. The cleanup reports `false` on every transition and
  on unmount, because a flag stuck at `true` would leave the host unable to close with Escape at all —
  the prohibited un-closable sheet.
  */
  useEffect(() => {
    onOpenChange?.(isOpen);
    return () => {
      onOpenChange?.(false);
    };
  }, [isOpen, onOpenChange]);

  // Focus search input when dropdown opens (always visible for autocomplete)
  useEffect(() => {
    if (isOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 0);
    }
  }, [isOpen]);

  // Get recent projects
  const recentProjects = useMemo(() => {
    return recentProjectIds
      .map((id) => projects.find((p) => p.id === id))
      .filter((p): p is ProjectInfo => p !== undefined && p.id !== currentProject?.id && !getDisabledReason?.(p))
      .slice(0, 3);
  }, [recentProjectIds, projects, currentProject, getDisabledReason]);

  // Filter projects based on search
  /*
  FNXC:ProjectRuntimeOff 2026-11-07-17:41 (RUFU-871):
  Every registered project is listed, including the ones whose runtime the operator turned off — they
  could not be told apart before because the flag was absent from the projection entirely. Order is
  the pure LIVE → PAUSED → TURNED OFF grouping with names alphabetical inside a group, so "what is
  actually running" is answered by position. Inside the combo this replaces the server's directory
  prioritization on purpose: the operator asked for state-first ordering, and the current project is
  still marked by its check and stays selectable in every group.
  */
  const filteredProjects = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const matched = query
      ? projects.filter(
          (p) =>
            p.name.toLowerCase().includes(query) ||
            p.path.toLowerCase().includes(query),
        )
      : projects;
    return sortProjectsByStateThenName(matched);
  }, [projects, searchQuery]);

  // Detect exact match (case-insensitive name match)
  const exactMatch = useMemo((): ProjectInfo | null => {
    if (!searchQuery.trim()) return null;
    const query = searchQuery.toLowerCase();
    // Exclude current project — it's not shown in the dropdown
    const candidates = filteredProjects.filter(
      (p) => p.id !== currentProject?.id && !getDisabledReason?.(p)
    );
    const nameMatches = candidates.filter(
      (p) => p.name.toLowerCase() === query
    );
    if (nameMatches.length === 1) return nameMatches[0];
    return null;
  }, [filteredProjects, searchQuery, currentProject]);

  // Organize projects for display: bookmarked first, then recent, then others
  const displayProjects = useMemo(() => {
    const recentIds = new Set(recentProjects.map((p) => p.id));
    const currentId = currentProject?.id;
    const hasSearch = Boolean(searchQuery.trim());

    // Bookmarked projects (excluding current). Disabled-by-host entries are legacy/local
    // affordances, so a host-marked-disabled project never belongs in these sections.
    const bookmarked = hasSearch
      ? []
      : filteredProjects.filter(
          (p) =>
            p.id !== currentId &&
            bookmarkedIds.has(p.id) &&
            !recentIds.has(p.id) &&
            !getDisabledReason?.(p)
        );

    // Exclude current, bookmarked, and recent from "others" only when those
    // sections are visible. Search mode surfaces every matching project here.
    const bookmarkedAndRecentIds = new Set([
      ...bookmarked.map((p) => p.id),
      ...(hasSearch ? [] : recentIds),
    ]);
    const others = filteredProjects.filter(
      (p) => p.id !== currentId && !bookmarkedAndRecentIds.has(p.id)
    );

    return {
      bookmarked,
      recent: hasSearch ? [] : recentProjects,
      others,
    };
  }, [filteredProjects, recentProjects, currentProject, searchQuery, bookmarkedIds]);

  /*
  FNXC:CrossProjectHandoff 2026-09-10-19:05 (RUFU-211):
  An empty panel must never read as a broken load. The old empty branch was gated on `searchQuery`, so
  a picker with nothing selectable — a one-project install, or a transfer host whose entire candidate
  set is the card's own project — rendered a blank panel with a focused search box, visually identical
  to a request that has not answered. The emptiness signal counts EVERY rendered group
  (bookmarked/recent/others), not just `others`, because those groups can hold the only visible rows.
  */
  const hasSelectableRows =
    displayProjects.bookmarked.length + displayProjects.recent.length + displayProjects.others.length > 0;

  // Calculate total items for keyboard navigation
  const totalItems = useMemo(() => {
    const bookmarkedCount = displayProjects.bookmarked.length;
    const recentCount = displayProjects.recent.length;
    const othersCount = displayProjects.others.length;
    /* A picker host without onViewAll has no footer row, so no fourth keyboard slot. */
    const viewAllCount = onViewAll ? 1 : 0;
    return bookmarkedCount + recentCount + othersCount + viewAllCount;
  }, [displayProjects, onViewAll]);

  // Handle keyboard navigation within dropdown
  const handleDropdownKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      /*
      FNXC:CrossProjectHandoff 2026-09-11-00:40 (RUFU-211):
      Nothing to walk means nothing to walk. With an empty candidate set (a one-project install, or the
      transfer host whose only candidate is the card's own project) `totalItems` is 0 and every branch
      below resolves against a slot that does not exist: ArrowDown wrapped -1 onto index 0, so a
      following Enter entered the `highlightedIndex >= 0` branch, matched no row, and still ran its
      `setIsOpen(false)` — closing the panel from a keystroke that selected nothing and leaving focus
      on the just-unmounted search input. Escape stays owned by the document-capture claim above, which
      does restore focus to the trigger; this handler is inert until a row exists.
      */
      if (totalItems === 0) return;
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          setHighlightedIndex((prev) =>
            prev < totalItems - 1 ? prev + 1 : 0
          );
          break;
        case "ArrowUp":
          e.preventDefault();
          setHighlightedIndex((prev) =>
            prev > 0 ? prev - 1 : totalItems - 1
          );
          break;
        case "Enter":
          e.preventDefault();
          if (highlightedIndex >= 0) {
            const bookmarkedCount = displayProjects.bookmarked.length;
            const recentCount = displayProjects.recent.length;
            const othersCount = displayProjects.others.length;
            const highlightedProject: ProjectInfo | null =
              highlightedIndex < bookmarkedCount
                ? displayProjects.bookmarked[highlightedIndex]
                : highlightedIndex < bookmarkedCount + recentCount
                  ? displayProjects.recent[highlightedIndex - bookmarkedCount]
                  : highlightedIndex < bookmarkedCount + recentCount + othersCount
                    ? displayProjects.others[highlightedIndex - bookmarkedCount - recentCount]
                    : null;
            if (highlightedProject) {
              /* A disabled entry (cross-node transfer target) is a no-op that keeps the dropdown open. */
              if (getDisabledReason?.(highlightedProject)) break;
              onSelect?.(highlightedProject);
            } else if (onViewAll) {
              onViewAll();
            }
            setIsOpen(false);
            setSearchQuery("");
          } else if (exactMatch) {
            // Auto-select exact match on Enter when nothing is highlighted
            onSelect?.(exactMatch);
            setIsOpen(false);
            setSearchQuery("");
          }
          break;
        case "Home":
          e.preventDefault();
          setHighlightedIndex(0);
          break;
        case "End":
          e.preventDefault();
          setHighlightedIndex(totalItems - 1);
          break;
      }
    },
    [highlightedIndex, totalItems, displayProjects, onSelect, onViewAll, exactMatch, getDisabledReason]
  );

  // Auto-highlight first result when filtering (type-ahead behavior)
  useEffect(() => {
    if (isOpen && searchQuery.trim()) {
      if (exactMatch) {
        // Auto-highlight the exact match item
        const bookmarkedCount = displayProjects.bookmarked.length;
        const recentCount = displayProjects.recent.length;
        const matchIdx = displayProjects.others.findIndex(
          (p) => p.id === exactMatch.id
        );
        if (matchIdx >= 0) {
          setHighlightedIndex(bookmarkedCount + recentCount + matchIdx);
        }
      } else if (displayProjects.others.length > 0) {
        // Highlight first item in others section
        setHighlightedIndex(displayProjects.bookmarked.length + displayProjects.recent.length);
      } else {
        setHighlightedIndex(-1);
      }
    } else if (isOpen && !searchQuery.trim()) {
      setHighlightedIndex(-1);
    }
  }, [isOpen, searchQuery, exactMatch, displayProjects]);

  // Scroll highlighted item into view for keyboard navigation
  useEffect(() => {
    if (highlightedIndex < 0) return;
    const el = itemRefs.current.get(highlightedIndex);
    if (el) {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [highlightedIndex]);

  // Handle project selection
  const handleSelectProject = useCallback(
    (project: ProjectInfo) => {
      /* Disabled entries (e.g. cross-node transfer targets) never fire a selection. */
      if (getDisabledReason?.(project)) return;
      onSelect?.(project);
      setIsOpen(false);
      setSearchQuery("");
    },
    [onSelect, getDisabledReason]
  );

  // Handle view all
  const handleViewAll = useCallback(() => {
    onViewAll?.();
    setIsOpen(false);
    setSearchQuery("");
  }, [onViewAll]);

  // Toggle dropdown
  const toggleDropdown = useCallback(() => {
    setIsOpen((prev) => {
      if (!prev) {
        // Opening — always clear search for a fresh type-ahead
        setSearchQuery("");
      }
      return !prev;
    });
  }, []);

  // Render bookmark star toggle (span to avoid nested <button> inside listbox items)
  const renderBookmarkToggle = (projectId: string) => {
    const bookmarked = isBookmarked(projectId);
    return (
      <span
        role="button"
        tabIndex={0}
        className={`project-selector__bookmark ${bookmarked ? "bookmarked" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          toggleBookmark(projectId);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.stopPropagation();
            e.preventDefault();
            toggleBookmark(projectId);
          }
        }}
        aria-label={bookmarked ? t("projectSelector.removeBookmark", "Remove bookmark") : t("projectSelector.addBookmark", "Bookmark project")}
        data-testid={`bookmark-toggle-${projectId}`}
      >
        <Star
          size={14}
          fill={bookmarked ? "currentColor" : "none"}
        />
      </span>
    );
  };

  // Standalone project switching stays hidden in single/no-project contexts unless
  // a host uses the trigger as an explicit Manage Projects affordance.
  if (!allowSingleProject && projects.length <= 1) {
    return null;
  }

  return (
    <div className="project-selector" ref={dropdownRef}>
      {/* Trigger button */}
      <button
        ref={triggerRef}
        className={`project-selector__trigger ${isOpen ? "open" : ""}`}
        onClick={toggleDropdown}
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-label={t("projectSelector.ariaLabel", "Select project")}
        title={currentProject?.name ? t("projectSelector.switchProjectTitle", "Switch project (current: {{name}})", { name: currentProject.name }) : t("projectSelector.projectsTitle", "Projects")}
        data-testid="project-selector-trigger"
      >
        <Folder size={16} className="project-selector__trigger-icon" />
        <span className="project-selector__trigger-text">
          {triggerLabel ?? (currentProject?.name || projectsLabel)}
        </span>
        {currentProject && renderHostNodeChip(currentProject, nodeRegistry, t)}
        <ChevronDown
          size={14}
          className={`project-selector__trigger-chevron ${isOpen ? "rotate" : ""}`}
        />
      </button>

      {/* Dropdown menu */}
      {isOpen && (
        <div
          className="project-selector__dropdown"
          role="listbox"
          aria-label={projectsLabel}
          onKeyDown={handleDropdownKeyDown}
          data-testid="project-selector-dropdown"
        >
          {/* Search input — always visible for autocomplete/type-ahead */}
          <div className="project-selector__search">
            <Search size={14} className="project-selector__search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder={t("projectSelector.searchPlaceholder", "Search projects...")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="project-selector__search-input"
              data-testid="project-selector-search-input"
              aria-label={t("projectSelector.searchAriaLabel", "Type to search projects")}
            />
            {searchQuery && (
              <button
                className="project-selector__search-clear"
                onClick={() => setSearchQuery("")}
                aria-label={t("projectSelector.clearSearch", "Clear search")}
              >
                <X size={12} />
              </button>
            )}
          </div>

          {/* Exact match indicator */}
          {exactMatch && (
            <div className="project-selector__exact-match" data-testid="project-selector-exact-match">
              {t("projectSelector.exactMatch", "Exact match — press Enter to select")}
            </div>
          )}

          {/* Bookmarked projects section */}
          {displayProjects.bookmarked.length > 0 && (
            <div className="project-selector__section">
              <div className="project-selector__section-header">
                <Star size={12} fill="currentColor" />
                <span>{t("projectSelector.bookmarked", "Bookmarked")}</span>
              </div>
              {displayProjects.bookmarked.map((project, index) => (
                <button
                  key={project.id}
                  ref={(el) => {
                    if (el) itemRefs.current.set(index, el);
                    else itemRefs.current.delete(index);
                  }}
                  className={`project-selector__item ${
                    highlightedIndex === index ? "highlighted" : ""
                  }`}
                  onClick={() => handleSelectProject(project)}
                  role="option"
                  aria-selected={currentProject?.id === project.id}
                >
                  {renderProjectStateIcon(project, t)}
                  <span className="project-selector__item-name">
                    {project.name}
                  </span>
                  {renderHostNodeChip(project, nodeRegistry, t)}
                  {renderDefaultProjectControls(project, defaultProjectId, onSetDefaultProject, t)}
                  {renderBookmarkToggle(project.id)}
                  {currentProject?.id === project.id && (
                    <Check size={14} className="project-selector__item-check" />
                  )}
                </button>
              ))}
            </div>
          )}

          {/* Recent projects section */}
          {displayProjects.recent.length > 0 && (
            <div className="project-selector__section">
              <div className="project-selector__section-header">
                <Clock size={12} />
                <span>{t("projectSelector.recent", "Recent")}</span>
              </div>
              {displayProjects.recent.map((project, index) => {
                const actualIndex = displayProjects.bookmarked.length + index;
                return (
                  <button
                    key={project.id}
                    ref={(el) => {
                      if (el) itemRefs.current.set(actualIndex, el);
                      else itemRefs.current.delete(actualIndex);
                    }}
                    className={`project-selector__item ${
                      highlightedIndex === actualIndex ? "highlighted" : ""
                    }`}
                    onClick={() => handleSelectProject(project)}
                    role="option"
                    aria-selected={currentProject?.id === project.id}
                  >
                    {renderProjectStateIcon(project, t)}
                    <span className="project-selector__item-name">
                      {project.name}
                    </span>
                    {renderHostNodeChip(project, nodeRegistry, t)}
                    {renderDefaultProjectControls(project, defaultProjectId, onSetDefaultProject, t)}
                    {renderBookmarkToggle(project.id)}
                    {currentProject?.id === project.id && (
                      <Check size={14} className="project-selector__item-check" />
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* All projects section */}
          <div className="project-selector__section">
            {(displayProjects.bookmarked.length > 0 || displayProjects.recent.length > 0) && (
              <div className="project-selector__section-header">
                <Folder size={12} />
                <span>{t("projectSelector.allProjects", "All Projects")}</span>
              </div>
            )}

            {!hasSelectableRows && searchQuery ? (
              <div className="project-selector__no-results" data-testid="project-selector-no-results">
                <Search size={14} className="project-selector__no-results-icon" />
                <span>
                  {t("projectSelector.noResults", "No projects match \"{{query}}\"", { query: searchQuery })}
                </span>
              </div>
            ) : !hasSelectableRows ? (
              /*
              FNXC:CrossProjectHandoff 2026-09-10-19:05 (RUFU-211):
              Reuses the no-results row's class rather than forking a parallel empty-state style, so the
              two states stay visually identical siblings. The sentence names the REASON (nothing else
              exists on this install) instead of leaving a blank panel that looks like a failed load.
              */
              <div className="project-selector__no-results" role="status" data-testid="project-selector-empty">
                <Folder size={14} className="project-selector__no-results-icon" />
                <span>{t("projectSelector.noProjects", "No other projects on this machine")}</span>
              </div>
            ) : (
              displayProjects.others.map((project, index) => {
                const actualIndex = displayProjects.bookmarked.length + displayProjects.recent.length + index;
                const isExactMatch = exactMatch?.id === project.id;
                /* Host-marked entries (cross-node transfer targets) render disabled WITH the reason
                   so the operator learns why the visible target cannot receive the copy. */
                const disabledReason = getDisabledReason?.(project);
                return (
                  <button
                    key={project.id}
                    ref={(el) => {
                      if (el) itemRefs.current.set(actualIndex, el);
                      else itemRefs.current.delete(actualIndex);
                    }}
                    className={`project-selector__item ${
                      highlightedIndex === actualIndex ? "highlighted" : ""
                    } ${isExactMatch ? "exact-match" : ""} ${disabledReason ? "project-selector__item--disabled" : ""}`}
                    onClick={() => handleSelectProject(project)}
                    role="option"
                    disabled={Boolean(disabledReason)}
                    aria-disabled={Boolean(disabledReason)}
                    aria-selected={currentProject?.id === project.id}
                    data-testid={`project-selector-item-${project.id}`}
                  >
                    {renderProjectStateIcon(project, t)}
                    <div className="project-selector__item-info">
                      <span className="project-selector__item-name">
                        <HighlightMatch text={project.name} query={searchQuery} />
                      </span>
                      {project.path && (
                        <span className="project-selector__item-path">
                          <HighlightMatch
                            text={getTrailingPath(project.path, 2)}
                            query={searchQuery}
                          />
                        </span>
                      )}
                      {renderHostNodeChip(project, nodeRegistry, t)}
                      {renderProjectStateLine(project, t)}
                    </div>
                    {isExactMatch && (
                      <span className="project-selector__exact-badge">
                        {t("projectSelector.exact", "Exact")}
                      </span>
                    )}
                    {disabledReason && (
                      <span className="project-selector__item-disabled-reason" title={disabledReason}>
                        {disabledReason}
                      </span>
                    )}
                    {renderDefaultProjectControls(project, defaultProjectId, onSetDefaultProject, t)}
                    {renderBookmarkToggle(project.id)}
                    {currentProject?.id === project.id && (
                      <Check size={14} className="project-selector__item-check" />
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* View All option — omitted in picker hosts that pass no onViewAll. */}
          {onViewAll && (
          <div className="project-selector__footer">
            <button
              ref={(el) => {
                const viewAllIndex = totalItems - 1;
                if (el) itemRefs.current.set(viewAllIndex, el);
                else itemRefs.current.delete(viewAllIndex);
              }}
              className={`project-selector__view-all ${
                highlightedIndex === totalItems - 1 ? "highlighted" : ""
              }`}
              onClick={handleViewAll}
              data-testid="manage-projects-action"
            >
              <Grid3X3 size={14} />
              <span>{viewAllLabel ?? t("projectSelector.viewAll", "View All Projects")}</span>
            </button>
          </div>
          )}
        </div>
      )}
    </div>
  );
}
