import { useEffect, useState } from "react";
import { fetchBuildInfo, type BuildInfoResponse } from "../api/client/health";

/*
FNXC:BuildIdentity 2026-12-10-20:15:
The footer build chip polls /api/build-info on a minute cadence. A build identity changes only when a
process restarts or a redeploy lands, so this is deliberately NOT a fast poll: the existing health
refresh (20s) owns liveness, and this hook owns the slower "which bytes are running" question. The
first fetch lands on mount so the chip appears as soon as the footer renders; a failed fetch keeps the
last good answer (stale identity beats no identity) and surfaces nothing — the chip is informational
chrome and must never raise an error banner of its own.
*/

const BUILD_INFO_REFRESH_INTERVAL_MS = 60_000;

export interface UseBuildInfoResult {
  info: BuildInfoResponse | null;
  error: string | null;
}

export function useBuildInfo(projectId?: string): UseBuildInfoResult {
  const [info, setInfo] = useState<BuildInfoResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const next = await fetchBuildInfo(projectId);
        if (!cancelled) {
          setInfo(next);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };
    void load();
    const timer = setInterval(() => {
      void load();
    }, BUILD_INFO_REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId]);

  return { info, error };
}