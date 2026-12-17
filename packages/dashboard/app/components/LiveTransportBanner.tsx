import { useSyncExternalStore, type JSX } from "react";
import { useTranslation } from "react-i18next";
import { WifiOff } from "lucide-react";
import {
  getLiveTransportHealth,
  subscribeLiveTransportHealth,
} from "../utils/live-transport-health";
import { Banner } from "./Banner";
import "./LiveTransportBanner.css";

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
RUFU-1192 Step 5: the one visible state for the silently dead live transport. The shared
authority latches exactly one loss class at a time (proxy-session-lost, fusion-session-lost,
or the producer-side delivery-stalled), so this banner is ONE banner with THREE wordings —
never one per failing channel or per reconnect cycle. `unknown` never latches and therefore
never renders: a transport the page cannot classify stays silent by contract.

The banner renders outside the project gate (transport health is a page-level fact, not a
project fact) and self-subscribes via useSyncExternalStore, so it needs no prop plumbing
from App. `suppressed` lets an owning surface (the daemon token-recovery full-screen page)
take the screen without a duplicate story; the single action replaces the history entry so
the re-login redirect cannot be stepped back into the dead tab.
*/
export function LiveTransportBanner({
  suppressed = false,
  onReload,
}: {
  suppressed?: boolean;
  onReload?: () => void;
}): JSX.Element | null {
  const { t } = useTranslation("app");
  const health = useSyncExternalStore(
    subscribeLiveTransportHealth,
    getLiveTransportHealth,
    getLiveTransportHealth,
  );

  if (suppressed || health === null) return null;

  const reload = onReload ?? (() => window.location.replace("/"));

  /* Three wordings, one per latched class. Plain product language: the operator can act
     on what they can verify — "sign in again" / "reload" — and no classifier jargon. */
  const body =
    health.classification === "proxy-session-lost"
      ? t(
          "liveTransport.bodyProxy",
          "Your sign-in at the access proxy has expired, so this page stopped receiving live updates. Reload to sign in again.",
        )
      : health.classification === "fusion-session-lost"
        ? t(
            "liveTransport.bodyFusion",
            "Your Fusion session has expired, so this page stopped receiving live updates. Reload to sign in again.",
          )
        : t(
            "liveTransport.bodyStalled",
            "This page is connected, but live updates are not arriving. Reload to re-establish the live connection.",
          );

  return (
    <Banner
      className="live-transport-banner"
      tone="warning"
      role="status"
      aria-live="polite"
      data-testid="live-transport-banner"
      icon={<WifiOff aria-hidden="true" />}
      title={t("liveTransport.title", "Live updates interrupted")}
      actions={
        <div className="live-transport-banner__actions">
          <button type="button" className="btn btn-sm" onClick={reload}>
            {t("liveTransport.reload", "Reload page")}
          </button>
        </div>
      }
    >
      <div className="live-transport-banner__content">
        <p className="live-transport-banner__message">{body}</p>
      </div>
    </Banner>
  );
}