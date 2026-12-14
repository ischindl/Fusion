/*
FNXC:TaskQueueOrder 2026-09-17-13:51:
FN-509 — load the HEAD of every visible board lane in that lane's own server order.

WHY THIS EXISTS. The board's generic page (`GET /tasks/page`) selects live work by creation
ascending across every lane and truncates at its limit. For a project whose current work exceeds one
page that truncation happens BEFORE any client sort, so a boosted card — or a freshly captured Ideas
card — that starts beyond the limit is simply not in the payload, and reloading never brings it to
the head of its column. This hook asks the server for each lane's own ordered head instead
(`order=queue` for processing lanes, `order=intake` for manual capture), so the rows the operator
must see first are always present.

ADDITIVE BY CONSTRUCTION. It only CONTRIBUTES rows; the board keeps its own snapshot as the
authority for any id it already holds, so SSE freshness, live mutation fences and the Done
accumulator are untouched. A failed or unavailable fetch degrades to the generic page.

FENCING. Every response carries the generation and project it was requested under. A project switch,
a scope change, or a newer refresh invalidates in-flight work, so a late response from the previous
incarnation can never publish rows into the current one.
*/
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Task } from "@fusion/core";
import * as api from "../api";

/*
FNXC:BoardLaneReadScope 2026-11-18-06:25 (RUFU-479):
The lane-scope VOCABULARY (which columns a board view reads) and the lane ORDER decision (which order each
lane asks its server for) moved to `api/client/board-request-scope.ts`, the single owner every board-facing
caller shares: the desktop board, the mobile board, and any workflow-mapping consumer. They are re-exported
here so this hook's existing importers (`Board.tsx`, `useTaskQueuePages.attention.test.ts`) keep resolving
them from the module they were written against.

What this hook still owns is unchanged: it reads EXACTLY the scopes it is handed, one request per scope,
fenced by project and generation, additive over the board snapshot. Deciding WHICH scopes a view holds is
no longer its job, and that separation is the half that let a board keep reading a lane it never rendered.
*/
export type { TaskQueueScope, LaneQueueColumnFlags } from "../api/client/board-request-scope.js";
export { laneQueueScopeForColumn } from "../api/client/board-request-scope.js";

import type { TaskQueueScope } from "../api/client/board-request-scope.js";

export interface UseTaskQueuePagesOptions {
  /** Rows requested per lane head. */
  limit?: number;
  /** When false the hook performs no request and reports no rows. */
  enabled?: boolean;
  /** Bump to re-request every lane head (for example after a Boost is confirmed). */
  refreshToken?: number;
  /*
  FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
  Server-side node filter for every lane head (the wire `nodeId` param on /tasks/page). Part of the
  fetch signature so a scope switch re-requests instead of serving the previous scope's heads.
  */
  nodeScope?: string;
}

export interface UseTaskQueuePagesResult {
  /** The union of every loaded lane head, deduplicated by id. */
  tasks: Task[];
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

const EMPTY_TASKS: Task[] = [];

/*
FNXC:TaskQueueOrder 2026-09-17-13:51:
Resolve the lane reader DEFENSIVELY. Hosts that render the board against a partial `../api` double
(every existing Board suite does) expose no `fetchTaskQueuePage`, and merely READING an undeclared
export off such a module throws. A missing reader is the documented degradation — the generic board
page still supplies the project's live rows — so it must not take the board down.
*/
function resolveLaneReader(): typeof api.fetchTaskQueuePage | undefined {
  try {
    return typeof api.fetchTaskQueuePage === "function" ? api.fetchTaskQueuePage : undefined;
  } catch {
    return undefined;
  }
}

function scopeSignature(scopes: readonly TaskQueueScope[]): string {
  return scopes
    .map((scope) => `${scope.key}:${scope.order}:${scope.reviewScope === true ? "g" : "-"}:${[...scope.columns].sort().join(",")}`)
    .sort()
    .join("|");
}

export function useTaskQueuePages(
  projectId: string | undefined,
  scopes: readonly TaskQueueScope[],
  options?: UseTaskQueuePagesOptions,
): UseTaskQueuePagesResult {
  const limit = options?.limit ?? 50;
  const enabled = options?.enabled !== false;
  const refreshToken = options?.refreshToken ?? 0;
  const nodeScope = options?.nodeScope;
  const [tasks, setTasks] = useState<Task[]>(EMPTY_TASKS);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualToken, setManualToken] = useState(0);
  const generationRef = useRef(0);
  const signature = scopeSignature(scopes);
  // The signature is the identity; the array reference changes on every parent render.
  const scopesRef = useRef(scopes);
  scopesRef.current = scopes;

  const refresh = useCallback(() => setManualToken((value) => value + 1), []);

  useEffect(() => {
    const generation = ++generationRef.current;
    const activeScopes = scopesRef.current;
    const fetchLane = resolveLaneReader();
    if (!enabled || !projectId || activeScopes.length === 0 || !fetchLane) {
      setTasks(EMPTY_TASKS);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const pages = await Promise.all(activeScopes.map(async (scope) => {
          try {
            const page = await fetchLane(projectId, {
              columns: scope.columns,
              order: scope.order,
              ...(scope.reviewScope === undefined ? {} : { reviewScope: scope.reviewScope }),
              limit,
              signal: controller.signal,
              ...(nodeScope ? { nodeScope } : {}),
            });
            return page.tasks ?? [];
          } catch {
            /*
            One unavailable lane must not blank the others: the generic board page still carries
            the project's live rows, so a lane head is strictly supplementary evidence.
            */
            return [] as Task[];
          }
        }));
        if (generationRef.current !== generation) return;
        const byId = new Map<string, Task>();
        for (const page of pages) for (const task of page) byId.set(task.id, task);
        setTasks(byId.size === 0 ? EMPTY_TASKS : [...byId.values()]);
        setLoading(false);
      } catch (err) {
        if (generationRef.current !== generation) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    })();
    return () => {
      controller.abort();
    };
  }, [enabled, limit, projectId, signature, refreshToken, manualToken, nodeScope]);

  return useMemo(() => ({ tasks, loading, error, refresh }), [tasks, loading, error, refresh]);
}
