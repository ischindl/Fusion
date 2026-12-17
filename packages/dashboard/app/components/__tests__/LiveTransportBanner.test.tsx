import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveTransportBanner } from "../LiveTransportBanner";
import {
  __resetLiveTransportHealthForTests,
  clearLiveTransportHealth,
  reportLiveTransportDeliveryStall,
  reportLiveTransportProbeOutcome,
} from "../../utils/live-transport-health";

/*
FNXC:DashboardLiveTransport 2026-12-17-14:45:
RUFU-1192 Step 5 acceptance: one banner, one action, both breakpoints. The banner renders
nothing while no loss is latched, exactly one wording per latched class (proxy session loss,
Fusion session loss, delivery stall), carries role="status" + aria-live="polite" so assistive
tech announces it without interrupting, exposes exactly ONE action whose default navigates via
window.location.replace("/") (history-replaced, so the re-login redirect cannot be stepped back
into the dead tab), and disappears when the authority clears. `suppressed` hands the screen to
an owning surface without a duplicate story.
*/
const PROXY_BODY =
  "Your sign-in at the access proxy has expired, so this page stopped receiving live updates. Reload to sign in again.";
const FUSION_BODY =
  "Your Fusion session has expired, so this page stopped receiving live updates. Reload to sign in again.";
const STALLED_BODY =
  "This page is connected, but live updates are not arriving. Reload to re-establish the live connection.";

describe("LiveTransportBanner", () => {
  const originalLocation = window.location;

  beforeEach(() => {
    __resetLiveTransportHealthForTests();
  });

  afterEach(() => {
    __resetLiveTransportHealthForTests();
    Object.defineProperty(window, "location", { value: originalLocation, configurable: true });
    vi.restoreAllMocks();
  });

  function stubLocation(): { replace: ReturnType<typeof vi.fn> } {
    const replace = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...originalLocation, replace },
      configurable: true,
    });
    return { replace };
  }

  it("renders nothing while no loss is latched", () => {
    const { container } = render(<LiveTransportBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the proxy session loss and stays a polite status region", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "test-probe");
    render(<LiveTransportBanner />);

    const banner = screen.getByTestId("live-transport-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText(PROXY_BODY)).toBeInTheDocument();
    expect(screen.getByText("Live updates interrupted")).toBeInTheDocument();
  });

  it("names the Fusion session loss", () => {
    reportLiveTransportProbeOutcome("fusion-session-lost", "test-probe");
    render(<LiveTransportBanner />);
    expect(screen.getByText(FUSION_BODY)).toBeInTheDocument();
  });

  it("names the delivery stall without claiming a session loss", () => {
    reportLiveTransportDeliveryStall("heartbeat-timeout");
    render(<LiveTransportBanner />);
    expect(screen.getByText(STALLED_BODY)).toBeInTheDocument();
    expect(screen.queryByText(FUSION_BODY)).toBeNull();
  });

  it("exposes exactly one action, whose default replaces the history entry", () => {
    const location = stubLocation();
    reportLiveTransportProbeOutcome("proxy-session-lost", "test-probe");
    render(<LiveTransportBanner />);

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Reload page");

    fireEvent.click(buttons[0]!);
    expect(location.replace).toHaveBeenCalledTimes(1);
    expect(location.replace).toHaveBeenCalledWith("/");
  });

  it("accepts an injected reload action for callers that own navigation", () => {
    const onReload = vi.fn();
    reportLiveTransportProbeOutcome("fusion-session-lost", "test-probe");
    render(<LiveTransportBanner onReload={onReload} />);

    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it("disappears when the authority clears the latched loss", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "test-probe");
    render(<LiveTransportBanner />);
    expect(screen.getByTestId("live-transport-banner")).toBeInTheDocument();

    // The authority's clear notification re-renders the subscribed banner.
    act(() => {
      clearLiveTransportHealth();
    });
    expect(screen.queryByTestId("live-transport-banner")).toBeNull();
  });

  it("stays suppressed even while a loss is latched", () => {
    reportLiveTransportProbeOutcome("proxy-session-lost", "test-probe");
    const { container } = render(<LiveTransportBanner suppressed />);
    expect(container).toBeEmptyDOMElement();
  });

  /*
  FNXC:DashboardLiveTransport 2026-12-17-16:35:
  FN-5751's desktop-only coverage re-opened a mobile regression, so the Surface Enumeration
  row demands the banner at BOTH breakpoints. jsdom does not apply CSS media queries, so the
  honest mobile assertion is structural: at a 375 px viewport the banner is present with its
  single action and that action is tappable (the click performs the top-level reload).
  */
  it("is present with a tappable action at a 375 px mobile viewport", () => {
    const location = stubLocation();
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
    window.dispatchEvent(new Event("resize"));

    try {
      reportLiveTransportProbeOutcome("proxy-session-lost", "test-probe");
      render(<LiveTransportBanner />);

      const banner = screen.getByTestId("live-transport-banner");
      expect(banner).toBeInTheDocument();
      const buttons = screen.getAllByRole("button");
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0]!);
      expect(location.replace).toHaveBeenCalledWith("/");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
    }
  });
});