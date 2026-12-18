import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { EngineStatusResponse } from "../../api";
import { EngineUnavailableBanner, isEngineUnavailableBannerActive } from "../EngineUnavailableBanner";

/*
 * FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
 * Mirrors the real-catalog i18n mock pattern of EngineStatusBanner.test.tsx: `t` and `Trans` resolve
 * against the REAL English catalog instead of returning the call-site fallback, so a wired key is
 * proven against the shipped copy. The catalog is read through the sanctioned module-relative fixture
 * helper (a `process.cwd()`-anchored read is a merge-gate rejection), imported INSIDE the factory
 * because a `vi.mock` factory cannot close over module scope.
 */
vi.mock("react-i18next", async () => {
  const { readAppFile } = await import("../../test/cssFixture");
  const catalog = JSON.parse(readAppFile("../../i18n/locales/en/app.json")) as Record<string, unknown>;

  const lookup = (key: string): string | undefined => {
    // Strip an optional "app:" namespace prefix, then walk the dotted key from the catalog top level.
    const dotted = key.startsWith("app:") ? key.slice("app:".length) : key;
    const path = dotted.split(".");
    let node: unknown = catalog;
    for (const segment of path) {
      if (typeof node !== "object" || node === null) return undefined;
      node = (node as Record<string, unknown>)[segment];
    }
    return typeof node === "string" ? node : undefined;
  };

  const interpolate = (text: string, values?: Record<string, string>): string => {
    let result = text;
    if (values) {
      for (const [name, value] of Object.entries(values)) {
        result = result.split(`{{${name}}}`).join(value);
      }
    }
    return result;
  };

  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string, values?: Record<string, string>) =>
        interpolate(lookup(key) ?? fallback ?? key, values),
    }),
    Trans: ({ i18nKey, defaults, values }: { i18nKey: string; defaults?: string; values?: Record<string, string> }) => (
      <>{interpolate(lookup(String(i18nKey)) ?? defaults ?? String(i18nKey), values)}</>
    ),
  };
});

function status(partial: Partial<EngineStatusResponse>): EngineStatusResponse {
  return { connected: false, starting: false, canStart: false, ...partial };
}

const FORBIDDEN_INSTRUCTION_TEXTS = ["pnpm local", "fn dashboard", "Stop this server"];

describe("isEngineUnavailableBannerActive decision table", () => {
  /*
   * FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
   * The full contract, reason by reason. `connected: true` covers both proof-of-life reasons
   * (`externally-owned`, `live-without-handle`): the project IS working and the process-scoped
   * health flag must never override that. `dashboard-only`, `paused`, and `unreachable` are hidden
   * because the project-scoped EngineStatusBanner already owns honest copy and the correct action
   * for each. The `| string` tail defaults to VISIBLE with the not-started copy: an unknown
   * disconnected reason is a state the operator should see named, not silently hidden.
   */
  it("hides when the process reports an engine (nothing to say)", () => {
    expect(isEngineUnavailableBannerActive(false, status({ reason: "start-failed" }))).toBe(false);
    expect(isEngineUnavailableBannerActive(false, null)).toBe(false);
    expect(isEngineUnavailableBannerActive(false, undefined)).toBe(false);
  });

  it("hides before the first per-project answer arrives (never assert what is not measured)", () => {
    expect(isEngineUnavailableBannerActive(true, null)).toBe(false);
    expect(isEngineUnavailableBannerActive(true, undefined)).toBe(false);
  });

  it("hides for every connected status, including the split-deploy proof-of-life reasons", () => {
    expect(isEngineUnavailableBannerActive(true, status({ connected: true, reason: "externally-owned", externallyOwned: true }))).toBe(false);
    expect(isEngineUnavailableBannerActive(true, status({ connected: true, reason: "live-without-handle" }))).toBe(false);
    expect(isEngineUnavailableBannerActive(true, status({ connected: true, engineHandle: true }))).toBe(false);
    // A connected status with a stale disconnected reason string still means live.
    expect(isEngineUnavailableBannerActive(true, status({ connected: true, reason: "start-failed" }))).toBe(false);
  });

  it("hides the reasons the project-scoped EngineStatusBanner already owns", () => {
    expect(isEngineUnavailableBannerActive(true, status({ reason: "dashboard-only" }))).toBe(false);
    expect(isEngineUnavailableBannerActive(true, status({ reason: "paused", canResume: true }))).toBe(false);
    expect(isEngineUnavailableBannerActive(true, status({ reason: "unreachable" }))).toBe(false);
  });

  it("shows exactly the genuinely-down reasons", () => {
    expect(isEngineUnavailableBannerActive(true, status({ reason: "start-failed" }))).toBe(true);
    expect(isEngineUnavailableBannerActive(true, status({ reason: "starting" }))).toBe(true);
    expect(isEngineUnavailableBannerActive(true, status({ reason: "no-project" }))).toBe(true);
    expect(isEngineUnavailableBannerActive(true, status({ reason: "not-started" }))).toBe(true);
  });

  it("shows an unrecognized reason from the | string tail rather than silently hiding it", () => {
    expect(isEngineUnavailableBannerActive(true, status({ reason: "some-future-reason" }))).toBe(true);
    expect(isEngineUnavailableBannerActive(true, status({}))).toBe(true);
  });
});

