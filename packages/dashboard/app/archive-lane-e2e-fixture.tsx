import React from "react";
import { createRoot } from "react-dom/client";
import i18n, { i18nReady } from "./i18n";
import type { Column as ColumnType, Task } from "@fusion/core";
import { Board } from "./components/Board";
import { ToastProvider } from "./hooks/useToast";
import { ConfirmDialogProvider } from "./hooks/useConfirm";
import { NavigationHistoryProvider } from "./hooks/useNavigationHistory";
import { ViewLayoutProvider } from "./context/ViewLayoutContext";
/*
FNXC:InjectionOrder 2026-12-03-00:10:
Same injection order as `main.tsx` (component stylesheets BEFORE `styles.css`, `ui-style-tokens.css`,
`native-ui.css`) for the reason `board-attention-e2e-fixture.tsx` records: an inverted cascade measures a
different winner than production, and here the measured result is where the archived lane and its
un-archive action actually land in a viewport.
*/
import "./styles.css";
import "./ui-style-tokens.css";
import "./native-ui.css";

/*
FNXC:ArchiveLane 2026-12-03-00:10 (RUFU-564):
An archived card is a real card in a real lane, and two of its properties are RENDERED FACTS that jsdom
cannot measure: the lane is collapsible and collapsed by default (so the un-archive door is only real
after a real expand), and the lane must stay legible at phone width where every lane is a pan away.
This fixture mounts the production `Board` behind a deterministic HTTP stub — no daemon, no PostgreSQL,
no AI call, no mocked component — so the browser suite can prove the restored surface end to end and
photograph it.

THE STUB IMITATES THE CONTRACT, NOT THE RESULT. The live board feed excludes archived rows server-side
(`GET /tasks/page` never answers for the archive lane) and the archive has its OWN paged read
(`GET /tasks/archived`), which is exactly why `archivedTasks` arrives beside `tasks` in production. The
fixture keeps that separation: live cards come from `/tasks/page` per requested column, the archived pair
comes from the App-side seam. A fixture that folded archived cards into the live feed would screenshot a
board production cannot render.

Every lifecycle call the Board makes is recorded on `window.__archiveLaneEvents`, so "the un-archive
action reached the host seam" is measured on the wire, not inferred from the menu being open.
*/

localStorage.clear();
sessionStorage.clear();

const WORKFLOW_ID = "builtin:coding";
/** The archived pair, named here so the browser suite asserts the same ids it photographs. */
export const ARCHIVED_TASK_IDS = ["RUFU-0564", "RUFU-0412"] as const;

const WORKFLOW = {
  id: WORKFLOW_ID,
  name: "Coding",
  columns: [
    { id: "triage", name: "Triage", flags: { intake: true } },
    { id: "todo", name: "Todo", flags: { hold: true } },
    { id: "in-progress", name: "In Progress", flags: { countsTowardWip: true } },
    { id: "in-review", name: "In Review", flags: { review: true, mergeBlocker: true } },
    { id: "done", name: "Done", flags: { complete: true } },
    /*
    The built-in archive lane: the `archived` trait carries `hiddenFromBoard`, so this column is NOT a
    live board destination — no quick-create, no move target — and the Board appends it to its render
    list as the trailing archive lane. It is also renameable: the lane is resolved from the trait, never
    from its id, which is what the sibling core suites measure with a lane called `vault`.
    */
    { id: "archived", name: "Archived", flags: { archived: true, hiddenFromBoard: true } },
  ],
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

const BASE_TIME = Date.parse("2026-12-01T09:00:00.000Z");

function card(id: string, title: string, column: string, offsetMinutes: number, extra: Partial<Task> = {}): Task {
  const stamp = iso(BASE_TIME + offsetMinutes * 60_000);
  return {
    id,
    label: id,
    title,
    description: "",
    column: column as ColumnType,
    dependencies: [],
    steps: [],
    attachments: [],
    currentStep: 0,
    status: null,
    paused: false,
    error: null,
    log: [],
    createdAt: stamp,
    updatedAt: stamp,
    columnMovedAt: stamp,
    ...extra,
  } as Task;
}

/** The live board as an operator would meet it: a few cards in each working lane. */
const LIVE_TASKS: Task[] = [
  card("RUFU-1301", "Bound the maintenance batch rotation", "triage", 1),
  card("RUFU-1298", "Rotate maintenance steps that never complete", "todo", 2),
  card("RUFU-1296", "Name the owner of every withheld repair", "todo", 3),
  card("RUFU-1270", "Read the carried approval before deciding", "in-progress", 4, { status: "in-progress" }),
  card("RUFU-1264", "Stop paying the DDL advisory pair per CLI verb", "in-review", 5, { status: "in-review" }),
  card("RUFU-1258", "Report the real exit code of a verification run", "done", 6, { status: "done" }),
  card("RUFU-1232", "Keep the accepted-latin-script inventory honest", "done", 7, { status: "done" }),
];

/**
 * The archive: retained work, restorable, no checkout, no lane move. `archivedAt` is the physical
 * archival proof the projection reads; the lane membership is what makes Un-archive available.
 */
const ARCHIVED_TASKS: Task[] = [
  card("RUFU-0564", "Restore task archiving removed by a fork misunderstanding", "archived", -600, {
    status: undefined,
    archivedAt: iso(BASE_TIME - 540 * 60_000),
    executionCompletedAt: iso(BASE_TIME - 560 * 60_000),
  }),
  card("RUFU-0412", "Retire the pre-graph cutover machinery", "archived", -1400, {
    status: undefined,
    archivedAt: iso(BASE_TIME - 1300 * 60_000),
    executionCompletedAt: iso(BASE_TIME - 1380 * 60_000),
  }),
];

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

window.fetch = async (input: RequestInfo | URL): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  const queryIndex = url.indexOf("?");
  const search = new URLSearchParams(queryIndex >= 0 ? url.slice(queryIndex + 1) : "");

  if (url.includes("/tasks/board-workflows")) {
    return jsonResponse({
      flagEnabled: true,
      defaultWorkflowId: WORKFLOW_ID,
      workflows: [WORKFLOW],
      taskWorkflowIds: {},
    });
  }
  if (url.includes("/tasks/page")) {
    /* The live feed: only the columns the board asked for, and NEVER the archive lane. */
    const columns = (search.get("columns") ?? "").split(",").filter(Boolean);
    const tasks = columns.includes("archived")
      ? []
      : LIVE_TASKS.filter((task) => columns.includes(String(task.column)));
    return jsonResponse({ tasks, total: tasks.length, hasMore: false, nextCursor: null });
  }
  if (url.includes("/tasks/archived")) {
    /* The archive's own paged read — the reason the lane can hold an unbounded collection. */
    return jsonResponse({ tasks: ARCHIVED_TASKS, total: ARCHIVED_TASKS.length, hasMore: false, nextCursor: null });
  }
  if (url.includes("/settings") || url.includes("/project/")) return jsonResponse({});
  if (
    url.includes("/agents")
    || url.includes("/activity")
    || url.includes("/usage")
    || url.includes("/projects")
    || url.includes("/missions")
    || url.includes("/nodes")
    || url.includes("/plugins")
    || url.includes("/workflows")
    || url.includes("/sessions")
  ) {
    return jsonResponse([]);
  }
  return jsonResponse({});
};

