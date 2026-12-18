import { AlertTriangle } from "lucide-react";
import { Trans, useTranslation } from "react-i18next";
import type { EngineStatusResponse } from "../api";
import { Banner } from "./Banner";

import "./EngineUnavailableBanner.css";

interface EngineUnavailableBannerProps {
  /** Process-scoped health claim (`health.engine.available === false`). Necessary, never sufficient on its own. */
  isVisible: boolean;
  /** Project-scoped engine status from `GET /api/engine/status`; `null` before the first answer arrives. */
  status: EngineStatusResponse | null;
}

/*
FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
The banner used to render from the process-scoped `health.engine.available === false` alone, a
pre-split-era claim that meant "no engine anywhere you can start one". In a split deployment
(board process without an engine + a separate engine process) that flag is ALWAYS false by design,
so every project saw "restart Fusion" permanently even while its lane was live in another process
(measured on production 2026-12-02: health said unavailable while `GET /api/engine/status`
answered `connected:true, reason:"externally-owned"`). The banner may now only claim what the
per-project status measured. Decision table (processUnavailable, status) -> visible:
  - processUnavailable false                -> hidden (process has an engine; nothing to say)
  - status null/undefined                   -> hidden (no claim yet; never assert what is not measured)
  - status.connected true                   -> hidden (covers `externally-owned` and `live-without-handle`,
                                               both of which ship connected:true: the project IS working)
  - reason dashboard-only / paused / unreachable -> hidden (the project-scoped EngineStatusBanner already
                                               renders honest copy and the correct action for each:
                                               `fn serve` guidance, Resume, retry)
  - reason start-failed / starting / no-project / not-started -> visible (a real, describable problem)
  - any other reason (the `| string` tail of the client union) -> visible with the not-started copy,
                                               because an unknown disconnected reason is a state the
                                               operator should see named rather than silently hidden.
*/
export function isEngineUnavailableBannerActive(
  processUnavailable: boolean,
  status: EngineStatusResponse | null | undefined,
): boolean {
  if (!processUnavailable) return false;
  if (!status) return false;
  if (status.connected) return false;
  if (
    status.reason === "dashboard-only"
    || status.reason === "paused"
    || status.reason === "unreachable"
  ) {
    return false;
  }
  return true;
}

/*
FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
The old body ordered "Stop this server and run pnpm local / fn dashboard", which on a split
deployment told the operator to kill the serving board and spawn a second engine against the same
singleton lock and database. The rewrite selects the body from the measured reason: each string
names the state and a remedy that matches reality (retry the start, check the engine host), and
none of them may contain "pnpm local", "fn dashboard", or "Stop this server". The defaults match
the en catalog verbatim; the other six catalogs mirror the same four keys.
*/
const BODY_COPIES = {
  startFailed: {
    i18nKey: "app:engineUnavailable.bodyStartFailed",
    defaults:
      "The engine for this project failed to start{{failure}}. Retry the start from the Project engine banner, or check the engine host serving this project's lanes (its service unit or serve process).",
  },
  starting: {
    i18nKey: "app:engineUnavailable.bodyStarting",
    defaults:
      "The engine for this project is starting; task automation resumes when it connects. If it stays in this state, check the engine host (service unit or serve process) instead of restarting this dashboard.",
  },
  noProject: {
    i18nKey: "app:engineUnavailable.bodyNoProject",
    defaults:
      "No engine has been started for this project. Start it from the Project engine banner, or run `fn serve` for this project on an engine host.",
  },
  notStarted: {
    i18nKey: "app:engineUnavailable.bodyNotStarted",
    defaults:
      "The engine for this project is not running. Start it from the Project engine banner; on a split deployment, verify the engine host (service unit or serve process) before touching this dashboard.",
  },
} as const;

function selectBodyCopy(reason: string | undefined): (typeof BODY_COPIES)[keyof typeof BODY_COPIES] {
  switch (reason) {
    case "start-failed":
      return BODY_COPIES.startFailed;
    case "starting":
      return BODY_COPIES.starting;
    case "no-project":
      return BODY_COPIES.noProject;
    default:
      return BODY_COPIES.notStarted;
  }
}

export function EngineUnavailableBanner({ isVisible, status }: EngineUnavailableBannerProps) {
  const { t } = useTranslation("app");
  if (!isEngineUnavailableBannerActive(isVisible, status)) {
    return null;
  }

  const body = selectBodyCopy(status?.reason);
  /*
  FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
  A recorded start failure is appended to the start-failed body when the server carries one, so
  the operator sees WHY the lane is down next to the retry remedy instead of a generic sentence.
  The separator is language-neutral punctuation; the message itself is the server's recorded text.
  */
  const values = {
    failure: status?.lastStartFailure ? `: ${status.lastStartFailure.message}` : "",
  };

  return (
    <Banner
      as="section"
      className="engine-unavailable-banner"
      tone="warning"
      icon={<AlertTriangle className="engine-unavailable-banner__icon" aria-hidden="true" />}
      title={<h2 className="engine-unavailable-banner__title">{t("engineUnavailable.title", "AI engine is not running")}</h2>}
      role="status"
      aria-live="polite"
    >
      <p className="engine-unavailable-banner__body">
        <Trans
          i18nKey={body.i18nKey}
          defaults={body.defaults}
          values={values}
        />
      </p>
    </Banner>
  );
}