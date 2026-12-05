/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Reads one card's merge projection for the task-detail panel.

No EventSource is opened here. `/api/events` keeps no replay buffer, so a component that mutated its
state only from SSE events drifts permanently whenever the bus tears the socket down on hide (the
`component-sse-resync` ratchet exists for exactly that); a merge progress panel that re-reads on a
bounded clock cannot drift in the first place. The clock it borrows is the shared live-time ticker —
one interval for the whole page, visibility-gated, so this hook adds NO timer and stops with the tab.

`error` is not surfaced as a separate state: a failed read stores an `audit-store-unavailable`
projection, so the panel has exactly one "I cannot read this" branch instead of two that can disagree.
*/
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskMergeProgress } from "@fusion/core";
import { fetchTaskMergeProgress } from "../api/tasks/merge-progress.js";
import { unavailableMergeProgress } from "../hooks/mergeProgressStore.js";
import { useLiveTimeTicker } from "./useLiveTimeTicker.js";

export interface UseTaskMergeProgressOptions {
  projectId?: string;
  /** Gate at the READ, not merely at the render: a closed panel must issue no request at all. */
  enabled: boolean;
  /** The host's existing data stamp; a new value means the board revalidated and the panel follows. */
  dataAsOfMs?: number;
}

export interface UseTaskMergeProgressResult {
  progress: TaskMergeProgress | null;
  loading: boolean;
  /** Re-read now. Wired to nothing but the tick and the host's refresh today; kept for the panel's Retry. */
  refresh: () => void;
}

export function useTaskMergeProgress(
  taskId: string | null | undefined,
  options: UseTaskMergeProgressOptions,
): UseTaskMergeProgressResult {
  const { projectId, enabled, dataAsOfMs } = options;
  const [progress, setProgress] = useState<TaskMergeProgress | null>(null);
  const [loading, setLoading] = useState(false);
  const requestSeq = useRef(0);

  // Borrows the page-wide, visibility-gated 30s tick rather than starting its own interval.
  const nowMs = useLiveTimeTicker(enabled);

  const target = taskId && enabled ? taskId : null;

  useEffect(() => {
    if (!target) {
      setProgress(null);
      return;
    }
    let cancelled = false;
    const seq = ++requestSeq.current;
    setLoading(true);
    void fetchTaskMergeProgress(target, projectId)
      .then((next) => {
        if (cancelled || seq !== requestSeq.current) return;
        setProgress(next);
      })
      .catch(() => {
        if (cancelled || seq !== requestSeq.current) return;
        setProgress(unavailableMergeProgress(target));
      })
      .finally(() => {
        if (!cancelled && seq === requestSeq.current) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // `nowMs` is the ticker; `dataAsOfMs` is the host's own revalidation. Neither is a poll loop of ours.
  }, [target, projectId, nowMs, dataAsOfMs]);

  const refresh = useCallback(() => {
    if (!target) return;
    const seq = ++requestSeq.current;
    setLoading(true);
    void fetchTaskMergeProgress(target, projectId)
      .then((next) => {
        if (seq !== requestSeq.current) return;
        setProgress(next);
      })
      .catch(() => {
        if (seq !== requestSeq.current) return;
        setProgress(unavailableMergeProgress(target));
      })
      .finally(() => {
        if (seq === requestSeq.current) setLoading(false);
      });
  }, [target, projectId]);

  return { progress, loading, refresh };
}