describe("EngineUnavailableBanner rendering", () => {
  it("renders nothing for the measured production contradiction: process says no, project says externally-owned live", () => {
    const { container } = render(
      <EngineUnavailableBanner
        isVisible={true}
        status={status({ connected: true, reason: "externally-owned", externallyOwned: true })}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText("AI engine is not running")).not.toBeInTheDocument();
    for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
      expect(document.body).not.toHaveTextContent(forbidden);
    }
  });

  it("renders nothing while the status is unknown (loading) or owned by the sibling banner reasons", () => {
    const { rerender, container } = render(<EngineUnavailableBanner isVisible={true} status={null} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ reason: "dashboard-only" })} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ reason: "paused", canResume: true })} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ reason: "unreachable" })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("names the recorded start failure and offers the retry remedy without the old restart instructions", () => {
    render(
      <EngineUnavailableBanner
        isVisible={true}
        status={status({
          reason: "start-failed",
          lastStartFailure: {
            at: "2026-12-02T22:16:00.000Z",
            stage: "runtime-start",
            message: "EACCES: permission denied, bind engine singleton",
            timedOut: false,
          },
        })}
      />,
    );

    expect(screen.getByText("AI engine is not running")).toBeInTheDocument();
    expect(document.body).toHaveTextContent("failed to start: EACCES: permission denied, bind engine singleton");
    expect(document.body).toHaveTextContent("Retry the start from the Project engine banner");
    for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
      expect(document.body).not.toHaveTextContent(forbidden);
    }
  });

  it("renders the start-failed body without a failure suffix when none was recorded", () => {
    render(<EngineUnavailableBanner isVisible={true} status={status({ reason: "start-failed" })} />);
    expect(document.body).toHaveTextContent("The engine for this project failed to start. Retry the start");
    for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
      expect(document.body).not.toHaveTextContent(forbidden);
    }
  });

  it("renders the starting, no-project, and not-started bodies with their real remedies", () => {
    const { rerender, container } = render(
      <EngineUnavailableBanner isVisible={true} status={status({ reason: "starting" })} />,
    );
    expect(document.body).toHaveTextContent("The engine for this project is starting");
    expect(document.body).toHaveTextContent("check the engine host (service unit or serve process) instead of restarting this dashboard");

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ reason: "no-project" })} />);
    expect(container).not.toBeEmptyDOMElement();
    expect(document.body).toHaveTextContent("No engine has been started for this project");

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ reason: "not-started" })} />);
    expect(document.body).toHaveTextContent("The engine for this project is not running");
    expect(document.body).toHaveTextContent("verify the engine host (service unit or serve process) before touching this dashboard");

    for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
      expect(document.body).not.toHaveTextContent(forbidden);
    }
  });

  it("falls back to the not-started body for an unrecognized reason that still passed the predicate", () => {
    render(<EngineUnavailableBanner isVisible={true} status={status({ reason: "some-future-reason" })} />);
    expect(document.body).toHaveTextContent("The engine for this project is not running");
    for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
      expect(document.body).not.toHaveTextContent(forbidden);
    }
  });

  it("keeps the polite live-region contract while visible and leaves no shell behind when hidden", () => {
    const { rerender, container } = render(
      <EngineUnavailableBanner isVisible={true} status={status({ reason: "start-failed" })} />,
    );
    const banner = container.querySelector("section");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveAttribute("aria-live", "polite");

    rerender(<EngineUnavailableBanner isVisible={true} status={status({ connected: true, reason: "externally-owned" })} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  /*
   * FNXC:EngineUnavailableTruth 2026-12-18-07:16 (RUFU-1310):
   * The render mock above resolves `Trans` against the real catalog, so a MISSING catalog key would
   * silently fall through to the call-site default and the suite would stay green while the shipped
   * copy stayed unreachable. These assertions pin the wiring itself: all four reason keys exist in
   * the en catalog and carry the reason-driven copy (no restart instruction).
   */
  it("pins the four reason keys against the real en catalog", async () => {
    const { readAppFile } = await import("../../test/cssFixture");
    const catalog = JSON.parse(readAppFile("../../i18n/locales/en/app.json")) as {
      engineUnavailable?: Record<string, unknown>;
    };
    const block = catalog.engineUnavailable ?? {};
    for (const key of ["bodyStartFailed", "bodyStarting", "bodyNoProject", "bodyNotStarted"]) {
      expect(typeof block[key]).toBe("string");
      const value = String(block[key]);
      expect(value.length).toBeGreaterThan(0);
      for (const forbidden of FORBIDDEN_INSTRUCTION_TEXTS) {
        expect(value).not.toContain(forbidden);
      }
    }
    expect(block["title"]).toBe("AI engine is not running");
    // The old single-body key is gone from the shipped catalog.
    expect(block["body"]).toBeUndefined();
  });
});