type FixtureWindow = Window & {
  __archiveLaneEvents: string[];
  __archiveFixtureReady: boolean;
};

const fixtureWindow = window as unknown as FixtureWindow;
fixtureWindow.__archiveLaneEvents = [];
const record = (event: string) => {
  fixtureWindow.__archiveLaneEvents.push(event);
};

const noop = () => undefined;

const params = new URLSearchParams(window.location.search);
const isMobile = params.get("viewport") === "mobile";

/** The App-side seam shape: the archive is a collection of its own, fetched on first expand. */
function ArchiveLaneHost() {
  const [archived, setArchived] = React.useState<Task[]>([]);
  const [loading, setLoading] = React.useState(false);
  const requested = React.useRef(false);

  const loadArchived = React.useCallback(() => {
    if (requested.current) return;
    requested.current = true;
    setLoading(true);
    record("load-archived");
    void fetch(`/api/projects/project-1/tasks/archived?limit=50`)
      .then((response) => response.json() as Promise<{ tasks: Task[] }>)
      .then((payload) => setArchived(payload.tasks))
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className={isMobile ? "project-content project-content--with-mobile-nav" : "project-content"}>
      <Board
        tasks={LIVE_TASKS}
        archivedTasks={archived}
        archivedHasMore={false}
        archivedLoadingMore={loading}
        onLoadArchived={loadArchived}
        onLoadMoreArchived={() => record("load-more-archived")}
        onArchiveTask={async (id: string) => {
          record(`archive:${id}`);
          return LIVE_TASKS[0]!;
        }}
        onUnarchiveTask={async (id: string) => {
          record(`unarchive:${id}`);
          /* The door back: the row leaves the archive. Which live lane receives it is the server's call. */
          setArchived((current) => current.filter((task) => task.id !== id));
          return ARCHIVED_TASKS.find((task) => task.id === id) ?? ARCHIVED_TASKS[0]!;
        }}
        projectId="project-1"
        maxConcurrent={2}
        maxWorktrees={4}
        showWorktreeGrouping={false}
        onMoveTask={async (id: string) => {
          record(`move:${id}`);
          return LIVE_TASKS[0]!;
        }}
        onOpenDetail={() => undefined}
        addToast={noop}
        onNewTask={noop}
        autoMerge
        planAutoApproveEnabled={false}
        onTogglePlanAutoApprove={async () => undefined}
      />
    </div>
  );
}

function Fixture() {
  return (
    <I18nReady>
      <ToastProvider>
        <ConfirmDialogProvider>
          <NavigationHistoryProvider value={{ pushNav: noop, replaceCurrent: noop, removeNav: noop, promoteNav: noop }}>
            <ViewLayoutProvider projectId="project-1">
              {/* App renders no extra container between #root and .project-content. */}
              <ArchiveLaneHost />
            </ViewLayoutProvider>
          </NavigationHistoryProvider>
        </ConfirmDialogProvider>
      </ToastProvider>
    </I18nReady>
  );
}

/** First paint is gated on the catalog the way `main.tsx` gates it, so no raw-key flash is photographed. */
function I18nReady({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => {
    void (async () => {
      await i18nReady;
      /* Await the catalog swap too: a ready flag set before the namespace resolves photographs raw keys. */
      await i18n.changeLanguage("en");
      setReady(true);
      fixtureWindow.__archiveFixtureReady = true;
    })();
  }, []);
  if (!ready) return null;
  return <>{children}</>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
